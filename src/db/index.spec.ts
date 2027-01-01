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
  poolConnect: vi.fn(),
  release: vi.fn(),
  transaction: vi.fn(),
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
      connect = mocks.poolConnect;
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
  drizzle: (client: unknown) => ({
    $client: client,
    transaction: mocks.transaction,
  }),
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
  mocks.poolConnect.mockResolvedValue({ release: mocks.release });
  mocks.transaction.mockImplementation(async (run) => run({}));
});

describe('pg driver integration', () => {
  it('returns the checked-out client when starting a transaction fails', async () => {
    const db = createDatabaseConnection(params);
    const error = new Error('BEGIN failed');
    const run = vi.fn();
    mocks.transaction.mockRejectedValue(error);

    await expect(db.transaction(run)).rejects.toBe(error);

    expect(run).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it('preserves transaction results and options and returns the client', async () => {
    const db = createDatabaseConnection(params);
    const config = { isolationLevel: 'serializable' } as const;

    expect(await db.transaction(async () => 'committed', config)).toBe(
      'committed',
    );

    expect(mocks.transaction).toHaveBeenCalledWith(
      expect.any(Function),
      config,
    );
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it('does not release a client when checkout fails', async () => {
    const db = createDatabaseConnection(params);
    const error = new Error('connection timeout');
    mocks.poolConnect.mockRejectedValue(error);

    await expect(db.transaction(async () => undefined)).rejects.toBe(error);

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('limits connection waits and handles checked-out and idle connection errors', () => {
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

  it('runs migrations on the dedicated client and closes it', async () => {
    await runMigrations(params, './test-migrations');

    const [client, options] = mocks.clientCreated.mock.calls[0];
    const [db, migrationOptions] = mocks.migrate.mock.calls[0];
    expect(options.connectionTimeoutMillis).toBe(30_000);
    expect(db.$client).toBe(client);
    expect(migrationOptions).toEqual({ migrationsFolder: './test-migrations' });
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('closes a failed connection without attempting migrations', async () => {
    const error = new Error('connection timeout');
    mocks.connect.mockRejectedValue(error);

    await expect(runMigrations(params)).rejects.toBe(error);

    expect(mocks.migrate).not.toHaveBeenCalled();
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('preserves migration errors and still attempts unlock and close', async () => {
    const error = new Error('migration connection lost');
    mocks.migrate.mockImplementation(async () => {
      const [client] = mocks.clientCreated.mock.calls[0];
      client.emit('error', error);
      throw error;
    });

    await expect(runMigrations(params)).rejects.toBe(error);

    expect(mocks.logError).toHaveBeenCalledOnce();
    expect(
      mocks.query.mock.calls.some(([sql]) =>
        sql.includes('pg_advisory_unlock'),
      ),
    ).toBe(true);
    expect(mocks.end).toHaveBeenCalledOnce();
  });
});
