import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
	throw new Error("DATABASE_URL is not set");
}

// A statement that runs longer is cancelled by Postgres with SQLSTATE 57014.
// 30 s is ~17x the slowest whole request seen in production (1.8 s, 2026-12-13).
export const STATEMENT_TIMEOUT_MS = 30_000;

export const pool = new Pool({
	connectionString: databaseUrl,
	statement_timeout: STATEMENT_TIMEOUT_MS,
});
// An idle client whose connection drops makes the pool emit "error"; with no
// listener Node throws it and the whole server dies. Log the message only.
pool.on("error", (err) => {
	console.error("[db] idle connection error:", err.message);
});

export const db = drizzle({ client: pool, schema });
