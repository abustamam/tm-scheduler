import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const URL_WITH_SECRET = "postgres://stubuser:s3cretpw@127.0.0.1:1/stubdb";

async function loadDb() {
	vi.resetModules();
	vi.stubEnv("DATABASE_URL", URL_WITH_SECRET);
	return import("./index.ts");
}

describe("src/db/index.ts pool", () => {
	beforeEach(() => {
		vi.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it("imports without opening a connection or throwing", async () => {
		// protects=importing the module is lazy and side-effect free; fails_when=the module connects or throws at import; no_claim=queries work against a real database
		const { pool } = await loadDb();
		expect(pool.totalCount).toBe(0);
		await pool.end();
	});

	it("an idle-connection error is logged, not thrown", async () => {
		// protects=a dropped idle connection cannot crash the process; fails_when=the pool has no error listener (emit throws boom); no_claim=a real dropped connection emits this event (emitted by hand)
		const { pool } = await loadDb();
		expect(() => pool.emit("error", new Error("boom"))).not.toThrow();
		expect(console.error).toHaveBeenCalledTimes(1);
		expect(String(vi.mocked(console.error).mock.calls[0]?.[1])).toContain(
			"boom",
		);
		await pool.end();
	});

	it("does not log the connection string or its password", async () => {
		// protects=secrets stay out of logs; fails_when=the logger prints the error object, pool options or URL; no_claim=other log sites in the app
		const { pool } = await loadDb();
		const err = Object.assign(new Error("boom"), {
			connectionString: URL_WITH_SECRET,
		});
		pool.emit("error", err);
		const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
		expect(logged).not.toContain("s3cretpw");
		expect(logged).not.toContain(URL_WITH_SECRET);
		await pool.end();
	});

	it("db.$client is the exported pool", async () => {
		// protects=drizzle uses the pool the listener is on; fails_when=db is built on another client; no_claim=pool options or load behaviour
		const { db, pool } = await loadDb();
		expect(db.$client).toBe(pool);
		await pool.end();
	});

	it("caps statements at 30 seconds", async () => {
		// protects=the pool sends a 30 s statement_timeout on every connection; fails_when=the option is removed or the constant changes; no_claim=Postgres enforces it (see the integration test)
		const { pool, STATEMENT_TIMEOUT_MS } = await loadDb();
		expect(STATEMENT_TIMEOUT_MS).toBe(30000);
		expect(pool.options.statement_timeout).toBe(30000);
		await pool.end();
	});
});
