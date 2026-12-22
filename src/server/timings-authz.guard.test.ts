/**
 * The timing write's authorization ladder, ENUMERATED (#730).
 *
 * `timings.integration.test.ts` next door executes every arm against a real
 * database and is the stronger of the two gates. What it cannot see is the
 * SHAPE of the decision, and the shape is where this class of change goes
 * wrong: an arm added to the ladder, a gate deleted from the writer, or the
 * whole decision inlined into the `createServerFn` handler — where a
 * `createServerFn` cannot be invoked from vitest, so the integration suite
 * would go green with nothing left to test.
 *
 * Three claims, each with a failure behind it:
 *
 *  1. The ladder has EXACTLY three arms, and their ORDER is officer → tmod →
 *     timer. Order is load-bearing: only the manager arms may overwrite, so a
 *     person who is both an admin and this meeting's Timer must be credited as
 *     the officer they are. Putting the Timer arm first would swallow the
 *     officer arm for exactly that person, and the integration suite's
 *     "officer wins" case is the only thing that would notice.
 *  2. The four gates the writer runs — archive, meeting window, timeable role,
 *     actor — are all present, and the ROUTE does not run them instead. #573 is
 *     the standing reminder that neither `/review-pr` axis asks who may now
 *     write or delete another person's record.
 *  3. Capability resolution goes through the shared `find*Slot` resolvers and
 *     never through a hand-rolled key comparison. `TIMER_ROLE_KEY`'s own
 *     docblock says why: the key comes FIRST and the exact canonical name only
 *     backs a NULL key, and a caller that assembles those two halves in the
 *     wrong order hands the Timer's capability to a club-invented look-alike
 *     with nothing failing.
 *
 * Two source-reading strategies (see `guard-source.ts`): "must BE present" is
 * read comment-blind, because these files carry long headers naming most of
 * what follows and a raw read would be satisfied by the prose after the call
 * was deleted. "Must be ABSENT" is read RAW, because stripping comments there
 * could only ever LOOSEN the check.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readSource } from "#/test/guard-source";

const LOGIC = "src/server/timings-logic.ts";
const FN = "src/server/timings.ts";
const LOGIC_SOURCE = readSource(LOGIC);
const LOGIC_RAW = readFileSync(LOGIC, "utf8");
const FN_SOURCE = readSource(FN);
const FN_RAW = readFileSync(FN, "utf8");

/** The body of the ladder, from its declaration to the next top-level one.
 *  Anchored INSIDE the construct it is about — an `indexOf` from byte zero
 *  finds the first same-named thing in the file, which in a module with a long
 *  header is almost never the one you want. */
function ladderBody(): string {
	const start = LOGIC_SOURCE.indexOf(
		"export async function resolveTimingActor",
	);
	expect(start, "the ladder must exist to be enumerated").toBeGreaterThan(-1);
	const end = LOGIC_SOURCE.indexOf("\nexport ", start + 1);
	const body = LOGIC_SOURCE.slice(start, end === -1 ? undefined : end);
	// Vacuity floor on a COMPUTED slice, per CODING_STANDARDS: every false pass
	// this repo has had from a source guard was an empty or mis-anchored slice.
	expect(body.length).toBeGreaterThan(200);
	expect(body).toContain("getSessionUser");
	return body;
}

describe("the ladder has three arms, in this order", () => {
	it("returns exactly the three declared arms and no fourth", () => {
		const arms = [...ladderBody().matchAll(/via: "(\w+)"/g)].map((m) => m[1]);
		expect(arms).toEqual(["officer", "tmod", "self"]);
	});

	it("credits only the two MANAGER arms with the overwrite capability", () => {
		// `viaManager` is what the floor reads. A third `true` here would let a
		// self-asserted Timer replace another actor's record, which is the whole
		// thing the floor exists to prevent.
		const flags = [...ladderBody().matchAll(/viaManager: (true|false)/g)].map(
			(m) => m[1],
		);
		expect(flags).toEqual(["true", "true", "false"]);
	});

	it("the officer arm reads a real session and a real club role", () => {
		// Not a flag off the payload: this is the one arm a client cannot assert.
		expect(ladderBody()).toContain("getSessionUser()");
		expect(ladderBody()).toMatch(
			/requireClubRole\(user\.id, args\.clubId, \["admin"\]\)/,
		);
	});

	it("refuses everyone else rather than falling through to a default actor", () => {
		// The attendance ladder's self arm defaults an unnamed caller TO THE
		// SUBJECT. A timing has no subject, so the same shape here would admit
		// any anonymous request; the ladder must end in a throw.
		expect(ladderBody()).toContain(
			"throw new Error(TIMING_NOT_PERMITTED_MESSAGE)",
		);
	});
});

describe("capability resolution goes through the shared resolvers", () => {
	it("uses findTimerSlot and findTmodSlot", () => {
		expect(LOGIC_SOURCE).toContain('from "#/lib/meeting-roles"');
		expect(LOGIC_SOURCE).toContain("findTimerSlot(args.slots)");
		expect(LOGIC_SOURCE).toContain("findTmodSlot(args.slots)");
	});

	it("never compares a role key by hand", () => {
		// RAW negatives. Each of these type-checks, reads fine, and silently
		// denies a standard slot whose key predates the #368 backfill while
		// admitting a club-invented look-alike (#464).
		for (const offender of [
			/roleKey\s*===\s*["']timer["']/,
			/roleKey\s*===\s*["']toastmaster_of_the_day["']/,
			/roleName\s*===\s*["']Timer["']/,
		]) {
			expect(LOGIC_RAW, `must not match ${offender}`).not.toMatch(offender);
		}
	});
});

/**
 * The meeting-window call the writer makes, EXACTLY: the write policy's
 * `record` class, whose only option is the timings sentence for a cancelled
 * meeting (#1137). `record` refuses a cancelled meeting and ACCEPTS a completed
 * one, which is what a timing needs.
 *
 * Exactly, so any `accept` fails it: `accept: ["cancelled"]` would let a timing
 * land on a cancelled meeting, where there was nothing to time. A different
 * class does not match either. `\s*` between the pieces because the formatter
 * wraps the call.
 */
const WINDOW_CALL =
	/assertMeetingAccepts\(\s*meeting\.status,\s*"record",\s*\{\s*messages:\s*\{\s*cancelled:\s*MEETING_CANCELLED_MESSAGE,?\s*\},?\s*\}\s*,?\s*\)/;

describe("the writer runs every gate, in this order", () => {
	function writerBody(): string {
		const start = LOGIC_SOURCE.indexOf(
			"export async function recordMeetingTiming",
		);
		expect(start, "the writer must exist").toBeGreaterThan(-1);
		const end = LOGIC_SOURCE.indexOf("\nexport ", start + 1);
		const body = LOGIC_SOURCE.slice(start, end === -1 ? undefined : end);
		expect(body.length).toBeGreaterThan(400);
		return body;
	}

	it("gates the archive, the meeting window, the ROW and the ACTOR", () => {
		const body = writerBody();
		expect(body).toContain("assertClubNotArchived(meeting.clubId)");
		expect(body).toMatch(WINDOW_CALL);
		expect(body).toContain("isTimeableRole(slot)");
		expect(body).toContain("resolveTimingActor({");
	});

	it("puts the ARCHIVE gate before every other refusal", () => {
		// Takedown outranks every other reason to refuse. With the window checked
		// first, an archived club's cancelled meeting answers differently from its
		// scheduled one, which both discloses meeting state and defeats the point
		// of the takedown — the same ordering the agenda resolvers state.
		const body = writerBody();
		const archive = body.indexOf("assertClubNotArchived");
		const cancelled = body.search(WINDOW_CALL);
		const timeable = body.indexOf("isTimeableRole(slot)");
		const actor = body.indexOf("resolveTimingActor({");
		expect(archive).toBeGreaterThan(-1);
		expect(archive).toBeLessThan(cancelled);
		expect(cancelled).toBeLessThan(timeable);
		// WHAT before WHO: telling a Timer they are not permitted, when the real
		// answer is that a Table Topics segment has no one speaker, sends them
		// looking for a permissions problem that does not exist.
		expect(timeable).toBeLessThan(actor);
	});

	it("does NOT reuse the agenda lock", () => {
		// A completed meeting refuses every AGENDA mutation. Minutes are written
		// AFTER the meeting by definition, so borrowing `assertMeetingNotLocked`
		// here would make this record unwritable at exactly the moment it is meant
		// to be written.
		expect(LOGIC_RAW).not.toContain("assertMeetingNotLocked");
		// The write policy's own spelling of the same mistake: the `plan` class
		// refuses a completed meeting too. Any class named `plan` here, whatever
		// the options after it.
		expect(LOGIC_RAW).not.toMatch(/assertMeetingAccepts\([^)]*"plan"/);
	});

	it("floors the overwrite as a PREDICATE, not a read-then-write", () => {
		// The enforcement has to be a `setWhere` Postgres evaluates against the
		// live row: a check made before the write cannot see a second write that
		// lands between the two, and the same reasoning is why `setPlanStatus`'s
		// `demoteFrom` is a predicate. A read is fine BESIDE it (it is what
		// produces a message the Timer can read) and fatal INSTEAD of it.
		const body = writerBody();
		expect(body).toContain("setWhere: floor");
		expect(body).toMatch(
			/const floor =[\s\S]{0,200}eq\(meetingTimings\.recordedByMemberId, actor\.actorMemberId\)/,
		);
		// `undefined` on the manager arms, so an officer or the Toastmaster is
		// not floored by the predicate meant for the self-asserted Timer.
		expect(body).toContain("actor.viaManager || actor.actorMemberId === null");
	});

	it("raises the overwrite refusal in exactly ONE place", () => {
		// A read-then-write in front of the predicate is the shape this had in its
		// first cut, and it did real harm: it duplicated the refusal somewhere
		// that could drift from the predicate, and because it threw FIRST every
		// serial overwrite test passed with `setWhere` deleted — leaving the
		// safety-critical half held by one race test alone. A second occurrence of
		// the message here is that shape coming back.
		const body = writerBody();
		expect([...body.matchAll(/TIMING_OVERWRITE_MESSAGE/g)]).toHaveLength(1);
		// …and it is raised off the WRITE's own result, not off a prior read.
		expect(body).toMatch(
			/if \(!written\)[\s\S]{0,600}TIMING_OVERWRITE_MESSAGE/,
		);
		// Keyed on the SELECT, not on the column name: the upsert's `returning`
		// legitimately names `recordedByMemberId`, so a negative on the column
		// would fail on correct code — the false-FAIL half of the guard traps in
		// CODING_STANDARDS. The writer reads this table nowhere.
		expect(body, "no read-then-write in front of the predicate").not.toContain(
			".from(meetingTimings)",
		);
	});

	it("names the ON CONFLICT arbiter explicitly", () => {
		// A unique index alone only proves an insert FAILS; naming `slot_id` as
		// the conflict target is what makes a second recording an UPDATE rather
		// than an error the Timer cannot get past.
		// Each subject has its own plain unique index (#1696), and the target is
		// chosen by which subject is being written.
		expect(writerBody()).toMatch(
			/onConflictDoUpdate\(\{[\s\S]{0,120}meetingTimings\.slotId[\s\S]{0,60}meetingTimings\.tableTopicsSpeakerId/,
		);
	});

	it("writes the row and the activity row in ONE transaction", () => {
		// An audit trail that can be missing for a row that landed is not one.
		const body = writerBody();
		expect(body).toContain("db.transaction(");
		expect(body).toMatch(/logActivity\(tx, \{/);
		expect(body).toMatch(/action: "timing_record"/);
		expect(body).toMatch(/grantedVia: actor\.via/);
	});
});

describe("the server-fn module is a wrapper and nothing else", () => {
	it("delegates to the seam rather than deciding anything itself", () => {
		// A rule that lives inside a `createServerFn` handler is unreachable from
		// vitest — it can be neither integration-tested nor guarded, which is the
		// gap #544 and #560 both were.
		expect(FN_SOURCE).toContain("recordMeetingTiming({");
		// The payload's `actorMemberId` is a CLAIM and reaches the seam under the
		// name the resolver uses. Spelling it out rather than spreading `data` is
		// what stops a future field riding into the seam unnoticed, and it is the
		// read `actor-provenance.guard.test.ts` sanctions.
		expect(FN_SOURCE).toContain("claimedActorMemberId: data.actorMemberId");
		for (const gate of [
			"assertClubNotArchived",
			"requireClubRole",
			"findTimerSlot",
			"isTimeableRole",
			"resolveTimingActor",
		]) {
			expect(FN_RAW, `${gate} belongs in the seam`).not.toContain(gate);
		}
	});

	it("requires EXACTLY ONE subject, so a subject-less request never reaches the writer", () => {
		// Both subjects are optional in the schema and the validator then insists
		// on exactly one; `nullable` would let a literal null through as "present".
		expect(FN_SOURCE).toMatch(/slotId: uuid\.optional\(\),/);
		expect(FN_SOURCE).toMatch(/tableTopicsSpeakerId: uuid\.optional\(\),/);
		expect(FN_SOURCE).not.toMatch(/slotId: uuid\.nullable\(\)/);
		expect(FN_SOURCE).not.toMatch(/tableTopicsSpeakerId: uuid\.nullable\(\)/);
		expect(FN_SOURCE).toContain("oneSubject(data)");
	});

	it("bounds the duration at BOTH ends before it reaches the column", () => {
		// The column is an `integer`: a value past 2^31 makes Postgres throw a
		// range error the caller sees as a 500 rather than as "that is not a
		// time". The lower bound is duplicated by the check constraint on
		// purpose — this endpoint takes a number off a public request.
		expect(FN_SOURCE).toMatch(
			/elapsedSeconds: z\.number\(\)\.int\(\)\.min\(0\)\.max\(MAX_ELAPSED_SECONDS\)/,
		);
		expect(FN_SOURCE).toMatch(/const MAX_ELAPSED_SECONDS = 12 \* 60 \* 60/);
	});

	it("stays a POST", () => {
		// A server fn's URL is derived from its file and export name, so flipping
		// the method is a breaking change for every tab already open: the URL is
		// byte-identical across the deploy while the server enforces the new verb
		// with a 405 the router surfaces as a blank page (#504).
		expect(FN_SOURCE).toContain('createServerFn({ method: "POST" })');
	});
});

/**
 * The two Table Topics fns the Timer reaches (#1696): add a speaker, list them.
 * Both are session-less, and the add one can mint a guest row, so the gate is
 * the SAME ladder and it is shared, not copied.
 */
describe("the Table Topics add, list, remove and move fns run the timing gates", () => {
	function bodyOf(name: string): string {
		const start = LOGIC_SOURCE.indexOf(`export async function ${name}`);
		expect(start, `${name} must exist`).toBeGreaterThan(-1);
		const end = LOGIC_SOURCE.indexOf("\nexport ", start + 1);
		const body = LOGIC_SOURCE.slice(start, end === -1 ? undefined : end);
		expect(body.length).toBeGreaterThan(200);
		return body;
	}

	it("the shared admission runs archive, window, THEN the actor ladder", () => {
		// protects=the shared admission's order: archive, then the meeting window, then who may act; fails_when=the actor ladder moves ahead of the archive or window gate, or either gate is dropped; no_claim=the gates' own behaviour (timings.integration.test.ts)
		const body = bodyOf("admitTableTopicsTimer");
		const archive = body.indexOf("assertClubNotArchived(meeting.clubId)");
		const cancelled = body.search(WINDOW_CALL);
		const actor = body.indexOf("resolveTimingActor({");
		expect(archive).toBeGreaterThan(-1);
		expect(archive).toBeLessThan(cancelled);
		expect(cancelled).toBeLessThan(actor);
	});

	it.each([
		"addTableTopicsSpeakerAsTimer",
		"listTableTopicsSpeakersForTimer",
		"removeTableTopicsSpeakerAsTimer",
		"moveTableTopicsSpeakerAsTimer",
	])("%s admits through the shared gate before touching a row", (name) => {
		// protects=every Timer Table Topics fn calls the shared admission before any db or tx read; fails_when=a query is added ahead of the admitTableTopicsTimer call; no_claim=what the admission refuses
		const body = bodyOf(name);
		const gate = body.indexOf("admitTableTopicsTimer(");
		expect(gate).toBeGreaterThan(-1);
		// Nothing is read or written before the gate.
		const firstQuery = body.search(/\bdb\b|\btx\b/);
		expect(firstQuery).toBeGreaterThan(gate);
	});

	/** One server fn's own declaration, up to the next top-level one. */
	function serverFnOf(name: string): string {
		const start = FN_SOURCE.indexOf(`export const ${name}Fn = createServerFn`);
		expect(start, `${name}Fn must exist`).toBeGreaterThan(-1);
		const rest = FN_SOURCE.slice(start + 1);
		const next = rest.search(/\n(?:export )?const /);
		const body = rest.slice(0, next === -1 ? undefined : next);
		expect(body.length).toBeGreaterThan(100);
		return body;
	}

	it.each([
		"addTableTopicsSpeakerAsTimer",
		"listTableTopicsSpeakersForTimer",
		"removeTableTopicsSpeakerAsTimer",
		"moveTableTopicsSpeakerAsTimer",
	])("%sFn forwards the claimed actor in its own handler", (name) => {
		// protects=each Timer server fn hands its own claim to its own logic fn; fails_when=one handler drops `claimedActorMemberId: data.actorMemberId` or calls another fn, however many other handlers still pass it; no_claim=what the logic fn does with the claim
		const body = serverFnOf(name);
		expect(body).toContain(`${name}({`);
		expect(body).toContain("claimedActorMemberId: data.actorMemberId");
	});

	it("the move schema takes a whole, non-negative index", () => {
		// protects=a fractional or negative toIndex is refused before the writer; fails_when=either bound is dropped from the schema; no_claim=the past-the-end check (timings.integration.test.ts)
		expect(FN_SOURCE).toMatch(/toIndex: z\.number\(\)\.int\(\)\.min\(0\),/);
	});

	it("the add fn bounds what it can mint, in the writer", () => {
		// protects=the add fn's source keeps the cap, the row lock, the id check before the cap, and the name-only guest rebuild; fails_when=any of those is removed or the id check moves after the cap; no_claim=behaviour under concurrency (timings.integration.test.ts)
		const body = bodyOf("addTableTopicsSpeakerAsTimer");
		expect(body).toContain("MAX_TABLE_TOPICS_SPEAKERS");
		expect(body).toContain('.for("update")');
		// Replay BEFORE cap, so a replay at capacity succeeds and mints nothing.
		expect(body.indexOf("existing.meetingId !== meeting.id")).toBeGreaterThan(
			-1,
		);
		expect(body.indexOf("if (existing)")).toBeLessThan(
			body.indexOf("TABLE_TOPICS_CAP_MESSAGE"),
		);
		// A new guest is rebuilt from its NAME alone.
		expect(body).toContain("newGuest: { name: input.newGuest.name }");
	});

	it("the server fns delegate, and a new guest schema is strict and name-only", () => {
		// protects=the server fns delegate to the logic fns with the claimed actor and the new-guest schema stays strict, name-only and bounded by SPEAKER_NAME_MAX; fails_when=a contact field is added to the schema or .strict() is dropped; no_claim=the logic fns' behaviour
		expect(FN_SOURCE).toContain("addTableTopicsSpeakerAsTimer({");
		expect(FN_SOURCE).toContain("listTableTopicsSpeakersForTimer({");
		expect(FN_SOURCE).toContain("removeTableTopicsSpeakerAsTimer({");
		expect(FN_SOURCE).toContain("moveTableTopicsSpeakerAsTimer({");
		expect(FN_SOURCE).toMatch(
			/newGuest: z\s*\.object\(\{ name: z\.string\(\)\.trim\(\)\.min\(1\)\.max\(SPEAKER_NAME_MAX\) \}\)\s*\.strict\(\)/,
		);
		expect(FN_SOURCE).not.toMatch(/email|phone/i);
	});
});
