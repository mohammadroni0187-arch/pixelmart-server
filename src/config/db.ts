
import { MongoClient, type Db } from "mongodb";
import { ensureIndexes } from "./indexes.js";

const uri = process.env.MONGODB_URI;
const databaseName = process.env.DATABASE_NAME;

if (!uri || !databaseName) {
  throw new Error("MongoDB environment variables are missing");
}

/**
 * One MongoClient for the whole container with a self-healing connection
 * lifecycle (`ensureDb`).
 *
 * Why this exists: in production the serverless entrypoint is `src/app.ts`
 * (the Express builder never loads `server.ts`), so the old startup
 * `connectDB()` never ran and the driver connected lazily on the first
 * operation. When that first attempt timed out, the client was left with a
 * *closed* topology and every later operation in the same container failed
 * fast with `MongoTopologyClosedError` until the instance was recycled. An
 * explicit `connect()` replaces a closed topology, so `ensureDb()` is now
 * the single path that establishes — and repairs — the connection; the
 * `/api` guard in `app.ts` awaits it before any handler runs.
 */
export const mongoClient = new MongoClient(uri, {
  appName: "pixelmart-api",
  // Fail each attempt quickly and retry with a fresh topology instead of
  // blocking one request for the 30s driver default (the cold-start server
  // selection timeouts seen in production). Worst case ≈ 31s, inside the
  // function execution budget.
  serverSelectionTimeoutMS: 10_000,
});

const MAX_CONNECT_ATTEMPTS = 3;
const RETRY_DELAY_MS = 500;

type ConnectState = "idle" | "connecting" | "connected";

let state: ConnectState = "idle";
let pending: Promise<Db> | null = null;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Zero-cost liveness check on the driver's current topology. A `ping` would
 * cost a round trip on every request; `topology.isConnected()` is the same
 * signal the driver itself uses before reusing a topology.
 */
function topologyHealthy(): boolean {
  const topology = (
    mongoClient as unknown as {
      topology?: { isConnected?: () => boolean };
    }
  ).topology;
  return typeof topology?.isConnected === "function" && topology.isConnected();
}

async function connectWithRetries(): Promise<Db> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_CONNECT_ATTEMPTS; attempt++) {
    try {
      // Replaces a closed/failed topology with a fresh one; no-ops when the
      // existing topology is already healthy.
      await mongoClient.connect();
      console.log(`MongoDB connected successfully! (attempt ${attempt})`);

      const db = mongoClient.db(databaseName);
      // Best effort, once per container: the marketplace indexes that
      // `server.ts` used to build at startup (they never ran in production).
      // Never blocks the request — `ensureIndexes` is idempotent and caches
      // its own run.
      void ensureIndexes(db).catch((error) => {
        console.error(
          "[db] index bootstrap failed:",
          error instanceof Error ? error.message : "unknown error"
        );
      });
      return db;
    } catch (error) {
      lastError = error;
      console.error(
        `[db] connect attempt ${attempt}/${MAX_CONNECT_ATTEMPTS} failed:`,
        error instanceof Error ? error.message : "unknown error"
      );
      if (attempt < MAX_CONNECT_ATTEMPTS) {
        await sleep(RETRY_DELAY_MS * attempt);
      }
    }
  }

  throw lastError;
}

/**
 * Returns a connected `Db`, starting or repairing the shared connection.
 * Safe to call on every request: concurrent callers share one attempt, and
 * a failed attempt clears the cache so the next caller retries from scratch.
 */
export function ensureDb(): Promise<Db> {
  if (state === "connecting" && pending) return pending;
  if (state === "connected" && pending && topologyHealthy()) return pending;

  // "idle", or the topology died after a successful connect: (re)connect.
  state = "connecting";
  const attempt = connectWithRetries();
  pending = attempt;

  void attempt.then(
    () => {
      if (pending === attempt) state = "connected";
    },
    () => {
      if (pending === attempt) {
        state = "idle";
        pending = null;
      }
    }
  );

  return attempt;
}

/**
 * Sync accessor for route handlers. The `/api` guard in `app.ts` has
 * awaited `ensureDb()` before any handler runs, so the client is connected
 * by the time this is called; the driver would otherwise connect lazily.
 */
export function getDB(): Db {
  return mongoClient.db(databaseName);
}

/** Explicit connect used by `server.ts` and `scripts/promote-admin.ts`. */
export async function connectDB(): Promise<Db> {
  return ensureDb();
}

// Start connecting the moment this module is imported (production imports it
// through `app.ts` during cold start) so the first request joins an attempt
// already in flight instead of starting the clock. A failure here is
// swallowed on purpose: the state machine above clears the cache and the
// next `ensureDb()` call retries.
void ensureDb().catch(() => {});
