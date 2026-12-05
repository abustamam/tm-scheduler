/**
 * The focused duty editors' CALL-SITE wiring (#666).
 *
 * ## Why a source guard and not a render test
 *
 * The editor BODIES live in `components/club/personal-meeting-editors.tsx` and
 * are render-tested there; the Timer's stopwatch body (#729) lives in
 * `components/club/meeting-timer.tsx` and is render-tested there. What stays
 * here is what vitest cannot reach: the three route modules, which import
 * `#/server/meetings` → `#/db` and throw `DATABASE_URL is not set` on import.
 * Everything asserted below is an EXPRESSION on one of those routes —
 * CODING_STANDARDS' "a component tested through its props cannot see a WRONG
 * prop", where the props are computed.
 *
 * ## The one assertion that could not be written any other way
 *
 * The duty registry hands out `/club/:clubId/meeting/:key/me/theme` as a plain
 * STRING. Nothing type-checks it against the router: `role-duties.ts` is
 * db-free by construction and knows nothing about `routeTree.gen.ts`, and the
 * checklist renders it through `<Link to={duty.href(target)}>`, which accepts
 * any string. So a rename of either route file — or a file named
 * `…me.theme.tsx` instead of `…me_.theme.tsx`, which resolves as a CHILD of a
 * personal page that renders no `<Outlet />` and therefore renders nothing —
 * leaves every other gate in this repo green while the club's Grammarian taps a
 * checklist row and lands on a 404. The first describe closes that by matching
 * each href against the generated route tree's own `fullPath` list.
 *
 * ## Which reader
 *
 * `readSource` blanks comments, which is correct for "this pattern must BE
 * present" — a route file whose header MENTIONS the payload builder would
 * otherwise satisfy the assertion after the call was deleted, and both of these
 * route files carry long headers naming most of what follows. The negatives
 * read RAW, per `guard-source.ts`: the stripper is a lexer that does not track
 * string literals, so blanking can erase the offending code from the text being
 * searched — a false PASS on exactly the half that exists to catch a regression.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	dutiesForRole,
	personalMeetingHref,
	ROLE_CONFIRM_PROMPT,
} from "#/lib/role-duties";
import { ROLE_TEMPLATE } from "#/lib/role-template";
import { readSource } from "#/test/guard-source";

const ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
const THEME_ROUTE = "src/routes/club.$clubId.meeting.$meetingId_.me_.theme.tsx";
const WORD_ROUTE = "src/routes/club.$clubId.meeting.$meetingId_.me_.word.tsx";
const TOPICS_ROUTE =
	"src/routes/club.$clubId.meeting.$meetingId_.me_.topics.tsx";
const TIMER_ROUTE = "src/routes/club.$clubId.meeting.$meetingId_.me_.timer.tsx";
const SCRIPT_ROUTE =
	"src/routes/club.$clubId.meeting.$meetingId_.me_.script.tsx";
const EDITORS = "src/components/club/personal-meeting-editors.tsx";
const PERSONAL_BODY = "src/components/club/personal-meeting-body.tsx";

/** Comment-blind — for "this pattern must BE present". */
const theme = readSource(resolve(ROOT, THEME_ROUTE));
const word = readSource(resolve(ROOT, WORD_ROUTE));
const topics = readSource(resolve(ROOT, TOPICS_ROUTE));
const timer = readSource(resolve(ROOT, TIMER_ROUTE));
const script = readSource(resolve(ROOT, SCRIPT_ROUTE));
const editors = readSource(resolve(ROOT, EDITORS));
/** Verbatim — for "this offender must be ABSENT". Never `readSource`. */
const rawEditors = readFileSync(resolve(ROOT, EDITORS), "utf8");
const rawTheme = readFileSync(resolve(ROOT, THEME_ROUTE), "utf8");
const rawWord = readFileSync(resolve(ROOT, WORD_ROUTE), "utf8");
const rawTopics = readFileSync(resolve(ROOT, TOPICS_ROUTE), "utf8");

describe("every duty href is a route that exists", () => {
	// The generated tree is the only place the router's real URL set is written
	// down. Matching against it rather than against a FILE NAME is deliberate:
	// the two trailing underscores that keep these routes out of the personal
	// page's (absent) `<Outlet />` do not appear in the URL at all, so a
	// filename-shaped assertion would pass for a file that serves nothing.
	const tree = readSource(resolve(ROOT, "src/routeTree.gen.ts"));
	const fullPaths = new Set(
		[...tree.matchAll(/fullPath: '([^']+)'/g)].map((m) => m[1]),
	);
	/** The router's own param spellings, handed to the registry — so what a duty
	 *  emits IS a route path, directly comparable to `fullPath`. */
	const TARGET = { clubId: "$clubId", meetingId: "$meetingId" };

	it("finds the route tree (vacuity floor)", () => {
		// Counts routes, which is the STRUCTURE this guard is about, rather than a
		// lexical proxy. ~50 routes today; a tree that collapsed below 20 has not
		// been generated properly and every assertion below would pass vacuously
		// only if the set were empty — which this makes impossible.
		expect(fullPaths.size).toBeGreaterThanOrEqual(20);
	});

	for (const role of ROLE_TEMPLATE) {
		for (const duty of dutiesForRole({
			roleName: role.name,
			roleKey: role.key,
		})) {
			it(`${duty.id} → a real route`, () => {
				expect(
					fullPaths.has(duty.href(TARGET)),
					`${duty.id}'s href ${duty.href(TARGET)} matches no route in routeTree.gen.ts — the checklist row 404s`,
				).toBe(true);
			});
		}
	}

	it("the personal page itself is a real route", () => {
		expect(fullPaths.has(personalMeetingHref(TARGET))).toBe(true);
	});

	it("the confirm-only prompt's roles guide is a real route", () => {
		expect(fullPaths.has(ROLE_CONFIRM_PROMPT.href(TARGET))).toBe(true);
	});

	it("the Timer's stopwatch is a real route (#729)", () => {
		// Asserted DIRECTLY, not through the registry sweep above, and that is
		// the point rather than belt-and-braces. #729 deliberately ships no
		// `DutyId` — `RoleDuty` requires a truthful `done` and nothing was stored
		// to derive one from until #730 — so the sweep, which only walks
		// registered duties, could not see this route at all. It is reached from
		// one hardcoded `<Link>` on the personal meeting page, and a rename of the
		// route file would leave every other gate in this repo green while the
		// club's Timer taps it and lands on a 404.
		expect(
			fullPaths.has(
				`/club/${TARGET.clubId}/meeting/${TARGET.meetingId}/me/timer`,
			),
		).toBe(true);
	});

	it("the Toastmaster's script is a real route (#1480)", () => {
		// protects=the job card's and the export menu's links to it; fails_when=the
		// route file is renamed or moves out of the `me_` spelling (the parent
		// assertion below catches the second); no_claim=that it renders.
		expect(
			fullPaths.has(
				`/club/${TARGET.clubId}/meeting/${TARGET.meetingId}/me/script`,
			),
		).toBe(true);
	});

	// A matching URL is NOT proof the page renders, and this is the case that
	// makes the distinction real rather than theoretical. Verified by mutation:
	// renaming the theme route to `…$meetingId_.me.theme.tsx` — the obvious
	// spelling, and the one #666's own file list uses — regenerates a tree whose
	// `fullPath` is byte-identical while `parentRoute` becomes the PERSONAL PAGE
	// and `me` becomes `…MeRouteWithChildren`. That page renders no `<Outlet />`,
	// so the editor mounts nowhere: the URL resolves, the loader runs, and the
	// visitor is shown the personal page again with no error anywhere. Every
	// assertion above stays green. The `me_` segment is what prevents it.
	it("the editors hang off the club shell, not off the outlet-less personal page", () => {
		for (const leaf of ["theme", "word", "timer", "topics", "script"]) {
			expect(
				tree,
				`${leaf} editor must be a child of the /club/$clubId shell`,
			).toMatch(
				new RegExp(
					`'/club/\\$clubId/meeting/\\$meetingId_/me_/${leaf}': \\{[\\s\\S]{0,260}parentRoute: typeof ClubClubIdRoute\\b`,
				),
			);
		}
	});

	it("no route file is given children unless it renders an <Outlet />", () => {
		// The general form of the rule above, stated over the one route that would
		// silently absorb these two. Read comment-blind: `me.tsx`'s header explains
		// at length that it renders no `<Outlet />`, and a raw read would match
		// that sentence and pass while the element was still absent.
		const me = readSource(
			resolve(ROOT, "src/routes/club.$clubId.meeting.$meetingId_.me.tsx"),
		);
		const hasOutlet = me.includes("<Outlet");
		const hasChildren = tree.includes(
			"ClubClubIdMeetingMeetingIdMeRouteChildren",
		);
		expect(
			hasOutlet || !hasChildren,
			"the personal meeting page has child routes but renders no <Outlet /> — those children resolve and render nothing",
		).toBe(true);
	});
});

describe("the routes hand the editors RAW loader fields", () => {
	// The #319 shape: had the route computed `canEdit` and passed a boolean, the
	// single expression deciding who may edit a meeting from a forwarded chat
	// link would be untested by construction. The editors derive it themselves.
	for (const [name, src] of [
		["theme", theme],
		["word", word],
		["topics", topics],
	] as const) {
		it(`${name}: passes meeting/slots/canManage straight through`, () => {
			expect(src).toContain("meeting={meeting}");
			expect(src).toContain("slots={slots}");
			expect(src).toContain("canManage={canManage}");
			expect(src).toContain("memberId={myId}");
		});

		it(`${name}: passes no precomputed capability`, () => {
			const raw = readFileSync(
				resolve(
					ROOT,
					{ theme: THEME_ROUTE, word: WORD_ROUTE, topics: TOPICS_ROUTE }[name],
				),
				"utf8",
			);
			expect(raw).not.toMatch(/canEdit=\{/);
			expect(raw).not.toMatch(/resolveMeetingViewer/);
		});

		it(`${name}: keys the identity on the RAW clubId param`, () => {
			// The identity gate stores under the raw `$clubId` segment. Reading it
			// with `clubUuid` would resolve an identity nothing ever wrote.
			expect(src).toContain("useEffectiveMember(clubId, session)");
		});
	}
});

describe("the personal page's link INTO the stopwatch (#729/#730)", () => {
	// The only entrance to `/me/timer`. #729 shipped it as a hardcoded `<Link>`
	// because `RoleDuty` requires a truthful `done` and nothing was stored to
	// derive one from; #730 stored it, so the link is now the `timing` duty and
	// the registry sweep at the top of this file reaches it. What is asserted
	// here is the pair that sweep cannot see: that the literal is GONE, and that
	// the context feeding the duty's `done` actually carries the field.
	const body = readSource(resolve(ROOT, PERSONAL_BODY));
	const rawBody = readFileSync(resolve(ROOT, PERSONAL_BODY), "utf8");

	it("the timer route is reached through the registry, not a second literal", () => {
		// RAW negative, across both spellings #729 used: a surviving hardcoded
		// path would be a SECOND way in, and the two would drift the moment the
		// route moved — which is what the "the duty registry owns where a duty is
		// done… Never hardcode one here" comment in that file is about.
		expect(rawBody).not.toContain("/me/timer");
		expect(rawBody).not.toContain("me_/timer");
	});

	// protects=the Timer's timing duty can be ticked; fails_when=the shared
	// helper stops passing the meeting-scoped hasTiming, or /me stops using it;
	// no_claim=a timing is actually recorded.
	it("passes hasTiming into the duty context", () => {
		// Without this the `timing` duty's `done` is permanently false, which is
		// precisely the outcome `role-duties.ts` forbids and the reason #729
		// deferred the duty rather than shipping an always-unticked box. A missing
		// `FIELD_BY_DUTY` entry is a typecheck failure over in
		// `role-duties.test.ts`; a missing PASS-THROUGH here is not, so it needs
		// its own assertion.
		// The context is built in the helper both `/me` and the meeting page's
		// card share (#1376); `/me` must go through it.
		expect(readSource("src/components/club/duty-context.ts")).toContain(
			"hasTiming: view.meeting.hasTiming",
		);
		expect(body).toContain("buildDutyContext(view, role)");
	});

	it("does NOT close the checklist when the answer window closes", () => {
		// A DELIBERATE reversal of #729, recorded here because it is reversible by
		// accident and the reasons pull opposite ways.
		//
		// #729 gated its hardcoded stopwatch link on `writesClosed` "so a
		// month-old meeting does not sprout a stopwatch". #730 makes the timing
		// write legitimate exactly then: minutes are written AFTER the meeting by
		// definition, the server accepts a `completed` one on purpose, and the
		// club's reason for wanting the record at all — "do our speakers
		// habitually run over" — is served by a Timer filling it in afterwards.
		// Gating the only link to that surface would have made the feature
		// unusable in the window it exists for.
		//
		// So the duty renders like the other three: through the registry, on the
		// same terms, ticked or not. A CANCELLED meeting is refused server-side
		// with a message the surface shows verbatim.
		//
		// RAW, and bounded to the duty `<section>` rather than to the file:
		// `writesClosed` legitimately gates the ANSWER buttons above it and the
		// notice beside them, so a file-wide negative would fail on correct code.
		//
		// A computed slice needs a floor and an anchor, per CODING_STANDARDS —
		// every false PASS this repo has had from a source guard was an empty or
		// mis-anchored one, and an unbounded slice here caught `AnswerState`'s own
		// prop at the bottom of the file and produced a false FAIL instead.
		// Anchored at the CONDITIONAL that opens the section, not at the heading
		// inside it: the obvious place to re-add the gate is the `{holdsRole ? (`
		// wrapper, which sits above the heading and which a heading-anchored slice
		// would not see. Verified by mutation — gating that wrapper leaves a
		// heading-anchored version green.
		const heading = rawBody.indexOf("Before the meeting");
		const start = rawBody.lastIndexOf("{holdsRole", heading);
		const end = rawBody.indexOf("</section>", heading);
		expect(heading, "the duty heading must be found").toBeGreaterThan(-1);
		expect(
			start,
			"the section's own conditional must be found",
		).toBeGreaterThan(-1);
		expect(end, "the duty section must be closed").toBeGreaterThan(heading);
		const section = rawBody.slice(start, end);
		expect(section).toContain("dutiesForRole({");
		expect(section).toContain("ROLE_CONFIRM_PROMPT.href(target)");
		expect(section).not.toContain("writesClosed");
	});

	// protects=speechTitle per slot, hasTiming per meeting; fails_when=either is
	// read at the other's scope in the helper or /me inlines its own context;
	// no_claim=the duty ticks render correctly.
	it("keeps the meeting-scoped and slot-scoped fields distinct", () => {
		// `speechTitle` is per-SLOT (a member can hold two speaker slots and one
		// title must not tick both); `hasTiming` is per-MEETING, because a timing
		// is recorded against a SPEAKER's slot and never against the Timer's own.
		// Reading either at the other's scope is a silently wrong tick.
		const rawCtx = readFileSync(
			resolve(ROOT, "src/components/club/duty-context.ts"),
			"utf8",
		);
		expect(readSource("src/components/club/duty-context.ts")).toContain(
			"speechTitle: role.speechTitle",
		);
		expect(rawCtx).not.toContain("hasTiming: role.");
		expect(rawBody).not.toContain("hasTiming: role.");
		expect(rawBody).not.toContain("speechTitle:");
	});
});

describe("the Timer's stopwatch route (#729)", () => {
	it("keys the identity on the RAW clubId param", () => {
		// Same rule as the two editors, and the same failure: the identity gate
		// stores under the raw `$clubId` segment, so reading it with `clubUuid`
		// resolves an identity nothing ever wrote and the Timer is asked to pick
		// their name again on a page they were sent to by name.
		expect(timer).toContain("useEffectiveMember(clubId, session)");
	});

	it("derives the run sheet through resolveAgendaRows, never its own marks", () => {
		// The clock's green/yellow/red must be the PRINTED agenda's, character for
		// character. `resolveAgendaRows` is the one seam all three run-sheet
		// surfaces go through; a route that re-derived marks from `slots` would
		// put the Timer's phone and the Timer's paper card in disagreement, which
		// is the whole failure #443 closed for the deck.
		expect(timer).toContain("resolveAgendaRows({");
		expect(timer).toMatch(
			/resolveAgendaRows\(\{[\s\S]{0,400}tableTopicsLimits: \{/,
		);
	});

	it("takes the back link from the duty registry, not a second literal", () => {
		// `personalMeetingHref` owns the path back out — the registry hands out the
		// links IN, so a second spelling here is the drift `TMOD_ROLE_KEY`'s
		// docblock describes.
		expect(timer).toContain("personalMeetingHref({ clubId, meetingId })");
	});

	it("performs no write ITSELF — the component it renders does", () => {
		// Named for what it asserts. #729 shipped a surface that stored nothing at
		// all, and this case's first wording said so; #730 made the surface write,
		// and the case kept passing because it only ever looked at the ROUTE. The
		// rule it actually holds is the one every route file here obeys: a route
		// module imports `#/server/meetings` and therefore cannot be mounted in
		// vitest, so a write placed in one is invisible to the whole suite. The
		// write lives in `meeting-timer.tsx`, where `meeting-timer.test.tsx`
		// executes it against a mocked server fn.
		//
		// RAW negative, per `guard-source.ts`: stripping comments here could only
		// loosen it.
		const raw = readFileSync(resolve(ROOT, TIMER_ROUTE), "utf8");
		expect(raw).not.toMatch(/#\/server\/timings/);
		expect(raw).not.toMatch(/recordTiming\(/);
	});
});

describe("the Toastmaster's script route (#1480)", () => {
	// protects=the members-only introductions: the route must pick the loader by
	//   `context.shell`, so a signed-out visitor is served the public reader.
	// fails_when=the fork is replaced by one reader for everyone.
	// no_claim=that the page renders; source text only.
	it("keeps the PII loader fork verbatim", () => {
		expect(script).toContain(
			"context.shell ? getMeetingByKey : getPublicMeetingByKey",
		);
	});

	// protects=a time on the script is the printed agenda's.
	// fails_when=the route skips applyFlex or buildTimeline, or re-derives rows.
	// no_claim=that the page renders; source text only.
	it("derives its times through the print route's own sequence", () => {
		expect(script).toContain("resolveAgendaRows({");
		expect(script).toMatch(/applyFlex\(runRows, meeting\.lengthMinutes\)/);
		expect(script).toContain("buildTimeline(flex.rows");
		expect(script).toContain("introductions: speechIntroductions");
	});

	// protects=a signed-in non-member does not get the Sign in link: the route
	//   reads the parent's `hasSession` (true for any session), not `authCtx`
	//   (null for a signed-in non-member too).
	// fails_when=the route reads `authCtx` again, or stops passing hasSession to
	//   scriptSignInRedirect.
	// no_claim=that the route renders (it cannot in vitest; the helper's own test
	//   covers the decision).
	it("keys the Sign in link on the parent's hasSession, not authCtx", () => {
		expect(script).toContain("const { hasSession } = Route.useRouteContext()");
		expect(script).toMatch(/scriptSignInRedirect\(\{[^}]*hasSession/);
		expect(script).not.toContain("authCtx");
	});

	// protects=the route performs no write: the only server import is
	//   `#/server/meetings`, and only its two readers come through it.
	// fails_when=the route imports another server module, or a third name
	//   (a writer) from `#/server/meetings`.
	// no_claim=anything about rendering; RAW source, per `guard-source.ts`.
	it("performs no write", () => {
		const raw = readFileSync(resolve(ROOT, SCRIPT_ROUTE), "utf8");
		const serverImports = [
			...raw.matchAll(/import\s*\{([^}]*)\}\s*from\s*"#\/server\/([^"]+)"/g),
		];
		expect(serverImports.map((m) => m[2])).toEqual(["meetings"]);
		const names = (serverImports[0]?.[1] ?? "")
			.split(",")
			.map((n) => n.trim())
			.filter(Boolean)
			.sort();
		expect(names).toEqual(["getMeetingByKey", "getPublicMeetingByKey"]);
		expect(raw).not.toMatch(/#\/server\/(?!meetings")/);
	});
});

describe("saving refreshes the personal page and stays put (#666, #1688)", () => {
	// The personal page reads its checklist from a `useQuery`, so the
	// invalidation is still what makes its row show the saved value. Since #1688
	// the route no longer navigates away: the editor shows `DutySavedPanel`.
	for (const [name, src, raw] of [
		["theme", theme, rawTheme],
		["word", word, rawWord],
		["topics", topics, rawTopics],
	] as const) {
		it(`${name}: invalidates the personal-meeting query`, () => {
			expect(src).toContain(
				'queryKey: ["personal-meeting", clubUuid, meetingId]',
			);
		});

		// protects=the saved panel staying on screen after a save (#1688);
		// fails_when=a route calls navigate( again (RAW read, so a stripped string
		// cannot hide it); no_claim=that the panel renders (editors test).
		it(`${name}: does not navigate away on save`, () => {
			expect(raw).not.toMatch(/navigate\(/);
		});
	}
});

describe("the task pages accept ?as= (#1688)", () => {
	// protects=a nudge link's `as` reaching the seed hook on each task page;
	// fails_when=validateSearch (which would drop `as` from the URL type) or the
	// hook call is deleted from any of the three; no_claim=what the hook does
	// (use-duty-page-as-seed.test.tsx) or that the route renders.
	for (const [name, src] of [
		["theme", theme],
		["word", word],
		["topics", topics],
	] as const) {
		it(`${name}: declares validateSearch for \`as\` and calls useDutyPageAsSeed with it`, () => {
			expect(src).toMatch(
				/validateSearch: \(search: Record<string, unknown>\) => \(\{\s*as: typeof search\.as === "string" && search\.as \? search\.as : undefined,/,
			);
			expect(src).toMatch(
				/useDutyPageAsSeed\(\{\s*clubId,\s*clubUuid,\s*meetingId,\s*as\s*\}\)/,
			);
			expect(src).toContain("if (pending)");
		});
	}
});

describe("the writes go through the tested payload builders", () => {
	/** `updateWordOfTheDaySchema`'s own keys — the wire contract the word
	 *  editor's payload is swept against, both ways (#793). */
	const wodSchemaKeys = (() => {
		const src = readSource(resolve(ROOT, "src/server/meetings.ts"));
		const start = src.indexOf("const updateWordOfTheDaySchema = z.object({");
		expect(start, "updateWordOfTheDaySchema not found").toBeGreaterThan(-1);
		const body = src.slice(start, src.indexOf("});", start));
		return [...body.matchAll(/^\t(\w+):/gm)].map((m) => m[1]);
	})();

	/**
	 * Inverted by #772, and the direction is the whole change. `updateMeeting` was
	 * a full REPLACE, so this pair used to REQUIRE a nine-field payload assembled
	 * by `themeOnlyUpdate` from the page's loader snapshot — and forbid a
	 * hand-rolled one. It is now a PATCH, so the correct payload is the small one,
	 * and the echo is the bug: it wrote back a snapshot, reverting a Word of the
	 * Day the Grammarian had saved after this page loaded.
	 *
	 * These are source greps because a route file cannot be imported by vitest at
	 * all; the payload itself is asserted in
	 * `src/components/club/personal-meeting-editors.test.tsx`.
	 */
	it("the theme editor sends the theme and the two identity fields, nothing more", () => {
		const payload = editors.slice(
			editors.indexOf("updateMeeting({"),
			editors.indexOf('"Theme saved."'),
		);
		expect(payload).toContain("meetingId: props.meeting.id");
		expect(payload).toContain("selfMemberId: props.memberId");
		expect(payload).toContain("theme,");
		// DERIVED from `updateMeetingSchema`, not hand-listed. #666's sweep read its
		// field list off that schema, so a NEW meta field was auto-enrolled into the
		// theme editor's obligation; a hand-written list of eight names loses that —
		// a future `subtitle` added to the schema, to `EditorMeeting`, and echoed
		// onto this payload from `props.meeting` would reintroduce the page-load
		// snapshot lost update with every test green.
		const schemaBody = (() => {
			const src = readSource(resolve(ROOT, "src/server/meetings.ts"));
			const start = src.indexOf("const updateMeetingSchema = z.object({");
			expect(start, "updateMeetingSchema not found").toBeGreaterThan(-1);
			return src.slice(start, src.indexOf("});", start));
		})();
		const forbidden = [...schemaBody.matchAll(/^\t(\w+):/gm)]
			.map((m) => m[1])
			// The three the editor legitimately sends: the two identity fields and
			// the one field it edits.
			.filter((k) => !["meetingId", "selfMemberId", "theme"].includes(k));
		// Vacuity floor: 13 schema keys minus the 3 above.
		expect(forbidden.length).toBeGreaterThanOrEqual(10);
		for (const field of forbidden) {
			expect(
				payload,
				`${field} must not be on the theme payload — see #772`,
			).not.toMatch(new RegExp(`^\\s*${field}:`, "m"));
		}
	});

	it("the deleted echo is not reachable from here", () => {
		// `themeOnlyUpdate` / `MeetingMetaEcho` went with #772. A reimplementation
		// under either name is the lost update coming back.
		expect(rawEditors).not.toContain("themeOnlyUpdate");
		expect(rawEditors).not.toContain("MeetingMetaEcho");
		expect(rawEditors).not.toContain("meeting-meta-update");
	});

	it("the word editor sends only the fields the officer edited", () => {
		// Inverted by #793, the same way and for the same reason the theme pair
		// above was inverted by #772. `applyWordOfTheDayUpdate` used to null what it
		// was not given, so this assertion REQUIRED all three fields on every save —
		// and since they were seeded from a page-load snapshot, the save wrote back
		// a `wodExample` the Toastmaster had added since. That writer is a patch
		// now, so the correct payload names no column at all: the three reach it
		// only through `wordOfTheDayPatch`, which omits what was not edited.
		const payload = editors.slice(
			editors.indexOf("updateWordOfTheDay({"),
			editors.indexOf('"Word of the day saved."'),
		);
		expect(payload).toContain("meetingId: props.meeting.id");
		expect(payload).toContain("selfMemberId: props.memberId");
		expect(payload).toContain("...wordOfTheDayPatch(seed, {");
		// DERIVED from `updateWordOfTheDaySchema`, not hand-listed, so a fourth
		// Word-of-the-Day column added to the wire is auto-enrolled into this
		// negative rather than being the one field that may be echoed.
		const forbidden = wodSchemaKeys.filter(
			(k) => !["meetingId", "selfMemberId"].includes(k),
		);
		// Vacuity floor: the three WOD columns.
		expect(forbidden.length).toBeGreaterThanOrEqual(3);
		for (const field of forbidden) {
			expect(
				payload,
				`${field} must not be named on the word payload — see #793`,
			).not.toMatch(new RegExp(`^\\s*${field}:`, "m"));
		}
	});

	it("every WOD field on the wire is enrolled in the payload builder", () => {
		// The mirror failure of the negative above, and the one it cannot see: a
		// fourth column added to `updateWordOfTheDaySchema` and to the form, and
		// never paired in `WOD_PATCH_FIELDS`. Nothing throws — the input renders,
		// the officer types, Save reports success and the value is never sent.
		const pairs = editors.slice(
			editors.indexOf("const WOD_PATCH_FIELDS = ["),
			editors.indexOf("] as const satisfies"),
		);
		expect(pairs.length, "WOD_PATCH_FIELDS not found").toBeGreaterThan(20);
		const unpaired = wodSchemaKeys
			.filter((k) => !["meetingId", "selfMemberId"].includes(k))
			.filter((k) => !pairs.includes(`"${k}"`));
		expect(
			unpaired,
			`updateWordOfTheDaySchema fields the word editor never sends: ${unpaired.join(", ")}`,
		).toEqual([]);
	});

	it("both editors write against the RESOLVED meeting uuid", () => {
		// The `$meetingId` URL segment is a club-local date key and both writers
		// validate `z.string().uuid()` — passing it rejects the save AFTER the
		// page rendered fine.
		//
		// Asserted AT each payload rather than as a blanket "`props.meetingId`
		// never appears": the back link legitimately passes that segment to
		// `personalMeetingHref`, which wants the URL spelling the visitor arrived
		// with, so a file-wide negative fails on correct code.
		expect(editors).toMatch(
			/updateMeeting\(\{[\s\S]{0,120}meetingId: props\.meeting\.id/,
		);
		expect(editors).toMatch(
			/updateWordOfTheDay\(\{[\s\S]{0,200}meetingId: props\.meeting\.id/,
		);
		expect(editors).toMatch(
			/updateTableTopicsNotes\(\{[\s\S]{0,120}meetingId: props\.meeting\.id/,
		);
		expect([...editors.matchAll(/meetingId: props\.meeting\.id/g)].length).toBe(
			3,
		);
	});

	it("the route never reaches past the editor to write", () => {
		// RAW negative: the whole point of the component split is that the write
		// and its round trip are testable. A route that called the writer itself
		// would be invisible to vitest again.
		expect(rawTheme).not.toContain("updateMeeting(");
	});
});
