/**
 * Wiring guard for the public archive gate (#544).
 *
 * `public-readers-archive-gate.integration.test.ts` proves each gated SEAM
 * refuses an archived club. It cannot prove the `createServerFn` handlers
 * actually CALL those seams — a handler body needs the Start runtime, so no
 * test in this repo can execute one. That is the same blind spot #319 shipped
 * through: `VisitCta` and `AboutClub` were both well covered and the bug was in
 * neither, because the defect was the expression at the CALL SITE.
 *
 * Here the gap is unusually easy to fall into, because the safe and the unsafe
 * function are INTERCHANGEABLE:
 *
 *     resolveMeetingKey(clubId, key)        // no archive check
 *     resolvePublicMeetingKey(clubId, key)  // archive-gated
 *
 * Identical signatures, identical return type. Swapping one for the other
 * typechecks, passes lint, and leaves all 14 integration cases green — they
 * exercise the seam directly and never touch the handler. The same holds for
 * `listRoleDefinitions` vs `loadPublicClubRoles` and for the two extractions
 * this change made (`loadPublicClubRoster`, `loadPublicUpcomingMeetings`), whose
 * whole point was to move a query somewhere a test can reach.
 *
 * So this guard pins the wiring: every PUBLIC server fn below must call its
 * gated seam, and must not call the ungated sibling.
 *
 * READ MODE — TWO readers, one per assertion class. This file holds both, and
 * `src/test/guard-source.ts` says each class needs the opposite reader:
 *
 *   · "must CALL x" (positive) → `readStripped`. A comment naming the function
 *     satisfies a raw `toContain`, so a handler could be rewired to the ungated
 *     call while a comment above it still said `loadPublicClubRoster` and a raw
 *     read would report clean. Comment-blind closes that false PASS.
 *   · "must NOT call y" (negative) → `readRaw`. Stripping only DELETES text, and
 *     the stripper is a lexer, not a parser: it does not track string/template
 *     literals, so a `//` inside one blanks the rest of that line and could
 *     erase a real offending call from the text being searched. That is a false
 *     PASS on the half that exists to catch the regression.
 *
 * Blanket-applying either reader is the bypass #502 shipped twice in one branch,
 * in both directions.
 *
 * Mutation record, corrected. The first version of this note claimed a rewire to
 * `resolveMeetingKey` verified the NEGATIVE class. It does not: that rewire also
 * removes the gated call, so it trips the POSITIVE assertion first, and when both
 * lived in one `it` the negative never ran. The note was demonstrating the
 * positive class twice and calling it two. The classes now live in separate `it`
 * cases so neither can mask the other, and the mutation that actually reaches
 * the negative is a FALLBACK — a body that calls the gated seam and then falls
 * back to the ungated sibling (`gated ?? await resolveMeetingKey(...)`), which
 * satisfies the positive and must still fail.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	readSource,
	serverFnBody,
	serverFnDeclarations,
	stripComments,
	TOP_LEVEL_BOUNDARY,
} from "#/test/guard-source";

const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(SELF, "../../..");

/** Comment-blind — for "the call must BE present" assertions only. */
const readStripped = (abs: string) => readSource(abs);
/** Verbatim — for "the offending call must be ABSENT" assertions only. */
const readRaw = (abs: string) => readFileSync(abs, "utf8");

/**
 * The declaration slicer — `serverFnBody` and the `TOP_LEVEL_BOUNDARY` it stops
 * at — moved to `src/test/guard-source.ts` in #761, where
 * `write-proof.guard.test.ts` also imports it, and where
 * `guard-source.test.ts` holds the self-test that proves a slice stops at its
 * own declaration (#565). The reasons this slicing is statement-scoped, and the
 * two earlier boundaries that were each wrong in one direction, live with it.
 */

/**
 * The body of one `export async function <name>(…)` declaration, sliced the same
 * way `serverFnBody` slices a `createServerFn`: to the next top-level
 * declaration, never to a bare `});`.
 *
 * Statement-scoped for the same reason as that one, and it matters more here:
 * `meeting-authz-logic.ts` holds three resolvers side by side, all three of
 * which should call the archive assert. A whole-file "must contain" assertion
 * would be satisfied by ONE of them calling it, which is precisely the state
 * this file exists to reject — two gated resolvers and a third quietly open read
 * as PASS. Same shape as the #565 over-capture bug, one function down.
 */
function namedFunctionBody(source: string, name: string): string {
	const start = source.indexOf(`export async function ${name}(`);
	if (start === -1) {
		throw new Error(
			`namedFunctionBody: no "export async function ${name}(" found. Renamed or no longer exported? Update SELF_ASSERT_RESOLVERS rather than deleting the case.`,
		);
	}
	const lines = source.slice(start).split("\n");
	let offset = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as string;
		if (i > 0 && TOP_LEVEL_BOUNDARY.test(line)) {
			return source.slice(start, start + offset);
		}
		offset += line.length + 1;
	}
	return source.slice(start);
}

interface Wiring {
	/** Server-fn module, relative to `src/`. */
	file: string;
	/** The PUBLIC (no-session) server fn. */
	fn: string;
	/** The archive-gated seam it must route through. */
	mustCall: string;
	/** The ungated sibling it must NOT call. Omitted where none exists. */
	mustNotCall?: string;
	/** Why this endpoint is worth gating — shown when the case fails. */
	leaks: string;
}

const WIRINGS: Wiring[] = [
	{
		// #1712. A reader behind `requireSessionActor`, which the sweep's
		// `SESSION_GUARDS` regex does not name; the handler names the archive gate
		// itself, like `updateSpeakerDetails`, so the read does not rest on the
		// resolver's own refusal.
		file: "server/slots.ts",
		fn: "getSavedSpeechesForSlot",
		mustCall: "assertClubNotArchived",
		leaks: "the titles and projects of a slot holder's saved speeches",
	},
	{
		file: "server/guest-pipeline.ts",
		fn: "getMeetingGuestBook",
		mustCall: "loadMeetingGuestBook",
		// `loadMeetingGuestBook` resolves the meeting through
		// `resolvePublicMeetingKey`, which refuses an archived club (#1690).
		leaks:
			"a meeting's date, time, length, status and the club's name and number",
	},
	{
		file: "server/og-card.ts",
		fn: "getClubOgVersion",
		mustCall: "loadPublicClubCardInput",
		// `loadPublicClubCardInput` runs `isReadableClub` before reading anything.
		leaks: "the club's name, logo version and next meeting's time and theme",
	},
	{
		file: "server/og-card.ts",
		fn: "getMeetingOgVersion",
		mustCall: "loadPublicMeetingCardInput",
		// `loadPublicMeetingCardInput` reads through `loadPublicFlyer`, which is gated
		// by `resolvePublicMeetingKey`.
		leaks: "a meeting's theme, time, location and Word of the Day",
	},
	{
		file: "server/og-card.ts",
		fn: "getMeetingShareInfo",
		mustCall: "loadPublicMeetingCardInput",
		// Same input as `getMeetingOgVersion` above, so the same gate; it returns
		// the date, timezone, theme and cancelled flag that card is drawn from.
		leaks: "a meeting's date, timezone, theme and whether it is cancelled",
	},
	{
		file: "server/meetings.ts",
		fn: "getTmodPanelData",
		mustCall: "loadTmodPanelData",
		// The officer-gated loaders it must NOT reach for directly: those answer
		// on the payload's server-derived `canManage`, and this fn's caller is a
		// self-asserted TMOD. Routing round the seam would skip both the archive
		// gate and the slot check in one edit.
		mustNotCall: "loadRosterWithContact(",
		leaks:
			"the officer-only reached_out rung plus every active member's phone and email",
	},
	{
		file: "server/role-definitions.ts",
		fn: "getPublicClubRoles",
		mustCall: "loadPublicClubRoles",
		mustNotCall: "listRoleDefinitions",
		leaks: "the club's role template",
	},
	{
		file: "server/clubs.ts",
		fn: "getPublicClubProfileFn",
		mustCall: "getPublicClubProfile",
		mustNotCall: "getClubProfile(",
		leaks: "club-authored mission text (the ADR-0024 takedown field)",
	},
	{
		file: "server/season-grid.ts",
		fn: "getPublicSeasonGrid",
		mustCall: "loadPublicSeasonGrid",
		mustNotCall: "loadSeasonGrid(",
		leaks: "roster names on the member axis",
	},
	{
		file: "server/members.ts",
		fn: "listMembers",
		mustCall: "loadPublicClubRoster",
		leaks: "the full active roster",
	},
	{
		file: "server/meetings.ts",
		fn: "listUpcomingMeetings",
		mustCall: "loadPublicUpcomingMeetings",
		leaks: "the club's forward schedule",
	},
	{
		file: "server/meetings.ts",
		fn: "getPublicNextMeetingKey",
		mustCall: "loadPublicNextMeetingKey",
		leaks: "which meeting a club holds next",
	},
	{
		file: "server/meetings.ts",
		fn: "listPastMeetings",
		mustCall: "loadPastMeetings",
		leaks: "the club's meeting history",
	},
	{
		file: "server/meetings.ts",
		fn: "getPublicMeetingByKey",
		mustCall: "resolvePublicMeetingKey",
		mustNotCall: "resolveMeetingKey(",
		leaks: "a full agenda: assignee names, speech titles, Word of the Day",
	},
	{
		// Takes a session but does not REQUIRE one, so it is just as reachable
		// anonymously as the fn above and needs the same resolver.
		file: "server/meetings.ts",
		fn: "getMeetingByKey",
		mustCall: "resolvePublicMeetingKey",
		mustNotCall: "resolveMeetingKey(",
		leaks: "a full agenda: assignee names, speech titles, Word of the Day",
	},
	{
		// #665. State the mechanism EXACTLY — an earlier draft of this comment
		// said the seam "re-derives the club from the meeting's own FK rather
		// than trusting a club id from the caller", and none of that is what
		// happens. It calls `resolvePublicMeetingKey(args.clubId, key)`, whose
		// first line is `isReadableClub(clubId)` — the CLUB-keyed variant, on a
		// club id taken straight off the caller's payload. What closes the
		// cross-club pairing is `resolveMeetingKey`'s own
		// `eq(meetings.clubId, clubId)` predicate, not an FK re-derivation.
		// `isReadableClubForMeeting` is never called here. Getting this wrong is
		// the mechanism-by-hearsay failure CLAUDE.md records twice.
		file: "server/personal-meeting.ts",
		fn: "getPublicPersonalMeetingView",
		mustCall: "loadPublicPersonalMeetingView",
		leaks:
			"a named member's roles, their attendance answer, and the meeting's theme and Word of the Day",
	},
	{
		file: "server/voting.ts",
		fn: "getBallot",
		mustCall: "loadBallot",
		leaks: "ballot candidate names (members and guests)",
	},
	{
		// The bypass three reviewers found independently. Keyed by a bare meeting
		// UUID, so the `resolvePublicMeetingKey` seam that gates the two key-based
		// readers never applies — and it calls the SAME `loadMeetingDetail` they
		// do. The legacy `/meetings/:id` URL means every pre-takedown bookmark is
		// a working key straight past the gate on its siblings.
		file: "server/meetings.ts",
		fn: "getMeeting",
		mustCall: "isReadableClubForMeeting",
		leaks:
			"the same full agenda getPublicMeetingByKey withholds — assignee names, speech titles, Word of the Day",
	},
	{
		file: "server/meetings.ts",
		fn: "listMemberCommitments",
		mustCall: "isReadableClubForMember",
		leaks:
			"the club's NAME plus the date, theme, location and speech title of every meeting the member holds a slot in",
	},
	{
		file: "server/voting.ts",
		fn: "getVoteParticipation",
		mustCall: "loadParticipation",
		leaks:
			"per-category ballot counts and the attendance headcount — thin, but a live existence oracle for a taken-down club",
	},
	{
		file: "server/pathways-read.ts",
		fn: "getMemberPathways",
		mustCall: "pathwaysForMember",
		leaks: "a member's Pathways progress",
	},
	{
		// First link in the attack chain: slug → archived club's UUID + NAME +
		// Toastmasters club number. The logic fn keeps returning archived rows on
		// purpose (resolveClubOrRedirect needs them); the PUBLIC wrapper must not.
		file: "server/clubs.ts",
		fn: "getClubByIdentifier",
		mustCall: "resolvePublicClubIdentifier",
		mustNotCall: "resolveClubByIdentifier(",
		leaks:
			"an archived club's name and Toastmasters club number — the brand identity ADR-0024's takedown exists to remove",
	},
	{
		// The fn this guard was supposed to enrol and could not (#565). It resolves
		// membership with a bare `getMembership`, so it trips no `require*` and the
		// sweep below rightly calls it session-less — but the broken slicer lent it
		// `gateAdmin`'s `requireUser` and skipped it, and an archived club served its
		// full minutes to its own members until #560 found that by hand.
		//
		// Gated on `isReadableClub` rather than a `*-logic` seam of its own: the
		// query stayed inline in the handler, so `minutes-authz.guard.test.ts` holds
		// the ordering and polarity of the call and this row holds its presence.
		file: "server/minutes.ts",
		fn: "getMinutes",
		mustCall: "isReadableClub",
		leaks:
			"the full minutes — the roster by attendance status, guest names, awards and action items",
	},
	{
		// #1654. Reads a session but never throws for a missing one, so it trips no
		// `require*` and the sweep calls it session-less. The seam answers null for
		// no session, an unreadable club and a non-member
		// (`award-reveal.integration.test.ts` executes each).
		file: "server/award-reveal.ts",
		fn: "getAwardReveal",
		mustCall: "loadAwardReveal",
		leaks:
			"an archived club's award winners, including guest and write-in names",
	},
	{
		file: "server/promo.ts",
		fn: "getPublicFlyer",
		mustCall: "loadPublicFlyer",
		leaks:
			"an archived club's meeting details, blast template and logo on a public flyer (#931)",
	},
	{
		// #1024. Session-optional because the meeting's Toastmaster may draft the
		// lineup from the roster pick with no account. `resolvePublicLineupBlastAccess`
		// asks `isReadableClubForMeeting` before any grant arm, and
		// `lineup-blast-logic.integration.test.ts` executes the archived case.
		file: "server/lineup-blast.ts",
		fn: "getLineupBlastAccess",
		mustCall: "resolvePublicLineupBlastAccess(",
		leaks: "whether a caller may draft an archived club's lineup",
	},
	{
		file: "server/lineup-blast.ts",
		fn: "getLineupBlast",
		mustCall: "requirePublicLineupBlastAccess(",
		leaks:
			"an archived club's full role lineup, with every holder's name (#1024)",
	},
	{
		// #1759. The recap's access rule DELEGATES to the lineup's
		// (`requirePublicLineupBlastAccess`), which asks `isReadableClubForMeeting`
		// before any grant arm; `loadPublicMeetingRecapData` re-asks it.
		// `meeting-recap-logic.integration.test.ts` executes the archived case.
		file: "server/meeting-recap.ts",
		fn: "getMeetingRecap",
		mustCall: "requirePublicMeetingRecapAccess(",
		leaks:
			"an archived club's meeting recap: role holders, speeches, awards and the next meeting's lineup (#1759)",
	},
	{
		// #984. The seam resolves the key through `resolvePublicMeetingKey`, so an
		// archived club, an unknown key and a cancelled meeting all answer null.
		// `role-feedback.integration.test.ts` executes the archived case.
		file: "server/role-feedback.ts",
		fn: "getFeedbackTargetsPublic",
		mustCall: "loadFeedbackTargetsPublic",
		// #1021 widened it. `others` lists every ACTIVE member of the club as id,
		// name and preferredName, a subset of what `loadPublicClubRoster`
		// already serves. `targets` goes further than that roster: each
		// agenda holder's member id and active flag, INCLUDING an inactive
		// member who holds a slot, whom the roster omits.
		leaks:
			"the names, member ids and active/inactive status of every member who held a role at the meeting (inactive holders included), beside the role they held, and every active member of the club (id, name, preferredName)",
	},
];

describe("public server fns are wired to their archive-gated seam (#544)", () => {
	for (const w of WIRINGS) {
		// SEPARATE cases per assertion class, not two expects in one `it`. Sharing
		// an `it` makes the second assertion unreachable whenever the first fails,
		// so a mutation aimed at the negative silently demonstrates the positive
		// twice — which is exactly what the first version of this file's own
		// "verified by mutation" note claimed, wrongly.
		it(`${w.fn} calls ${w.mustCall}`, () => {
			expect(
				serverFnBody(readStripped(resolve(ROOT, "src", w.file)), w.fn),
				`${w.fn} must call ${w.mustCall} — without it an ARCHIVED club still serves ${w.leaks}. Archiving is the takedown lever (ADR-0016 / ADR-0024).`,
			).toContain(w.mustCall);
		});

		if (w.mustNotCall) {
			const mustNotCall = w.mustNotCall;
			it(`${w.fn} does not call ${mustNotCall}`, () => {
				expect(
					serverFnBody(readRaw(resolve(ROOT, "src", w.file)), w.fn),
					`${w.fn} must not call ${mustNotCall} — it carries no archive check. Use ${w.mustCall}. The two have the same signature, so nothing else in the suite can tell them apart.`,
				).not.toContain(mustNotCall);
			});
		}
	}
});

/**
 * Session-less server fns that are NOT archive-gated club readers, each with the
 * reason. Anything session-less and absent from both this map and `WIRINGS`
 * fails the enrollment test below.
 */
const REVIEWED_UNGATED: Record<string, string> = {
	// Auth/session plumbing. NOT "returns no club-owned data" — that was this
	// waiver's reason until #560, and it was false: the payload carries
	// `clubs[].name` and `clubs[].clubNumber`, the brand identity ADR-0024 leans on
	// archiving to remove. The club list is archive-filtered at its own seam now.
	getAuthContext:
		"session plumbing; the club list it returns is archive-filtered in loadUserClubMemberships (#560)",
	// OAuth consent plumbing (#843). Reads the caller's own session and an OAuth
	// client's public name by id; no club is named, read or returned, so there
	// is nothing for an archive to take down.
	getOAuthConsentClient:
		"auth plumbing for /oauth/consent; returns the signed-in person's own email and an OAuth client's public name, no club-owned data (#843)",
	// The request-access form (#866). Writes an `access_requests` row, which has
	// no club_id: a request precedes any club, so no club is named, read or
	// returned, and there is nothing for an archive to take down.
	submitAccessRequest:
		"not club-scoped; an access request precedes any club (#866)",
	// The sign-in email request (#1861). Not club-scoped: it reads and writes no
	// club row, and archiving a club must not stop a member from signing in.
	requestSignIn:
		"not club-scoped; sign-in reads and writes no club row, and archiving a club must not stop a member signing in (#1861)",
	// The one-tap sign-in (#1862). Club-scoped, and gated inline: both
	// `resolveTarget` callers read `clubs.archived_at` through `isClubArchived`
	// and answer an archived club with the same `ineligible` bytes as an unknown id.
	getPickedMemberSignInTarget:
		"gated inside resolveTarget via isClubArchived; an archived club answers ineligible (#1862)",
	sendPickedMemberSignIn:
		"gated inside resolveTarget via isClubArchived; an archived club answers ineligible (#1862)",
	// Gated, but through a different helper than a WIRINGS row can express.
	getClubLogoMeta: "gated inside loadClubLogoMeta via isReadableClub (#495)",
	// Each of these resolves the meeting's club and then runs requireUser +
	// assertClubNotArchived + requireClubRole inside
	// `requireMeetingTemplateEditor`, imported from `meeting-templates-logic.ts`
	// (Task 6 moved it there so a second server-fn module could import it too).
	// The sweep looks for a `require*` call in the fn body itself and cannot
	// see through an imported helper, so these read as session-less when they
	// are officer-gated and archive-gated. Not public readers at all —
	// reshaping a meeting or its agenda is an officer action, alongside
	// reschedule and cancel.
	//
	// The claim is CHECKED, not merely written: `meeting-templates-authz
	// .guard.test.ts` sweeps both modules for the gate, and it derives the
	// module set from THESE reason strings — a waiver worded this way for a fn
	// in a module it does not read fails there until the module is enrolled.
	// Do not reword the reason without looking at that regex.
	previewTemplateForMeeting:
		"officer-gated + archive-gated inside requireMeetingTemplateEditor (#agenda-templates)",
	applyTemplateToMeeting:
		"officer-gated + archive-gated inside requireMeetingTemplateEditor (#agenda-templates)",
	saveAgendaAsClubTemplate:
		"officer-gated + archive-gated inside requireMeetingTemplateEditor (#909)",
	getAgendaDraft:
		"officer-gated + archive-gated inside requireMeetingTemplateEditor (#agenda-templates)",
	addAgendaRowFn:
		"officer-gated + archive-gated inside requireMeetingTemplateEditor (#agenda-templates)",
	updateAgendaRowFn:
		"officer-gated + archive-gated inside requireMeetingTemplateEditor (#agenda-templates)",
	removeAgendaRowFn:
		"officer-gated + archive-gated inside requireMeetingTemplateEditor (#agenda-templates)",
	moveAgendaRowFn:
		"officer-gated + archive-gated inside requireMeetingTemplateEditor (#agenda-templates)",
	addAgendaRoleFn:
		"officer-gated + archive-gated inside requireMeetingTemplateEditor (#agenda-templates)",
	planRoleRemovalFn:
		"officer-gated + archive-gated inside requireMeetingTemplateEditor (#agenda-templates)",
	removeAgendaRoleFn:
		"officer-gated + archive-gated inside requireMeetingTemplateEditor (#agenda-templates)",
	// #910's Agendas page. Same shape as the block above, through the
	// club-keyed sibling `requireClubTemplateEditor` (requireUser +
	// assertClubNotArchived + requireClubRole(["admin"])), which the sweep
	// cannot see through either. Checked the same way:
	// `meeting-templates-authz.guard.test.ts` sweeps `club-agendas.ts` and reads
	// these reason strings.
	listClubAgendas:
		"officer-gated + archive-gated inside requireClubTemplateEditor (#910)",
	renameClubTemplate:
		"officer-gated + archive-gated inside requireClubTemplateEditor (#910)",
	duplicateClubTemplateFn:
		"officer-gated + archive-gated inside requireClubTemplateEditor (#910)",
	setClubTemplateEnabled:
		"officer-gated + archive-gated inside requireClubTemplateEditor (#910)",
	deleteClubTemplateFn:
		"officer-gated + archive-gated inside requireClubTemplateEditor (#910)",
	setClubDefaultTemplate:
		"officer-gated + archive-gated inside requireClubTemplateEditor (#910)",
	adoptStandardAgendaFn:
		"officer-gated + archive-gated inside requireClubTemplateEditor (#910)",
	getPacketContext:
		"gated inside loadPacketContext via isReadableClubForMeeting (#589); returns an empty packet context for an archived club, so the picker offers nothing",
	getVoteTally:
		"gated by requireVoteCounterCapability, which asserts the archive itself since v1.26.0.0",
	getProjectOptions:
		"keyed by memberId; resolveMemberSubject returns null for an unknown member and the payload is the shared Pathways catalog, not club-owned data",
	// Deliberately ungated — see resolveClubByIdentifier.
	// WRITES gated by something other than the archive check.
	setAttendance: "write — gated by gateAdmin",
	addMinutesGuest: "write — gated by gateAdmin",
	removeMinutesGuest: "write — gated by gateAdmin",
	// The eight session-less writes are no longer waived — they are ENFORCED by
	// `WRITE_GATES` below (#555). They sat here reading `"write — #544
	// follow-up"` for one release, which is what a waiver is for: it named the
	// hole instead of hiding it, and the sweep kept the list accurate while the
	// fix was pending.
};

/**
 * The session-less WRITES and where each one's archive gate lives (#555).
 *
 * #544 gated the public reads and scoped writes out, which created an asymmetry
 * rather than a partial fix: three of these MINT rows carrying names, so a
 * taken-down club kept accreting PII while every read of it returned empty —
 * invisible, because the writer got a silent success and no admin could reach
 * the club to look (`requireMembership` throws for an archived one).
 *
 * Why this is a separate table from `WIRINGS` rather than more rows in it.
 * `WIRINGS` pins a READ handler to a gated SEAM and forbids the ungated sibling,
 * because for reads the two are interchangeable and swapping them typechecks.
 * Writes have no such sibling pair: the gate is one call, and what varies is
 * WHERE it lives. FIFTEEN of these gate in a `-logic` seam — which is
 * strictly better, because a seam is reachable from vitest — and FOUR gate in
 * the handler's own server-fn module: `updateSpeakerDetails` (`slots.ts`),
 * whose locked save is `saveSpeakerDetailsCore` in `slots-logic.ts`, and the three `requireMemberInClub` writes #825
 * re-enrolled (`setPlannedAttendance`, `setAvailability`,
 * `markUnavailableReleasing`), which assert directly in their handlers.
 *
 * Of the fifteen, eleven are executed by
 * `public-writers-archive-gate.integration.test.ts`. The other four are executed
 * beside the rest of their own feature's cases, because each needs a fixture
 * that suite does not build: `confirmSlotCore` in
 * `slots-confirm.integration.test.ts` (a CLAIMED slot and a holder),
 * `recordTiming` in `timings.integration.test.ts` (a meeting whose Timer slot is
 * assigned, plus a timeable slot to record against — that suite also asserts
 * the ORDER, archive before the meeting window), and the two clears, whose gate
 * is `requireSessionActor`'s, in `write-actor.integration.test.ts`.
 *
 * So each row names the file the gate is IN. That is weaker than checking the
 * handler itself, and the weakness is stated rather than papered over: this
 * asserts the gate exists in the module that owns the write, not that this
 * particular write reaches it. The integration suites are what prove the
 * seam-gated ones actually refuse, and `slots.transport.test.ts` executes the three
 * slot handlers to prove they still reach their cores; for the four handler-gated rows
 * this guard is the only gate there is.
 */
const WRITE_GATES: { fn: string; file: string; gate: string }[] = [
	// `addMember` used to head this list. It came off at #616, which admin-gated
	// it: it was no longer a session-less write, and the derived sweep below saw
	// its `require*` calls directly. #630 deleted it and its `applySelfAdd` seam
	// outright — an admin-gated fn with zero call sites — so there is nothing left
	// here to gate. The in-lock archive read that seam was the worked example of
	// is recorded in CODING_STANDARDS.md ("WRITES are closed too"), which is where
	// the rule lives now that the code that demonstrated it is gone.
	{
		fn: "submitGuestBook",
		file: "src/server/guest-pipeline-logic.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "submitMeetingGuestBook",
		file: "src/server/guest-pipeline-logic.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "submitGuestRsvp",
		file: "src/server/guest-rsvp-logic.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "submitVote",
		file: "src/server/voting-logic.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "openVoteFn",
		file: "src/server/voting-logic.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "closeVoteFn",
		file: "src/server/voting-logic.ts",
		gate: "assertClubNotArchived",
	},
	// #723. Both gate in the `disqualifyCandidate` / `undoDisqualification`
	// seams rather than the handlers, so vitest can execute the check —
	// `voting.integration.test.ts` covers the rest of their behaviour and
	// `public-writers-archive-gate.integration.test.ts` is where the refusal
	// itself is proved.
	//
	// **These two are NO LONGER session-less (#752)**, unlike open/close beside
	// them: their handlers call `requireSignedInVoteCounter`, which refuses
	// before the capability when there is no session. The rows stay, and
	// deliberately, for two reasons. The classification is unchanged —
	// `requireSignedInVoteCounter(` matches neither `SESSION_GUARDS` nor
	// `SELF_ASSERT_GUARDS`, so the sweep still files them under `anonymous` and
	// still demands a wiring — and, more to the point, the archive gate they
	// name is the one in the SEAM, which is where it belongs: an authorization
	// change must not be able to quietly remove an archive check by moving the
	// endpoint into a different trust class. Do not "promote" them to
	// `SESSION_GUARDS`; that regex's exemption is the strongest this file grants
	// and is reserved for the named gates whose claim it can check.
	{
		fn: "disqualifyCandidateFn",
		file: "src/server/voting-logic.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "undoDisqualificationFn",
		file: "src/server/voting-logic.ts",
		gate: "assertClubNotArchived",
	},
	// #661 admitted the slot's own HOLDER to `confirmSlot` — a self-asserted
	// member id checked against `role_slots.assigned_member_id`, with no session
	// anywhere. It was an authed-only write until then, so this row is new rather
	// than moved: the officer arm still reaches the gate through
	// `requireClubRole`, and the holder arm reaches nothing at all without the
	// call named here. Note the sweep above enrolled it only because the handler
	// no longer NAMES a `require*` guard — leaving `requireUser()` in the handler
	// while adding a session-less arm beside it would have kept this endpoint
	// silently exempt by regex, which is the classification failure
	// `SELF_ASSERT_GUARDS` below exists to document.
	{
		fn: "confirmSlot",
		file: "src/server/slots-logic.ts",
		gate: "assertClubNotArchived",
	},
	// Was handler-gated, and is not any more. #809 extracted `releaseSlotCore`
	// so `assign_roles` could clear a slot inside its batch, and the gate moved
	// with the logic — which is strictly better, because a handler body is
	// unreachable from vitest and this row was previously the ONLY cover for a
	// session-less write to a taken-down club.
	//
	// Re-pointed rather than deleted, and it is weaker here than the row it
	// replaced: `slots-logic.ts` calls `assertClubNotArchived` from a SECOND
	// function (`confirmSlotCore`) besides naming it on its import line, so a
	// file-level `toContain` passes even with the release gate gone. MEASURED
	// by deleting that call: every case in this file stayed green. `public-writers-archive-gate.integration.test.ts` executes the
	// refusal, which is what actually holds; this row only says the module still
	// has a gate to find.
	{
		fn: "releaseSlot",
		file: "src/server/slots-logic.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "updateSpeakerDetails",
		file: "src/server/slots.ts",
		gate: "assertClubNotArchived",
	},
	// #1712: links a member's saved speech to the slot they hold. Gated in the
	// handler, like `updateSpeakerDetails`; the core asserts it again on `tx`.
	{
		fn: "linkSavedSpeech",
		file: "src/server/slots.ts",
		gate: "assertClubNotArchived",
	},
	// #825 — the five that `requireMemberInClub` hid from this sweep while it sat
	// in `SESSION_GUARDS`. `claimSlot` and `reassignSlot` had NO archive gate;
	// both now gate in their cores (`claimSlotCore`, `reassignSlotCore`), which
	// `public-writers-archive-gate.integration.test.ts` executes. The other three
	// already asserted it directly and were covered by accident of that, not by
	// this table; now they are recorded rather than inferred from a regex.
	{
		fn: "claimSlot",
		file: "src/server/slots-logic.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "reassignSlot",
		file: "src/server/slots-logic.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "setPlannedAttendance",
		file: "src/server/attendance-plan.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "setAvailability",
		file: "src/server/availability.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "markUnavailableReleasing",
		file: "src/server/availability.ts",
		gate: "assertClubNotArchived",
	},
	// Also surfaced by #825's review, and by a different false classification:
	// both bodies mention `requireUser()` in a COMMENT, and the sweep used to
	// test raw text, so prose exempted them. Their real gate is
	// `requireSessionActor`, whose member arm refuses an archived club off the
	// membership row it already read; `write-actor.integration.test.ts` executes
	// that refusal.
	{
		fn: "clearPlannedAttendance",
		file: "src/server/write-actor-logic.ts",
		gate: "isClubArchived(membership)",
	},
	{
		fn: "clearAvailability",
		file: "src/server/write-actor-logic.ts",
		gate: "isClubArchived(membership)",
	},
	// #730 — the Timer's measured times. Session-less by design (the Timer taps
	// a link out of a chat thread), and it MINTS rows: without this gate an
	// archived club would keep accreting a record of its meetings while every
	// read of it returned empty, which is the exact asymmetry #555 closed for
	// the three PII writers above.
	//
	// Seam-gated, so `timings.integration.test.ts` executes the refusal rather
	// than only asserting the call is present — and it asserts the ORDER too,
	// because takedown outranks every other reason to refuse and an archived
	// club's cancelled meeting must not answer differently from its scheduled
	// one.
	{
		fn: "recordTiming",
		file: "src/server/timings-logic.ts",
		gate: "assertClubNotArchived",
	},
	// #1696. The Timer's Table Topics add and list share `admitTableTopicsTimer`,
	// which takes the archive gate first. The add MINTS a guest by name.
	{
		fn: "addTableTopicsSpeakerAsTimerFn",
		file: "src/server/timings-logic.ts",
		gate: "assertClubNotArchived",
	},
	// #1899. The Timer's remove and move share the same admission, and re-ask
	// under the meeting lock.
	{
		fn: "removeTableTopicsSpeakerAsTimerFn",
		file: "src/server/timings-logic.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "moveTableTopicsSpeakerAsTimerFn",
		file: "src/server/timings-logic.ts",
		gate: "assertClubNotArchived",
	},
	{
		fn: "listTableTopicsSpeakersForTimerFn",
		file: "src/server/timings-logic.ts",
		gate: "assertClubNotArchived",
	},
	// #984 — anonymous role feedback. Session-less by design (anyone with the
	// meeting link), and it MINTS rows carrying free text about a named member,
	// so a taken-down club must not keep collecting them. Gated in the seam,
	// UNDER the club lock it already takes, and executed by
	// `public-writers-archive-gate.integration.test.ts`.
	{
		fn: "leaveFeedback",
		file: "src/server/role-feedback-logic.ts",
		gate: "assertClubNotArchived",
	},
];

/** Calls that mean "this fn resolves a session", i.e. not an anonymous reader.
 *
 * Membership in this list is the strongest exemption the sweep grants: a match
 * drops the endpoint from the candidate set entirely, so the claim each name
 * makes has to be TRUE, not just plausible from the name. Three names sat here
 * for which it was false — see `SELF_ASSERT_GUARDS`. */
const SESSION_GUARDS =
	/require(User|Membership|ClubRole|ClubViewAccess|ClubAdminView|Superadmin)\w*\(/;

/**
 * Guards that read NO session, and so must never match `SESSION_GUARDS`.
 *
 * `requireMemberInClub` sat in that regex until #825. It takes a member id off
 * the wire and checks only that it is an active member of the club — which is
 * the asserted identity, not a session — so every endpoint behind it was
 * dropped from this sweep by NAME. Five POST writes were exempt on that basis
 * alone, and two of them (`claimSlot`, `reassignSlot`) had no archive gate
 * anywhere in their chain. `write-proof.guard.test.ts` forbids it from its own
 * `SESSION_GATES` for the same reason; the two files now agree.
 */
const SESSIONLESS_GUARDS = ["requireMemberInClub"];

/**
 * Guards that admit a SESSION-LESS caller, and therefore do NOT exempt their
 * callers from this sweep.
 *
 * These read like session guards and were listed as such, which is the failure
 * this block exists to prevent. Each one has a self-assert arm —
 * the honour-system Toastmaster (ADR-0010), the Grammarian, the Ballot Counter —
 * that takes a member id off the wire and compares it against a role slot, with
 * no session anywhere. So "an anonymous caller cannot reach this" was false for
 * every endpoint behind them: 14 server fns across `slots.ts`, `minutes.ts`,
 * `meetings.ts` and `voting.ts`, of which 11 had no other archive gate. The
 * regex classified them out of the sweep by NAME, so nothing failed on the day
 * the gap was written, and nothing would have failed on the day it widened —
 * v1.26.0.0 added a twelfth endpoint behind these guards and this file stayed
 * green through it.

 * The gate those endpoints now rest on also arrived in v1.26.0.0; this block is
 * the separate fix for the CLASSIFICATION that hid the need for it.
 *
 * They are not waived here either. Their cover is that each guard's own resolver
 * asserts `clubs.archived_at` before granting — which is a PROPERTY, not a name,
 * so `SELF_ASSERT_RESOLVERS` below proves it holds and fails if a resolver ever
 * drops the gate. That is the difference between this list and the one above:
 * membership here buys an exemption only for as long as the proof holds.
 */
const SELF_ASSERT_GUARDS =
	/require(MeetingAgendaEditor|WordOfTheDayEditor|TableTopicsNotesEditor|VoteCounterCapability)\w*\(/;

/**
 * Each self-assert guard's resolver, and the archive assertion it must reach.
 *
 * All four live in `meeting-authz-logic.ts` and call that module's private
 * `assertMeetingClubNotArchived` rather than `guards.ts`'s exported
 * `assertClubNotArchived`, because `guards.ts` imports this module and calling it
 * back would close an import cycle. Both read `clubs.archived_at` and raise the
 * shared `CLUB_ARCHIVED_MESSAGE`.
 */
const SELF_ASSERT_RESOLVERS: { guard: string; resolver: string }[] = [
	{
		guard: "requireMeetingAgendaEditor",
		resolver: "resolveMeetingAgendaAuthz",
	},
	{ guard: "requireWordOfTheDayEditor", resolver: "resolveWordOfTheDayAuthz" },
	{
		guard: "requireTableTopicsNotesEditor",
		resolver: "resolveTableTopicsNotesAuthz",
	},
	{
		guard: "requireVoteCounterCapability",
		resolver: "resolveVoteCounterAuthz",
	},
];

describe("every session-less server fn is enrolled in the gate (#544)", () => {
	/**
	 * THE fix for the failure mode #544 itself is, one level up.
	 *
	 * `WIRINGS` is an allowlist. An allowlist cannot catch a reader nobody
	 * remembered to add — and that is precisely how this bug arrived: #341 added
	 * `getPublicClubRoles` ungated, #318 added `getPublicClubProfile` ungated, and
	 * nothing failed either time. The first version of this very file listed nine
	 * readers and called the surface closed while `getMeeting` sat ungated in a
	 * file holding three enrolled entries; three independent reviewers found it.
	 *
	 * So the candidate set is DERIVED, not listed: walk `src/server/*.ts`, slice
	 * every `createServerFn`, and treat a body with no `require*` call as
	 * anonymous. Each one must be gated (`WIRINGS`) or consciously waived
	 * (`REVIEWED_UNGATED`, with a reason). A new public reader then fails on the
	 * day it is written rather than on the day someone sweeps again.
	 *
	 * Same shape as `print-page-reset.guard.test.ts`, which CLAUDE.md describes as
	 * enrolling the next print route "automatically rather than remembered".
	 *
	 * Reads RAW: this is an offender-list assertion, and stripping could only hide
	 * a real `createServerFn` from the sweep.
	 */
	const gated = new Set(WIRINGS.map((w) => w.fn));
	const dir = resolve(ROOT, "src/server");
	const files = readdirSync(dir).filter(
		(f) => f.endsWith(".ts") && !f.includes(".test."),
	);

	// Vacuity check: a walk that finds nothing passes every assertion below.
	it("finds the server-fn modules at all", () => {
		expect(files.length).toBeGreaterThan(20);
	});

	// The #565 slicing check that used to sit here — that a slice stops at its
	// own declaration's end rather than lending a neighbour's `require*` to the
	// fn being classified — moved to `src/test/guard-source.test.ts` with the
	// slicer itself (#761), because `write-proof.guard.test.ts` now reads the
	// same slices and the property belongs beside the code, not inside one
	// consumer. Every classification below still depends on it.

	const anonymous: { file: string; fn: string }[] = [];
	const selfAsserted: { file: string; fn: string }[] = [];
	for (const file of files) {
		const src = readRaw(resolve(dir, file));
		for (const { name: fn, body } of serverFnDeclarations(src)) {
			// Discovery reads RAW (above); CLASSIFICATION reads code. A comment
			// naming `requireUser()` is not a call, and until #825's review it was
			// enough to exempt an endpoint: `clearAvailability` and
			// `clearPlannedAttendance` both sat out of this sweep on prose alone.
			const code = stripComments(body);
			if (SESSION_GUARDS.test(code)) continue;
			// Reachable WITHOUT a session, but covered: the guard's own resolver
			// asserts the archive, which `SELF_ASSERT_RESOLVERS` proves above. Held
			// separately from the session exemption so the two reasons never merge
			// back into one regex — that merge is what hid 11 endpoints.
			if (SELF_ASSERT_GUARDS.test(code)) {
				selfAsserted.push({ file, fn });
				continue;
			}
			anonymous.push({ file, fn });
		}
	}

	it("finds session-less server fns to check", () => {
		expect(anonymous.length).toBeGreaterThan(10);
	});

	/**
	 * Non-vacuity. If the guards were renamed and `SELF_ASSERT_GUARDS` stopped
	 * matching, this set would empty out and every endpoint behind them would
	 * fall through to the `anonymous` list instead — noisy but safe. The reverse
	 * is the danger: a set this size is the measure of what the exemption covers,
	 * so it is asserted rather than left implicit. Measured at 11 when this block
	 * was written — `updateMeeting`, `updateWordOfTheDay`, the five Table Topics /
	 * award writes in `minutes.ts`, and the four slot writes in `slots.ts`. The
	 * floor is loose enough to allow the set to grow or lose one, tight enough
	 * that it cannot silently empty.
	 */
	it("finds the self-assert-guarded fns the resolver gate covers", () => {
		expect(selfAsserted.length).toBeGreaterThan(8);
	});

	const writeGated = new Set(WRITE_GATES.map((w) => w.fn));

	for (const { file, fn } of anonymous) {
		it(`${file}:${fn} is gated or consciously waived`, () => {
			expect(
				gated.has(fn) || writeGated.has(fn) || fn in REVIEWED_UNGATED,
				`${fn} (${file}) takes no session, so an anonymous caller reaches it directly. Either gate it on clubs.archived_at and add a WIRINGS row (read) or a WRITE_GATES row (write), or add it to REVIEWED_UNGATED with the reason it needs no gate. Do not delete this case.`,
			).toBe(true);
		});
	}
});

/**
 * The classification itself, asserted rather than assumed.
 *
 * `SESSION_GUARDS` is the sweep's only silent exemption, so a name that lands in
 * it by resemblance is how a whole family leaves the candidate set. This case
 * fails if any guard with a self-assert arm is re-added to it — the exact
 * classification that hid 11 ungated endpoints — and the two lists are asserted
 * disjoint so a guard cannot be quietly claimed by both.
 */
describe("the sweep's session classification is honest", () => {
	const SELF_ASSERT_NAMES = SELF_ASSERT_RESOLVERS.map((r) => r.guard);

	for (const guard of SELF_ASSERT_NAMES) {
		it(`${guard} is not classified as session-bearing`, () => {
			expect(
				SESSION_GUARDS.test(`${guard}(`),
				`${guard} admits a session-less self-assert caller, so matching SESSION_GUARDS would drop every endpoint behind it from the sweep below — silently, and by NAME rather than by any checked property. Leave it in SELF_ASSERT_GUARDS, whose exemption is proven by SELF_ASSERT_RESOLVERS.`,
			).toBe(false);
		});

		it(`${guard} is recognised as a self-assert guard`, () => {
			expect(
				SELF_ASSERT_GUARDS.test(`${guard}(`),
				`${guard} matches neither regex, so the sweep will demand a WIRINGS/WRITE_GATES/REVIEWED_UNGATED row for every endpoint behind it instead of resting on the resolver gate.`,
			).toBe(true);
		});
	}

	for (const guard of SESSIONLESS_GUARDS) {
		it(`${guard} is not classified as session-bearing (#825)`, () => {
			expect(
				SESSION_GUARDS.test(`${guard}(`),
				`${guard} reads no session — it checks a member id taken off the wire — so matching SESSION_GUARDS drops every endpoint behind it from the sweep by NAME. #825 found two writes hidden that way with no archive gate at all.`,
			).toBe(false);
		});
	}

	it("keeps the two classifications disjoint", () => {
		const overlap = SELF_ASSERT_NAMES.filter((g) =>
			SESSION_GUARDS.test(`${g}(`),
		);
		expect(overlap).toEqual([]);
	});
});

/**
 * What buys the self-assert guards their exemption: each resolver reads
 * `clubs.archived_at` before it grants. A source assertion because a resolver is
 * only reachable from vitest with a database and this file has none — the
 * behavioural coverage lives in `meeting-authz.integration.test.ts`, which
 * asserts all three throw on an archived club (admin arm, session-less arm, and
 * a caller with no access at all). This pins that the CALL still exists, so
 * deleting it fails here even if someone deletes those integration cases too.
 */
describe("self-assert guards rest on an archive-gated resolver (#555)", () => {
	const authz = readStripped(
		resolve(ROOT, "src/server/meeting-authz-logic.ts"),
	);

	it("reads the resolver module at all", () => {
		expect(authz.length).toBeGreaterThan(1000);
	});

	for (const { guard, resolver } of SELF_ASSERT_RESOLVERS) {
		it(`${resolver} (behind ${guard}) asserts the archive`, () => {
			const body = namedFunctionBody(authz, resolver);
			expect(
				body.includes("assertMeetingClubNotArchived("),
				`${resolver} no longer asserts clubs.archived_at, so every endpoint behind ${guard} can write to a taken-down club again — including anonymously, through that guard's self-assert arm. Restore the call; do not exempt the guard instead.`,
			).toBe(true);
		});
	}

	/**
	 * The call each resolver refuses a frozen meeting with. Since #1134 that is
	 * `assertMeetingAccepts` (the write policy); `assertMeetingNotLocked` was the
	 * name before it and is still recognised, so a resolver that goes back to the
	 * per-status helper is still ordered. A rename that neither name matches fails
	 * the "has a status check" case below instead of skipping the ordering one.
	 */
	const STATUS_CHECKS = ["assertMeetingAccepts(", "assertMeetingNotLocked("];

	/**
	 * The one resolver with NO status check, on purpose: a Ballot Counter's
	 * capabilities span the live meeting, and completing a meeting is what
	 * force-closes voting, so its callers check `meetingStatus` themselves
	 * (#510). Named here so the exemption is a decision someone can read, not a
	 * `continue` that a rename turns into silence.
	 */
	const NO_STATUS_CHECK = new Set(["resolveVoteCounterAuthz"]);

	const statusCheckAt = (body: string): number => {
		const found = STATUS_CHECKS.map((name) => body.indexOf(name)).filter(
			(at) => at !== -1,
		);
		return found.length === 0 ? -1 : Math.min(...found);
	};

	it("names the one resolver without a status check", () => {
		const resolvers = SELF_ASSERT_RESOLVERS.map((r) => r.resolver);
		for (const exempt of NO_STATUS_CHECK) {
			expect(
				resolvers,
				`${exempt} is exempt from the status check but is not a self-assert resolver; update NO_STATUS_CHECK.`,
			).toContain(exempt);
			expect(
				statusCheckAt(namedFunctionBody(authz, exempt)),
				`${exempt} now has a status check, so it is no longer exempt: drop it from NO_STATUS_CHECK so the ordering case below covers it.`,
			).toBe(-1);
		}
	});

	it("refuses a frozen meeting in every resolver except the exempt one", () => {
		const missing = SELF_ASSERT_RESOLVERS.map((r) => r.resolver)
			.filter((resolver) => !NO_STATUS_CHECK.has(resolver))
			.filter(
				(resolver) => statusCheckAt(namedFunctionBody(authz, resolver)) === -1,
			);
		expect(
			missing,
			`these resolvers call none of ${STATUS_CHECKS.join(", ")}, so a completed or cancelled meeting is editable through them again, or the call was renamed and the ordering case below would have skipped them. Restore the call, or add the new name to STATUS_CHECKS.\n${missing.join("\n")}`,
		).toEqual([]);
	});

	it("places the gate before the meeting-status check in every resolver that has one", () => {
		const offenders: string[] = [];
		for (const { resolver } of SELF_ASSERT_RESOLVERS) {
			if (NO_STATUS_CHECK.has(resolver)) continue;
			const body = namedFunctionBody(authz, resolver);
			const archive = body.indexOf("assertMeetingClubNotArchived(");
			const status = statusCheckAt(body);
			// A missing check is reported by the case above; here it is an offender
			// too, so this one cannot pass by finding nothing to order.
			if (archive === -1 || status === -1 || archive > status) {
				offenders.push(resolver);
			}
		}
		expect(
			offenders,
			`the archive gate must precede the status check: with the status check first, an archived club's COMPLETED meeting answers "this meeting is locked", which both discloses meeting state the takedown was meant to end and answers differently from the same club's scheduled meeting.\n${offenders.join("\n")}`,
		).toEqual([]);
	});
});

describe("session-less writes carry the archive gate (#555)", () => {
	/**
	 * Reads STRIPPED: every assertion here is "this gate must BE present", and a
	 * comment naming `assertClubNotArchived` would satisfy a raw `toContain` while
	 * the call itself was gone. That is the false PASS `src/test/guard-source.ts`
	 * warns about for the positive class, and it is not hypothetical here — the
	 * modules in question discuss the gate at length in prose.
	 */
	for (const { fn, file, gate } of WRITE_GATES) {
		it(`${fn} is gated in ${file}`, () => {
			const src = readStripped(resolve(ROOT, file));
			expect(
				src,
				`${fn} is a session-less WRITE, so it never reaches assertClubNotArchived through requireMembership. Its gate belongs in ${file}, naming ${gate}. If you moved it, re-point this row rather than deleting it.`,
			).toContain(gate);
		});
	}

	// Handler-to-core wiring for `claimSlot` / `reassignSlot` / `releaseSlot`
	// is NOT checked here. The rows above are file-level and say `slots-logic.ts`
	// names the gate; a text check that each handler names its core was tried
	// in #825's review and passed with the call inside `if (false)` or a string.
	// `slots.transport.test.ts` executes the handlers instead and asserts the
	// core is called, in the handler's transaction, and that its archive
	// refusal reaches the caller.

	// Vacuity checks: an empty table would pass every case above.
	it("covers every write that was waived as a #544 follow-up", () => {
		// Was 8, then 7. `addMember` came out when #616 made it admin-gated: it is
		// no longer a session-less write, so a row here asserting where its
		// ANONYMOUS archive gate lives would be describing something that no
		// longer exists. `confirmSlot` went the other way at #661, which gave an
		// authed-only write a session-less HOLDER arm. `recordTiming` (#730) is
		// the ninth: a genuinely new session-less write, not a reclassified one.
		// `disqualifyCandidateFn` / `undoDisqualificationFn` (#723) are the tenth
		// and eleventh, also genuinely new — the Vote Counter operates that console
		// through a self-asserted member id, exactly as they do open/close.
		// #825 added seven more, none of them new writes: five that
		// `requireMemberInClub` had classified out of the sweep by name, and two
		// that a comment naming `requireUser()` had classified out by prose.
		// The count is the vacuity guard, so it moves deliberately with the table
		// rather than being loosened to `toBeGreaterThan`.
		// #984's `leaveFeedback` is the nineteenth, a genuinely new write.
		// #982 deleted `joinBallot`, so 18. #1443's `submitGuestRsvp` is the 19th.
		// #1712's `linkSavedSpeech` is the 20th, so 21. #1696's two Timer fns, 23.
		// #1899's Timer remove and move, 25.
		expect(WRITE_GATES).toHaveLength(25);
	});

	it("does not also waive a write it claims to gate", () => {
		// Both-listed would let a deleted gate fall back to "consciously waived"
		// and clear the sweep above.
		for (const { fn } of WRITE_GATES) {
			expect(fn in REVIEWED_UNGATED, `${fn} is both gated and waived`).toBe(
				false,
			);
		}
	});
});

describe("the gate module stays the one home for the check (#544)", () => {
	/**
	 * `isReadableClub` lived in `club-logo-logic.ts` before #544, which is a
	 * large part of why two later public readers were written without it: nobody
	 * adding a club-profile endpoint goes looking inside a LOGO module for the
	 * club-wide archive check. It now lives in `club-readable-logic.ts`. If it drifts
	 * back into a feature module, the next reader will miss it the same way.
	 */
	it("defines isReadableClub in club-readable-logic.ts and nowhere else", () => {
		// Positive → stripped; negative → raw. Same split as above.
		const home = readStripped(
			resolve(ROOT, "src/server/club-readable-logic.ts"),
		);
		expect(home).toContain("export async function isReadableClub(");
		expect(home).toContain("export async function isReadableClubForMeeting(");

		const logo = readRaw(resolve(ROOT, "src/server/club-logo-logic.ts"));
		expect(
			logo,
			"isReadableClub moved to club-readable-logic.ts (#544) so public readers can find it. Import it there rather than redefining it here.",
		).not.toContain("export async function isReadableClub");
	});
});

/**
 * The API-route sweep (#555).
 *
 * Everything above walks `src/server/*.ts` for `createServerFn`, which is the
 * right net for that shape and blind to a whole directory: `src/routes/api/**`
 * serves club content through `createFileRoute` + `server.handlers`, matches
 * none of those patterns, and was enrolled by NOTHING. Four endpoints live
 * there and three were gated by hand; the fourth — the Pathways ingest — was
 * not, and a live per-club Bearer token could keep writing member names, paths
 * and project completions into a taken-down club. That is exactly the class the
 * sweep above exists to make impossible to add by accident, one directory over.
 *
 * Recursive, because `pathways/ingest.ts` is a level down and a flat
 * `readdirSync` would have missed the one endpoint that was actually broken.
 *
 * The waiver list is the mechanism, not a weakness: an endpoint that serves no
 * club-owned data says so here, with its reason, and a NEW one fails on the day
 * it is written rather than on the day someone sweeps again.
 */
describe("API routes are enrolled in the archive gate (#555)", () => {
	/** Endpoints that legitimately need no archive check, and why. */
	const API_NO_GATE: Record<string, string> = {
		"auth/$.ts": "Better-Auth plumbing; owns no club-scoped data",
		"dev-login.ts":
			"dev-only, gated on NODE_ENV !== production AND ENABLE_DEV_LOGIN",
		"health.ts": "liveness probe; reads nothing",
	};

	/**
	 * The four gates this sweep accepts on their NAME alone.
	 *
	 * What that buys is exactly one thing: one of these identifiers appears in
	 * the comment-stripped source. It is NOT a check that the gate is called, and
	 * NOT a check that an answer is looked at.
	 *
	 * This comment used to claim otherwise — that naming one and discarding what
	 * it gives you "is not a shape that compiles into anything" — and that is
	 * false. MEASURED (#776): each shape below was written as a real file under
	 * `src/routes/api/` and run through this sweep, `bun run typecheck` and
	 * `biome check`. All three clear all three gates:
	 *
	 *   - `import type { assertClubNotArchived } …` used only as
	 *     `type Gate = typeof assertClubNotArchived`;
	 *   - a value import of `isReadableClub` read only from a type position;
	 *   - `await isReadableClub(clubId);` as a bare statement, answer thrown
	 *     away, club content served underneath it. `biome.json` turns on
	 *     `recommended` and nothing else, and `noFloatingPromises` is not in
	 *     that set, so no other gate here sees this one.
	 *
	 * Only a fourth shape — a bare unused import — is stopped anywhere, and not
	 * by this sweep: `noUnusedLocals` gives it TS6133.
	 *
	 * The incompleteness is pre-existing and is deliberately LEFT. Narrowing
	 * these four is its own change with its own blast radius: every call site of
	 * all four across the repo, not only the routes walked here. `isClubArchived`
	 * next door got a result-check for a different reason — it was WIDENED INTO
	 * this alternation for the MCP delegate, and a pure boolean's natural call
	 * shape IS the bare statement, so for that one the discrimination loss was
	 * new and repo-wide. Here it is the status quo, and the honest thing is to
	 * say what the regex gives rather than to claim a guarantee it does not.
	 * `describe("the name-only arm checks the NAME, not the call")` below pins
	 * these three so the claim stays measured.
	 */
	const ACTING_GATES =
		/isReadableClub|isReadableClubForMeeting|isReadableClubForMember|assertClubNotArchived/;

	/**
	 * The fifth gate, which needs more than its name (#776 item 3).
	 *
	 * `isClubArchived` is the pure predicate from `#/lib/club-archive`, and it
	 * earned a place here because a caller that has ALREADY joined
	 * `clubs.archived_at` onto the row it resolved must not issue a second query
	 * for the same fact — exactly what #566 removed from the membership guards.
	 * `assertClubNotArchived` is for a caller holding a club id and no resolved
	 * row; a caller holding the row reads the flag off it. Both are gates; only
	 * the cost differs.
	 *
	 * But it was added to the same flat alternation as the other four, and it is
	 * not like them: it is a BOOLEAN, and its result can be thrown away.
	 * `isClubArchived({ archivedAt: row.archivedAt });` as a bare statement
	 * satisfied a regex looking for the name, so every FUTURE route under
	 * `src/routes/api/` could clear this sweep by merely mentioning the
	 * identifier. It was widened for the MCP delegate, which genuinely does gate;
	 * the discrimination loss was repo-wide.
	 *
	 * So the name is necessary and not sufficient. The predicate's RESULT has to
	 * reach a conditional that throws, or a filter — either directly
	 * (`if (isClubArchived(row)) throw …`) or through the name it is bound to,
	 * which is the shape `authz-logic.ts` uses: the flag is stored on each club
	 * (`archived: isClubArchived(…)`), then thrown on in `authorizeToken` and
	 * filtered on in `authenticateToken`.
	 */
	const ARCHIVED_PREDICATE = "isClubArchived";

	/** The text inside the parens opening at `open`, and the index just past them. */
	function balanced(
		src: string,
		open: number,
	): { text: string; end: number } | null {
		let depth = 0;
		for (let i = open; i < src.length; i++) {
			if (src[i] === "(") depth += 1;
			else if (src[i] === ")") {
				depth -= 1;
				if (depth === 0) return { text: src.slice(open + 1, i), end: i + 1 };
			}
		}
		return null;
	}

	/**
	 * The statement an `if (…)` guards — its block, or the single statement up to
	 * the next `;`.
	 *
	 * Sliced exactly rather than read from a fixed window after the condition. A
	 * window is the over-capture trap `serverFnBody` above records: a `throw`
	 * belonging to the NEXT statement would land inside it and report a
	 * conditional throw that is not one.
	 */
	function guardedStatement(src: string, from: number): string {
		let i = from;
		while (i < src.length && /\s/.test(src[i] as string)) i += 1;
		if (src[i] === "{") {
			let depth = 0;
			for (let j = i; j < src.length; j++) {
				if (src[j] === "{") depth += 1;
				else if (src[j] === "}") {
					depth -= 1;
					if (depth === 0) return src.slice(i, j + 1);
				}
			}
			return src.slice(i);
		}
		const end = src.indexOf(";", i);
		return end === -1 ? src.slice(i) : src.slice(i, end + 1);
	}

	/** Every `if` condition whose guarded statement throws. */
	function throwingConditions(src: string): string[] {
		const out: string[] = [];
		for (const m of src.matchAll(/\bif\s*\(/g)) {
			const cond = balanced(src, (m.index ?? 0) + m[0].length - 1);
			if (!cond) continue;
			if (/\bthrow\b/.test(guardedStatement(src, cond.end)))
				out.push(cond.text);
		}
		return out;
	}

	/** Every `.filter(…)` argument. */
	function filterArguments(src: string): string[] {
		const out: string[] = [];
		for (const m of src.matchAll(/\.filter\s*\(/g)) {
			const arg = balanced(src, (m.index ?? 0) + m[0].length - 1);
			if (arg) out.push(arg.text);
		}
		return out;
	}

	/**
	 * The predicate call itself, plus every name its result is bound to.
	 *
	 * Empty when the identifier is never CALLED, so an import or a mention cannot
	 * open the door on its own.
	 */
	function archivedTokens(src: string): string[] {
		if (!new RegExp(`\\b${ARCHIVED_PREDICATE}\\s*\\(`).test(src)) return [];
		const tokens = new Set<string>([ARCHIVED_PREDICATE]);
		const bound = new RegExp(
			`([A-Za-z_$][\\w$]*)\\s*[:=]\\s*(?:await\\s+)?${ARCHIVED_PREDICATE}\\s*\\(`,
			"g",
		);
		for (const m of src.matchAll(bound)) tokens.add(m[1] as string);
		return [...tokens];
	}

	/** Does this source ACT on `isClubArchived`, rather than merely name it? */
	function actsOnArchivedPredicate(src: string): boolean {
		const tokens = archivedTokens(src);
		if (tokens.length === 0) return false;
		const conditions = throwingConditions(src);
		const filters = filterArguments(src);
		return tokens.some((token) => {
			const re = new RegExp(`\\b${token.replace(/[$]/g, "\\$&")}\\b`);
			return (
				conditions.some((c) => re.test(c)) || filters.some((f) => re.test(f))
			);
		});
	}

	/** The whole question this sweep asks of one source file. */
	function gatesOnArchive(src: string): boolean {
		return ACTING_GATES.test(src) || actsOnArchivedPredicate(src);
	}

	/**
	 * Routes whose gate lives in the `-logic` seam they delegate to, not in the
	 * route body — the normal shape here, since a route that does its own db work
	 * would fail `server-modules.guard.test.ts`.
	 *
	 * Named explicitly rather than followed automatically. Chasing imports would
	 * make this guard a resolver, and the failure mode of a half-working resolver
	 * is the one this whole file exists to prevent: it would report clean because
	 * it could not see, which is #565's shape. A wrong entry here fails loudly
	 * instead.
	 */
	const API_GATED_VIA: Record<string, string> = {
		"club.$clubId.logo.ts": "src/server/club-logo-logic.ts",
		// #1411. Both og endpoints delegate to the card input loaders: the club
		// card runs `isReadableClub` first, the meeting card reads through the
		// archive-gated `loadPublicFlyer`.
		"og.club.$clubId[.]png.ts": "src/server/og-card-logic.ts",
		"og.meeting.$clubId.$meetingKey[.]png.ts": "src/server/og-card-logic.ts",
		"pathways/ingest.ts": "src/server/pathways-ingest-logic.ts",
		// #773. The MCP endpoint's route body does nothing but delegate, and its
		// handler does nothing but authenticate and dispatch; the archive check
		// lives where the membership is resolved, which for a bearer token is
		// `authorizeToken`. It is the same lesson ingest taught (#555): a bearer
		// credential never passes through `requireMembership`, so it never gets
		// the archive check for free and has to carry its own.
		"mcp.ts": "src/server/mcp/authz-logic.ts",
	};

	function walk(dir: string, prefix = ""): string[] {
		const out: string[] = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				out.push(...walk(resolve(dir, entry.name), rel));
			} else if (entry.name.endsWith(".ts") && !entry.name.includes(".test.")) {
				out.push(rel);
			}
		}
		return out;
	}

	const apiDir = resolve(ROOT, "src/routes/api");
	const apiFiles = walk(apiDir);

	// Vacuity check, and the reason the walk is recursive: a flat read finds 7 of
	// the 8 and misses `pathways/ingest.ts`, the only one that was ungated.
	it("finds every API route, including nested ones", () => {
		expect(apiFiles.length).toBeGreaterThanOrEqual(8);
		expect(apiFiles).toContain("pathways/ingest.ts");
	});

	for (const file of apiFiles) {
		it(`${file} gates on the archive or is consciously waived`, () => {
			if (file in API_NO_GATE) return;
			// STRIPPED, because this is the "gate must BE present" class: a comment
			// naming `isReadableClub` would satisfy a raw read while the call was
			// gone. Three of these routes gate in their own body; two delegate, and
			// for those the seam named in `API_GATED_VIA` is what gets read.
			const via = API_GATED_VIA[file];
			const src = readStripped(resolve(via ? ROOT : apiDir, via ?? file));
			expect(
				gatesOnArchive(src),
				`${file} is a public HTTP endpoint under src/routes/api, which the createServerFn sweep above does not walk. Gate it on clubs.archived_at (isReadableClub / isReadableClubForMeeting / assertClubNotArchived), or read the flag off a row you already resolved with isClubArchived and THROW or FILTER on the result — naming that predicate and discarding what it returns does not count (#776). Failing all of those, add the route to API_NO_GATE with the reason it needs none. The Pathways ingest sat here ungated and let a live token write into a taken-down club (#555).`,
			).toBe(true);
		});
	}

	/**
	 * The predicate is only worth having if it can say NO (#776 item 3).
	 *
	 * Every case above asserts `true`, so a `gatesOnArchive` that returned `true`
	 * unconditionally would leave the whole sweep green — which is what the old
	 * flat alternation effectively did for any file that typed the identifier.
	 * These fixtures are the other half.
	 */
	describe("the isClubArchived arm discriminates (#776 item 3)", () => {
		const authz = readStripped(resolve(ROOT, "src/server/mcp/authz-logic.ts"));

		it("passes the MCP delegate, and on the NARROWED arm", () => {
			// It genuinely gates: `archived: isClubArchived(…)` on every club,
			// `if (club.archived) throw ARCHIVED` in authorizeToken, and
			// `.filter((c) => !c.archived)` in authenticateToken.
			expect(gatesOnArchive(authz)).toBe(true);
			// And it is the narrowed arm doing the work — none of the other four
			// appear in that module, so this case cannot be passing for free.
			expect(ACTING_GATES.test(authz)).toBe(false);
			expect(actsOnArchivedPredicate(authz)).toBe(true);
		});

		it("refuses a call whose result is discarded", () => {
			// The whole hole: this satisfied the old alternation.
			const src = `const rows = await load(clubId);\n\tisClubArchived({ archivedAt: rows[0].archivedAt });\n\treturn rows;\n`;
			expect(src).toContain("isClubArchived");
			expect(gatesOnArchive(src)).toBe(false);
		});

		it("refuses a result that is bound and then ignored", () => {
			const src = `const archived = isClubArchived(row);\n\treturn rows;\n`;
			expect(gatesOnArchive(src)).toBe(false);
		});

		it("refuses the identifier when it is imported and never called", () => {
			const src = `import { isClubArchived } from "#/lib/club-archive";\n\treturn rows;\n`;
			expect(gatesOnArchive(src)).toBe(false);
		});

		it("refuses the identifier when it appears only in a comment", () => {
			// Belt and braces with `readStripped`: the sweep reads comment-blind, and
			// the predicate would refuse this even if it did not.
			const src = stripComments(
				`// gated: if (isClubArchived(row)) throw new Error("archived");\n\treturn rows;\n`,
			);
			expect(gatesOnArchive(src)).toBe(false);
		});

		it("refuses a throw that is merely NEARBY the check", () => {
			// `guardedStatement` slices the statement the condition actually guards,
			// so an unrelated throw a few lines down is not borrowed as a gate. A
			// fixed look-ahead window would accept this.
			const src = [
				"const archived = isClubArchived(row);",
				"if (archived) { logger.warn('archived'); }",
				"if (!row) { throw new Error('not found'); }",
				"return rows;",
			].join("\n");
			expect(gatesOnArchive(src)).toBe(false);
		});

		it("accepts a throwing conditional, directly or through the bound name", () => {
			expect(
				gatesOnArchive(
					`if (isClubArchived(row)) throw new McpError("ARCHIVED", MSG);\n`,
				),
			).toBe(true);
			expect(
				gatesOnArchive(
					`const archived = isClubArchived(row);\n\tif (archived) {\n\t\tthrow new Error(CLUB_ARCHIVED_MESSAGE);\n\t}\n`,
				),
			).toBe(true);
		});

		it("accepts a filter over the flag", () => {
			expect(
				gatesOnArchive(`return rows.filter((c) => !isClubArchived(c));\n`),
			).toBe(true);
			expect(
				gatesOnArchive(
					`const all = rows.map((r) => ({ ...r, archived: isClubArchived(r) }));\n\treturn all.filter((c) => !c.archived);\n`,
				),
			).toBe(true);
		});
	});

	/**
	 * What the four-name alternation actually accepts (#776).
	 *
	 * The sibling above exists because a claim about `isClubArchived` went
	 * untested and was wrong. The `ACTING_GATES` docstring carried the same kind
	 * of untested claim about the other four, and it was wrong the same way.
	 * These are that claim, measured.
	 *
	 * They assert the CURRENT behaviour deliberately — each fixture gates nothing
	 * and clears this sweep anyway, and each was also run as a real file under
	 * `src/routes/api/` through `bun run typecheck` and `biome check` before
	 * being written down. Narrowing `ACTING_GATES` to demand a call, or a used
	 * result, is a good change and out of #776's scope; when someone makes it,
	 * these fail and point at the docstring that has to move with it.
	 */
	describe("the name-only arm checks the NAME, not the call (#776)", () => {
		it("accepts an import that is never called", () => {
			expect(
				gatesOnArchive(
					`import { isReadableClub } from "#/server/club-readable-logic";\n\nexport type Unused = typeof isReadableClub;\n`,
				),
			).toBe(true);
		});

		it("accepts a type-only import of the gate that throws by itself", () => {
			expect(
				gatesOnArchive(
					`import type { assertClubNotArchived } from "#/server/guards";\n\nexport type Gate = typeof assertClubNotArchived;\n`,
				),
			).toBe(true);
		});

		it("accepts a call whose answer is thrown away", () => {
			// The shape with teeth: it reads as a gate, runs as a no-op, and the
			// lint gate cannot see it — `noFloatingPromises` is not in biome's
			// `recommended` set, which is all `biome.json` enables.
			expect(
				gatesOnArchive(
					`await isReadableClub(clubId);\n\treturn serveClubContent(clubId);\n`,
				),
			).toBe(true);
		});
	});
});
