/**
 * The join link is WITHHELD from the in-room artifacts (#731).
 *
 * ## The decision this enforces
 *
 * A video-call join URL is not private data, it is a key to the door: anyone
 * holding it can walk into the meeting, and there is no revocation short of a
 * new room. `/print`, `/present`, `/word` and the `.pptx` export are the four
 * surfaces that get projected onto a wall, printed onto paper and forwarded to
 * whoever asks — and nobody types a URL off a projector anyway, so there the
 * link is risk with no matching benefit.
 *
 * ## Two halves, because a source grep alone was NOT the enforcement (#754)
 *
 * `getMeetingByKey` and `getPublicMeetingByKey` both return `loadMeetingDetail`
 * (`server/meetings.ts`), whose own docblock says "ONE loader, shared with the
 * agenda editor". There is exactly one payload shape, and `loadMeetingDetail`
 * reads the meeting with `db.query.meetings.findFirst`, so `join_url` is on the
 * payload of every consumer the moment the column exists. Narrowing it THERE
 * takes the link off the page it is for: gating on `canManage` hides it from
 * ordinary members, who are its entire audience
 * (`public-meeting-contact.guard.test.ts` records that a signed-in non-admin
 * gets `canManage=false`), and splitting the loader breaks the agenda editor's
 * clock, computed from the same slots for the same reason.
 *
 * #731 concluded from that that the withholding had to be RENDER-side, and that
 * this source sweep was therefore the only enforcement available. The first
 * half is right; the second does not follow, and the gap between them was a
 * live leak for the whole life of the feature. A render-side rule governs what
 * is PAINTED. The three route loaders returned `{ ...data, logoUrl }`, and
 * TanStack Start dehydrates loader data into the served document — so the URL
 * was in `view-source` on `/print?chrome=none`, `/present` and `/word` whether
 * or not a component drew it, measured at exactly one occurrence each. A grep
 * for the identifier cannot, by construction, see a field riding a spread.
 *
 * So there are two halves here and each sees what the other cannot:
 *
 *   - **the PAYLOAD half** runs each public artifact route's real loader and
 *     asserts over what it returns — the object that gets serialised into the
 *     page. That is the enforcement. It is field-agnostic, so it also catches
 *     the next column nobody thought about.
 *   - **the SOURCE half** stays, because a payload test cannot see a component
 *     that reaches for the field some other way. A layout handed `joinUrl` as a
 *     prop and choosing not to draw it today passes every snapshot and is one
 *     careless line from leaking.
 *
 * The withholding itself lives in `#/lib/in-room-meeting-payload`, which names
 * the meeting columns an artifact may carry. Its docblock says why that is an
 * allowlist rather than a `delete`.
 *
 * ## Reading RAW for the negative half
 *
 * The offender sweep below reads the file UNSTRIPPED, deliberately, and
 * `#/test/guard-source` says why in its own header: the stripper is a lexer that
 * does not track string or template literals, so blanking can erase the very
 * text being searched for and turn a real leak into a PASS. For a
 * "must-not-appear" assertion a comment can only cause a false FAILURE, which a
 * human sees and fixes in a minute. The must-BE-present half below is the
 * opposite shape and reads comment-blind through `readSource`, because there a
 * comment mentioning the pattern would satisfy the assertion after the real code
 * was deleted.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSource } from "#/test/guard-source";

// The payload half runs the four public artifact route loaders for real, which
// means importing the route modules — and every one of them reaches `#/db` →
// `pg` through a server fn at module load. Mock the union of what the four
// pull in; the loaders under test only ever call the first three.
vi.mock("#/lib/club-route", () => ({ resolveClubOrRedirect: vi.fn() }));
vi.mock("#/server/club-logo", () => ({ getClubLogoMeta: vi.fn() }));
vi.mock("#/server/meetings", () => ({ getPublicMeetingByKey: vi.fn() }));
// `getVoteParticipation` rides in through `MeetingPresent` (the projector's
// participation badge); the other three through the ballot the vote route
// renders.
vi.mock("#/server/voting", () => ({
	getVoteParticipation: vi.fn(),
	joinBallot: vi.fn(),
	getBallot: vi.fn(),
	submitVote: vi.fn(),
}));
// Reached transitively through `PickNameForm`, which the vote route renders.
vi.mock("#/server/members", () => ({ listMembers: vi.fn() }));
// The flyer route's one reader (#931).
vi.mock("#/server/promo", () => ({ getPublicFlyer: vi.fn() }));
// The digital agenda's role descriptions (#1335).
vi.mock("#/server/role-definitions", () => ({ getPublicClubRoles: vi.fn() }));
// Reached through `MeetingRunOfShow`'s "You" badge; never called by a loader.
vi.mock("#/lib/auth-client", () => ({ authClient: { useSession: vi.fn() } }));

import { resolveClubOrRedirect } from "#/lib/club-route";
import {
	IN_ROOM_MEETING_FIELDS,
	IN_ROOM_NEXT_MEETING_FIELDS,
	IN_ROOM_NEXT_MEETING_ROLE_FIELDS,
} from "#/lib/in-room-meeting-payload";
import { FLYER_MEETING_FIELDS } from "#/lib/promo-template";
import { getClubLogoMeta } from "#/server/club-logo";
import { getPublicMeetingByKey } from "#/server/meetings";
import { getPublicFlyer } from "#/server/promo";
import { getPublicClubRoles } from "#/server/role-definitions";
import { Route as AgendaRoute } from "./club.$clubId_.meeting.$meetingId.agenda";
import { Route as FlyerRoute } from "./club.$clubId_.meeting.$meetingId.flyer";
import { Route as PresentRoute } from "./club.$clubId_.meeting.$meetingId.present";
import { Route as PrintRoute } from "./club.$clubId_.meeting.$meetingId.print";
import { Route as VoteRoute } from "./club.$clubId_.meeting.$meetingId.vote";
import { Route as WordRoute } from "./club.$clubId_.meeting.$meetingId.word";

const root = resolve(__dirname, "..", "..");
const raw = (rel: string) => readFileSync(resolve(root, rel), "utf8");

/** `joinUrl`, `join_url`, `JOIN_URL` — any spelling of the field, anywhere. */
const JOIN_URL = /join[_-]?url/i;

/**
 * Every module that draws, or serialises, one of the four withheld surfaces.
 *
 * The three route files plus the components and builders they delegate to: a
 * route that passed `joinUrl` down would be caught here, and so would a
 * component that reached for it while its route stayed clean.
 *
 * `meeting-agenda-print.tsx` renders all FOUR print layouts (editorial, compact,
 * classic, packet) from one module, which is why one entry covers the "all four
 * layouts" clause of the acceptance criteria.
 */
const WITHHELD = [
	"src/routes/club.$clubId_.meeting.$meetingId.print.tsx",
	"src/routes/club.$clubId_.meeting.$meetingId.present.tsx",
	"src/routes/club.$clubId_.meeting.$meetingId.word.tsx",
	// The digital agenda (#1335): public, phone-sized, and the one that is meant
	// to be read off a screen, so it is held to the same rule.
	"src/routes/club.$clubId_.meeting.$meetingId.agenda.tsx",
	"src/components/agenda/meeting-run-of-show.tsx",
	"src/components/agenda/meeting-agenda-print.tsx",
	"src/components/agenda/meeting-present.tsx",
	"src/components/agenda/word-of-the-day-poster.tsx",
	"src/lib/agenda-slides.ts",
	"src/lib/agenda-template-slides.ts",
	"src/lib/deck-to-pptx.ts",
	// The next-meeting slide (#932): its data module and its on-screen body.
	"src/lib/next-meeting-summary.ts",
	"src/components/agenda/next-meeting-body.tsx",
	// Marketing blasts (#931): the public flyer route, its two layouts and the
	// PNG exporter's wrapper, the renderer every blast channel is built by, and
	// the Promote sheet that shows the drafts.
	"src/routes/club.$clubId_.meeting.$meetingId.flyer.tsx",
	"src/components/agenda/meeting-flyer.tsx",
	"src/components/agenda/flyer-square-export.tsx",
	"src/lib/promo-template.ts",
	"src/components/club/promote-sheet.tsx",
	// The template editor's field and its variable menu (#1536) render meeting
	// values in the menu's value column.
	"src/components/club/template-field.tsx",
	"src/components/club/variable-menu.tsx",
	// The live preview beside the editor and the meeting picker it shares with
	// the Promote sheet (#1537).
	"src/components/club/promo-preview.tsx",
	"src/components/club/promo-meeting-picker.tsx",
] as const;

/** The surface the link IS for. Also the vacuity floor for the sweep above. */
const MEETING_ROUTE = "src/routes/club.$clubId.meeting.$meetingId.tsx";

describe("the join link is on the authed meeting page (vacuity floor)", () => {
	// Without this, every assertion below passes on a branch where the feature
	// was never built, or where `JOIN_URL` is a typo that matches nothing.
	it("the pattern fires on a module that DOES render the link", () => {
		expect(JOIN_URL.test(raw(MEETING_ROUTE))).toBe(true);
	});

	it("renders a real anchor, opened safely in a new tab", () => {
		const src = readSource(resolve(root, MEETING_ROUTE));
		expect(src).toMatch(/href=\{joinUrl\}/);
		expect(src).toMatch(/target="_blank"/);
		// `noopener` denies the opened tab a handle on `window.opener`;
		// `noreferrer` keeps the club's meeting URL out of the video vendor's
		// referrer log. Both, not either.
		expect(src).toMatch(/rel="noopener noreferrer"/);
	});

	it("re-normalizes at render rather than trusting the column", () => {
		// Defence in depth for a row written some other way (a hand-run SQL fix, a
		// future importer): `normalizePresentationUrl` returns null for anything
		// that is not http(s) with a dotted host, so no `javascript:` href can
		// reach the page whatever put it in the column.
		const src = readSource(resolve(root, MEETING_ROUTE));
		expect(src).toMatch(/normalizePresentationUrl\(meeting\.joinUrl\)/);
	});

	/**
	 * The bug this one exists for, and the only one here a reviewer would not
	 * spot by eye: an online-only club leaves `location` BLANK, so an anchor
	 * nested inside `{meeting.location ? … : null}` renders for every club
	 * EXCEPT the ones the feature is for. It typechecks, it renders, and a
	 * fixture that sets both fields passes it.
	 */
	it("is a SIBLING of the location chip, not a child of it", () => {
		const src = readSource(resolve(root, MEETING_ROUTE));
		// `<VenuePlace … />` is self-closing, so "it closes before the join link"
		// is true of ANY placement after it. What can fail is the join link
		// moving INTO the venue rendering: as a child (a closing tag exists), or
		// the venue sitting inside a conditional the join link shares.
		const venue = /<VenuePlace\b[\s\S]*?\/>/.exec(src);
		const join = src.indexOf("{joinUrl ?");

		expect(venue).not.toBeNull();
		expect(join).toBeGreaterThan(-1);
		const location = venue!.index;
		const locationClosed = location + venue![0].length;
		// The venue element carries no children, so nothing can be nested in it.
		expect(src).not.toContain("</VenuePlace>");
		// It is not itself wrapped in a conditional the join link could share.
		expect(src.slice(0, location).trimEnd()).not.toMatch(/(\?|&&|\(|:)$/);
		// The join link opens only after the venue element has closed.
		expect(join).toBeGreaterThan(locationClosed);

		// …and no ELEMENT BOUNDARY sits between them, so they are adjacent chips
		// inside the same meta row rather than the join link having drifted into
		// another section where a club with no location would never look.
		//
		// Asserted structurally rather than as a character distance: a threshold
		// like "within 1500 characters" is a unitless number with no reason behind
		// it, and it breaks on any unrelated edit nearby while still passing if
		// the chip moved somewhere genuinely wrong but close.
		const between = src.slice(locationClosed, join);
		expect(between).not.toContain("<div");
		expect(between).not.toContain("</div");
		expect(between).not.toContain("<span");
	});
});

/** `joinLink` (the Promote variable, #1534) is not a spelling `JOIN_URL`
 *  catches, so the three flyer files are swept for it by name. */
const JOIN_LINK = /joinLink/;
const FLYER_SOURCES = [
	"src/routes/club.$clubId_.meeting.$meetingId.flyer.tsx",
	"src/components/agenda/meeting-flyer.tsx",
	"src/components/agenda/flyer-square-export.tsx",
] as const;

describe("the join link is on NO in-room artifact (#731)", () => {
	for (const rel of FLYER_SOURCES) {
		it(`${rel} never reads the Promote joinLink variable (#1534)`, () => {
			const src = raw(rel);
			expect(src.length).toBeGreaterThan(200);
			expect(
				JOIN_LINK.test(src),
				`${rel} mentions joinLink. The flyer is public and shared onward; the Promote variable is admin-only and is blanked by buildFlyerBlocks.`,
			).toBe(false);
		});
	}

	for (const rel of WITHHELD) {
		it(`${rel} contains no join-link reference`, () => {
			const src = raw(rel);
			// Floor: prove a file was actually read. An empty string trivially
			// satisfies "does not match", and a renamed module would otherwise make
			// this test pass by throwing nothing.
			expect(src.length).toBeGreaterThan(200);
			expect(
				JOIN_URL.test(src),
				`${rel} mentions the join link. Those four surfaces are projected, printed and shared onward; the URL is a key to the room with no revocation. If this is deliberate it is a product decision (#731 "Out of Scope"), not a lint fix.`,
			).toBe(false);
		});
	}

	it("still sweeps all twenty-two modules", () => {
		// The cheapest way to "fix" a failure above is to delete the offending
		// entry from WITHHELD, which silences the guard without changing what
		// ships. A count floor makes that a visible edit rather than a quiet one:
		// three routes, three renderers, three deck builders, the
		// next-meeting slide's data module and body (#932), and the five
		// marketing-blast modules (#931), and the template field and its variable
		// menu (#1536), and the preview and the meeting picker (#1537).
		expect(WITHHELD).toHaveLength(22);
	});
});

/**
 * The PAYLOAD half (#754) — the enforcement.
 *
 * Runs each public artifact route's real loader and asserts over what it
 * returns, because that object is what TanStack Start serialises into the
 * served document. The source sweep above is blind to it: the leak was
 * `{ ...data, logoUrl }`, and no grep for an identifier can see a field riding
 * a spread.
 *
 * ## Why the central assertion is over KEYS, not over values
 *
 * The first cut of this block asserted two sentinel VALUES — a made-up future
 * column and a string inside `notes` — and its docblock claimed that covered
 * "the column added next year". It did not: a sentinel only fires if someone
 * ALSO adds that column to the `detail()` fixture, and a `delete joinUrl;
 * delete notes` implementation still shipped `status`, `meetingNumber`,
 * `templateId` and `createdAt` with every case green. That is the same defect
 * #754 is about, one level up: a lexical proxy standing in for a structural
 * property.
 *
 * So the central assertion counts the STRUCTURE the guard is about —
 * `Object.keys(payload.meeting)` against `IN_ROOM_MEETING_FIELDS` — per
 * `CODING_STANDARDS.md`'s rule about a guard's proxy eroding silently. It reads
 * the allowlist from the module the routes import, deliberately: the question
 * it asks is "does the projection honour its own declared list", which no
 * fixture can answer. What stops the LIST itself from growing the wrong entry
 * is the join-link assertion beside it, plus an explicit check that the list
 * names nothing join-shaped. Two questions, two assertions; neither alone is
 * enough.
 */
const CLUB_ID = "11111111-1111-4111-8111-111111111111";
const MEETING_ID = "22222222-2222-4222-8222-222222222222";
/** Distinctive on purpose: a value that could not appear for another reason. */
const SECRET = "https://zoom.example/j/guard-754-secret";
/** Stands in for the column nobody has added yet. */
const FUTURE_COLUMN_VALUE = "guard-754-not-yet-invented";

/**
 * A payload shaped like `loadMeetingDetail`'s return, with the whole meeting
 * row on it — which is what the real one ships (`server/meetings.ts` selects no
 * columns, deliberately, so the member-facing meeting page keeps its link).
 */
function detail() {
	return {
		meeting: {
			id: MEETING_ID,
			clubId: CLUB_ID,
			scheduledAt: "2026-07-31T18:45:00Z",
			lengthMinutes: 60,
			location: "Room 4",
			// The column under test.
			joinUrl: SECRET,
			theme: "Beginnings",
			wordOfTheDay: "Ephemeral",
			wodDefinition: "Lasting for a very short time.",
			wodExample: "The applause was ephemeral.",
			status: "scheduled",
			meetingNumber: 56,
			templateId: null,
			// The organizer's PRIVATE scratch (distinct from `reminders`), which
			// rode the same spread onto the same three public documents.
			notes: "Ask Dana whether the projector bulb was replaced",
			reminders: "Dues are due Friday",
			createdAt: "2026-07-01T00:00:00Z",
			// The next column, whatever it turns out to be. Named nowhere in the
			// app — it is here so the key-set assertion has an unknown to reject.
			someFutureColumn: FUTURE_COLUMN_VALUE,
		},
		meetingNumber: 56,
		slots: [],
		canManage: false,
		roleRecency: {},
		nextMeetingAt: null,
		// The next meeting's line-up (#932), WIDENED — see `nextSummary`.
		nextMeeting: nextSummary(),
		timezone: "UTC",
		clubName: "Downtown Toastmasters",
		clubNumber: "1234567",
		clubSlug: "downtown",
		urlKey: "2026-07-31",
		clubDistrict: null,
		clubMission: null,
		clubMeetingSchedule: null,
		geIntroducesFunctionaries: false,
		tableTopicsMinSeconds: null,
		tableTopicsMaxSeconds: null,
		template: null,
		templateKey: null,
		officers: [],
		unavailableMembers: [],
		plan: [],
		answeredRungs: [],
		roster: [],
		clubGuests: [],
		clubRoles: [],
		pairedRoleDefinitionIds: [],
	};
}

/** Stand-ins for contact that must never reach the wall (#932). */
const NEXT_EMAIL = "dana.next-932@example.com";
const NEXT_PHONE = "+1 555 0932";
const NEXT_SECRET = "https://zoom.example/j/guard-932-next-meeting";

/**
 * The next meeting's summary (#932) WIDENED past what `NextMeetingSummary`
 * declares — an id, a join link, notes, and contact on a role — which is what a
 * careless change to its builder would ship. The projection must drop all of it.
 */
const NEXT_MEETING_ID = "33333333-3333-4333-8333-333333333333";
const NEXT_MEMBER_ID = "44444444-4444-4444-8444-444444444444";

function nextSummary() {
	return {
		id: NEXT_MEETING_ID,
		scheduledAt: "2026-08-07T18:45:00Z",
		location: "Room 9",
		theme: "Next Steps",
		meetingNumber: 57,
		urlKey: "2026-08-07",
		joinUrl: NEXT_SECRET,
		notes: "Ask about the next projector",
		toastmaster: {
			label: "Toastmaster of the Day",
			names: ["Dana Next"],
			openCount: 0,
			email: NEXT_EMAIL,
			phone: NEXT_PHONE,
		},
		roles: [
			{
				label: "Timer",
				names: [],
				openCount: 1,
				memberId: NEXT_MEMBER_ID,
				email: NEXT_EMAIL,
			},
		],
	};
}

type ArtifactRoute = {
	/** URL segment, the test name, and the `location` its loader is handed. */
	segment: string;
	// biome-ignore lint/suspicious/noExplicitAny: the loader union has no call sig
	route: { options: { loader?: any } };
	/**
	 * Does this loader return the detail payload's `meeting` at all?
	 *
	 * A per-entry flag rather than a slice of this array: the sheet/deck
	 * surfaces and `/vote` get different structural assertions, and indexing
	 * makes that correspondence depend on the order somebody left the array in.
	 */
	carriesMeeting: boolean;
};

const ARTIFACT_ROUTES: ArtifactRoute[] = [
	{ segment: "print", route: PrintRoute, carriesMeeting: true },
	{ segment: "present", route: PresentRoute, carriesMeeting: true },
	{ segment: "word", route: WordRoute, carriesMeeting: true },
	{ segment: "agenda", route: AgendaRoute, carriesMeeting: true },
	// Already compliant before #754 — it projects four named fields and carries
	// no meeting row at all, which is the stronger position and the pattern
	// copied into `in-room-meeting-payload`. Enrolled so it stays that way:
	// nothing else asserts it, and a `{ ...detail }` here would be the same bug
	// on the most-shared URL in the room.
	{ segment: "vote", route: VoteRoute, carriesMeeting: false },
];

/** The router context each loader is handed, with ITS own path. They read it
 *  only to pass to `resolveClubOrRedirect`, which is mocked here — but one
 *  hardcoded `/print` for all four is the kind of copy that outlives its
 *  excuse. */
const ctx = (segment: string) => ({
	params: { clubId: "downtown", meetingId: "2026-07-31" },
	location: {
		href: `/club/downtown/meeting/2026-07-31/${segment}`,
		pathname: `/club/downtown/meeting/2026-07-31/${segment}`,
		searchStr: "",
		// The print route redirects a URL naming no layout (#1069) instead of
		// returning a payload, so the payload half names one.
		search: { layout: "grid" },
	},
});

const runLoader = ({ segment, route }: ArtifactRoute) =>
	route.options.loader(ctx(segment)) as Promise<{
		meeting?: Record<string, unknown>;
	}>;

/** The allowlist as the projection itself reads it — see the docblock above on
 *  why this test imports it rather than restating it. */
const ALLOWED: ReadonlySet<string> = new Set(IN_ROOM_MEETING_FIELDS);

/** What gets serialised into the page — the thing the acceptance criterion is
 *  about, not the thing a component chose to render. */
const shipped = (payload: unknown) => JSON.stringify(payload);

beforeEach(() => {
	vi.mocked(resolveClubOrRedirect).mockResolvedValue({
		id: CLUB_ID,
		slug: "downtown",
		name: "Downtown Toastmasters",
		clubNumber: "1234567",
		// biome-ignore lint/suspicious/noExplicitAny: a partial club is enough
	} as any);
	vi.mocked(getClubLogoMeta).mockResolvedValue(null);
	vi.mocked(getPublicClubRoles).mockResolvedValue([]);
	// biome-ignore lint/suspicious/noExplicitAny: a partial payload is enough
	vi.mocked(getPublicMeetingByKey).mockResolvedValue(detail() as any);
});

afterEach(() => {
	vi.clearAllMocks();
});

describe("no in-room artifact SHIPS the join link (#754)", () => {
	/**
	 * The pre-fix control, and the reason the four assertions below can fail.
	 *
	 * `{ ...data, logoUrl }` is what all three artifact loaders returned until
	 * #754. Without this, a `detail()` fixture that quietly stopped setting
	 * `joinUrl` would turn the whole block green while proving nothing.
	 */
	it("the pre-fix return shape DOES ship it (control)", () => {
		const preFix = { ...detail(), logoUrl: null };
		expect(shipped(preFix)).toContain(SECRET);
		expect(shipped(preFix)).toMatch(JOIN_URL);
	});

	/**
	 * The floor that makes every subset assertion below mean something.
	 *
	 * `keys ⊆ allowlist` is trivially true of a fixture that only ever carried
	 * allowlisted columns, and trimming `detail()` is the cheapest way to turn
	 * this whole block green without changing what ships. So: the fixture row
	 * must carry columns the allowlist does not, and `joinUrl` must be one.
	 */
	it("the fixture row carries columns outside the allowlist (floor)", () => {
		const outside = Object.keys(detail().meeting).filter(
			(k) => !ALLOWED.has(k),
		);
		expect(outside).toContain("joinUrl");
		expect(outside).toContain("notes");
		expect(outside).toContain("someFutureColumn");
		// The real row is wider than the three named above; a fixture that shrank
		// to just them would still be a weaker test than the one written here.
		expect(outside.length).toBeGreaterThanOrEqual(6);
	});

	/**
	 * …and the other half of the same question. The key-set assertions read
	 * `IN_ROOM_MEETING_FIELDS` from the module the routes import, so they cannot
	 * tell an allowlist that GREW the wrong entry from one that did not. This
	 * can, and so can the join-link case in the loop below.
	 */
	it("the allowlist itself names nothing join-shaped", () => {
		expect(IN_ROOM_MEETING_FIELDS.join(" ")).not.toMatch(JOIN_URL);
	});

	for (const entry of ARTIFACT_ROUTES) {
		const label = `/${entry.segment}`;

		it(`${label} ships no join link`, async () => {
			const payload = shipped(await runLoader(entry));
			expect(payload).not.toContain(SECRET);
			expect(payload).not.toMatch(JOIN_URL);
		});

		/**
		 * The structural assertion, and the enforcement this block exists for.
		 *
		 * Allowlist, not denylist: a fix that deleted the one named column would
		 * pass the case above and fail this one — and so does `delete joinUrl;
		 * delete notes`, which an assertion over sentinel VALUES let through with
		 * `status`, `meetingNumber`, `templateId` and `createdAt` still shipping.
		 * Every key is checked, so a column added to `meetings` next year is
		 * covered without anyone touching this file.
		 */
		it(`${label} ships no meeting column outside the allowlist`, async () => {
			const payload = await runLoader(entry);

			if (!entry.carriesMeeting) {
				// `/vote` projects four named fields and no meeting row at all.
				// Asserted as absence rather than as an empty key set, which an
				// accidental `meeting: {}` would also satisfy.
				expect(payload.meeting).toBeUndefined();
				return;
			}

			const keys = Object.keys(payload.meeting ?? {});
			// A projection that shipped `{}` would satisfy the subset check for the
			// wrong reason, and would also blank the sheet.
			expect(keys.length).toBeGreaterThan(0);
			expect(keys.filter((k) => !ALLOWED.has(k))).toEqual([]);
		});

		/**
		 * Vacuity floor for the "must not appear" cases. An empty object, a
		 * redirect swallowed into `undefined`, or a loader that stopped calling
		 * the meeting read would satisfy all of them.
		 */
		it(`${label} still ships what the surface needs`, async () => {
			const payload = shipped(await runLoader(entry));
			expect(payload).toContain("Downtown Toastmasters");
			expect(payload).toContain(MEETING_ID);
		});

		if (!entry.carriesMeeting) continue;

		/**
		 * The sheets and slides are drawn from these. A projection that took the
		 * URL by taking the row with it passes everything above and prints blank.
		 */
		it(`${label} still ships the meeting the sheet is drawn from`, async () => {
			const payload = shipped(await runLoader(entry));
			for (const kept of [
				"Beginnings", // theme
				"Ephemeral", // word of the day
				"Room 4", // location
				"Dues are due Friday", // announcements
				"2026-07-31T18:45:00Z", // scheduledAt
			]) {
				expect(payload).toContain(kept);
			}
		});
	}
});

/**
 * The next meeting's line-up (#932), on every in-room route that carries the
 * detail payload. Same two questions as the meeting row above, asked of the
 * summary: does it ship any key outside its declared allowlist, and does any
 * contact or join link reach the page. `/present` draws it; `/print` and
 * `/word` carry it only because they spread the same payload, which is exactly
 * how #754's leak travelled — so all three are asserted.
 */
describe("the next meeting's line-up ships names and nothing else (#932)", () => {
	type NextShape = Record<string, unknown> & {
		toastmaster: Record<string, unknown> | null;
		roles: Record<string, unknown>[];
	};

	it("the widened fixture DOES carry what must be withheld (control)", () => {
		const raw = JSON.stringify(nextSummary());
		for (const leak of [NEXT_EMAIL, NEXT_PHONE, NEXT_SECRET]) {
			expect(raw).toContain(leak);
		}
		expect(raw).toMatch(JOIN_URL);
		// …and the pre-fix return shape would have shipped all of it.
		expect(JSON.stringify({ ...detail(), logoUrl: null })).toContain(
			NEXT_EMAIL,
		);
	});

	it("the allowlists name nothing join- or contact-shaped", () => {
		const all = [
			...IN_ROOM_NEXT_MEETING_FIELDS,
			...IN_ROOM_NEXT_MEETING_ROLE_FIELDS,
		].join(" ");
		expect(all).not.toMatch(JOIN_URL);
		expect(all).not.toMatch(/email|phone|notes|\bid\b/i);
	});

	for (const entry of ARTIFACT_ROUTES.filter((r) => r.carriesMeeting)) {
		const label = `/${entry.segment}`;
		const load = async () =>
			(await runLoader(entry)) as { nextMeeting?: NextShape | null };

		it(`${label} ships no contact, id or join link for the next meeting`, async () => {
			const payload = shipped(await load());
			for (const leak of [NEXT_EMAIL, NEXT_PHONE, NEXT_SECRET]) {
				expect(payload).not.toContain(leak);
			}
			expect(payload).not.toContain(NEXT_MEETING_ID);
			expect(payload).not.toContain(NEXT_MEMBER_ID);
			expect(payload).not.toContain("Ask about the next projector");
		});

		it(`${label} ships no next-meeting key outside the allowlists`, async () => {
			const next = (await load()).nextMeeting;
			if (!next) throw new Error(`${label} dropped the next meeting`);
			const allowed = new Set<string>(IN_ROOM_NEXT_MEETING_FIELDS);
			const roleAllowed = new Set<string>(IN_ROOM_NEXT_MEETING_ROLE_FIELDS);
			expect(Object.keys(next).filter((k) => !allowed.has(k))).toEqual([]);
			const roles = [
				...(next.toastmaster ? [next.toastmaster] : []),
				...next.roles,
			];
			expect(roles.length).toBeGreaterThan(0);
			for (const role of roles) {
				expect(Object.keys(role).filter((k) => !roleAllowed.has(k))).toEqual(
					[],
				);
			}
		});
	}

	it("/present still ships what the slide is drawn from (vacuity floor)", async () => {
		const present = ARTIFACT_ROUTES.find((r) => r.segment === "present");
		if (!present) throw new Error("present route not enrolled");
		const payload = shipped(await runLoader(present));
		for (const kept of [
			"Dana Next",
			"Timer",
			"Room 9",
			"Next Steps",
			"2026-08-07",
		]) {
			expect(payload).toContain(kept);
		}
	});
});

/**
 * The marketing flyer (#931): the same two questions, asked of the one public
 * blast surface. Since #1534 the ADMIN-gated Promote reader may put the link on
 * its meeting as `joinLink` (for the opt-in `{joinLink}` placeholder), and the
 * public reader shares the builder that does it. So the route loader's
 * narrowing through `FLYER_MEETING_FIELDS` is now load-bearing, not
 * belt-and-braces: the fixture below is WIDENED with the link under BOTH the
 * column's name and `joinLink`, the way a careless change to that builder
 * would ship it, and the loader must still drop it.
 */
describe("the flyer ships no join link and nothing unlisted (#931)", () => {
	const flyerFixture = () => ({
		club: {
			name: "Downtown Toastmasters",
			slug: "downtown",
			timezone: "UTC",
			// Club columns the flyer has no business shipping.
			mission: "club-only mission text",
		},
		template: null,
		logoUrl: null,
		meeting: {
			id: MEETING_ID,
			urlKey: "2026-07-31",
			scheduledAt: "2026-07-31T18:45:00Z",
			location: "Room 4",
			online: true,
			theme: "Beginnings",
			wordOfTheDay: "Ephemeral",
			meetingNumber: 56,
			promoNote: "Open house!",
			joinUrl: SECRET,
			joinLink: SECRET,
			notes: "Ask Dana whether the projector bulb was replaced",
			someFutureColumn: FUTURE_COLUMN_VALUE,
		},
	});

	const loadFlyer = async () =>
		(await (FlyerRoute as unknown as ArtifactRoute["route"]).options.loader(
			ctx("flyer"),
		)) as {
			meeting: Record<string, unknown>;
			club: Record<string, unknown>;
		};

	beforeEach(() => {
		// biome-ignore lint/suspicious/noExplicitAny: a widened payload on purpose
		vi.mocked(getPublicFlyer).mockResolvedValue(flyerFixture() as any);
	});

	it("the widened fixture DOES carry the link (control)", () => {
		expect(JSON.stringify(flyerFixture())).toContain(SECRET);
	});

	it("/flyer ships no join link", async () => {
		const payload = JSON.stringify(await loadFlyer());
		expect(payload).not.toContain(SECRET);
		expect(payload).not.toMatch(JOIN_URL);
		expect(payload).not.toContain("projector bulb");
		expect(payload).not.toContain(FUTURE_COLUMN_VALUE);
		expect(payload).not.toContain("club-only mission text");
	});

	it("/flyer ships no meeting key outside the allowlist, and the list names nothing join-shaped", async () => {
		const keys = Object.keys((await loadFlyer()).meeting);
		const allowed = new Set<string>(FLYER_MEETING_FIELDS);
		expect(keys.length).toBeGreaterThan(0);
		expect(keys.filter((k) => !allowed.has(k))).toEqual([]);
		expect(FLYER_MEETING_FIELDS.join(" ")).not.toMatch(JOIN_URL);
		// `joinLink` is not a spelling `JOIN_URL` catches (#1534).
		expect(FLYER_MEETING_FIELDS.join(" ")).not.toMatch(/join/i);
		expect(keys).not.toContain("joinLink");
	});

	it("/flyer still ships what the poster is drawn from (vacuity floor)", async () => {
		const payload = JSON.stringify(await loadFlyer());
		for (const kept of [
			"Downtown Toastmasters",
			"Beginnings",
			"Room 4",
			"Open house!",
			"2026-07-31T18:45:00Z",
		]) {
			expect(payload).toContain(kept);
		}
	});

	it("/flyer is a 404 when the reader finds nothing (archived or unknown)", async () => {
		vi.mocked(getPublicFlyer).mockResolvedValue(null);
		await expect(loadFlyer()).rejects.toMatchObject({ isNotFound: true });
	});
});
