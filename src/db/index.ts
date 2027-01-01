import { instrumentDrizzleClient } from '@kubiks/otel-drizzle';
import { Logger } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client, Pool } from 'pg';
import * as schema from './schema.js';

/** DI 토큰. 서비스에서 @Inject(DB_CONNECTION)으로 DB를 주입받는다. */
export const DB_CONNECTION = Symbol('DB_CONNECTION');

export interface DatabaseConnectionParams {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  sslEnabled: boolean;
}

export function createDatabaseConnection(params: DatabaseConnectionParams) {
  const pool = new Pool(connectionOptions(params));
  const logger = new Logger('DatabasePool');
  pool.on('connect', (client) => {
    client.on('error', (error) => {
      logger.error('PostgreSQL client connection error', error.stack);
    });
  });
  pool.on('error', (error) => {
    logger.error('Unexpected error on idle PostgreSQL client', error.stack);
  });

  const db = drizzle(pool, { schema });
  // Drizzle 0.45.x의 pg 어댑터는 BEGIN 실패 시 빌린 연결을 반환하지 않는다.
  // 트랜잭션 전체를 직접 빌린 연결에서 실행하고, 성공·실패 모두 반환한다.
  db.transaction = async (transaction, config) => {
    const client = await pool.connect();
    try {
      const connection = drizzle(client, { schema });
      instrumentDrizzleClient(connection);
      return await connection.transaction(transaction, config);
    } finally {
      client.release();
    }
  };
  instrumentDrizzleClient(db);
  return db;
}

function connectionOptions(params: DatabaseConnectionParams) {
  return {
    host: params.host,
    port: params.port,
    user: params.user,
    password: params.password,
    database: params.database,
    ssl: params.sslEnabled ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 30_000,
  };
}

export type Database = ReturnType<typeof createDatabaseConnection>;

/** db.transaction() 콜백이 받는 tx. 여러 쓰기를 한 트랜잭션에 묶을 때 서비스끼리 주고받는다. */
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

// Postgres advisory lock 번호. 프로젝트마다 달라야 한다.
// 파드가 여러 개 동시에 뜰 때 마이그레이션이 겹쳐 돌지 않게 막는 용도.
const LOCK_A = 1179207269;
const LOCK_B = 1650549857;
const LOCK_TIMEOUT_MS = 30_000;

/**
 * drizzle/ 폴더의 마이그레이션 SQL을 DB에 적용한다.
 * 이미 적용된 건 drizzle이 알아서 건너뛴다.
 */
export async function runMigrations(
  params: DatabaseConnectionParams,
  migrationsFolder = './drizzle',
): Promise<void> {
  // 전용 Client로 잠금 획득·마이그레이션·해제를 같은 세션에서 실행한다.
  const client = new Client(connectionOptions(params));
  const logger = new Logger('DatabaseMigrations');
  client.on('error', (error) => {
    logger.error('PostgreSQL migration connection error', error.stack);
  });
  let locked = false;

  try {
    await client.connect();
    await client.query(`SET lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
    await client.query('SELECT pg_advisory_lock($1, $2)', [LOCK_A, LOCK_B]);
    locked = true;
    await client.query('SET lock_timeout = DEFAULT');

    await migrate(drizzle(client), { migrationsFolder });
  } finally {
    try {
      if (locked) {
        await client
          .query('SELECT pg_advisory_unlock($1, $2)', [LOCK_A, LOCK_B])
          .catch(() => undefined);
      }
    } finally {
      await client.end();
    }
  }
}
