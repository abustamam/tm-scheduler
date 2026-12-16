/**
 * The pure halves of the one-tap sign-in (#1862): masking, the cap's window
 * arithmetic, and the eligibility branch table. No database: the DB-backed
 * behaviour is `picked-member-sign-in.integration.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

// The module imports `#/db` for its queries; nothing here reaches them.
vi.mock("#/db", () => ({ db: {} }));

const {
	PICKED_SIGN_IN_MAX_PER_WINDOW,
	PICKED_SIGN_IN_MIN_GAP_SECONDS,
	PICKED_SIGN_IN_WINDOW_SECONDS,
	classifyPickedMember,
	maskEmail,
	pickedSignInIdentifier,
	pickedSignInWait,
	pickedSignInWaitMs,
} = await import("./picked-member-sign-in-logic");

describe("maskEmail", () => {
	it("keeps the first character and the whole domain, and nothing else of the local part", () => {
		// protects=the only form of an address a response may carry
		// fails_when=the mask leaks a second local-part character, or drops the domain
		// no_claim=says nothing about who is sent the mask; that is the integration suite
		expect(maskEmail("alex@example.com")).toBe("a•••@example.com");
		expect(maskEmail("a@example.com")).toBe("•@example.com");
		expect(maskEmail("Alexandra.Long+tag@mail.example.co.uk")).toBe(
			"A•••@mail.example.co.uk",
		);
		// A string with no usable local part never echoes itself back.
		expect(maskEmail("@example.com")).toBe("•••");
		expect(maskEmail("not-an-address")).toBe("•••");
	});
});

describe("pickedSignInWaitMs (the cap's window arithmetic)", () => {
	const now = new Date("2026-12-15T12:00:00Z");
	const windowMs = PICKED_SIGN_IN_WINDOW_SECONDS * 1000;
	/** The expiry of a slot taken `agoMs` before `now`. */
	const slotTaken = (agoMs: number) =>
		new Date(now.getTime() - agoMs + windowMs);

	it("allows a first send, and one just past the two-minute gap", () => {
		// protects=a member can ask again after the gap, and the very first time
		// fails_when=the gap is off by one window edge, or an empty history waits
		// no_claim=does not touch the database or the advisory lock
		expect(pickedSignInWaitMs([], now)).toBe(0);
		expect(
			pickedSignInWaitMs(
				[slotTaken(PICKED_SIGN_IN_MIN_GAP_SECONDS * 1000)],
				now,
			),
		).toBe(0);
	});

	it("makes a second send inside two minutes wait out the rest of the gap", () => {
		// protects=at most one send per two minutes
		// fails_when=a send 30 seconds ago does not block, or blocks for the wrong time
		// no_claim=says nothing about the 24-hour cap
		expect(pickedSignInWaitMs([slotTaken(30_000)], now)).toBe(90_000);
	});

	it("blocks a sixth send in 24 hours until the oldest slot frees, however old the newest is", () => {
		// protects=at most five sends per 24 hours
		// fails_when=the count is compared with > instead of >=, or the wait ignores the oldest slot
		// no_claim=says nothing about rows other members hold
		const spaced = Array.from(
			{ length: PICKED_SIGN_IN_MAX_PER_WINDOW },
			(_, i) => slotTaken((i + 1) * 60 * 60 * 1000),
		);
		// Oldest was taken 5h ago, so it frees in 19h.
		expect(pickedSignInWaitMs(spaced, now)).toBe(19 * 60 * 60 * 1000);
		// Four is still under the cap.
		expect(pickedSignInWaitMs(spaced.slice(1), now)).toBe(0);
	});
});

describe("pickedSignInWait (why a send is refused)", () => {
	const now = new Date("2026-12-15T12:00:00Z");
	const windowMs = PICKED_SIGN_IN_WINDOW_SECONDS * 1000;
	const minute = 60_000;
	/** The expiry of a slot taken `agoMs` before `now`. */
	const slotTaken = (agoMs: number) =>
		new Date(now.getTime() - agoMs + windowMs);
	/** Five sends at minutes 0, 3, 6, 9, 12 of a window that began `startAgoMs` ago. */
	const fiveEarly = (startAgoMs: number) =>
		[0, 3, 6, 9, 12].map((m) => slotTaken(startAgoMs - m * minute));

	it("says daily_cap, with a wait of two minutes or less, in the window's last two minutes", () => {
		// protects=a short wait that IS the daily cap is not mistaken for the two-minute gap
		// fails_when=the reason is inferred from the length of the wait, or reads recent here
		// no_claim=says nothing about the client's copy
		const r = pickedSignInWait(fiveEarly(23 * 60 * minute + 59 * minute), now);
		expect(r.reason).toBe("daily_cap");
		expect(r.waitMs).toBeGreaterThan(0);
		expect(r.waitMs).toBeLessThanOrEqual(120_000);
	});

	it("says recent when the newest send is under two minutes ago, also when the window is full", () => {
		// protects=a link that really just went out reads as 'check your email', even at the cap
		// fails_when=a full window hides a fresh send behind daily_cap
		// no_claim=none beyond protects
		expect(pickedSignInWait([slotTaken(30_000)], now).reason).toBe("recent");
		const full = [4, 3, 2, 1].map((h) => slotTaken(h * 60 * minute));
		full.push(slotTaken(30_000));
		const r = pickedSignInWait(full, now);
		expect(r.reason).toBe("recent");
		expect(r.waitMs).toBeGreaterThan(120_000);
	});

	it("says daily_cap for a full window whose newest send is older than the gap", () => {
		// protects=the ordinary daily cap is still daily_cap
		// fails_when=the default reason is recent
		// no_claim=none beyond protects
		const spaced = Array.from(
			{ length: PICKED_SIGN_IN_MAX_PER_WINDOW },
			(_, i) => slotTaken((i + 1) * 60 * 60 * 1000),
		);
		expect(pickedSignInWait(spaced, now).reason).toBe("daily_cap");
	});
});

describe("pickedSignInIdentifier", () => {
	it("is keyed by the secret and never carries the member id", () => {
		// protects=a caller who knows a member id cannot name (and so cannot delete) its cap rows
		// fails_when=the identifier embeds the id, or ignores the secret
		// no_claim=does not show Better Auth's verify deletes by identifier; that is the account-email-change suite
		const id = "5f0f4b9e-6d5e-4f6c-9d49-111111111111";
		const a = pickedSignInIdentifier(id, "secret-a");
		expect(a).not.toContain(id);
		expect(a).toBe(pickedSignInIdentifier(id, "secret-a"));
		expect(a).not.toBe(pickedSignInIdentifier(id, "secret-b"));
	});
});

describe("classifyPickedMember (the eligibility branch table)", () => {
	const live = {
		status: "active" as const,
		archivedAt: null,
		accountEmail: null,
		rosterEmail: "pat@example.com",
	};

	it("answers ineligible for no row, an inactive or former membership, and an archived club, and ready or no_email otherwise", () => {
		// protects=who may be mailed: an active member of an open club, nobody else
		// fails_when=a status or the archive flag stops being consulted
		// no_claim=the join that produces the row is the integration suite's
		expect(classifyPickedMember(undefined)).toEqual({ kind: "ineligible" });
		expect(classifyPickedMember({ ...live, status: "former" })).toEqual({
			kind: "ineligible",
		});
		expect(classifyPickedMember({ ...live, status: "inactive" })).toEqual({
			kind: "ineligible",
		});
		expect(classifyPickedMember({ ...live, archivedAt: new Date() })).toEqual({
			kind: "ineligible",
		});
		expect(classifyPickedMember(live)).toEqual({
			kind: "ready",
			email: "pat@example.com",
		});
		// The linked account's address wins over the roster's.
		expect(
			classifyPickedMember({ ...live, accountEmail: "acct@example.com" }),
		).toEqual({ kind: "ready", email: "acct@example.com" });
		expect(classifyPickedMember({ ...live, rosterEmail: null })).toEqual({
			kind: "no_email",
		});
		expect(classifyPickedMember({ ...live, rosterEmail: "  " })).toEqual({
			kind: "no_email",
		});
	});
});
