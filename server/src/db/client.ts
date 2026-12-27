import { neon } from "@neondatabase/serverless";
import { drizzle, type NeonHttpDatabase } from "drizzle-orm/neon-http";
import { drizzle as pgDrizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

/**
 * Supports both Neon (serverless HTTP driver) and a regular PostgreSQL
 * connection so OrbitMind runs identically on Neon and on any self-hosted
 * Postgres. The driver is chosen by the connection URL: `*.neon.tech` and
 * https URLs use the Neon HTTP driver; everything else uses node-postgres.
 */

type ClientFn = (sql: string, params?: unknown[]) => Promise<unknown>;

export type Db = NeonHttpDatabase<typeof schema> & { $client: ClientFn };

export function isNeonUrl(url: string): boolean {
  return /^https:\/\//.test(url) || /\.neon\.tech\b/.test(url);
}

let dbSingleton: Db | null = null;
let pgPool: pg.Pool | null = null;
let driver: "neon" | "pg" | null = null;

function makeNeon(connStr: string): Db {
  const sql = neon(connStr) as unknown as {
    (q: string, p?: unknown[]): Promise<unknown>;
    query?: (q: string, p?: unknown[]) => Promise<unknown>;
  };
  // Newer @neondatabase/serverless versions only accept tagged templates on
  // the function itself; plain SQL strings must go through `.query()`.
  const client: ClientFn = (q, params = []) =>
    typeof sql.query === "function" ? sql.query(q, params) : sql(q, params);
  const db = drizzle(sql as never, { schema }) as NeonHttpDatabase<typeof schema>;
  driver = "neon";
  return Object.assign(db, { $client: client });
}

function makePg(connStr: string): Db {
  const pool = new pg.Pool({ connectionString: connStr, max: Number(process.env.PG_POOL_MAX ?? 10) });
  pgPool = pool;
  const client: ClientFn = async (q, params = []) => (await pool.query(q, params as unknown[])).rows;
  const db = pgDrizzle(pool, { schema }) as unknown as NeonHttpDatabase<typeof schema>;
  driver = "pg";
  return Object.assign(db, { $client: client }) as unknown as Db;
}

export function getDb(url?: string): Db {
  if (dbSingleton) return dbSingleton;
  const connStr = url ?? process.env.DATABASE_URL;
  if (!connStr) throw new Error("DATABASE_URL is not set");
  dbSingleton = isNeonUrl(connStr) ? makeNeon(connStr) : makePg(connStr);
  return dbSingleton;
}

export function supportsTransactions(): boolean {
  getDb();
  return driver === "pg";
}

/** Run `fn` in a transaction where the driver supports it (node-postgres);
 *  the Neon HTTP driver has no interactive transactions, so `fn` runs on the
 *  plain connection there. */
export async function withTransaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
  const db = getDb();
  if (driver !== "pg") return fn(db);
  return (db as unknown as { transaction: (f: (tx: Db) => Promise<T>) => Promise<T> }).transaction(fn);
}

export async function closeDb(): Promise<void> {
  if (pgPool) {
    await pgPool.end();
    pgPool = null;
  }
  dbSingleton = null;
  driver = null;
}

/** Run a raw SQL string with positional params. Works across both drivers. */
export async function runRaw(sql: string, params: unknown[] = [], url?: string): Promise<unknown> {
  return getDb(url).$client(sql, params);
}

export { schema };
