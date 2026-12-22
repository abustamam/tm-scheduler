/**
 * Every POST server fn either needs a session, or says in writing why it does
 * not (#761, ADR-0026).
 *
 * ## Why a derived sweep and not a list
 *
 * `actor-provenance.guard.test.ts` hand-lists four modules. A hand-list cannot
 * catch the write nobody remembered to add, which is how the two failures this
 * repo has already shipped both arrived: #341 and #318 each added an ungated
 * public reader and nothing failed, and #560's minutes leak sat behind a guard
 * that was green. So the candidate set here is DERIVED: every
 * `export const <Name> = createServerFn(…)` whose method is not `GET`, in the
 * non-test, non-`*-logic.ts` modules directly under `src/server/`, keyed
 * `<file>#<Name>`. **A POST fn that is not in the exceptions map below is
 * `session` by default**, so a new write with no session gate fails on the day
 * it is written rather than on the day somebody sweeps again.
 *
 * Both narrowings in that sentence — non-recursive, and `-logic.ts` excluded —
 * are argued at `postServerFns`, and the second is CHECKED rather than
 * trusted, because a candidate silently leaving the set is the exact shape this
 * guard exists to catch. The method filter fails closed for the same reason: a
 * declaration whose method cannot be read is swept, not skipped.
 *
 * The map is the debt register, not the rule. Each class says what kind of debt
 * it is and which issue retires it; the Phase 1 children (slots, attendance,
 * ballots) each flip their own rows.
 *
 * ## Mutation record — MEASURED, not assumed
 *
 * A guard nobody has seen fail is a guard nobody knows works. All three
 * required failure modes were injected against this branch and observed red,
 * then reverted:
 *
 *  (a) **A NEW POST fn with no session gate and no map entry fails.** Appended
 *      `export const brandNewWriteFn = createServerFn({ method: "POST" }).handler(
 *      async () => ({ ok: true as const }));` to `src/server/outreach.ts`
 *      → `every POST server fn proves a session or is classified` failed naming
 *      `outreach.ts#brandNewWriteFn`. A NEW declaration deliberately, not a
 *      broken existing one: this repo's guard-vacuity learning is that mutating
 *      an existing case can pass for reasons unrelated to enrolment.
 *  (b) **An existing default-`session` fn with its gate removed fails.**
 *      Replaced `const user = await requireUser();` with `const user = { id: "x" };`
 *      in `src/server/outreach.ts#setContacted` → the same test failed naming
 *      `outreach.ts#setContacted`.
 *  (c) **A map key naming no fn fails.** Added
 *      `"slots.ts#claimSlotTypo": { class: "pending-proof", reason: "x" }`
 *      → `every exception names a server fn that exists` failed naming that key.
 *
 * And the fourth, which the issue asks for separately: an entry with
 * `reason: ""` fails `every exception carries a reason`.
 *
 * #824 added a fifth and a sixth, measured the same way and reverted:
 *
 *  (e) **Deleting `setActiveClub`'s new gate fails.** Removing
 *      `await requireUser();` from `src/server/auth-context.ts#setActiveClub`
 *      → `every POST server fn proves a session or is classified` failed naming
 *      `auth-context.ts#setActiveClub`. That is the default sweep doing its job
 *      now that the fn is no longer waived.
 *  (f) **Putting the waiver BACK fails.** Restoring the
 *      `auth-context.ts#setActiveClub` row in `NON_WRITE_POSTS` → `setActiveClub
 *      is swept by default, not waived (#824)` failed; the same row in
 *      `WRITE_PROOF_EXCEPTIONS` failed it and the count case together. (f) is
 *      the one that matters: a waiver silences (e), so without it the gate is
 *      two edits from gone with every suite green.
 *
 * ## Reading mode
 *
 * Comment-blind (`readSource`, see `src/test/guard-source.ts`). The gate
 * assertion is the "must BE present" class, where a comment naming `requireUser`
 * would satisfy a raw `toContain` after the real call was deleted — a false
 * PASS, and the exact bypass that file exists to close. The candidate
 * derivation rides the same read, which means a commented-out `createServerFn`
 * is not a candidate: correct, it is not live code.
 */
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SIGN_IN_REQUIRED_MESSAGE } from "#/lib/write-proof";
import {
	readSource,
	serverFnBody,
	serverFnDeclarations,
	TOP_LEVEL_BOUNDARY,
} from "#/test/guard-source";

const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(SELF, "../../..");
const SERVER = resolve(ROOT, "src/server");

/**
 * One `export async function <name>(…)` declaration, sliced to the next
 * top-level one.
 *
 * The same slicing `serverFnDeclarations` does, for the plain functions the
 * gates are: a fixed-width window past the name crosses into whatever follows,
 * and then a NEIGHBOUR's `requireUser` satisfies an assertion about this
 * function. That is #565, and having it inside the check that validates the
 * gates would be the worst place for it.
 */
function namedFunctionBody(source: string, name: string): string {
	const at = source.search(
		new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m"),
	);
	if (at === -1) {
		throw new Error(
			`${name} is no longer declared as a function where this guard expects it. Re-point the entry rather than deleting it.`,
		);
	}
	const lines = source.slice(at).split("\n");
	let offset = 0;
	for (let i = 0; i < lines.length; i++) {
		if (i > 0 && TOP_LEVEL_BOUNDARY.test(lines[i] as string)) {
			return source.slice(at, at + offset);
		}
		offset += (lines[i] as string).length + 1;
	}
	return source.slice(at);
}

/**
 * The `fill-blank` rows whose handler delegates the fill-blank decision to a
 * seam in another module. The generic fill-blank case reads the SEAM's body for
 * the proof branch and the `onlyIfAbsent: true` write mode, and the handler's
 * only job here is to still call it.
 *
 * `setAvailability`'s ladder, proof fallback and write moved into
 * `setAvailabilityCore` so `availability.integration.test.ts` can execute them;
 * left unpointed, the generic case would read a handler that no longer holds
 * either marker.
 */
const FILL_BLANK_SEAMS: Record<string, { file: string; fn: string }> = {
	"availability.ts#setAvailability": {
		file: "availability-logic.ts",
		fn: "setAvailabilityCore",
	},
};

/**
 * The `fill-blank` rows whose blank is NOT a plan rung (#765).
 *
 * The plan rows fill a blank through `setPlanStatus(…, { onlyIfAbsent: true })`
 * on the asserted path, and the generic fill-blank case checks that. A ballot
 * fills a blank differently: its first vote is an INSERT, and the rule for a
 * change rides the ON CONFLICT UPDATE as a `setWhere` on the casting device's
 * token, lifted only for a session bound to the voting member. Each entry names
 * what the handler must pass and what the logic must still contain.
 */
const DEVICE_BOUND_FILL_BLANK: Record<
	string,
	{
		handlerMustContain: string[];
		logic: {
			file: string;
			fn: string;
			mustContain: string[];
			/** Identifiers that must NOT appear in the `set: { … }` object of the
			 *  fn's `onConflictDoUpdate`. A column there is rewritten on every
			 *  change, which is how an owner stops being the owner. */
			setMustNotContain?: string[];
		}[];
	}
> = {
	"voting.ts#submitVote": {
		handlerMustContain: [
			"await getSessionUser()",
			"sessionUserId: user?.id",
			"castVote(",
		],
		logic: [
			{
				file: "voting-logic.ts",
				fn: "castVote",
				// Compared whitespace-collapsed, so these are SHAPES, not just
				// names: each one is the exact construction whose flip would
				// defeat the check while leaving every identifier in place.
				mustContain: [
					// The session exemption is exactly "this voter's own session",
					// and nothing is OR-ed into it (`|| true` breaks this needle).
					"const ownSession = voterMemberId !== null && (await sessionIsVoter(clubId, input.sessionUserId ?? null, voterMemberId));",
					// …and the exemption is the ONLY arm that drops the check.
					"...(ownSession ? {} : { setWhere: deviceToken !== null ? eq(meetingVotes.deviceToken, deviceToken) : sql`false`, })",
					"VOTE_CAST_ELSEWHERE_MESSAGE",
				],
				setMustNotContain: ["deviceToken"],
			},
			{
				file: "voting-logic.ts",
				fn: "sessionIsVoter",
				mustContain: [
					"claimedActorMemberId: null",
					'actor?.proof === "session" && actor.memberId === voterMemberId',
				],
			},
		],
	},
};

/**
 * The `fill-blank` rows whose blank is a SLOT (#763): claiming an OPEN role for
 * yourself, and confirming a role you hold. Neither goes through
 * `setPlanStatus(…, { onlyIfAbsent: true })` — the blank is the slot, and what
 * an asserted caller may not do is contradict the member's own `not_coming` or
 * act for somebody else — so, like the ballot, each is pinned by the SHAPE of
 * its gate: the handler hands the proof over, and the core refuses on it
 * before it writes (`mustPrecede`, checked on the collapsed body).
 *
 * `confirmSlot`'s gate is also `setPlannedAttendance`'s, because
 * `confirmHeldClaimedSlots` reaches the same holder arm; that is why the
 * forwarding of `proof` there is pinned under this row too.
 */
const SLOT_FILL_BLANK: Record<
	string,
	{
		handlerMustContain: string[];
		logic: {
			file: string;
			fn: string;
			mustContain: string[];
			/** Each `[a, b]`: `a` must occur, and before `b`. */
			mustPrecede?: [string, string][];
			/** Shapes that must NOT occur anywhere in the fn body. */
			mustNotContain?: string[];
			/** Each `[open, forbidden]`: `open` (ending in `{`) must occur, and the
			 *  brace-matched block it opens must not contain `forbidden`. */
			mustNotContainIn?: [string, string][];
		}[];
	}
> = {
	"slots.ts#claimSlot": {
		handlerMustContain: [
			"await requestWriteActorWithProof({",
			// No proof-less path into the core: an impersonated (null) actor is
			// sent through the session gate, which refuses read-only.
			'})) ?? { memberId: (await requireSessionActor({ clubId: slot.clubId })).memberId, proof: "session" as const, };',
			"proof: actor.proof,",
			"claimSlotCore(",
		],
		logic: [
			{
				// The gates live in ONE function (#1638): `claimSlotCore` and the
				// expected-holder path both call it, so a gate added here reaches both.
				file: "slots-logic.ts",
				fn: "assertClaimActorGates",
				mustContain: [
					// Someone else, and not the TMOD: refused. `&&`, both `!==`, and the
					// TMOD read through the caller's transaction, never the pool.
					"const forSomeoneElse = args.actorMemberId !== args.memberId;",
					'if (args.proof === "asserted") { if (forSomeoneElse && args.actorMemberId !== (await loadTmodMemberId(args.meetingId, tx))) { throw new Error(SIGN_IN_REQUIRED_MESSAGE); }',
					// Over the member's own decline: refused. The PLAN only, never the
					// roll, for the sessionless proof.
					"if (await isMemberNotComing(tx, { memberId: args.memberId, meetingId: args.meetingId, })) { throw new Error(SIGN_IN_REQUIRED_MESSAGE); }",
					// The connector arm keeps the roll-aware read.
					'if (args.proof === "connector") { await lockMemberAttendance(tx, args.meetingId, args.memberId); if (await isMemberUnavailable(tx, { memberId: args.memberId, meetingId: args.meetingId, })) { throw new Error("You\'re marked as not coming to that meeting."); } }',
				],
				// The sessionless proof reads the plan only: the roll-aware check
				// belongs to the connector arm, and the asserted block never calls it.
				mustNotContainIn: [
					['if (args.proof === "asserted") {', "isMemberUnavailable"],
				],
			},
			{
				file: "slots-logic.ts",
				fn: "claimSlotCore",
				mustContain: [
					// The gates run through the shared function, with this slot's meeting
					// and the caller's proof; the forwarding is what a swap would drop.
					"await assertClaimActorGates(tx, { memberId: args.memberId, actorMemberId: args.actorMemberId, proof: args.proof, meetingId: slot.meetingId, });",
					"proof: args.proof,",
				],
				mustPrecede: [
					["await assertClaimActorGates(tx,", ".update(roleSlots)"],
				],
			},
			{
				// The expected-holder path (#1638) runs the same gates before it
				// compares holders, in `claimSlotCore`'s order (#1135).
				file: "slots-logic.ts",
				fn: "applyRoleOpExpectingHolder",
				mustContain: [
					'assertMeetingAccepts(pre.meetingStatus, "plan", PLAN_ACCEPTING_CANCELLED)',
					"await assertClaimActorGates(tx, { memberId: args.memberId as string, actorMemberId: args.actorMemberId, proof: args.proof, meetingId: pre.meetingId, });",
				],
				mustPrecede: [
					[
						'assertMeetingAccepts(pre.meetingStatus, "plan", PLAN_ACCEPTING_CANCELLED)',
						"await assertClaimActorGates(tx,",
					],
					[
						"await assertClaimActorGates(tx,",
						'assertMeetingAccepts(pre.meetingStatus, "plan")',
					],
					['assertMeetingAccepts(pre.meetingStatus, "plan")', '.for("update"'],
				],
			},
			{
				file: "slots-logic.ts",
				fn: "markComingOnSelfClaim",
				// The race half: a decline landing after the gate's read survives.
				mustContain: [
					'demoteFrom: args.proof === "asserted" ? ASK_ONLY_PLAN_FLOOR : HOLDER_CONFIRM_PLAN_FLOOR,',
				],
			},
		],
	},
	"slots.ts#confirmSlot": {
		handlerMustContain: [
			"await getSessionUser()",
			"sessionUserId: currentUser?.id ?? null",
			"confirmSlotCore(",
		],
		logic: [
			{
				file: "slots-logic.ts",
				fn: "confirmSlotCore",
				mustContain: [
					// The officer arm is session by construction (or the connector officer,
					// #1673, whose actor the core re-verifies); the holder arm is
					// the caller's proof or, with none, the session bound to the
					// HOLDER — never "session" for any other signed-in member.
					'const proof: WriteProof = grant.via === "officer" ? args.proof === "connector" ? "connector" : "session" : (args.proof ?? ((await sessionIsHolder(slot.clubId, args.sessionUserId, grant.holderMemberId,)) ? "session" : "asserted"));',
					'if (grant.via === "self" && proof === "asserted") { await lockMemberAttendance(tx, slot.meetingId, grant.holderMemberId); } if (grant.via === "self" && proof === "asserted" && (await isMemberNotComing(tx, { memberId: grant.holderMemberId, meetingId: slot.meetingId, }))) { throw new Error(SIGN_IN_REQUIRED_MESSAGE); }',
					'demoteFrom: proof === "asserted" ? ASK_ONLY_PLAN_FLOOR : (args.planFloor ?? HOLDER_CONFIRM_PLAN_FLOOR),',
				],
				mustPrecede: [
					[
						'proof === "asserted" && (await isMemberNotComing(',
						".update(roleSlots)",
					],
				],
				// A session proof is not
				// gated on the roll, so this core has no use for the roll-aware check.
				mustNotContain: ["isMemberUnavailable"],
			},
			{
				file: "slots-logic.ts",
				fn: "sessionIsHolder",
				mustContain: [
					"claimedActorMemberId: null",
					'actor?.proof === "session" && actor.memberId === holderMemberId',
				],
			},
			{
				file: "slots-logic.ts",
				fn: "confirmHeldClaimedSlots",
				// `setPlannedAttendance`'s route into the same gate (#908).
				mustContain: [
					"sessionUserId: null, selfMemberId: args.memberId, proof: args.proof,",
				],
			},
		],
	},
};

/** Collapse every whitespace run to one space, so a needle states a SHAPE and
 *  a reformat (Biome re-wrapping a ternary) does not read as a deletion. */
function collapse(text: string): string {
	return text.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")");
}

/**
 * Index just past the `'` or `"` string literal that opens at `i`, or `i + 1`
 * when `text[i]` opens neither. Escapes are skipped. Template literals are NOT
 * handled here: `braceBlock` walks them itself (its `inTemplateText` and
 * `templates` stack), because a template's `${ … }` is code.
 */
function skipQuoted(text: string, i: number): number {
	const quote = text[i];
	if (quote !== '"' && quote !== "'") return i + 1;
	for (let j = i + 1; j < text.length; j++) {
		if (text[j] === "\\") j++;
		else if (text[j] === quote) return j + 1;
	}
	return text.length;
}

/**
 * The brace-matched block whose `{` is at `open`, or null when it never closes.
 * Braces inside a string or template text do not count, so one in the asserted
 * block cannot end it early. A template's `${` opens a code brace, as in source.
 */
function braceBlock(text: string, open: number): string | null {
	let depth = 0;
	// Depths at which a template literal's `${` was opened, innermost last.
	const templates: number[] = [];
	let inTemplateText = false;
	for (let i = open; i < text.length; i++) {
		const c = text[i];
		if (inTemplateText) {
			if (c === "\\") i++;
			else if (c === "`") inTemplateText = false;
			else if (c === "$" && text[i + 1] === "{") {
				templates.push(depth++);
				inTemplateText = false;
				i++;
			}
			continue;
		}
		if (c === '"' || c === "'") {
			i = skipQuoted(text, i) - 1;
		} else if (c === "`") {
			inTemplateText = true;
		} else if (c === "{") {
			depth++;
		} else if (c === "}") {
			depth--;
			if (templates.length > 0 && templates[templates.length - 1] === depth) {
				templates.pop();
				inTemplateText = true;
			} else if (depth === 0) return text.slice(open, i + 1);
		}
	}
	return null;
}

/**
 * The `set: { … }` object inside a fn body's `onConflictDoUpdate({ … })`, or
 * null when there is none. Brace-matched rather than cut at the first `}`, so
 * a nested object cannot end the slice early and hide a column after it.
 */
function conflictSetObject(body: string): string | null {
	const upsert = body.indexOf("onConflictDoUpdate(");
	if (upsert === -1) return null;
	const at = body.indexOf("set:", upsert);
	const open = at === -1 ? -1 : body.indexOf("{", at);
	if (open === -1) return null;
	let depth = 0;
	for (let i = open; i < body.length; i++) {
		if (body[i] === "{") depth++;
		else if (body[i] === "}" && --depth === 0) return body.slice(open, i + 1);
	}
	return null;
}

/**
 * Why a POST fn is allowed to succeed without a session.
 *
 * - `fill-blank` — accepts an asserted identity only to fill an EMPTY value.
 *   ADR-0026's line: an unverified picker may fill a blank, and nothing else.
 * - `console-asserted` — Phase 2 debt. A role console (TMOD, Grammarian, Timer,
 *   Vote Counter) granting on an asserted role holder.
 *
 *   **#747 did NOT retire any of these, and that is the decision rather than an
 *   omission.** It bound the self-assert to the session where one EXISTS — a
 *   signed-in caller must now assert their own membership, and a session with no
 *   membership in this club is refused outright — but it deliberately left the
 *   session-LESS path alone, because the Toastmaster running the agenda from
 *   their phone with no account is the workflow ADR-0010 built and #747's
 *   grilling kept. What #747 removed is narrower and is not visible here: an
 *   asserted identity can no longer OVERRIDE a proven one.
 *
 *   **#752 retired exactly two, and the cut is inside one console rather than
 *   across the class.** `disqualifyCandidateFn` / `undoDisqualificationFn` now
 *   call `requireSignedInVoteCounter` and are swept by default; every other row
 *   still succeeds with no session, which is what this class asserts. The
 *   Ballot Counter console itself is NOT retired — its other five capabilities
 *   (open, close, tally, Table Topics capture, award set/clear) stay here, so a
 *   future sweep must not read "#752 shipped" as "the Vote Counter rows can
 *   go". Ruling on a named third party is the property that moved, not the
 *   console.
 *
 *   The class stays for the rest until a console genuinely requires a session,
 *   which is a product decision about the account-less role holder and not a
 *   refactor.
 * - `public-intake` — no SESSION and no asserted member id; a bounded write
 *   from a public link. Not "no identity at all", which was this line's first
 *   wording and was false for `joinBallot` (removed in #982): it took a typed
 *   name and looked it up club-scoped, returning the existing guest row when
 *   there was one (#765).
 *   The class is about where the identity comes from — a person typing their
 *   own name into an intake form — not about there being none.
 * - `pending-proof` — Phase 1 debt, flipped by its own child issue.
 */
type WriteProofClass =
	| "fill-blank"
	| "console-asserted"
	| "public-intake"
	| "pending-proof";

/**
 * The POST fns that are NOT `session`, each with the reason it is not.
 *
 * The 29 the #761 inventory found, less the five #762 retired and the two #752
 * retired, plus #866's request-access form and #880's Table Topics notes
 * editor: 26, and #763 retired the last five `pending-proof` rows — two to
 * `fill-blank`, three to the default `session` sweep — so 23, #984's
 * anonymous role feedback makes 24, and #982 deleting `joinBallot` makes 23
 * today (15 `console-asserted`, 3 `public-intake`, 5 `fill-blank`). Adding a row is a decision about a write's
 * trust model, not a way to get green — a genuinely session-less write that
 * turns up unclassified is a finding to report, not an entry to make.
 *
 * NOT exported, though #761 specified it as `export`: Biome's
 * `lint/suspicious/noExportsInTest` is an ERROR in this repo's gate, and CI's
 * `check` job runs it. Nothing needs the export — the Phase 1 children edit
 * these rows in place, and a `.test.ts` is not an import target.
 */
const WRITE_PROOF_EXCEPTIONS: Record<
	string,
	{ class: WriteProofClass; reason: string }
> = {
	// --- Phase 1: the slots child, RETIRED by #763 -------------------------
	// The honour-system sign-up sheet (ADR-0010). Claiming an open role for
	// yourself, and confirming one you hold, fill a blank — unless your answer
	// is `not_coming`. Their shapes are pinned in `SLOT_FILL_BLANK`.
	//
	// `releaseSlot`, `reassignSlot` and `updateSpeakerDetails` are gone from this
	// map: each calls `requireSessionActor` in its own handler, so the
	// default-`session` sweep covers them and a row here would only hide a gate
	// being deleted.
	"slots.ts#claimSlot": { class: "fill-blank", reason: "ADR-0026" },
	"slots.ts#confirmSlot": {
		class: "fill-blank",
		reason: "ADR-0026, holder arm; the officer arm needs an admin session",
	},

	// --- Phase 1: the attendance child, RETIRED by #762 ---------------------
	// A first answer fills a blank and frees nothing; changing or clearing one,
	// and the release arms, are what need a proven actor. Both survivors write a
	// rung an asserted roster pick is allowed to SET and not to CHANGE — the
	// seam refuses the overwrite with `SIGN_IN_REQUIRED_MESSAGE`.
	//
	// Their three siblings are gone from this map rather than reclassified, and
	// that is the retirement working: `clearPlannedAttendance`,
	// `clearAvailability` and `markUnavailableReleasing` each call
	// `requireSessionActor` in their own handler now, so the default-`session`
	// sweep covers them and a row here would only hide a gate being deleted.
	// `setPlannedAttendance` ALSO confirms the member's claimed roles when a
	// `coming` carries `confirmHeldRoles` (#908) — the holder-arm capability
	// `slots.ts#confirmSlot` has above, reached through `confirmSlotCore`. #763
	// gated both there, in one place, keyed on the `proof` this path passes;
	// `SLOT_FILL_BLANK` pins the forwarding.
	"attendance-plan.ts#setPlannedAttendance": {
		class: "fill-blank",
		reason:
			"ADR-0026 for the plan rung; its confirmHeldRoles slot confirm (#908) is confirmSlot's fill-blank holder arm, gated with it in confirmSlotCore (#763)",
	},
	"availability.ts#setAvailability": {
		class: "fill-blank",
		reason: "ADR-0026",
	},

	// --- Phase 1: the ballots child, RETIRED by #765 -----------------------
	// A first vote fills a blank; changing one is bound to the casting device,
	// or to the voting member's own session. Not the `setPlanStatus` shape the
	// other two rows take, so its fill-blank mode is checked through
	// `DEVICE_BOUND_FILL_BLANK` below rather than the plan-rung markers.
	"voting.ts#submitVote": {
		class: "fill-blank",
		reason: "ADR-0026, device-bound change",
	},

	// --- Phase 2: the role consoles (#747 / #752) ---------------------------
	// Each grants on a SELF-ASSERTED role holder — the meeting's TMOD,
	// Grammarian, Timer or Vote Counter. ADR-0010 called that interim; ADR-0026
	// puts a date on it.
	//
	// #747 landed and moved NONE of them, on purpose: it bound the self-assert to
	// the session where there is one (`resolveSelfAssertGrant`,
	// `meeting-authz-logic.ts`) and left the anonymous path untouched, so all
	// fifteen behind those three resolvers still succeed with no session. The
	// sixteenth, `timings.ts#recordTiming`, is not behind them at all — it
	// attributes through `resolveWriteActor` — so #747 could not have reached it
	// either way. See the class note above.
	"meetings.ts#updateMeeting": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"meetings.ts#updateWordOfTheDay": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	// #880: the Table Topics Master's editor, built on `updateWordOfTheDay`'s
	// exact model — same self-assert resolver shape, one column instead of three.
	"meetings.ts#updateTableTopicsNotes": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"slots.ts#addSpeakerSlot": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"slots.ts#removeSpeakerSlot": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"slots.ts#moveSpeakerSlot": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"slots.ts#moveEvaluatorSlot": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"minutes.ts#addTableTopics": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"minutes.ts#removeTableTopics": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"minutes.ts#moveTableTopics": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"minutes.ts#setMinutesAward": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"minutes.ts#clearMinutesAward": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"voting.ts#openVoteFn": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"voting.ts#closeVoteFn": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	// `voting.ts#disqualifyCandidateFn` and `voting.ts#undoDisqualificationFn`
	// were here until #752 and are now swept by DEFAULT — they call
	// `requireSignedInVoteCounter`, which is in SESSION_GATES below. Recorded as
	// a comment rather than silently absent because "the row is gone" and "the
	// row was never written" look identical, and re-adding either one would
	// waive the first console capability in this repo that genuinely requires a
	// session. They are the ONLY two rows the `console-asserted` class has ever
	// retired.
	"timings.ts#recordTiming": {
		class: "console-asserted",
		reason: "Phase 2 (#747 / #752)",
	},
	"timings.ts#listTableTopicsSpeakersForTimerFn": {
		class: "console-asserted",
		reason:
			"the Timer's Table Topics list (#1696): reads behind the same claimed-actor ladder as recordTiming, Phase 2 (#747 / #752)",
	},
	"timings.ts#addTableTopicsSpeakerAsTimerFn": {
		class: "console-asserted",
		reason:
			"the Timer's Table Topics add (#1696): the same claimed-actor ladder as recordTiming, Phase 2 (#747 / #752)",
	},
	"timings.ts#removeTableTopicsSpeakerAsTimerFn": {
		class: "console-asserted",
		reason:
			"the Timer's Table Topics remove (#1899): the same claimed-actor ladder as recordTiming, Phase 2 (#747 / #752)",
	},
	"timings.ts#moveTableTopicsSpeakerAsTimerFn": {
		class: "console-asserted",
		reason:
			"the Timer's Table Topics move (#1899): the same claimed-actor ladder as recordTiming, Phase 2 (#747 / #752)",
	},

	// --- Public intake ------------------------------------------------------
	// Carries no session and no asserted member id. Mints a row from a public
	// link, from a name the person types themselves, and is bounded. (The
	// ballot's `joinBallot` was the other one until #982 removed the ballot's
	// name step and the fn with it.)
	"guest-pipeline.ts#submitGuestBook": {
		class: "public-intake",
		reason: "bounded guest intake",
	},
	// The per-meeting guest book (#1690): same intake, same club lock and
	// per-club hourly new-guest cap through `resolveOrCreateBookGuest`; it
	// additionally writes nothing outside the meeting's sign-in window.
	"guest-pipeline.ts#submitMeetingGuestBook": {
		class: "public-intake",
		reason:
			"bounded guest intake for one meeting: shares the guest book's per-club hourly new-guest cap under the club lock; writes only inside the meeting's sign-in window (90 min before to 60 min after)",
	},
	// The one-tap sign-in (#1862): the sign-in request below, for a picked member.
	"picked-member-sign-in.ts#sendPickedMemberSignIn": {
		class: "public-intake",
		reason:
			"a sign-in request has no session by definition; mails only the address the club holds for an ACTIVE member of an open club (read server-side, never client-supplied), one send per member per 2 minutes and 5 per 24 hours, and every ineligible case answers the same bytes",
	},
	// The sign-in request (#1861): the same shape as /signin's magic-link send.
	"sign-in-request.ts#requestSignIn": {
		class: "public-intake",
		reason:
			"the sign-in request itself, so it has no session by definition; bounded by the per-IP and per-address limiters, and it mails only the named address",
	},
	// The guest RSVP (#1443): same shape as the guest book. Honeypot + minimum
	// fill time answered with a silent success; the identity half is
	// `resolveOrCreateBookGuest`, so the 30-new-guests-per-club-per-hour cap is
	// shared with the guest book and enforced under the club lock.
	"guest-rsvp.ts#submitGuestRsvp": {
		class: "public-intake",
		reason:
			"bounded guest RSVP intake: honeypot + client-measured fill time (a missing value counts as too fast); shares the guest book's per-club hourly new-guest cap under the club lock; refuses non-scheduled, past and >60-day-out meetings",
	},
	// The request-access form (#866). A prospect asks for a club or district
	// before any account exists, so there is no session to prove. What bounds
	// it, all in `access-requests-logic.ts`:
	//   - ADMISSION: a honeypot and a client-measured minimum fill time (both
	//     answered with a silent success); per 24h of created_at, a per-email,
	//     a global and a notification cap, counted and written under one
	//     advisory lock that is TRIED, never waited on (held after two short
	//     retries → "contended"), so
	//     concurrent posts can neither overshoot a cap nor queue on the pool;
	//   - DELIVERY: at most MAX_SENDS_PER_TICK request emails per poller tick;
	//   - ALERTS: one per reason per UTC day.
	// NOT bounded per client IP.
	"access-requests.ts#submitAccessRequest": {
		class: "public-intake",
		reason:
			"access-request intake: honeypot + fill time; per-email/global/notify admission caps per 24h under a try-lock (held after 2 short retries = contended); ≤MAX_SENDS_PER_TICK emails per poller tick; no per-IP cap (#866)",
	},
	// Anonymous role feedback, "love notes" (#984). Anyone with the meeting link
	// may leave a note, by the maintainer's decision (#981: honour system, as
	// #982 is for voting). There is nothing to prove because nothing is
	// CREDITED: the row stores no writer identity at all. What bounds it, all
	// in `role-feedback-logic.ts`: a window from the meeting's start to three
	// days after its scheduled end on the SERVER's clock; ≤500 chars per box;
	// 20 notes per recipient and 300 per meeting, counted under the club write
	// lock; archive-gated under that lock. Since #1021 the caller may NAME the
	// recipient (a member id) instead of pointing at an agenda row. The server
	// admits that member only if they belong to the MEETING's club, and only if
	// they are active unless the slot or Table Topics row they are named under
	// is theirs at this meeting (the agenda vouches). The role label is still
	// derived server-side from the chosen kind, never taken as text; the caps
	// count per recipient across every label, so naming changes none of them.
	"role-feedback.ts#leaveFeedback": {
		class: "public-intake",
		reason:
			"anonymous role feedback: no writer identity stored; the caller may name the recipient (#1021), admitted only as a member of the meeting's club and active unless the agenda row they are named under is theirs; label derived server-side from the role kind; server-clock window start → end + 3 days; ≤500 chars per box; ≤20 per recipient (across labels) and ≤300 per meeting counted under the club lock (pre-checked unlocked first); ≤60 per minute per client address in memory (salted hash, never stored); archive-gated under that lock (#984)",
	},
};

/**
 * POST fns that write nothing an actor could be credited for, and so are
 * outside the write-proof taxonomy entirely.
 *
 * Held APART from `WRITE_PROOF_EXCEPTIONS` on purpose. That map classifies the
 * trust model of a WRITE; a fn with no write has no trust model to classify,
 * and filing one there would put a fifth meaning into a four-class vocabulary
 * and inflate the count the issue pins.
 *
 * The bar for an entry is high and it is not "harmless": it is **mints no row,
 * mutates no row, and grants nothing that is not re-derived on read**.
 *
 * **Every entry is keyed to an OPEN issue**, the shape
 * `membership-pick-ordering.guard.test.ts`'s `FILED` uses: a waiver pointing at
 * a number somebody can close is a debt that has been FILED, which is the only
 * honest form. A waiver whose reason is only prose is a decision nobody
 * revisits.
 *
 * **EMPTY since #824, and that is the shape working.** It held exactly one fn,
 * `auth-context.ts#setActiveClub`, keyed to the issue that would decide it. #824
 * decided: the handler calls `await requireUser()` now, so the default-`session`
 * sweep covers it and a row here would only hide that gate being deleted — the
 * same reason #762's three retired rows left `WRITE_PROOF_EXCEPTIONS` outright
 * rather than being reclassified.
 *
 * Kept rather than deleted, with its bar and its issue-key rule intact. The next
 * session-less non-write POST wants this vocabulary to already exist, so that
 * the choice in front of its author is "which bucket" and not "invent one" —
 * inventing one is how a write ends up filed under a class that does not fit.
 * The two cases below are vacuous while it is empty; they are the shape an entry
 * must satisfy on the day one arrives, not a claim about today.
 */
const NON_WRITE_POSTS: Record<string, string> = {};

/**
 * Calls that PROVE a session: each reads the session itself and throws without
 * one, so a body containing one cannot be reached by an anonymous caller.
 *
 * NO `file:line` citations, and that is a correction. The first version of this
 * carried them, copied from #761's inventory at `78cba28`, under a comment
 * saying the test below "checks those citations still hold rather than trusting
 * the comment". It did not — nothing read them — and five of six were already
 * stale when the branch opened: `requireMembership :272` and
 * `requireSuperadmin :432` landed on comment lines, `requireClubRole :254` on a
 * `markImpersonatedWrite` call, and `requireMemberInClub :562-571` was really
 * at `:657-666`. A MEASURED claim that is actually ASSUMED is worse than no
 * claim, so what is recorded here now is the DELEGATION, which
 * {@link DERIVED_GATES} checks, and the disqualifying property, which
 * {@link FORBIDDEN_GATES} checks.
 */
const SESSION_GATES: string[] = [
	"requireUser",
	"requireSessionActor",
	// Module-private to `minutes.ts`, and the only `gateAdmin` in the tree.
	"gateAdmin",
	"requireMeetingTemplateEditor",
	// #910. The club-keyed sibling of the one above — same three gates, keyed on
	// a club instead of a meeting, for the Agendas page's writes. Admitted on
	// the same evidence: `DERIVED_GATES` checks it still calls `requireUser(`.
	"requireClubTemplateEditor",
	// #752. Admitted because it reads the session ITSELF and throws without one
	// before delegating — `DERIVED_GATES` checks the READ and
	// `DERIVED_GATE_REFUSALS` checks the THROW, which together are the whole
	// reason a name can be added here at all. Both halves are needed: this is
	// the only admitted gate that DELEGATES to one admitting anonymous callers,
	// so the read alone proves nothing. Its sibling
	// `requireVoteCounterCapability` is deliberately NOT admitted and must never
	// be: that one grants the anonymous Ballot Counter, which is the exemption
	// this guard exists to tell apart from a proven one.
	"requireSignedInVoteCounter",
];

/**
 * Gates that must NEVER be admitted, and the property that disqualifies each.
 *
 * The first four take a `userId` ARGUMENT, so each proves a session only when
 * that id came from one — a property of the call site, not of the name.
 * `requireMemberInClub` is worse: it takes a MEMBER id straight off the wire and
 * reads no session at all, which is precisely the asserted identity this guard
 * exists to tell apart. Both claims are checked below against `guards.ts`.
 *
 * `public-readers-archive-gate.guard.test.ts`'s `SESSION_GUARDS` used to list
 * `MemberInClub` and call a match there "the strongest exemption the sweep
 * grants". It was wrong there for the same reason it would be wrong here: five
 * POST writes were exempted from that archive sweep on that basis alone, two of
 * which (`claimSlot`, `reassignSlot`) had no archive check anywhere in their
 * chain. #825 removed it, gated those two, and pinned it out of that regex with
 * its own case (`SESSIONLESS_GUARDS`). The two files now agree.
 */
const FORBIDDEN_GATES: { call: string; why: string }[] = [
	{ call: "requireClubRole", why: "takes a userId argument" },
	{ call: "requireMembership", why: "takes a userId argument" },
	{ call: "requireClubAdminView", why: "takes a userId argument" },
	{ call: "requireSuperadmin", why: "takes a userId argument" },
	{
		call: "requireMemberInClub",
		why: "takes a MEMBER id off the wire and reads no session at all",
	},
];

/**
 * Where each admitted gate is defined, and the session read it must still
 * reach.
 *
 * Every entry in {@link SESSION_GATES} appears here — `requireUser` included,
 * whose own delegation to `getSessionUser` is the root the other three stand
 * on. A gate that keeps its exemption after losing its session read is the
 * failure mode that let `SELF_ASSERT_GUARDS` hide 14 endpoints in the archive
 * sweep next door, and checking is the only thing that stops it.
 */
const DERIVED_GATES: { call: string; file: string; mustCall: string }[] = [
	{ call: "requireUser", file: "guards.ts", mustCall: "getSessionUser(" },
	{ call: "gateAdmin", file: "minutes.ts", mustCall: "requireUser(" },
	{
		call: "requireMeetingTemplateEditor",
		file: "meeting-templates-logic.ts",
		mustCall: "requireUser(",
	},
	{
		call: "requireClubTemplateEditor",
		file: "meeting-templates-logic.ts",
		mustCall: "requireUser(",
	},
	{
		call: "requireSessionActor",
		file: "write-actor-logic.ts",
		mustCall: "getSessionUser(",
	},
	{
		call: "requireSignedInVoteCounter",
		file: "guards.ts",
		mustCall: "getSessionUser(",
	},
];

/**
 * Gates whose exemption also rests on what they do with the session they read,
 * not only on reading one.
 *
 * {@link DERIVED_GATES} above checks the READ. For most entries that is the
 * whole claim, because the read IS the gate — `requireUser` has nothing else in
 * it. `requireSignedInVoteCounter` is different: it reads, and then DELEGATES to
 * a gate that admits an anonymous caller, so the refusal in between is the only
 * thing separating the two. Deleting that one line leaves `getSessionUser(`
 * sitting in the body, so `DERIVED_GATES` passes, `GATE_CALL` still matches the
 * name in both handlers so the sweep passes, and `voting-authz.guard.test.ts`
 * reads only `voting.ts` so it passes too — re-admitting every anonymous caller
 * to a gate three guard files trust as session-proving. MEASURED: that deletion
 * left this whole file green before this block existed, and the only red was the
 * DB-backed integration suite, which `describe.skipIf(!hasTestDb)` removes
 * entirely from a `bun run test` with no `TEST_DATABASE_URL`.
 *
 * The throw is asserted by its MESSAGE constant rather than a bare `throw`,
 * because the message is the wire format the console renders too — a gate that
 * throws something else has broken the other half of the same policy.
 */
const DERIVED_GATE_REFUSALS: {
	call: string;
	file: string;
	mustContain: string;
}[] = [
	{
		call: "requireSignedInVoteCounter",
		file: "guards.ts",
		mustContain: "throw new Error(RULING_NEEDS_SESSION_MESSAGE)",
	},
];

/**
 * A gate call that is actually AWAITED.
 *
 * The `await` is not decoration, and the first version of this regex did not
 * require it. MEASURED during #762's review: replacing
 * `await requireSessionActor({ clubId: meeting.clubId });` with
 * `void requireSessionActor({ clubId: meeting.clubId }).catch(() => {});` in
 * `clearPlannedAttendance` left 198 files and 3255 server tests green, plus
 * typecheck and biome — the refusal became an unhandled rejection and the
 * write went ahead. Deleting the call outright WAS caught, so the guard was
 * catching the careless edit and missing the plausible one.
 *
 * Every real gate call in `src/server` is `await <gate>(` today (68 + 60 + 11
 * `requireUser`, 8 `requireMeetingTemplateEditor`, 3 each of
 * `requireSessionActor` and `gateAdmin`), so requiring it costs nothing and
 * closes the shape. Comment-blind, so the prose that names these functions is
 * not a gate.
 */
const GATE_CALL = new RegExp(`await\\s+(?:${SESSION_GATES.join("|")})\\s*\\(`);

/** A seam invoked with the shared db client — `setPlanStatus(db, {`,
 *  `clearPlanStatus(db, {`, `releaseSlotsAndMarkUnavailable(db, {`. It is the
 *  shape every write in these modules takes, and `loadMeeting`-style reads use
 *  `db.select(` instead, so it marks the point a gate must already have run. */
const DB_WRITE_CALL = "(db, ";

/**
 * `<file>#<Name>` → its comment-blind body, for every POST server fn.
 *
 * Two narrowings, both deliberate and both worth stating because the header
 * above describes the candidate set as "every `createServerFn` under
 * `src/server/`" and this is what that actually means:
 *
 *  - **`readdirSync` is NOT recursive**, so `src/server/mcp/` is out of scope.
 *    That surface authenticates on a bearer token rather than a session
 *    (`mcp/authz-logic.ts`) and `mcp-pending-lifecycle.guard.test.ts` is its
 *    sweep; classifying it by session gates would be the wrong question.
 *  - **`*-logic.ts` is excluded.** Those modules are the db-touching seams that
 *    `server-modules.guard.test.ts` forbids from exporting `createServerFn`s at
 *    all, so the set is empty by construction. `POST fns live only in the files
 *    this sweep reads` below checks that rather than trusting it — otherwise a
 *    POST fn landing in a `-logic.ts` would drop out silently, which is exactly
 *    the shape this guard exists to catch.
 *
 * Fails CLOSED on the method: anything that is not a readable `"GET"` is a
 * candidate. A declaration naming no method reports `"UNKNOWN"`
 * (`serverFnDeclarations`), and skipping what cannot be read is how a sweep
 * loses an endpoint to a declaration STYLE.
 */
function postServerFns(): Map<string, string> {
	const out = new Map<string, string>();
	for (const file of serverFiles()) {
		for (const decl of serverFnDeclarations(
			readSource(resolve(SERVER, file)),
		)) {
			if (decl.method === "GET") continue;
			out.set(`${file}#${decl.name}`, decl.body);
		}
	}
	return out;
}

/** The non-test, non-`-logic` modules directly under `src/server`. */
function serverFiles(): string[] {
	return readdirSync(SERVER)
		.filter(
			(f) =>
				f.endsWith(".ts") && !f.includes(".test.") && !f.endsWith("-logic.ts"),
		)
		.sort();
}

const POST_FNS = postServerFns();

describe("write-proof classification of every POST server fn (#761)", () => {
	// Vacuity: a walk that finds nothing passes every assertion below, and a
	// derivation that silently stops matching is indistinguishable from a clean
	// sweep. Both floors are well under today's counts and well over zero.
	it("finds the POST server fns at all", () => {
		expect(POST_FNS.size).toBeGreaterThan(100);
	});

	it("POST fns live only in the files this sweep reads", () => {
		// The exclusion above is safe only while it is EMPTY. A `createServerFn`
		// in a `-logic.ts` would be invisible here and would violate
		// `server-modules.guard.test.ts` at the same time, so this is a
		// belt-and-braces check on a set that should never grow.
		const strays: string[] = [];
		for (const f of readdirSync(SERVER)) {
			if (!f.endsWith("-logic.ts")) continue;
			for (const decl of serverFnDeclarations(readSource(resolve(SERVER, f)))) {
				strays.push(`${f}#${decl.name}`);
			}
		}
		expect(
			strays,
			`A createServerFn in a *-logic.ts module is invisible to this sweep and unclassifiable: ${strays.join(", ")}. Move it to its server-fn module (server-modules.guard.test.ts has the reason).`,
		).toEqual([]);
	});

	it("finds default-`session` fns to check, not only exceptions", () => {
		const defaults = [...POST_FNS.keys()].filter(
			(k) => !(k in WRITE_PROOF_EXCEPTIONS) && !(k in NON_WRITE_POSTS),
		);
		expect(defaults.length).toBeGreaterThan(50);
	});

	it("every POST server fn proves a session or is classified", () => {
		const offenders: string[] = [];
		for (const [key, body] of POST_FNS) {
			if (key in WRITE_PROOF_EXCEPTIONS || key in NON_WRITE_POSTS) continue;
			if (GATE_CALL.test(body)) continue;
			offenders.push(key);
		}
		expect(
			offenders,
			`These POST server fns succeed with NO session and are not classified: ${offenders.join(", ")}.\n` +
				`Add a session gate (${SESSION_GATES.join(" / ")}), or classify it in WRITE_PROOF_EXCEPTIONS with a reason.\n` +
				`A gate that takes a userId ARGUMENT (requireClubRole, requireMembership, requireClubAdminView, requireSuperadmin) does not count, and requireMemberInClub reads no session at all.`,
		).toEqual([]);
	});

	it("a session gate is AWAITED and runs before the write it guards", () => {
		// Two failure shapes the presence check above cannot see, both measured:
		// a gate whose rejection is swallowed (`void …catch()`), and a gate that
		// runs after the write has already landed. The first is handled by
		// GATE_CALL requiring `await` — see its note. This is the second.
		//
		// Behaviourally invisible, like everything else about these handlers: a
		// `createServerFn` body cannot be invoked in vitest, so nothing but the
		// source can see the ORDER. The same reason `attendance-plan-authz` pins
		// the archive gate's position rather than executing it.
		const offenders: string[] = [];
		for (const [key, body] of POST_FNS) {
			if (key in WRITE_PROOF_EXCEPTIONS || key in NON_WRITE_POSTS) continue;
			const gate = body.search(GATE_CALL);
			// No gate at all is the assertion above's finding, not this one's.
			if (gate === -1) continue;
			const write = body.indexOf(DB_WRITE_CALL);
			if (write !== -1 && write < gate) offenders.push(key);
		}
		expect(
			offenders,
			`These POST server fns reach a db seam before their session gate: ${offenders.join(", ")}.\n` +
				`A gate that runs after the write refuses nothing — move it above the first \`${DB_WRITE_CALL}\` call.`,
		).toEqual([]);
	});

	it("every exception names a server fn that exists", () => {
		const stale = Object.keys(WRITE_PROOF_EXCEPTIONS).filter(
			(k) => !POST_FNS.has(k),
		);
		expect(
			stale,
			`These WRITE_PROOF_EXCEPTIONS keys match no POST createServerFn: ${stale.join(", ")}.\n` +
				`A stale key is a waiver with nothing under it — the fn was renamed, moved, or turned into a GET, and whatever replaced it is now unclassified. Re-point the key or delete it.`,
		).toEqual([]);
	});

	it("every exception carries a reason", () => {
		const blank = Object.entries(WRITE_PROOF_EXCEPTIONS)
			.filter(([, v]) => v.reason.trim() === "")
			.map(([k]) => k);
		expect(
			blank,
			`These WRITE_PROOF_EXCEPTIONS entries have an empty reason: ${blank.join(", ")}. The reason is the whole value of the map — without it the entry records that somebody once decided, not what they decided.`,
		).toEqual([]);
	});

	it("every non-write POST carries a reason too", () => {
		const blank = Object.entries(NON_WRITE_POSTS)
			.filter(([, v]) => v.trim() === "")
			.map(([k]) => k);
		expect(blank).toEqual([]);
		const stale = Object.keys(NON_WRITE_POSTS).filter((k) => !POST_FNS.has(k));
		expect(
			stale,
			`NON_WRITE_POSTS names no such fn: ${stale.join(", ")}`,
		).toEqual([]);
	});

	it("every `fill-blank` exception actually writes in fill-blank mode", () => {
		// The class is a CLAIM about the handler, and until #762 nothing checked
		// any of the four. That is not hypothetical: replacing
		// `setPlannedAttendance`'s `if (proof === "asserted" && …)` with
		// `if (false)` was measured against this branch and left every other suite
		// in the repo GREEN — a `createServerFn` body cannot be invoked in vitest,
		// so the fill-blank decision of the two fns that make it is reachable by
		// source text and nothing else (CODING_STANDARDS.md, "WRITES are closed
		// too").
		//
		// BOTH halves, because each is deletable while the other stands. Without
		// the branch, a fn that still names `onlyIfAbsent: true` takes it on no
		// path; without the write mode, a fn that still reads the proof does
		// nothing with the answer. Either one alone re-opens #699 on that
		// endpoint, silently, with this map still calling it `fill-blank`.
		const offenders: string[] = [];
		for (const [key, { class: cls }] of Object.entries(
			WRITE_PROOF_EXCEPTIONS,
		)) {
			if (cls !== "fill-blank") continue;
			// The ballot's and the slots' fill-blank modes are different
			// constructions, checked by their own cases below. Skipping them HERE
			// is safe only because those cases fail when a row is missing from
			// `DEVICE_BOUND_FILL_BLANK` / `SLOT_FILL_BLANK`.
			if (key in DEVICE_BOUND_FILL_BLANK || key in SLOT_FILL_BLANK) continue;
			let body = POST_FNS.get(key) ?? "";
			const seam = FILL_BLANK_SEAMS[key];
			if (seam) {
				if (!body.includes(`${seam.fn}(`)) {
					offenders.push(`${key} (does not call ${seam.fn})`);
				}
				body = namedFunctionBody(
					readSource(resolve(SERVER, seam.file)),
					seam.fn,
				);
			}
			if (!body.includes('proof === "asserted"')) {
				offenders.push(`${key} (never branches on the proof)`);
			}
			if (!body.includes("onlyIfAbsent: true")) {
				offenders.push(`${key} (never asks the seam for a fill-blank write)`);
			}
		}
		expect(
			offenders,
			`A \`fill-blank\` row claims the fn admits an asserted caller ONLY to fill an empty value (ADR-0026): ${offenders.join(", ")}.\n` +
				`It must branch on the resolved proof AND pass \`onlyIfAbsent: true\` to setPlanStatus on the asserted path. ` +
				`Re-classify the row rather than deleting this assertion — an unproven write that overwrites is what #699 was.`,
		).toEqual([]);
	});

	it("every device-bound `fill-blank` row still binds a change to the device or the member's session (#765)", () => {
		// `castVote` is a public endpoint and its handler cannot be invoked in
		// vitest; the integration suite exercises the rule but skips with no
		// test database. So the construction is pinned in source too, in the
		// three places deleting it would re-open #765: the handler must hand the
		// session to `castVote`, `castVote` must put the device check on its
		// ON CONFLICT UPDATE, and the session arm must admit only a PROVEN
		// session bound to the voter, never the asserted arm.
		//
		// MEASURED (#765 review), each KILLED by this file alone with
		// `scripts/mutate.sh`: the no-token arm flipped to `sql\`true\``;
		// `ownSession` forced true at the spread (`|| true`) and at the
		// declaration (`|| true`, `true ||`); and `deviceToken` added to the
		// `set` object, shorthand and keyed. A presence-only check caught none of
		// them, because each keeps every identifier it looked for.
		const fillBlank = Object.entries(WRITE_PROOF_EXCEPTIONS)
			.filter(([, v]) => v.class === "fill-blank")
			.map(([k]) => k);
		expect(fillBlank).toContain("voting.ts#submitVote");
		const offenders: string[] = [];
		for (const [key, spec] of Object.entries(DEVICE_BOUND_FILL_BLANK)) {
			expect(
				fillBlank,
				`${key} is in DEVICE_BOUND_FILL_BLANK but not classified fill-blank`,
			).toContain(key);
			const handler = POST_FNS.get(key) ?? "";
			for (const needle of spec.handlerMustContain) {
				if (!handler.includes(needle)) offenders.push(`${key} (${needle})`);
			}
			for (const check of spec.logic) {
				const body = namedFunctionBody(
					readSource(resolve(SERVER, check.file)),
					check.fn,
				);
				const flat = collapse(body);
				for (const needle of check.mustContain) {
					if (!flat.includes(collapse(needle))) {
						offenders.push(`${check.file}#${check.fn} (${needle})`);
					}
				}
				if (check.setMustNotContain) {
					const set = conflictSetObject(body);
					if (set === null) {
						offenders.push(
							`${check.file}#${check.fn} (no onConflictDoUpdate set: { … } found to check)`,
						);
					} else {
						for (const forbidden of check.setMustNotContain) {
							if (new RegExp(`\\b${forbidden}\\b`).test(set)) {
								offenders.push(
									`${check.file}#${check.fn} (onConflictDoUpdate set rewrites ${forbidden})`,
								);
							}
						}
					}
				}
			}
		}
		expect(
			offenders,
			`A device-bound fill-blank write must refuse a change from any other device unless the voting member's own session sent it (ADR-0026, #765). Missing: ${offenders.join(", ")}.`,
		).toEqual([]);
	});

	it("every slot `fill-blank` row still refuses an asserted caller who is not filling a blank (#763)", () => {
		// The gates are executed by the integration suites, but those SKIP with
		// no test database. So the shape is pinned in source too, where it holds
		// with or without one. Shapes, not names, whitespace-collapsed:
		// `|| true`, a flipped `===`, an `&&` turned `||`, or the gate moved after
		// the write each keep every identifier and break a needle.
		const fillBlank = Object.entries(WRITE_PROOF_EXCEPTIONS)
			.filter(([, v]) => v.class === "fill-blank")
			.map(([k]) => k);
		const offenders: string[] = [];
		for (const [key, spec] of Object.entries(SLOT_FILL_BLANK)) {
			expect(
				fillBlank,
				`${key} is in SLOT_FILL_BLANK but not classified fill-blank`,
			).toContain(key);
			const handler = collapse(POST_FNS.get(key) ?? "");
			for (const needle of spec.handlerMustContain) {
				if (!handler.includes(collapse(needle)))
					offenders.push(`${key} (${needle})`);
			}
			for (const check of spec.logic) {
				const flat = collapse(
					namedFunctionBody(readSource(resolve(SERVER, check.file)), check.fn),
				);
				for (const needle of check.mustContain) {
					if (!flat.includes(collapse(needle))) {
						offenders.push(`${check.file}#${check.fn} (${needle})`);
					}
				}
				for (const [first, then] of check.mustPrecede ?? []) {
					const a = flat.indexOf(collapse(first));
					const b = flat.indexOf(collapse(then));
					if (a === -1 || b === -1 || a > b) {
						offenders.push(
							`${check.file}#${check.fn} (${first} must run before ${then})`,
						);
					}
				}
				for (const forbidden of check.mustNotContain ?? []) {
					if (flat.includes(forbidden)) {
						offenders.push(
							`${check.file}#${check.fn} (must not use ${forbidden})`,
						);
					}
				}
				for (const [open, forbidden] of check.mustNotContainIn ?? []) {
					const at = flat.indexOf(collapse(open));
					const block =
						at === -1 ? null : braceBlock(flat, at + collapse(open).length - 1);
					if (block === null || block.includes(forbidden)) {
						offenders.push(
							`${check.file}#${check.fn} (the ${open} block must exist and not use ${forbidden})`,
						);
					}
				}
			}
		}
		expect(
			offenders,
			`An unverified name-pick may fill a slot blank and nothing else (ADR-0026, #763): no claim for another member (bar the TMOD), and no claim or confirm over the member's own not_coming. Missing: ${offenders.join(", ")}.`,
		).toEqual([]);
	});

	it("the slot writes that take a role away need a session, not a row here (#763)", () => {
		// The retirement, pinned: a row coming back would drop each from the
		// default sweep, and its `requireSessionActor` could then be deleted
		// with every suite green.
		for (const fn of ["releaseSlot", "reassignSlot", "updateSpeakerDetails"]) {
			const key = `slots.ts#${fn}`;
			expect(POST_FNS.has(key), `${key} is no longer a POST fn`).toBe(true);
			expect(Object.keys(WRITE_PROOF_EXCEPTIONS)).not.toContain(key);
			expect(Object.keys(NON_WRITE_POSTS)).not.toContain(key);
			expect(POST_FNS.get(key)).toMatch(GATE_CALL);
		}
	});

	it("setActiveClub is swept by default, not waived (#824)", () => {
		// The regression this change can ship is not the gate being deleted — the
		// default sweep above already catches that, and it was measured doing so.
		// It is the WAIVER coming back: re-adding an `auth-context.ts#setActiveClub`
		// row to either map drops the fn from that sweep, and the gate can then be
		// removed with every suite green. That is the state #824 closed, so it is
		// the state worth pinning.
		//
		// Both maps, because either one silences the sweep, and the fn's presence
		// in POST_FNS first: a rename would make the two absence assertions pass
		// by describing nothing.
		//
		// `Object.keys(…)` + `not.toContain`, NOT `not.toHaveProperty`. The key
		// carries dots (`auth-context.ts#…`) and `toHaveProperty` reads a dotted
		// string as a PATH, so its absence half can be satisfied by the traversal
		// failing rather than by the waiver being gone — a false pass in exactly
		// the direction that matters here.
		const key = "auth-context.ts#setActiveClub";
		expect(
			POST_FNS.has(key),
			`${key} is no longer a POST createServerFn. #824 gated it on a session; re-point this case rather than deleting it.`,
		).toBe(true);
		expect(
			Object.keys(WRITE_PROOF_EXCEPTIONS),
			`${key} writes a cookie and no row, so it has no write trust model to classify. #824 gated it on requireUser instead — do not waive it back.`,
		).not.toContain(key);
		expect(
			Object.keys(NON_WRITE_POSTS),
			`${key} was this map's only entry until #824 gated it. A row here exempts it from the default sweep above, so the gate could then be deleted with every suite green — which is the state #824 closed.`,
		).not.toContain(key);
	});

	it("holds exactly the 31 exceptions: 24 left after #762 and #752, plus #866 and #880, less #763's three, plus #1443's guest RSVP, plus #1690's meeting guest book, plus #1696's two Timer Table Topics fns, plus #1861, #1862 and #1899's Timer remove and move", () => {
		// The count is pinned, not just the shape. A twenty-fifth arriving
		// silently is the thing to notice — either a new session-less write, or a
		// child issue's row landing without its sibling being retired.
		//
		// #762 moved five of the eleven `pending-proof` rows the #761 inventory
		// found: two became `fill-blank` and three left the map entirely for the
		// default `session` sweep. `fill-blank` is counted from here on, because a
		// class that is in the vocabulary and in nobody's total is a class a row
		// can be parked in without moving any number anyone reads.
		//
		// #752 then took two `console-asserted` rows — the disqualify pair, which
		// now require a session — so that class reads 14 rather than 16. It is
		// the first time this class has shrunk, and the pair is the whole of it:
		// the other five Ballot Counter capabilities are still here, so a drop to
		// 9 would mean the console went with them.
		//
		// #866 added one `public-intake` row, the request-access form, so that
		// class reads 3 and the total 25.
		//
		// #880 added one `console-asserted` row, the Table Topics Master's notes
		// editor, modelled on `updateWordOfTheDay`: that class reads 15 and the
		// total 26.
		//
		// #765 moved the ballot row from `pending-proof` to `fill-blank`: a first
		// vote fills a blank, a change is bound to the casting device. Total
		// unchanged.
		//
		// #984 added one `public-intake` row, anonymous role feedback, so that
		// class reads 4 and the total 24.
		//
		// #763 retired the class: `claimSlot` and `confirmSlot` to `fill-blank`,
		// and `releaseSlot`, `reassignSlot`, `updateSpeakerDetails` out of the map
		// to the default `session` sweep. `pending-proof` stays counted at ZERO,
		// so a row parked there again moves a number somebody reads.
		//
		// #982 deleted `joinBallot`, the ballot's name step, and its
		// `public-intake` row with it: that class reads 3 and the total 23.
		//
		// #1443's guest RSVP and #1690's per-meeting guest book are two more
		// `public-intake` rows: that class reads 5 and the total 25.
		//
		// #1696's two Timer Table Topics fns are `console-asserted`: 17 and 27.
		//
		// #1861's sign-in request is one more `public-intake` row: 6 and 28.
		//
		// #1862's one-tap sign-in is one more `public-intake` row: 7 and 29.
		//
		// #1899's Timer remove and move are `console-asserted`: 19 and 31.
		const byClass = (c: WriteProofClass) =>
			Object.values(WRITE_PROOF_EXCEPTIONS).filter((v) => v.class === c).length;
		expect({
			total: Object.keys(WRITE_PROOF_EXCEPTIONS).length,
			pendingProof: byClass("pending-proof"),
			consoleAsserted: byClass("console-asserted"),
			publicIntake: byClass("public-intake"),
			fillBlank: byClass("fill-blank"),
		}).toEqual({
			total: 31,
			pendingProof: 0,
			consoleAsserted: 19,
			publicIntake: 7,
			fillBlank: 5,
		});
	});
});

describe("the session gates themselves (#761)", () => {
	it("never admits a gate that does not read the session itself", () => {
		// Each of these is a plausible-looking addition that would exempt every
		// caller BY NAME rather than by proof — which is how 14 endpoints hid
		// behind `SELF_ASSERT_GUARDS` in the archive sweep next door.
		for (const f of FORBIDDEN_GATES) {
			expect(
				SESSION_GATES,
				`${f.call} ${f.why}, so it does not prove a session on its own.`,
			).not.toContain(f.call);
		}
	});

	it("the forbidden gates really are what this says they are", () => {
		// The claims in FORBIDDEN_GATES, CHECKED rather than asserted in prose —
		// the correction #761's review forced, after five of six `file:line`
		// citations here turned out to be stale under a comment claiming a test
		// verified them.
		//
		// Reads the DECLARATION, sliced to its own end: a whole-file grep would be
		// satisfied by a neighbour, which is the #565 shape.
		const guards = readSource(resolve(SERVER, "guards.ts"));
		for (const f of FORBIDDEN_GATES) {
			const decl = namedFunctionBody(guards, f.call);
			if (f.call === "requireMemberInClub") {
				// The strongest claim in this file, and the one that most needs to be
				// a test: "reads no session at all". If this fn ever gains one, the
				// reason it is forbidden evaporates and the sentence above becomes a
				// lie that nothing catches.
				expect(
					decl,
					`requireMemberInClub now reads the session. The whole reason it is forbidden from SESSION_GATES is that it does not — re-decide, do not just delete the row.`,
				).not.toMatch(/getSessionUser\(|requireUser\(/);
			} else {
				// "Takes a userId argument" — the property that makes the name
				// insufficient. Checked on the signature, which is the first line of
				// the slice.
				expect(
					decl.slice(0, decl.indexOf(")") + 1),
					`${f.call} no longer takes a userId argument, so the reason it is forbidden from SESSION_GATES has changed. Re-decide rather than editing the comment.`,
				).toContain("userId: string");
			}
		}
	});

	it("each session gate really reads the session", () => {
		// Every gate's delegation, checked against its own DECLARATION rather than
		// a fixed-width window. The first version read `src.slice(at, at + 900)`,
		// which crosses declaration boundaries — the #565 over-capture shape, in
		// the very check that validates the gates: a neighbour's `requireUser`
		// would have satisfied it for a gate that had lost its own.
		//
		// Comment-blind, because this is a "must BE present" assertion and a
		// comment naming `requireUser` would satisfy a raw read after the call was
		// deleted.
		for (const g of DERIVED_GATES) {
			const decl = namedFunctionBody(
				readSource(resolve(SERVER, g.file)),
				g.call,
			);
			expect(
				decl,
				`${g.call} (${g.file}) no longer calls ${g.mustCall} — it is in SESSION_GATES claiming to read the session and throw without one, and every POST fn behind it is exempt on that claim.`,
			).toContain(g.mustCall);
		}
	});

	// The other half of the claim, for the gates that DELEGATE. See
	// DERIVED_GATE_REFUSALS: reading the session is not a gate unless something
	// is done with the answer, and for `requireSignedInVoteCounter` the thing
	// done with it is one line that every other guard in the tree is blind to.
	it("a delegating gate still REFUSES when there is no session", () => {
		for (const g of DERIVED_GATE_REFUSALS) {
			const decl = namedFunctionBody(
				readSource(resolve(SERVER, g.file)),
				g.call,
			);
			expect(
				decl,
				`${g.call} (${g.file}) reads the session but no longer refuses without one — it delegates to a gate that admits an anonymous caller, so this line is the whole of its exemption. Every POST fn behind it is classified session-proving on this claim.`,
			).toContain(g.mustContain);
		}
	});

	it("requireUser still throws the message the client matches", () => {
		// `SIGN_IN_REQUIRED_MESSAGE` IS the wire format (see `#/lib/write-proof`):
		// an Error subclass does not survive a createServerFn round trip, so the
		// "Sign in" toast action recognises the refusal by its text. If
		// `requireUser` stops raising exactly this, every refusal it produces
		// degrades to a plain toast with nothing failing.
		//
		// INTERPOLATED, not restated. A literal here would false-FAIL on a reword
		// that both sides made together, which is the failure that teaches people
		// to edit the guard instead of reading it.
		expect(
			namedFunctionBody(
				readSource(resolve(SERVER, "guards.ts")),
				"requireUser",
			),
		).toContain(`throw new Error("${SIGN_IN_REQUIRED_MESSAGE}")`);
	});
});

/**
 * The one server fn that PERMANENTLY deletes other people's records (#914).
 *
 * The default sweep above already proves it reads a session. That is not the
 * whole claim: any signed-in member passes `requireUser()`, and this fn deletes
 * a whole club and every Person only it held. So it must ALSO be superadmin-gated,
 * on the session's own id, BEFORE the delete runs — the order matters, because a
 * gate that runs after the destructive call is decoration.
 *
 * This is THE pin on who may run the delete. `deleteClubPermanently` trusts its
 * caller, and a `createServerFn` cannot be invoked from vitest, so no
 * integration test exercises the refusal: `delete-club-permanently
 * .integration.test.ts` only proves `requireSuperadmin` itself refuses a
 * non-superadmin. Losing this case loses the only check that the fn calls it.
 */
describe("deleteConsoleClub is superadmin-only (#914)", () => {
	const body = serverFnBody(
		readSource(resolve(SERVER, "onboarding.ts")),
		"deleteConsoleClub",
	);

	it("is a POST", () => {
		expect(body).toContain('createServerFn({ method: "POST" })');
	});

	it("runs requireUser, then requireSuperadmin on that user, before the delete", () => {
		const session = body.indexOf("const currentUser = await requireUser();");
		const superadmin = body.indexOf("await requireSuperadmin(currentUser.id);");
		const del = body.indexOf("deleteClubPermanently(");
		expect(session, "requireUser() is gone").toBeGreaterThan(-1);
		expect(
			superadmin,
			"requireSuperadmin(currentUser.id) is gone",
		).toBeGreaterThan(-1);
		expect(del, "the fn no longer calls deleteClubPermanently").toBeGreaterThan(
			-1,
		);
		expect(session).toBeLessThan(superadmin);
		expect(superadmin).toBeLessThan(del);
	});
});

describe("braceBlock ignores braces in strings and template text (#1343)", () => {
	it("matches the real closing brace", () => {
		const src = "x { a: \"}\", b: '{', c: `}${ { d: 1 } }}` } tail";
		expect(braceBlock(src, src.indexOf("{"))).toBe(
			"{ a: \"}\", b: '{', c: `}${ { d: 1 } }}` }",
		);
	});
	it("is null when the block never closes", () => {
		expect(braceBlock('{ a: "}"', 0)).toBeNull();
	});
});
