import { runMigrations } from './index.js';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
  migrate: vi.fn(),
}));

vi.mock('pg', () => ({
  Client: class {
    connect = mocks.connect;
    query = mocks.query;
    end = mocks.end;
  },
}));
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

describe('runMigrations', () => {
  it('runs migrations on the same client that holds the session lock', async () => {
    await runMigrations(params, './test-migrations');

    expect(mocks.connect).toHaveBeenCalledOnce();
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
