import { sql } from "drizzle-orm";
import { drizzle, PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { eventContextJson } from "./event-context";
import * as schema from "./schema";

export type DB = PostgresJsDatabase<typeof schema>;
export type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
export type DBorTx = DB | Tx;

const globalForDb = globalThis as unknown as { __rayzSql?: postgres.Sql; __rayzDb?: DB };

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set (see .env.example)");
  return url;
}

/**
 * Pool size and timeouts. A statement that runs too long is cancelled, and an idle connection is
 * dropped, so one stuck checkout cannot hold the only slot until the function times out.
 * postgres.js takes connect_timeout, idle_timeout and max_lifetime in seconds, and the connection
 * parameters (lock_timeout, statement_timeout) in milliseconds.
 */
export function poolOptions(url: string, vercel = !!process.env.VERCEL) {
  const pooled = /pooler|pgbouncer/.test(url);
  return {
    // Through the pooler a warm instance can use a few connections. A direct Neon socket stays at one.
    max: vercel ? (pooled ? 4 : 1) : 10,
    connect_timeout: 10,
    idle_timeout: 20,
    max_lifetime: 60 * 30,
    prepare: !pooled,
    onnotice: () => {},
    connection: { lock_timeout: 5_000, statement_timeout: 15_000 },
  };
}

function create(): DB {
  const client = postgres(databaseUrl(), poolOptions(databaseUrl()));
  globalForDb.__rayzSql = client;
  return drizzle(client, { schema });
}

/** A transaction started inside an event context tells the event triggers who is acting (see ./event-context). */
const transaction: DB["transaction"] = (fn, config) =>
  globalForDb.__rayzDb!.transaction(async (tx) => {
    const ctx = eventContextJson();
    if (ctx) await tx.execute(sql`select set_config('rayz.event_ctx', ${ctx}, true)`);
    return fn(tx);
  }, config);

export const db: DB = new Proxy({} as DB, {
  get(_t, prop) {
    if (!globalForDb.__rayzDb) globalForDb.__rayzDb = create();
    const real = globalForDb.__rayzDb;
    if (prop === "transaction") return transaction;
    const value = Reflect.get(real, prop);
    return typeof value === "function" ? value.bind(real) : value;
  },
});

export async function closeDb() {
  await globalForDb.__rayzSql?.end({ timeout: 5 });
  globalForDb.__rayzSql = undefined;
  globalForDb.__rayzDb = undefined;
}

export { schema };
