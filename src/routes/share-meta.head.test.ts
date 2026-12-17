// Pins the link-preview `head` of the club routes people actually share.
// The meeting page is public but its roll is members-only: its head may carry
// the club name, date and theme and NOTHING roster-derived.
import { describe, expect, it, vi } from "vitest";
import { meetingPdfBasename } from "#/lib/pdf-filename";
import { readSource } from "#/test/guard-source";

vi.mock("#/lib/club-route", () => ({ resolveClubOrRedirect: vi.fn() }));
vi.mock("#/server/meetings", () => ({ getPublicMeetingByKey: vi.fn() }));
vi.mock("#/server/role-feedback", () => ({
	getFeedbackTargetsPublic: vi.fn(),
	leaveFeedback: vi.fn(),
}));
vi.mock("#/server/voting", () => ({}));
vi.mock("#/server/guest-pipeline", () => ({}));
vi.mock("#/db", () => ({ db: {} }));
vi.mock("#/lib/auth-client", () => ({ authClient: {} }));
vi.mock("#/server/ballot-session-voter", () => ({}));

type Meta = Array<Record<string, string>>;
const metaOf = (route: unknown, args: object): Meta =>
	(
		(
			route as { options: { head: (a: object) => { meta: Meta } } }
		).options.head(args) as { meta: Meta }
	).meta;
const prop = (m: Meta, k: string) =>
	m.find((t) => t.property === k || t.name === k)?.content;

describe("QR-scanned routes keep noindex and gain a preview", () => {
	it("vote", async () => {
		const { Route } = await import("./club.$clubId_.meeting.$meetingId.vote");
		const m = metaOf(Route, {
			loaderData: { clubName: "Acme Speakers" },
			params: { clubId: "acme", meetingId: "2026-11-04" },
		});
		expect(m).toContainEqual({ title: "Vote — Acme Speakers" });
		expect(prop(m, "robots")).toBe("noindex, nofollow");
		// A fixture with no `og` (a pending loader) keeps the static image.
		expect(prop(m, "og:image")).toBe("https://gavelup.app/og/default.png");
	});
	it("feedback", async () => {
		const { Route } = await import(
			"./club.$clubId_.meeting.$meetingId.feedback"
		);
		const m = metaOf(Route, {
			loaderData: { clubName: "Acme Speakers" },
			params: { clubId: "acme", meetingId: "2026-11-04" },
		});
		expect(m).toContainEqual({ title: "Meeting feedback — Acme Speakers" });
		expect(prop(m, "robots")).toBe("noindex, nofollow");
	});
	it("guest book, and a missing loaderData does not throw", async () => {
		const { Route } = await import("./club.$clubId_.guest-book");
		const m = metaOf(Route, {
			loaderData: { clubName: "Acme Speakers" },
			params: { clubId: "acme" },
		});
		expect(m).toContainEqual({ title: "Acme Speakers guest book" });
		expect(prop(m, "robots")).toBe("noindex, nofollow");
		const fallback = metaOf(Route, {
			loaderData: undefined,
			params: { clubId: "acme" },
		});
		expect(fallback).toContainEqual({ title: "Club guest book" });
	});
});

const count = (m: Meta, k: string) =>
	m.filter((t) => t.property === k || t.name === k).length;

describe("sign-up sheet head", () => {
	it("names the club, is absolute, and does not duplicate robots", async () => {
		const { Route } = await import("./club.$clubId.index");
		const m = metaOf(Route, {
			match: { context: { clubName: "Acme Speakers" } },
			params: { clubId: "acme" },
		});
		expect(m).toContainEqual({
			title: "Acme Speakers — sign up for meeting roles",
		});
		expect(prop(m, "og:url")).toBe("https://gavelup.app/club/acme");
		expect(count(m, "robots")).toBe(0);
	});

	const CLUB_UUID = "11111111-1111-4111-8111-111111111111";
	const clubHead = async (context: object, loaderData: unknown) => {
		const { Route } = await import("./club.$clubId.index");
		return metaOf(Route, {
			match: { context: { clubName: "Acme Speakers", ...context } },
			params: { clubId: "acme" },
			loaderData,
		});
	};

	// protects=the sign-up link previews the generated card, with its version
	// and size; fails_when=the head drops og:image, the ?v=, the dimensions or
	// the large-image twitter card; no_claim=not that the endpoint serves it.
	it("points og:image at the club card with the version and size", async () => {
		const m = await clubHead(
			{ clubUuid: CLUB_UUID },
			{ ogVersion: "abc123def456" },
		);
		expect(prop(m, "og:image")).toBe(
			`https://gavelup.app/api/og/club/${CLUB_UUID}.png?v=abc123def456`,
		);
		expect(prop(m, "og:image:width")).toBe("1200");
		expect(prop(m, "og:image:height")).toBe("630");
		expect(prop(m, "twitter:card")).toBe("summary_large_image");
	});

	// protects=a failed version lookup drops ?v=, not the image;
	// fails_when=`?v=null` / `?v=undefined` reaches the URL.
	it("a failed version lookup gives the card URL without ?v=", async () => {
		for (const loaderData of [{ ogVersion: null }, undefined]) {
			const m = await clubHead({ clubUuid: CLUB_UUID }, loaderData);
			expect(prop(m, "og:image")).toBe(
				`https://gavelup.app/api/og/club/${CLUB_UUID}.png`,
			);
		}
	});

	// protects=a missing club id can never print `undefined` into the URL;
	// fails_when=the template interpolates an undefined id.
	it("an undefined clubUuid keeps the default image, never 'undefined'", async () => {
		const m = await clubHead({}, { ogVersion: "abc123def456" });
		expect(JSON.stringify(m)).not.toContain("undefined");
		expect(prop(m, "og:image")).toBe("https://gavelup.app/og/default.png");
	});
});

describe("meeting page head", () => {
	const SENTINEL = "Zelda Sentinel";
	const call = async (loaderData: unknown) => {
		const { Route } = await import("./club.$clubId.meeting.$meetingId");
		return metaOf(Route, {
			match: { context: { clubName: "Acme Speakers" } },
			params: { clubId: "acme", meetingId: "2026-11-04" },
			loaderData,
		});
	};
	const base = {
		timezone: "America/Chicago",
		meeting: {
			theme: null as string | null,
			status: "scheduled",
			scheduledAt: "2026-11-05T01:00:00.000Z",
		},
	};

	it("themed meeting: club and theme in the title", async () => {
		const m = await call({
			...base,
			meeting: { ...base.meeting, theme: "Fleeting Moments" },
		});
		expect(m).toContainEqual({ title: "Acme Speakers · Fleeting Moments" });
		expect(prop(m, "og:url")).toBe(
			"https://gavelup.app/club/acme/meeting/2026-11-04",
		);
	});

	it("no theme: the club-local date is the heading", async () => {
		const m = await call(base);
		expect(m).toContainEqual({ title: "Acme Speakers · Wed, Nov 4" });
		expect(prop(m, "description")).toBe(
			"Acme Speakers meeting agenda and roles.",
		);
	});

	it("loaderData undefined falls back to the club name", async () => {
		const m = await call(undefined);
		expect(m).toContainEqual({ title: "Acme Speakers" });
	});

	it("a cancelled meeting says so", async () => {
		const m = await call({
			...base,
			meeting: { ...base.meeting, status: "cancelled" },
		});
		expect(m).toContainEqual({
			title: "Cancelled: Acme Speakers · Wed, Nov 4",
		});
		expect(prop(m, "description")).toMatch(/^This meeting is cancelled\./);
	});

	const CLUB_UUID = "11111111-1111-4111-8111-111111111111";
	const withOg = async (context: object, loaderData: object | undefined) => {
		const { Route } = await import("./club.$clubId.meeting.$meetingId");
		return metaOf(Route, {
			match: { context: { clubName: "Acme Speakers", ...context } },
			params: { clubId: "acme", meetingId: "2026-11-04" },
			loaderData,
		});
	};

	// protects=the meeting link previews its generated card, version and size;
	// fails_when=og:image, ?v=, the dimensions or twitter:card is dropped or the
	// key is not URL-encoded; no_claim=not that the endpoint serves it.
	it("points og:image at the meeting card with the version and size", async () => {
		const m = await withOg(
			{ clubUuid: CLUB_UUID },
			{ ...base, ogVersion: "abc123def456" },
		);
		expect(prop(m, "og:image")).toBe(
			`https://gavelup.app/api/og/meeting/${CLUB_UUID}/2026-11-04.png?v=abc123def456`,
		);
		expect(prop(m, "og:image:width")).toBe("1200");
		expect(prop(m, "og:image:height")).toBe("630");
		expect(prop(m, "twitter:card")).toBe("summary_large_image");
	});

	it("a failed version lookup gives the card URL without ?v=", async () => {
		for (const loaderData of [{ ...base, ogVersion: null }, undefined]) {
			const m = await withOg({ clubUuid: CLUB_UUID }, loaderData);
			expect(prop(m, "og:image")).toBe(
				`https://gavelup.app/api/og/meeting/${CLUB_UUID}/2026-11-04.png`,
			);
		}
	});

	it("an undefined clubUuid keeps the default image, never 'undefined'", async () => {
		const m = await withOg({}, { ...base, ogVersion: "abc123def456" });
		expect(JSON.stringify(m)).not.toContain("undefined");
		expect(prop(m, "og:image")).toBe("https://gavelup.app/og/default.png");
	});

	it("PRIVACY: no roster field reaches any meta tag", async () => {
		const m = await call({
			...base,
			meeting: {
				...base.meeting,
				theme: "Fleeting Moments",
				createdBy: SENTINEL,
				notes: SENTINEL,
			},
			slots: [
				{
					assigneeId: "p1",
					assigneeName: SENTINEL,
					personName: SENTINEL,
					assigneeGuestId: null,
					speaker: { name: SENTINEL },
				},
			],
			rsvps: [{ memberId: "p1", name: SENTINEL, status: "coming" }],
			attendance: [{ name: SENTINEL, present: true }],
			upcoming: [{ theme: SENTINEL }],
			presentCount: 7,
		});
		const all = JSON.stringify(m);
		expect(all).not.toContain(SENTINEL);
		expect(all).not.toContain("coming");
	});
});

describe("resources head", () => {
	it("an unknown slug gets a non-empty description", async () => {
		vi.doMock("#/server/auth-context", () => ({ getAuthContext: vi.fn() }));
		const { Route } = await import("./resources.$slug");
		const m = metaOf(Route, { params: { slug: "no-such-resource" } });
		expect(prop(m, "description")).toBe("Toastmasters resources from GavelUp.");
	});
});

// #1889: every meeting sub-page shares the meeting card, with a page label.
const CLUB_UUID = "11111111-1111-4111-8111-111111111111";
const KEY = "2026-11-04";
const AT = "2026-12-17T19:00:00.000Z";
const NOINDEXED = "noindex, nofollow";

interface Case {
	file: string;
	/** The `page` key on the card, or null where the table says absent. */
	page: string | null;
	/** The suffix on the page's own path (og:url). */
	suffix: string;
	robots: string | undefined;
	/** A distinctive word the og:title must carry beyond the club and date. */
	titleHas: string;
	/** The route's own <title> with loader data: unchanged from before #1889. */
	docTitle: string;
	/** Its <title> while the loader has not answered (loaderData undefined). */
	pendingTitle: string;
}
const CASES: Case[] = [
	{
		file: "agenda",
		page: "agenda",
		suffix: "/agenda",
		robots: NOINDEXED,
		titleHas: "agenda",
		docTitle: "Acme Speakers agenda · Dec 17, 2026",
		pendingTitle: "Agenda — GavelUp",
	},
	{
		file: "print",
		page: "print",
		suffix: "/print",
		robots: NOINDEXED,
		titleHas: "printable agenda",
		docTitle: meetingPdfBasename("Acme Speakers", AT, "UTC"),
		pendingTitle: "Agenda — GavelUp",
	},
	{
		file: "present",
		page: "present",
		suffix: "/present",
		robots: NOINDEXED,
		titleHas: "slides",
		docTitle: "Present · Acme Speakers",
		pendingTitle: "Present · GavelUp",
	},
	{
		file: "word",
		page: "word",
		suffix: "/word",
		robots: NOINDEXED,
		titleHas: "Word of the Day",
		docTitle: meetingPdfBasename("Acme Speakers", AT, "UTC", "word-of-the-day"),
		pendingTitle: "Word of the Day — GavelUp",
	},
	{
		file: "flyer",
		page: null,
		suffix: "/flyer",
		robots: NOINDEXED,
		titleHas: "flyer",
		docTitle: `acme-flyer-${KEY}`,
		pendingTitle: "Flyer — GavelUp",
	},
	{
		file: "rsvp",
		page: "rsvp",
		suffix: "/rsvp",
		robots: NOINDEXED,
		titleHas: "RSVP",
		docTitle: "Are you coming? — Acme Speakers",
		pendingTitle: "Are you coming? — Club",
	},
	{
		file: "vote",
		page: "vote",
		suffix: "/vote",
		robots: NOINDEXED,
		titleHas: "ballot",
		docTitle: "Vote — Acme Speakers",
		pendingTitle: "Vote — Club",
	},
	{
		file: "feedback",
		page: "feedback",
		suffix: "/feedback",
		robots: NOINDEXED,
		titleHas: "feedback",
		docTitle: "Meeting feedback — Acme Speakers",
		pendingTitle: "Meeting feedback — Club",
	},
	{
		file: "guest-book",
		page: "guest-book",
		suffix: "/guest-book",
		robots: NOINDEXED,
		titleHas: "guest book",
		docTitle: "Sign in — Acme Speakers",
		pendingTitle: "Sign in — Club",
	},
].map((c) => ({ ...c, file: `club.$clubId_.meeting.$meetingId.${c.file}` }));
const SHELL: Case[] = [
	{
		file: "agenda.edit",
		page: null,
		suffix: "/agenda/edit",
		robots: undefined,
		titleHas: "agenda editor",
		docTitle: "Edit agenda — Standard",
		pendingTitle: "Edit agenda",
	},
	{
		file: "me",
		page: null,
		suffix: "/me",
		robots: undefined,
		titleHas: "meeting page",
		docTitle: "Your meeting",
		pendingTitle: "Your meeting",
	},
	{
		file: "me_.script",
		page: null,
		suffix: "/me/script",
		robots: undefined,
		titleHas: "script",
		docTitle: "Toastmaster's script",
		pendingTitle: "Toastmaster's script",
	},
	{
		file: "me_.theme",
		page: null,
		suffix: "/me/theme",
		robots: undefined,
		titleHas: "theme page",
		docTitle: "Set the meeting theme",
		pendingTitle: "Set the meeting theme",
	},
	{
		file: "me_.timer",
		page: null,
		suffix: "/me/timer",
		robots: undefined,
		titleHas: "timer page",
		docTitle: "Time the meeting",
		pendingTitle: "Time the meeting",
	},
	{
		file: "me_.topics",
		page: null,
		suffix: "/me/topics",
		robots: undefined,
		titleHas: "Table Topics page",
		docTitle: "Set your Table Topics",
		pendingTitle: "Set your Table Topics",
	},
	{
		file: "me_.word",
		page: null,
		suffix: "/me/word",
		robots: undefined,
		titleHas: "Word of the Day page",
		docTitle: "Set the Word of the Day",
		pendingTitle: "Set the Word of the Day",
	},
].map((c) => ({ ...c, file: `club.$clubId.meeting.$meetingId_.${c.file}` }));

const importers = import.meta.glob("./club.*.meeting.*.tsx");
const infoFor = (page: string | null, status = false) => ({
	version: `v-${page ?? "none"}`,
	scheduledAt: "2026-12-17T19:00:00.000Z",
	timezone: "UTC",
	theme: null,
	cancelled: status,
});
const loaderDataFor = (page: string | null, cancelled = false) => ({
	clubName: "Acme Speakers",
	club: { name: "Acme Speakers", slug: "acme" },
	meeting: { scheduledAt: "2026-12-17T19:00:00.000Z", urlKey: KEY },
	timezone: "UTC",
	templateName: "Standard",
	og: { clubUuid: CLUB_UUID, page, info: infoFor(page, cancelled) },
});
const argsFor = (page: string | null, cancelled = false) => ({
	loaderData: loaderDataFor(page, cancelled),
	match: { context: { clubName: "Acme Speakers", clubUuid: CLUB_UUID } },
	params: { clubId: "acme", meetingId: KEY },
});

describe.each([...CASES, ...SHELL])("meeting sub-page card: $file", (c) => {
	const load = async () => {
		const mod = (await importers[`./${c.file}.tsx`]()) as { Route: unknown };
		return mod.Route;
	};

	// protects=the route's og:image is the meeting card with the right
	// ?page= and ?v=, size tags, a meeting title/description and the robots
	// tag it had before; fails_when=the route drops `image:`, names another
	// page, falls back to the site-wide "GavelUp" copy or changes its robots;
	// no_claim=loader data is a fixture: the real loader's getMeetingShareInfo
	// call is not exercised here, and a pending loader (no data) is not.
	it("carries the card, a meeting title and its robots", async () => {
		const m = metaOf(await load(), argsFor(c.page));
		const q = c.page ? `?page=${c.page}&v=v-${c.page}` : "?v=v-none";
		expect(prop(m, "og:image")).toBe(
			`https://gavelup.app/api/og/meeting/${CLUB_UUID}/${KEY}.png${q}`,
		);
		expect(count(m, "og:image")).toBe(1);
		expect(prop(m, "og:image:width")).toBe("1200");
		expect(prop(m, "og:image:height")).toBe("630");
		expect(prop(m, "twitter:card")).toBe("summary_large_image");
		const title = prop(m, "og:title") as string;
		expect(title).toContain("Acme Speakers");
		expect(title).toContain("Dec 17, 2026");
		expect(title).toContain(c.titleHas);
		expect(title).not.toBe("GavelUp");
		const desc = prop(m, "og:description") as string;
		expect(desc).toContain("Acme Speakers");
		expect(desc).toContain("Thu, Dec 17");
		expect(prop(m, "og:url")).toBe(
			`https://gavelup.app/club/acme/meeting/${KEY}${c.suffix}`,
		);
		expect(prop(m, "robots")).toBe(c.robots);
		expect(count(m, "robots")).toBe(c.robots ? 1 : 0);
		// The route's own <title> is what it was before the card (a PDF filename,
		// a tab title), not the og:title.
		expect(m.filter((t) => "title" in t)).toEqual([{ title: c.docTitle }]);
	});

	// protects=each route's <title> is the one it had on main, with data and
	// while pending, and a failed share lookup does not change it (the date in
	// the agenda's title comes from its own loader); fails_when=a title is
	// replaced by the share copy or loses its date; no_claim=fixture data.
	it("keeps its <title> pending and when the share lookup failed", async () => {
		const a = argsFor(c.page);
		const pending = metaOf(await load(), { ...a, loaderData: undefined });
		expect(pending.filter((t) => "title" in t)).toEqual([
			{ title: c.pendingTitle },
		]);
		const failed = metaOf(await load(), {
			...a,
			loaderData: {
				...a.loaderData,
				og: { clubUuid: CLUB_UUID, page: c.page, info: null },
			},
		});
		expect(failed.filter((t) => "title" in t)).toEqual([{ title: c.docTitle }]);
	});

	// protects=a failed lookup still gives a card image (no ?v=) and a
	// club-led title, never the site default; fails_when=the head throws or
	// falls back to /og/default.png; no_claim=fixture data.
	it("keeps the card without a version when the lookup failed", async () => {
		const a = argsFor(c.page);
		const m = metaOf(await load(), {
			...a,
			loaderData: {
				...a.loaderData,
				og: { clubUuid: CLUB_UUID, page: c.page, info: null },
			},
		});
		expect(prop(m, "og:image")).toBe(
			`https://gavelup.app/api/og/meeting/${CLUB_UUID}/${KEY}.png${c.page ? `?page=${c.page}` : ""}`,
		);
		expect(prop(m, "og:title")).toContain("Acme Speakers");
	});
});

describe("meeting sub-page card: privacy and cancellation", () => {
	// protects=a cancelled meeting says so in the preview text;
	// fails_when=the prefix is dropped; no_claim=one route stands for the helper.
	it("prefixes a cancelled meeting", async () => {
		const { Route } = await import("./club.$clubId_.meeting.$meetingId.agenda");
		const m = metaOf(Route, argsFor("agenda", true));
		expect(prop(m, "og:title")).toMatch(/^Cancelled: /);
		expect(prop(m, "og:description")).toMatch(/^This meeting is cancelled\. /);
	});

	// protects=nothing roster-derived reaches a meta tag, even when the loader
	// data carries it; fails_when=a slot/assignee/attendee string is read into
	// the head; no_claim=one route, fixture data.
	it("never reads a person's name into the tags", async () => {
		const { Route } = await import("./club.$clubId_.meeting.$meetingId.agenda");
		const a = argsFor("agenda");
		const m = metaOf(Route, {
			...a,
			loaderData: {
				...a.loaderData,
				slots: [{ assignee: { name: "Zelda Fitzgerald" } }],
			},
		});
		expect(JSON.stringify(m)).not.toContain("Zelda");
	});
});

// The head tests feed fixtures, so they cannot see a loader. The page key is
// written ONCE per route, in the loader's `loadMeetingOgShare` call, and the
// head reads it back from the loader data (`og.page`): the `?page=` and the
// page hashed into `?v=` cannot drift. This guard pins that one literal.
describe.each([
	...CASES,
	...SHELL,
])("meeting sub-page loader page key: $file", (c) => {
	// protects=the route's loader asks for the card of the page it shares (the
	// table's key, or none where the table says absent), through one
	// loadMeetingOgShare call, and its head passes no page of its own;
	// fails_when=the loader names another page, a second page literal
	// reappears in the head, or the call is dropped; no_claim=a source read, not
	// a run of the loader: it does not show the endpoint hashes that page.
	it("calls loadMeetingOgShare once with the table's page", () => {
		const src = readSource(`src/routes/${c.file}.tsx`);
		const calls = src.match(/loadMeetingOgShare\(\{[\s\S]*?\}\)/g) ?? [];
		expect(calls).toHaveLength(1);
		expect(calls[0]).toContain(`page: ${JSON.stringify(c.page)},`);
		const head = src.slice(src.indexOf("meetingPageShare({"));
		expect(head).not.toMatch(/\bpage:/);
	});
});
