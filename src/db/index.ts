import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
	throw new Error("DATABASE_URL is not set");
}

export const pool = new Pool({ connectionString: databaseUrl });
// An idle client whose connection drops makes the pool emit "error"; with no
// listener Node throws it and the whole server dies. Log the message only.
pool.on("error", (err) => {
	console.error("[db] idle connection error:", err.message);
});

export const db = drizzle({ client: pool, schema });
