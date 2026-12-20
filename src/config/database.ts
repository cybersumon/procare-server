import { MongoClient, type Db, type MongoClientOptions } from "mongodb";

import { getDatabaseConfig } from "./env.js";

interface MongoConnection {
  client: MongoClient;
  db: Db;
}

const clientOptions: MongoClientOptions = {
  connectTimeoutMS: 5_000,
  serverSelectionTimeoutMS: 5_000,
  maxPoolSize: 10,
};

let connectionPromise: Promise<MongoConnection> | undefined;

export function createMongoClient(uri: string): MongoClient {
  return new MongoClient(uri, clientOptions);
}

async function connectDatabase(): Promise<MongoConnection> {
  const { uri, databaseName } = getDatabaseConfig();
  let client: MongoClient | undefined;

  try {
    client = createMongoClient(uri);
    await client.connect();
    return { client, db: client.db(databaseName) };
  } catch {
    if (client) {
      try {
        await client.close();
      } catch {
        throw new Error("MongoDB connection failed and client cleanup did not complete.");
      }
    }
    throw new Error("MongoDB connection failed. Check configuration and Atlas access.");
  }
}

export function getMongoConnection(): Promise<MongoConnection> {
  // একই সময়ে আসা অনুরোধ একটি promise ভাগ করে; ব্যর্থ হলে পরের চেষ্টার পথ খোলা থাকে।
  connectionPromise ??= connectDatabase().catch((error: unknown) => {
    connectionPromise = undefined;
    throw error;
  });
  return connectionPromise;
}

export async function getMongoClient(): Promise<MongoClient> {
  return (await getMongoConnection()).client;
}

export async function getDatabase(): Promise<Db> {
  return (await getMongoConnection()).db;
}
