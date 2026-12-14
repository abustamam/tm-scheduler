/**
 * Vitest globalSetup (#1762): seed Better Auth's `oauth_resource` row ONCE,
 * before any worker starts.
 *
 * Importing `#/lib/auth` starts Better Auth's init, and `mcp()`'s init seeds an
 * `oauth_resource` row with a find-then-insert. Workers run in parallel, so on
 * an empty database two of them can both miss the find and both insert; the
 * loser gets `23505 oauth_resource_identifier_unique`, the memoized init
 * promise stays rejected, and every auth call in that worker fails (`/api/mcp`
 * answers 500 instead of 401). Running the init here, once, means every worker
 * finds the row and none inserts.
 *
 * Runs in the main process BEFORE `setupFiles`, so it resolves the same env the
 * per-file setup does by importing it. With no test database it does nothing.
 */
import "./setup-env";

export default async function setup(): Promise<void> {
	const testUrl = process.env.TEST_DATABASE_URL;
	if (!testUrl) return;

	// `#/db` reads DATABASE_URL; the workers mock it to the test client instead.
	// Point it at the test database for this init only, then put it back so the
	// workers (which inherit this process's env) see what they would have.
	const hadUrl = Object.hasOwn(process.env, "DATABASE_URL");
	const previous = process.env.DATABASE_URL;
	process.env.DATABASE_URL = testUrl;
	try {
		const { auth } = await import("#/lib/auth");
		const { pool } = await import("#/db");
		try {
			await auth.$context;
		} catch (initError) {
			// Close the pool on the failure path too, but let the init error win:
			// a pool.end() failure must not mask it.
			await pool.end().catch(() => {});
			throw initError;
		}
		await pool.end();
	} finally {
		if (hadUrl) process.env.DATABASE_URL = previous;
		else delete process.env.DATABASE_URL;
	}
}
