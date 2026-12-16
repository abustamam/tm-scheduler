/**
 * The one-tap sign-in (#1862) against a real database. `sendSignInEmail` is
 * mocked at its module edge: what is asserted is WHO it is asked to mail, how
 * often, and what the response carries. The mail pipeline itself (token, code,
 * link) is `sign-in-request.integration.test.ts`'s.
 *
 * Run with:
 *   bunx vitest run src/server/picked-member-sign-in.integration.test.ts
 * (a bootstrapped worktree has its own test database).
 */
import { randomUUID } from "node:crypto";
import { eq, like, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clubs, members, people, user, verification } from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	openBlockingTx,
	type SeededClub,
	seedClub,
	seedPerson,
	testDb,
	waitForLockWait,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));
vi.mock("./sign-in-request-logic", () => ({
	sendSignInEmail: vi.fn(async () => ({ ok: true })),
}));

const { sendSignInEmail } = await import("./sign-in-request-logic");
const {
	PICKED_SIGN_IN_LOCK_NAMESPACE,
	pickedMemberSignInTarget,
	pickedSignInIdentifier,
	requestPickedMemberSignIn,
} = await import("./picked-member-sign-in-logic");

const send = vi.mocked(sendSignInEmail);
const headers = () => new Headers({ "x-real-ip": "198.51.100.7" });
const T0 = new Date("2026-12-15T12:00:00Z");
const minutes = (n: number) => new Date(T0.getTime() + n * 60_000);

let seeded: SeededClub | null = null;
const extraPeople: string[] = [];

beforeEach(() => {
	send.mockClear();
	send.mockResolvedValue({ ok: true });
});

afterEach(async () => {
	if (seeded) {
		await testDb
			.delete(verification)
			.where(like(verification.identifier, "picked-member-sign-in:%"));
		await cleanup(seeded.clubId, [seeded.adminUserId, seeded.memberUserId]);
		seeded = null;
	}
	for (const id of extraPeople.splice(0)) {
		await testDb.delete(people).where(eq(people.id, id));
	}
});

async function seed(): Promise<SeededClub> {
	seeded = await seedClub();
	return seeded;
}

const ask = (s: SeededClub, memberId: string, now = T0, returnTo = "/me") =>
	requestPickedMemberSignIn(
		{ clubId: s.clubId, memberId, returnTo },
		headers(),
		now,
	);

describe.skipIf(!hasTestDb)("requestPickedMemberSignIn (#1862)", () => {
	it("AC1: mails an active member's roster address once and returns only the masked form", async () => {
		// protects=exactly one mail, to the club's address, and no full address in the response
		// fails_when=the mail goes elsewhere or twice, or the response carries the full address
		// no_claim=the mail pipeline is mocked at sendSignInEmail; the address is the member's own seeded one
		const s = await seed();
		const [person] = await testDb
			.select({ email: people.email, id: people.id })
			.from(members)
			.innerJoin(people, eq(people.id, members.personId))
			.where(eq(members.id, s.memberId));
		// Roster address only: unlink the account so `people.email` is the source.
		await testDb
			.update(people)
			.set({ userId: null, email: "alex@example.com" })
			.where(eq(people.id, person?.id as string));

		const result = await ask(s, s.memberId);

		expect(result).toEqual({ kind: "sent", masked: "a•••@example.com" });
		expect(send).toHaveBeenCalledTimes(1);
		const [input] = send.mock.calls[0] ?? [];
		expect(input).toMatchObject({
			email: "alex@example.com",
			surface: "one-tap",
		});
		expect(JSON.stringify(result)).not.toContain("alex@");
		const target = await pickedMemberSignInTarget({
			clubId: s.clubId,
			memberId: s.memberId,
		});
		expect(target).toEqual({ kind: "ready", masked: "a•••@example.com" });
		expect(JSON.stringify(target)).not.toContain("alex@");
	});

	it("AC1: sends returnTo through safeRedirect, so an off-origin target never reaches the link", async () => {
		// protects=the emailed link lands on this origin only
		// fails_when=returnTo is passed through unchecked
		// no_claim=Better Auth's own callbackURL allowlist is a second line this does not exercise
		const s = await seed();
		await ask(s, s.memberId, T0, "https://evil.example/x");
		const [input] = send.mock.calls[0] ?? [];
		expect(input?.callbackURL).toBe("/officers");
		await ask(s, s.memberId, minutes(5), "/club/x/meeting/y/me?a=b%20c");
		const [second] = send.mock.calls[1] ?? [];
		// `%` is escaped for Better Auth's double decode.
		expect(second?.callbackURL).toBe("/club/x/meeting/y/me?a=b%2520c");
	});

	it("AC2: a guest, an ended membership, an archived club and a random uuid each answer the same ineligible bytes and send nothing", async () => {
		// protects=an outsider cannot tell a guest, a lapsed member, an archived club and an unknown id apart, and cannot get mail sent
		// fails_when=any case sends, differs in its bytes, or an ineligible case is treated as eligible
		// no_claim=timing is not compared; this is the response body only
		const s = await seed();
		// A live control first: with the status check or archive check removed,
		// the rows below would send, and this proves the fixture is mailable.
		await expect(ask(s, s.memberId, T0)).resolves.toMatchObject({
			kind: "sent",
		});
		send.mockClear();

		const guestPersonId = await seedPerson({ email: "guest@example.com" });
		extraPeople.push(guestPersonId);

		const answers: string[] = [];
		answers.push(JSON.stringify(await ask(s, guestPersonId, minutes(10))));
		answers.push(JSON.stringify(await ask(s, randomUUID(), minutes(10))));
		answers.push(JSON.stringify(await ask(s, "not-a-uuid", minutes(10))));

		await testDb
			.update(members)
			.set({ status: "former", endedAt: "2026-12-01" })
			.where(eq(members.id, s.memberId));
		answers.push(JSON.stringify(await ask(s, s.memberId, minutes(10))));
		await testDb
			.update(members)
			.set({ status: "inactive", endedAt: null })
			.where(eq(members.id, s.memberId));
		answers.push(JSON.stringify(await ask(s, s.memberId, minutes(10))));

		await testDb
			.update(members)
			.set({ status: "active" })
			.where(eq(members.id, s.memberId));
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, s.clubId));
		answers.push(JSON.stringify(await ask(s, s.memberId, minutes(10))));
		// The wrong club for a real member is also ineligible.
		await testDb
			.update(clubs)
			.set({ archivedAt: null })
			.where(eq(clubs.id, s.clubId));
		answers.push(
			JSON.stringify(
				await requestPickedMemberSignIn(
					{ clubId: randomUUID(), memberId: s.memberId, returnTo: "/" },
					headers(),
					minutes(10),
				),
			),
		);

		expect(new Set(answers)).toEqual(new Set([`{"kind":"ineligible"}`]));
		expect(answers).toHaveLength(7);
		expect(send).not.toHaveBeenCalled();
		// And the read-only target agrees.
		const target = await pickedMemberSignInTarget({
			clubId: s.clubId,
			memberId: guestPersonId,
		});
		expect(JSON.stringify(target)).toBe(`{"kind":"ineligible"}`);
	});

	it("AC3: a second send inside two minutes, and a sixth inside 24 hours, send nothing and say how long to wait", async () => {
		// protects=at most 1 mail per 2 minutes and 5 per 24 hours per member
		// fails_when=a capped call sends, or reports no wait, or the cap counts the wrong rows
		// no_claim=uses injected clock values; the real clock is not waited on
		const s = await seed();
		await expect(ask(s, s.memberId, T0)).resolves.toMatchObject({
			kind: "sent",
		});

		const soon = await ask(s, s.memberId, new Date(T0.getTime() + 30_000));
		expect(soon).toEqual({
			kind: "cooldown",
			retryAfterSeconds: 90,
			reason: "recent",
		});
		expect(send).toHaveBeenCalledTimes(1);

		// Four more, each past the gap: five in all.
		for (const m of [3, 6, 9, 12]) {
			await expect(ask(s, s.memberId, minutes(m))).resolves.toMatchObject({
				kind: "sent",
			});
		}
		expect(send).toHaveBeenCalledTimes(5);

		const sixth = await ask(s, s.memberId, minutes(15));
		expect(sixth.kind).toBe("cooldown");
		if (sixth.kind === "cooldown") {
			expect(sixth.reason).toBe("daily_cap");
			// The first slot frees 24h after T0: 23h45m from here.
			expect(sixth.retryAfterSeconds).toBe(23 * 3600 + 45 * 60);
		}
		expect(send).toHaveBeenCalledTimes(5);

		// And once that slot has aged out, one more goes.
		await expect(
			ask(s, s.memberId, new Date(T0.getTime() + 24 * 3600_000 + 1000)),
		).resolves.toMatchObject({ kind: "sent" });
		expect(send).toHaveBeenCalledTimes(6);
	});

	it("AC3: in the window's last two minutes the cap says daily_cap, and a send under two minutes ago says recent even when the window is full", async () => {
		// protects=the reason is the server's, not inferred from the wait: a short wait that is the daily cap is not 'one just went out'
		// fails_when=the reason is derived from the wait length, or a full window hides a fresh send
		// no_claim=uses injected clock values; the real clock is not waited on
		const s = await seed();
		for (const m of [0, 3, 6, 9, 12]) {
			await expect(ask(s, s.memberId, minutes(m))).resolves.toMatchObject({
				kind: "sent",
			});
		}
		// 23h59m after the first send: the first slot frees in one minute.
		const late = await ask(s, s.memberId, minutes(23 * 60 + 59));
		expect(late).toMatchObject({ kind: "cooldown", reason: "daily_cap" });
		if (late.kind === "cooldown") {
			expect(late.retryAfterSeconds).toBeGreaterThan(0);
			expect(late.retryAfterSeconds).toBeLessThanOrEqual(120);
		}
		// Within two minutes of the newest send (minute 12), window full: recent.
		const fresh = await ask(s, s.memberId, minutes(13));
		expect(fresh).toMatchObject({ kind: "cooldown", reason: "recent" });
		expect(send).toHaveBeenCalledTimes(5);
	});

	it("AC3: the same member id in another letter case shares the one cap", async () => {
		// protects=one cap per member, however the caller spells the uuid (Postgres matches it case-insensitively)
		// fails_when=the cap is keyed on the raw string, so each re-cased id mails again
		// no_claim=none beyond protects
		const s = await seed();
		// Pinned, so there is always a letter to re-case.
		const memberId = `abcdef${s.memberId.slice(6)}`;
		await testDb
			.update(members)
			.set({ id: memberId })
			.where(eq(members.id, s.memberId));
		await expect(ask(s, memberId, T0)).resolves.toMatchObject({ kind: "sent" });

		await expect(
			ask(s, memberId.toUpperCase(), new Date(T0.getTime() + 30_000)),
		).resolves.toEqual({
			kind: "cooldown",
			retryAfterSeconds: 90,
			reason: "recent",
		});
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("AC3: two simultaneous requests for one member send exactly once", async () => {
		// protects=the cap holds under a race: both cannot read zero rows and both send
		// fails_when=the slot is taken without the per-member lock
		// no_claim=does not show a race across two server processes; the lock is Postgres's advisory lock, so it would
		const s = await seed();
		const results = await Promise.all([
			ask(s, s.memberId, T0),
			ask(s, s.memberId, T0),
		]);
		expect(results.map((r) => r.kind).sort()).toEqual(["cooldown", "sent"]);
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("AC3: a request that arrives while another holds the member's lock waits for it, then sees its slot", async () => {
		// protects=the cap read happens under the per-member lock: a concurrent slot is counted, not missed
		// fails_when=the advisory lock is dropped, so the request reads before the other commits and sends a second mail
		// no_claim=one lock holder stands in for a concurrent request; two real server processes are not run
		const s = await seed();
		const secret = process.env.BETTER_AUTH_SECRET as string;
		const blocker = await openBlockingTx(async (tx) => {
			await tx.execute(
				sql`select pg_advisory_xact_lock(${PICKED_SIGN_IN_LOCK_NAMESPACE}::int4, hashtext(${s.memberId}))`,
			);
			await tx.insert(verification).values({
				id: randomUUID(),
				identifier: pickedSignInIdentifier(s.memberId, secret),
				value: "rate-limit",
				expiresAt: new Date(T0.getTime() + 24 * 3600_000),
			});
		});
		const pending = ask(s, s.memberId, T0);
		await waitForLockWait("pg_advisory_xact_lock", blocker.pid);
		await blocker.commit();

		await expect(pending).resolves.toMatchObject({ kind: "cooldown" });
		expect(send).not.toHaveBeenCalled();
	});

	it("AC3: a failed send gives its slot back and leaves the cap usable", async () => {
		// protects=a provider failure neither locks the member out nor lets the cap drift
		// fails_when=a failed send keeps its slot, or the release removes someone else's row
		// no_claim=does not cover a failure in the release itself, which only costs the member the wait
		const s = await seed();
		send.mockResolvedValueOnce({ ok: false, message: "provider down" });
		await expect(ask(s, s.memberId, T0)).resolves.toEqual({ kind: "failed" });
		await expect(
			ask(s, s.memberId, new Date(T0.getTime() + 1000)),
		).resolves.toMatchObject({
			kind: "sent",
		});
		send.mockRejectedValueOnce(new Error("boom"));
		await expect(ask(s, s.memberId, minutes(5))).resolves.toEqual({
			kind: "failed",
		});
		await expect(ask(s, s.memberId, minutes(6))).resolves.toMatchObject({
			kind: "sent",
		});
		const rows = await testDb
			.select({ id: verification.id })
			.from(verification)
			.where(
				eq(
					verification.identifier,
					pickedSignInIdentifier(
						s.memberId,
						process.env.BETTER_AUTH_SECRET as string,
					),
				),
			);
		expect(rows).toHaveLength(2);
	});

	it("AC3: a request that arrives while the first mail is still being sent gets pending, sends nothing, and a retry after the first fails sends", async () => {
		// protects=a request inside the gap is never told a link is on its way while the mail that would carry it can still fail
		// fails_when=the in-flight slot reads recent, or B sends a second mail, or a failed send keeps its slot
		// no_claim=one controllable sender stands in for a slow provider; two server processes are not run
		const s = await seed();
		let finish: (r: { ok: false; message: string }) => void = () => {};
		send.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve as typeof finish;
				}),
		);
		const a = ask(s, s.memberId, T0);
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));

		const b = await ask(s, s.memberId, new Date(T0.getTime() + 30_000));
		expect(b).toEqual({
			kind: "cooldown",
			retryAfterSeconds: 90,
			reason: "pending",
		});
		expect(send).toHaveBeenCalledTimes(1);

		finish({ ok: false, message: "provider down" });
		await expect(a).resolves.toEqual({ kind: "failed" });

		await expect(
			ask(s, s.memberId, new Date(T0.getTime() + 31_000)),
		).resolves.toMatchObject({ kind: "sent" });
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("AC3: once the first mail has gone out, a request 30 seconds later gets recent", async () => {
		// protects=pending turns into recent after a successful send, so 'check your email' is true
		// fails_when=the row is never marked sent, so a good send keeps reading pending
		// no_claim=none beyond protects
		const s = await seed();
		await expect(ask(s, s.memberId, T0)).resolves.toMatchObject({
			kind: "sent",
		});
		await expect(
			ask(s, s.memberId, new Date(T0.getTime() + 30_000)),
		).resolves.toEqual({
			kind: "cooldown",
			retryAfterSeconds: 90,
			reason: "recent",
		});
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("AC3: if marking the slot sent fails, the send still reports sent", async () => {
		// protects=a bookkeeping failure after the mail went out is not reported as a failed send
		// fails_when=the update throws out of requestPickedMemberSignIn, or releases the slot so a second mail could go
		// no_claim=the row then stays pending, so a retry inside the gap reads pending rather than recent
		const s = await seed();
		const spy = vi.spyOn(testDb, "update").mockImplementationOnce(() => {
			throw new Error("db down");
		});
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(ask(s, s.memberId, T0)).resolves.toMatchObject({
				kind: "sent",
			});
			expect(errors).toHaveBeenCalledWith(
				"picked-member sign-in slot update failed",
				"Error",
			);
			await expect(
				ask(s, s.memberId, new Date(T0.getTime() + 30_000)),
			).resolves.toMatchObject({ kind: "cooldown", reason: "pending" });
			expect(send).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
			errors.mockRestore();
		}
	});

	it("AC4: a member whose linked account email differs is mailed at the account address", async () => {
		// protects=the address that actually signs in is the one emailed
		// fails_when=people.email wins over user.email
		// no_claim=ADR-0030's change flow is not run; the two columns are set directly
		const s = await seed();
		await testDb
			.update(people)
			.set({ email: "roster@example.com" })
			.where(eq(people.userId, s.memberUserId));
		await testDb
			.update(user)
			.set({ email: "account@example.com" })
			.where(eq(user.id, s.memberUserId));

		const result = await ask(s, s.memberId);

		expect(result).toEqual({ kind: "sent", masked: "a•••@example.com" });
		expect(send.mock.calls[0]?.[0]).toMatchObject({
			email: "account@example.com",
		});
	});

	it("AC5: a member with no address gets no_email and nothing is sent", async () => {
		// protects=no mail is attempted, and the page is told to ask for an address
		// fails_when=an empty address is mailed, or the cap is spent on it
		// no_claim=the typed-address form is a component test
		const s = await seed();
		await testDb
			.update(people)
			.set({ email: null, userId: null })
			.where(eq(people.userId, s.memberUserId));

		await expect(ask(s, s.memberId)).resolves.toEqual({ kind: "no_email" });
		await expect(
			pickedMemberSignInTarget({ clubId: s.clubId, memberId: s.memberId }),
		).resolves.toEqual({ kind: "no_email" });
		expect(send).not.toHaveBeenCalled();
		const rows = await testDb
			.select()
			.from(verification)
			.where(like(verification.identifier, "picked-member-sign-in:%"));
		expect(rows).toHaveLength(0);
	});
});
