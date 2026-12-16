// One-tap sign-in link for a picked member (#1862).
//
// A visitor who opened a nudge link or picked their name has told us who they
// are, and `?as=` / the picker prove nothing about who is holding the page
// (ADR-0026). So the page may ask us to email THE ADDRESS THE CLUB HAS for that
// member, and nothing else: the address is read here, at send time, and never
// leaves the server (the client only ever sees `maskEmail`'s output). The mail
// goes to the member's own inbox; whoever tapped the button learns nothing they
// could use without that inbox.
//
// This is a session-less write that sends mail, so:
//  - every ineligible case returns the SAME bytes (`INELIGIBLE`): an unknown id,
//    a guest, an ended membership and an archived club are indistinguishable;
//  - eligibility and the address are read on the server, never taken from the
//    client;
//  - a per-member cap (1 per 2 minutes, 5 per 24 hours) bounds what a picked
//    id can mail, counted in `verification` rows under an HMAC'd identifier
//    exactly like `account-email-change-logic.ts` (no migration).
//
// Kept in a `*-logic.ts` module so its `#/db` -> `pg` import stays server-side.
import { createHmac, randomUUID } from "node:crypto";
import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import { db } from "#/db";
import { clubs, members, people, user, verification } from "#/db/schema";
import { isClubArchived } from "#/lib/club-archive";
import { magicLinkCallbackURL } from "#/lib/magic-link-callback";
import { safeRedirect } from "#/lib/write-proof";
import { sendSignInEmail } from "./sign-in-request-logic";

/** At most one send per member in this many seconds... */
export const PICKED_SIGN_IN_MIN_GAP_SECONDS = 120;
/** ...and at most this many in the window below. */
export const PICKED_SIGN_IN_MAX_PER_WINDOW = 5;
export const PICKED_SIGN_IN_WINDOW_SECONDS = 24 * 60 * 60;

/** First int of the per-member advisory lock key: ASCII "PkSI". Its own
 *  namespace, so it never equals the club write lock's or the email-change one. */
export const PICKED_SIGN_IN_LOCK_NAMESPACE = 0x506b5349;

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PickedMemberTarget =
	| { kind: "ready"; masked: string }
	| { kind: "no_email" }
	| { kind: "ineligible" };

/** Why a send was refused. `recent`: a link went out under the minimum gap
 *  ago (even if the window is also full, that link is still good). `pending`:
 *  the newest send is under the gap ago but its mail is still being sent, so
 *  nothing is known to be in an inbox yet. `daily_cap`: the window is full and
 *  the newest send is older than the gap (an older row a crash left pending
 *  counts toward it). */
export type CooldownReason = "recent" | "pending" | "daily_cap";

/** A slot row's `value`: `pending` from the commit until the mail is sent. */
const SLOT_PENDING = "pending";
const SLOT_SENT = "sent";

export type PickedMemberSignInResult =
	| { kind: "sent"; masked: string }
	| { kind: "cooldown"; retryAfterSeconds: number; reason: CooldownReason }
	| { kind: "no_email" }
	| { kind: "ineligible" }
	/** The mail did not go out (limiter, provider). The slot is released. */
	| { kind: "failed" };

/** The one answer for every ineligible case. Frozen and shared so the bytes
 *  cannot drift between branches. */
const INELIGIBLE = Object.freeze({ kind: "ineligible" as const });

/**
 * `alex@example.com` -> `a•••@example.com`; a one-character local part ->
 * `•@example.com`. The full address never leaves the server: this is the only
 * form of it a response may carry.
 */
export function maskEmail(email: string): string {
	const at = email.lastIndexOf("@");
	if (at <= 0) return "•••";
	const local = email.slice(0, at);
	const domain = email.slice(at + 1);
	const first = Array.from(local)[0] ?? "";
	return Array.from(local).length === 1
		? `•@${domain}`
		: `${first}•••@${domain}`;
}

type Resolved =
	| { kind: "ready"; email: string }
	| { kind: "no_email" }
	| { kind: "ineligible" };

/**
 * Eligibility and address, read now. Eligible = an ACTIVE membership of this
 * club, in a club that is not archived. A guest is never a membership, so it
 * falls out as ineligible, as does an ended ("former"/"inactive") membership.
 * The address is the linked account's sign-in address when the person has one
 * (ADR-0030 lets them change it), else the roster email.
 */
async function resolveTarget(
	clubId: string,
	memberId: string,
): Promise<Resolved> {
	if (!UUID_RE.test(clubId) || !UUID_RE.test(memberId)) return INELIGIBLE;
	const [row] = await db
		.select({
			status: members.status,
			archivedAt: clubs.archivedAt,
			accountEmail: user.email,
			rosterEmail: people.email,
		})
		.from(members)
		.innerJoin(clubs, eq(clubs.id, members.clubId))
		.innerJoin(people, eq(people.id, members.personId))
		.leftJoin(user, eq(user.id, people.userId))
		.where(and(eq(members.id, memberId), eq(members.clubId, clubId)))
		.limit(1);
	return classifyPickedMember(row);
}

/** The eligibility branch table, pure so it is unit-testable. Absent row,
 *  an inactive or former membership and an archived club are all the one
 *  `ineligible` answer. */
export function classifyPickedMember(
	row:
		| {
				status: "active" | "inactive" | "former";
				archivedAt: Date | null;
				accountEmail: string | null;
				rosterEmail: string | null;
		  }
		| undefined,
): Resolved {
	if (!row || row.status !== "active" || isClubArchived(row)) return INELIGIBLE;
	const email = (row.accountEmail ?? row.rosterEmail ?? "").trim();
	// `@` at index 0 or none cannot be mailed; treat it as no address.
	return email.indexOf("@") > 0
		? { kind: "ready", email }
		: { kind: "no_email" };
}

/** What the page shows before anything is sent. Sends nothing. */
export async function pickedMemberSignInTarget(input: {
	clubId: string;
	memberId: string;
}): Promise<PickedMemberTarget> {
	const target = await resolveTarget(input.clubId, input.memberId);
	return target.kind === "ready"
		? { kind: "ready", masked: maskEmail(target.email) }
		: target;
}

/** Rows are keyed by an HMAC of the member id, never the id itself: Better
 *  Auth's magic-link verify deletes every `verification` row whose identifier a
 *  caller can name, so an identifier built from `memberId` alone would let
 *  anyone clear the cap (see `accountKey` in `account-email-change-logic.ts`). */
export function pickedSignInIdentifier(
	memberId: string,
	secret: string,
): string {
	const key = createHmac("sha256", secret)
		.update(`picked-member-sign-in:${memberId}`)
		.digest("base64url");
	return `picked-member-sign-in:${key}`;
}

/**
 * How long until a send is allowed, in ms (0 = now), and why, given the expiry
 * of each live slot row (ascending). A row's send time is its expiry minus the
 * window. Two rules, the longer wait wins: the newest send is under the minimum
 * gap ago, or the window already holds the maximum (the oldest row frees a
 * place). The reason is `recent` whenever the newest send is under the gap ago,
 * even if the window is also full (`pending` instead when `newestPending`: the
 * newest row's mail has not gone out yet); otherwise `daily_cap`.
 */
export function pickedSignInWait(
	expiries: Date[],
	now: Date,
	newestPending = false,
): { waitMs: number; reason: CooldownReason } {
	const windowMs = PICKED_SIGN_IN_WINDOW_SECONDS * 1000;
	const sorted = [...expiries].sort((a, b) => a.getTime() - b.getTime());
	let waitMs = 0;
	let reason: CooldownReason = "daily_cap";
	const newest = sorted[sorted.length - 1];
	if (newest) {
		const sentAt = newest.getTime() - windowMs;
		const gapMs =
			sentAt + PICKED_SIGN_IN_MIN_GAP_SECONDS * 1000 - now.getTime();
		waitMs = Math.max(waitMs, gapMs);
		if (gapMs > 0) reason = newestPending ? "pending" : "recent";
	}
	const oldest = sorted[0];
	if (oldest && sorted.length >= PICKED_SIGN_IN_MAX_PER_WINDOW) {
		waitMs = Math.max(waitMs, oldest.getTime() - now.getTime());
	}
	return { waitMs, reason };
}

/** The wait alone, in ms (0 = now). See `pickedSignInWait`. */
export function pickedSignInWaitMs(expiries: Date[], now: Date): number {
	return pickedSignInWait(expiries, now).waitMs;
}

export type SlotResult =
	| { ok: true; rowId: string }
	| { ok: false; retryAfterSeconds: number; reason: CooldownReason };

/**
 * Take one send slot for this member, or say how long until one frees.
 *
 * One `verification` row per send, expiring a day after it. The advisory lock
 * serialises two concurrent requests for one member so they cannot both count
 * the same rows and both insert; the row is committed BEFORE the mail goes out,
 * so a second request that arrives while the first is still sending already
 * sees it.
 */
export async function takePickedSignInSlot(
	rawMemberId: string,
	secret: string,
	now: Date = new Date(),
): Promise<SlotResult> {
	// Postgres matches a uuid in any letter case, so the cap must too: keyed on
	// the raw string, each re-cased id would be a fresh cap and one more mail.
	const memberId = rawMemberId.toLowerCase();
	const identifier = pickedSignInIdentifier(memberId, secret);
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(${PICKED_SIGN_IN_LOCK_NAMESPACE}::int4, hashtext(${memberId}))`,
		);
		await tx
			.delete(verification)
			.where(
				and(
					eq(verification.identifier, identifier),
					lte(verification.expiresAt, now),
				),
			);
		const live = await tx
			.select({
				expiresAt: verification.expiresAt,
				value: verification.value,
			})
			.from(verification)
			.where(
				and(
					eq(verification.identifier, identifier),
					gt(verification.expiresAt, now),
				),
			)
			.orderBy(asc(verification.expiresAt));
		const windowMs = PICKED_SIGN_IN_WINDOW_SECONDS * 1000;
		const { waitMs, reason } = pickedSignInWait(
			live.map((r) => r.expiresAt),
			now,
			live[live.length - 1]?.value === SLOT_PENDING,
		);
		if (waitMs > 0) {
			return {
				ok: false,
				retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
				reason,
			};
		}
		const rowId = randomUUID();
		await tx.insert(verification).values({
			id: rowId,
			identifier,
			value: SLOT_PENDING,
			expiresAt: new Date(now.getTime() + windowMs),
		});
		return { ok: true, rowId };
	});
}

/** Give a slot back after a failed send, so a provider blip does not lock the
 *  member out for two minutes. Best effort: a failure here only costs them the
 *  wait. */
async function releaseSlot(rowId: string): Promise<void> {
	try {
		await db.delete(verification).where(eq(verification.id, rowId));
	} catch (err) {
		console.error(
			"picked-member sign-in slot release failed",
			err instanceof Error ? err.name : "unknown",
		);
	}
}

/** Mark a slot's mail as sent, so a request inside the gap reads `recent`.
 *  Best effort: if it fails the row stays `pending`, which only changes the
 *  copy a retry sees, and the mail has gone out. */
async function markSlotSent(rowId: string): Promise<void> {
	try {
		await db
			.update(verification)
			.set({ value: SLOT_SENT })
			.where(eq(verification.id, rowId));
	} catch (err) {
		console.error(
			"picked-member sign-in slot update failed",
			err instanceof Error ? err.name : "unknown",
		);
	}
}

/**
 * Email the member's own address a sign-in link (surface `one-tap`).
 *
 * `returnTo` is the page to land on: it goes through `safeRedirect` (an
 * on-origin path or the default) and then `magicLinkCallbackURL`, as `/signin`
 * does for its own target.
 */
export async function requestPickedMemberSignIn(
	input: { clubId: string; memberId: string; returnTo: string },
	headers: Headers,
	now: Date = new Date(),
): Promise<PickedMemberSignInResult> {
	const target = await resolveTarget(input.clubId, input.memberId);
	if (target.kind !== "ready") return target;
	const secret = process.env.BETTER_AUTH_SECRET;
	if (!secret) {
		console.error("picked-member sign-in: BETTER_AUTH_SECRET is not set");
		return { kind: "failed" };
	}
	const slot = await takePickedSignInSlot(input.memberId, secret, now);
	if (!slot.ok) {
		return {
			kind: "cooldown",
			retryAfterSeconds: slot.retryAfterSeconds,
			reason: slot.reason,
		};
	}
	let result: Awaited<ReturnType<typeof sendSignInEmail>>;
	try {
		result = await sendSignInEmail(
			{
				email: target.email,
				callbackURL: magicLinkCallbackURL(safeRedirect(input.returnTo)),
				surface: "one-tap",
			},
			headers,
		);
	} catch {
		await releaseSlot(slot.rowId);
		return { kind: "failed" };
	}
	if (!result.ok) {
		await releaseSlot(slot.rowId);
		return { kind: "failed" };
	}
	await markSlotSent(slot.rowId);
	return { kind: "sent", masked: maskEmail(target.email) };
}
