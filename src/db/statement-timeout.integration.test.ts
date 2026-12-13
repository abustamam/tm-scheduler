import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hasTestDb } from "#/test/db";

describe.skipIf(!hasTestDb)("app pool statement_timeout", () => {
	let pool: typeof import("./index.ts").pool;

	beforeAll(async () => {
		vi.resetModules();
		vi.stubEnv("DATABASE_URL", process.env.TEST_DATABASE_URL);
		({ pool } = await import("./index.ts"));
	});
	afterAll(async () => {
		await pool?.end();
		vi.unstubAllEnvs();
	});

	it("a connection from the exported pool reports 30s", async () => {
		// protects=the real exported pool applies the timeout to its connections; fails_when=the pool option is removed; no_claim=a real 30 s statement is cancelled
		const { rows } = await pool.query("show statement_timeout");
		expect(rows[0].statement_timeout).toBe("30s");
	});

	it("a cancelled statement rejects with 57014 and the connection stays usable", async () => {
		// protects=what a cancelled statement looks like to the app and that the connection survives; fails_when=the error code differs or the connection is poisoned; no_claim=the pool's 30 s value fires (the timeout is lowered by hand)
		const client = await pool.connect();
		try {
			await client.query("begin");
			await client.query("set local statement_timeout = '50ms'");
			await expect(client.query("select pg_sleep(1)")).rejects.toMatchObject({
				code: "57014",
			});
			await client.query("rollback");
			const { rows } = await client.query("select 1 as one");
			expect(rows[0].one).toBe(1);
		} finally {
			client.release();
		}
	});
});
