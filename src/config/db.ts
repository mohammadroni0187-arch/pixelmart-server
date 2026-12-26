import { MongoClient, type Db } from "mongodb";
import { ensureIndexes } from "./indexes.js";

const uri = process.env.MONGODB_URI;
const databaseName = process.env.DATABASE_NAME;

if (!uri || !databaseName) {
  throw new Error("MongoDB environment variables are missing");
}

export const mongoClient = new MongoClient(uri, {
  appName: "pixelmart-api",
  serverSelectionTimeoutMS: 6_000,
  connectTimeoutMS: 6_000,
  maxIdleTimeMS: 30_000,
  maxPoolSize: 10,
});

const MAX_CONNECT_ATTEMPTS = 2;
const RETRY_DELAY_MS = 500;
const VERIFY_AFTER_MS = 5_000;

let pending: Promise<Db> | null = null;
let verifying: Promise<Db> | null = null;
let lastVerifiedAt = 0;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function topologyHealthy(): boolean {
  const topology = (
    mongoClient as unknown as {
      topology?: { isConnected?: () => boolean };
    }
  ).topology;

  return (
    typeof topology?.isConnected === "function" &&
    topology.isConnected()
  );
}

async function connectWithRetries(): Promise<Db> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_CONNECT_ATTEMPTS; attempt++) {
    try {
      await mongoClient.connect();

      const db = mongoClient.db(databaseName);

      console.log(
        `MongoDB connected successfully! (attempt ${attempt})`
      );

      lastVerifiedAt = Date.now();

      void ensureIndexes(db).catch((error) => {
        console.error(
          "[db] index bootstrap failed:",
          error instanceof Error ? error.message : "unknown error"
        );
      });

      return db;
    } catch (error) {
      lastError = error;

      // A failed connect leaves the driver holding a CLOSED topology; any
      // operation that touches the client before the next successful connect
      // throws MongoTopologyClosedError. close() drops it so the next
      // connect() starts clean.
      await mongoClient.close().catch(() => {});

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

async function verifyConnection(): Promise<Db> {
  const db = mongoClient.db(databaseName);

  try {
    await db.command({ ping: 1 }, { timeoutMS: 3_000 });
    lastVerifiedAt = Date.now();
    return db;
  } catch (error) {
    // Typical on serverless: the container resumed with sockets Atlas already
    // closed. Rebuild the connection inside this same request instead of
    // failing it.
    console.warn(
      "[db] stale connection, reconnecting:",
      error instanceof Error ? error.name : "unknown error"
    );
    await mongoClient.close().catch(() => {});
    return connectWithRetries();
  }
}

export function ensureDb(): Promise<Db> {
  if (pending) {
    return pending;
  }

  if (verifying) {
    return verifying;
  }

  if (topologyHealthy()) {
    if (Date.now() - lastVerifiedAt < VERIFY_AFTER_MS) {
      return Promise.resolve(mongoClient.db(databaseName));
    }

    const verification = verifyConnection();
    verifying = verification;

    void verification.then(
      () => {
        if (verifying === verification) {
          verifying = null;
        }
      },
      () => {
        if (verifying === verification) {
          verifying = null;
        }
      }
    );

    return verification;
  }

  const connection = connectWithRetries();
  pending = connection;

  void connection.then(
    () => {
      if (pending === connection) {
        pending = null;
      }
    },
    () => {
      if (pending === connection) {
        pending = null;
      }
    }
  );

  return connection;
}

export function getDB(): Db {
  return mongoClient.db(databaseName);
}

export async function connectDB(): Promise<Db> {
  return ensureDb();
}

// Begin connection during module initialization.
// A failed attempt is handled by the next ensureDb() call.
void ensureDb().catch((error) => {
  console.error(
    "[db] initial connection failed:",
    error instanceof Error ? error.message : "unknown error"
  );
});