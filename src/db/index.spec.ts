import { EventEmitter } from 'node:events';
import { createDatabaseConnection, runMigrations } from './index.js';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
  migrate: vi.fn(),
  clientCreated: vi.fn(),
  poolCreated: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    Client: class extends EventEmitter {
      constructor(options: unknown) {
        super();
        mocks.clientCreated(this, options);
      }
      connect = mocks.connect;
      query = mocks.query;
      end = mocks.end;
    },
    Pool: class extends EventEmitter {
      constructor(options: unknown) {
        super();
        mocks.poolCreated(this, options);
      }
    },
  };
});
vi.mock('@nestjs/common', () => ({
  Logger: class {
    error = mocks.logError;
  },
}));
vi.mock('./schema.js', () => ({}));
vi.mock('drizzle-orm/node-postgres', () => ({
  drizzle: (client: unknown) => ({ $client: client }),
}));
vi.mock('drizzle-orm/node-postgres/migrator', () => ({
  migrate: mocks.migrate,
}));
vi.mock('@kubiks/otel-drizzle', () => ({
  instrumentDrizzleClient: vi.fn(),
}));

const params = {
  host: 'localhost',
  port: 5432,
  user: 'test',
  password: 'test',
  database: 'test',
  sslEnabled: false,
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.connect.mockResolvedValue(undefined);
  mocks.query.mockResolvedValue({ rows: [] });
  mocks.end.mockResolvedValue(undefined);
  mocks.migrate.mockResolvedValue(undefined);
});

describe('createDatabaseConnection', () => {
  it('handles errors on checked-out clients as well as idle pool errors', () => {
    createDatabaseConnection(params);
    const [pool, options] = mocks.poolCreated.mock.calls[0];
    const client = new EventEmitter();
    const error = new Error('connection lost');

    expect(options.connectionTimeoutMillis).toBe(30_000);
    pool.emit('connect', client);
    expect(() => client.emit('error', error)).not.toThrow();
    expect(() => pool.emit('error', error)).not.toThrow();
    expect(mocks.logError).toHaveBeenCalledTimes(2);
  });
});

describe('runMigrations', () => {
  it('runs migrations on the same client that holds the session lock', async () => {
    await runMigrations(params, './test-migrations');

    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(mocks.clientCreated.mock.calls[0][1].connectionTimeoutMillis).toBe(
      30_000,
    );
    expect(mocks.query.mock.calls).toEqual([
      ["SET lock_timeout = '30000ms'"],
      ['SELECT pg_advisory_lock($1, $2)', [1179207269, 1650549857]],
      ['SET lock_timeout = DEFAULT'],
      ['SELECT pg_advisory_unlock($1, $2)', [1179207269, 1650549857]],
    ]);
    const [db, options] = mocks.migrate.mock.calls[0];
    expect(db.$client.query).toBe(mocks.query);
    expect(options).toEqual({ migrationsFolder: './test-migrations' });
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('closes the client when connecting fails', async () => {
    const error = new Error('connection timeout');
    mocks.connect.mockRejectedValue(error);

    await expect(runMigrations(params)).rejects.toBe(error);

    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.migrate).not.toHaveBeenCalled();
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('handles connection error events between migration queries', async () => {
    mocks.migrate.mockImplementation(async () => {
      const [client] = mocks.clientCreated.mock.calls[0];
      client.emit('error', new Error('connection lost'));
      throw new Error('migration connection unavailable');
    });

    await expect(runMigrations(params)).rejects.toThrow(
      'migration connection unavailable',
    );

    expect(mocks.logError).toHaveBeenCalledOnce();
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('unlocks and closes the client when a migration fails', async () => {
    const error = new Error('migration failed');
    mocks.migrate.mockRejectedValue(error);

    await expect(runMigrations(params)).rejects.toBe(error);

    expect(mocks.query).toHaveBeenLastCalledWith(
      'SELECT pg_advisory_unlock($1, $2)',
      [1179207269, 1650549857],
    );
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('closes the client without running migrations when lock acquisition fails', async () => {
    const error = new Error('lock timeout');
    mocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(error);

    await expect(runMigrations(params)).rejects.toBe(error);

    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(mocks.migrate).not.toHaveBeenCalled();
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('closes the client even when unlocking fails', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(new Error('connection lost'));

    await runMigrations(params);

    expect(mocks.end).toHaveBeenCalledOnce();
  });
});
