/**
 * A sign-in lasts 90 days and slides forward on use (#1860).
 *
 * Drives the REAL `auth` (magic-link verify, then `getSession`) against the
 * test database, so a change to the `session` option in `src/lib/auth.ts` is
 * what these fail on. Better Auth refreshes when
 * `expires_at - expiresIn + updateAge <= now`, so "last refreshed N ago" is
 * staged by writing `expires_at`, not `updated_at`.
 */
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasTestDb, testDb } from "#/test/db";
import { loadAuthForTest, signInCookie } from "#/test/oauth-flow";

const SUFFIX = randomBytes(4).toString("hex");
const EMAIL = `session-lifetime-${SUFFIX}@example.com`;
const MINUTE = 60_000;
const LIFETIME_MS = 90 * 24 * 60 * MINUTE;
const REFRESH_MS = 24 * 60 * MINUTE;

type Row = {
	created_at: number;
	expires_at: number;
};

describe.skipIf(!hasTestDb)("session lifetime (#1860)", () => {
	let loaded: Awaited<ReturnType<typeof loadAuthForTest>>;

	beforeAll(async () => {
		// Assigned, not `??=`: the handler must write to the database read below.
		process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
		loaded = await loadAuthForTest(EMAIL);
	});

	afterAll(async () => {
		await testDb.execute(
			sql`delete from verification where identifier like ${`%${EMAIL}%`} or value like ${`%"${EMAIL}"%`}`,
		);
		await testDb.execute(sql`delete from "user" where email = ${EMAIL}`);
		loaded?.restoreEnv();
	});

	async function sessionRow(): Promise<Row> {
		const res = await testDb.execute<Row>(
			sql`select (extract(epoch from s.created_at) * 1000)::float8 as created_at, (extract(epoch from s.expires_at) * 1000)::float8 as expires_at from session s join "user" u on u.id = s.user_id where u.email = ${EMAIL}`,
		);
		expect(res.rows).toHaveLength(1);
		return res.rows[0] as Row;
	}

	async function setExpiresAt(at: Date): Promise<void> {
		await testDb.execute(
			sql`update session set expires_at = ${at.toISOString()} where user_id = (select id from "user" where email = ${EMAIL})`,
		);
	}

	// Each test signs in for itself, after clearing the user's sessions, so the
	// one row sessionRow() reads is its own whatever order the tests run in.
	async function freshSignIn(): Promise<string> {
		await testDb.execute(
			sql`delete from session where user_id in (select id from "user" where email = ${EMAIL})`,
		);
		return signInCookie(loaded, EMAIL);
	}

	async function useSession(cookie: string): Promise<void> {
		const session = await loaded.auth.api.getSession({
			headers: new Headers({ cookie }),
		});
		expect(session?.user.email).toBe(EMAIL);
	}

	// protects=a new sign-in's session.expires_at is 90 days after created_at;
	// fails_when=the lifetime is the 7-day default or any other length;
	// no_claim=the cookie's Max-Age; sign-in is a real magic-link verify with
	// the inbox replaced by the dev-login capture.
	it("a new sign-in's session expires 90 days after it was created", async () => {
		await freshSignIn();
		const row = await sessionRow();
		const gap = row.expires_at - row.created_at;
		expect(Math.abs(gap - LIFETIME_MS)).toBeLessThan(MINUTE);
	});

	// protects=use of a session last refreshed over a day ago slides expires_at
	// to now + 90 days, while one refreshed under a day ago is left alone;
	// fails_when=the session never refreshes (the stale case does not move) or
	// refreshes on every request or at a far shorter interval (the fresh case
	// moves); Better Auth's own updateAge default is already 1 day, so this
	// guards the behaviour, not the presence of the option;
	// no_claim=the 24h boundary to the second; staged by writing expires_at
	// (the column Better Auth's refresh test reads), not by waiting.
	it("slides expiry forward only when last refreshed over a day ago", async () => {
		const cookie = await freshSignIn();
		const fresh = new Date(Date.now() + LIFETIME_MS - REFRESH_MS / 2);
		await setExpiresAt(fresh);
		await useSession(cookie);
		expect((await sessionRow()).expires_at).toBe(fresh.getTime());

		await setExpiresAt(new Date(Date.now() + LIFETIME_MS - 2 * REFRESH_MS));
		await useSession(cookie);
		const after = (await sessionRow()).expires_at;
		expect(Math.abs(after - (Date.now() + LIFETIME_MS))).toBeLessThan(MINUTE);
	});
});
