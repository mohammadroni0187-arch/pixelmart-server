
import { MongoClient } from "mongodb";

const uri = process.env.MONGODB_URI;
const databaseName = process.env.DATABASE_NAME;

if (!uri || !databaseName) {
  throw new Error("MongoDB environment variables are missing");
}

export const mongoClient = new MongoClient(uri);

export function getDB() {
  return mongoClient.db(databaseName);
}

export async function connectDB() {
  await mongoClient.connect();

  console.log("MongoDB connected successfully!");

  return getDB();
}
