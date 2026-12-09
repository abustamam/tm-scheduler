import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	buildLineupBlast,
	CONFIRMED_MARK,
	type LineupBlastData,
	type LineupSlot,
	lineupMailtoHref,
	mayDraftLineupBlast,
	openRolesLine,
	rsvpPageUrl,
} from "./lineup-blast";

const ORIGIN = "https://gavelup.app";

function slot(
	roleName: string,
	status: LineupSlot["status"],
	assigneeName: string | null,
	slotIndex = 0,
): LineupSlot {
	return { roleName, slotIndex, status, assigneeName };
}

function data(slots: LineupSlot[]): LineupBlastData {
	return {
		origin: ORIGIN,
		club: {
			name: "Downtown Speakers",
			slug: "downtown",
			timezone: "America/New_York",
		},
		meeting: {
			id: "00000000-0000-4000-8000-000000000001",
			urlKey: "2026-10-01",
			// 23:30 UTC on 1 Oct is 19:30 on 1 Oct in New York, and already 2 Oct
			// in UTC terms for anything that forgot the zone.
			scheduledAt: new Date("2026-10-01T23:30:00Z"),
		},
		slots,
	};
}

const LINEUP = data([
	slot("Toastmaster", "confirmed", "Lauren Keeler"),
	slot("Table Topics Master", "claimed", "Mari Wondimu"),
	slot("Speaker", "confirmed", "Ada Lovelace", 0),
	slot("Speaker", "claimed", "Grace Hopper", 1),
	slot("Speaker", "open", null, 2),
	slot("Timer", "open", null),
	slot("Ah-Counter", "open", null),
]);

describe("buildLineupBlast (#1024)", () => {
	// protects=the whole drafted message, word for word: filled lines in agenda order, one open line, one footer link; fails_when=any line, mark, paragraph break or the footer wording changes; no_claim=none beyond protects; the fixture stands in for a loaded meeting
	it("drafts exactly the lineup message (#1719)", () => {
		expect(buildLineupBlast(LINEUP).text).toBe(
			[
				"*🎤 Downtown Speakers lineup*",
				"📅 Thursday, October 1, 7:30 PM",
				"",
				"Toastmaster – Lauren Keeler ✅",
				"Table Topics Master – Mari Wondimu",
				"Speaker 1 – Ada Lovelace ✅",
				"Speaker 2 – Grace Hopper",
				"",
				"🙋 Still open (3): Speaker, Timer, Ah-Counter",
				"",
				`Grab a role or RSVP: ${ORIGIN}/club/downtown/meeting/2026-10-01`,
			].join("\n"),
		);
	});

	it("headers with the club and the date and time in the CLUB's zone", () => {
		const blast = buildLineupBlast(LINEUP);
		expect(blast.text.startsWith("*🎤 Downtown Speakers lineup*\n")).toBe(true);
		expect(blast.text).toContain("📅 Thursday, October 1, 7:30 PM");
		expect(blast.subject).toBe("Downtown Speakers lineup: Thursday, October 1");
	});

	// protects=the open count and the absence of an open line when every slot is filled; the open line as the second paragraph when none is; fails_when=an open line printed for a full meeting, or filled-lines paragraph left empty; no_claim=none beyond protects
	it("counts the open roles, and says nothing when none are open", () => {
		const blast = buildLineupBlast(LINEUP);
		expect(blast.openCount).toBe(3);

		const full = buildLineupBlast(
			data([slot("Timer", "confirmed", "Ann Lee")]),
		);
		expect(full.openCount).toBe(0);
		expect(full.openLine).toBeNull();
		expect(full.text).not.toContain("Still open");
		expect(full.html).not.toContain("Still open");

		const allOpen = buildLineupBlast(
			data([slot("Timer", "open", null), slot("Grammarian", "open", null)]),
		);
		expect(allOpen.text.split("\n\n")[1]).toBe(
			"🙋 Still open (2): Timer, Grammarian",
		);
	});

	// protects=one footer link to the meeting page, no RSVP link and none of the retired wording; fails_when=a second link, the /rsvp URL, or old phrases coming back; no_claim=none beyond protects
	it("ends on ONE link to the public meeting page", () => {
		const { text, html } = buildLineupBlast(LINEUP);
		const url = "https://gavelup.app/club/downtown/meeting/2026-10-01";
		expect(text.endsWith(`Grab a role or RSVP: ${url}`)).toBe(true);
		expect(text.split(url)).toHaveLength(2);
		expect(html.split("<a ")).toHaveLength(2);
		expect(html).toContain(`<a href="${url}">`);
		for (const gone of [
			"/rsvp",
			"Coming ",
			"Tap here",
			"Need a",
			"Need an",
			"Confirmed",
			"still open",
		]) {
			expect(text).not.toContain(gone);
			expect(html).not.toContain(gone);
		}
	});

	it("reads a claimed slot with no holder as open, never 'Timer – –'", () => {
		const blast = buildLineupBlast(
			data([
				slot("Timer", "claimed", null),
				slot("Grammarian", "claimed", " "),
			]),
		);
		expect(blast.lines.map((l) => l.state)).toEqual(["open", "open"]);
		expect(blast.text).not.toContain("– –");
	});

	it("does not number an unordered role", () => {
		const blast = buildLineupBlast(
			data([
				{ ...slot("Contestant", "claimed", "A B", 0), slotsUnordered: true },
				{ ...slot("Contestant", "claimed", "C D", 1), slotsUnordered: true },
			]),
		);
		expect(blast.lines.map((l) => l.label)).toEqual([
			"Contestant",
			"Contestant",
		]);
	});

	// protects=a plain ✅ in the HTML and the open line in red; fails_when=the yellow highlight returning, or the open line losing its red; no_claim=none beyond protects
	it("marks confirmed with a plain ✅ and the open line in red in the HTML", () => {
		const blast = buildLineupBlast(LINEUP);
		expect(blast.html).not.toContain("background-color:#ffff00");
		expect(blast.html).toContain(`Lauren Keeler ${CONFIRMED_MARK}<br>`);
		expect(blast.html).toContain(
			'<span style="color:#d00000">🙋 Still open (3): Speaker, Timer, Ah-Counter</span>',
		);
		// A claimed line carries no mark at all, in either output.
		expect(blast.html).toContain("Mari Wondimu<br>");
	});

	it("escapes every name and role in the HTML", () => {
		const blast = buildLineupBlast(
			data([
				slot("<b>Timer</b>", "open", null),
				slot("Toastmaster", "confirmed", '<img src=x onerror="alert(1)">'),
			]),
		);
		expect(blast.html).not.toContain("<img");
		expect(blast.html).not.toContain("<b>Timer");
		expect(blast.html).toContain(
			"&lt;img src=x onerror=&quot;alert(1)&quot;&gt;",
		);
	});

	// protects=a meeting with no slots drafts no lines and still the footer link; fails_when=an empty meeting throws or loses the link; no_claim=the header wording
	it("an empty meeting still drafts a header and the link", () => {
		const blast = buildLineupBlast(data([]));
		expect(blast.lines).toEqual([]);
		expect(blast.text).toContain("Grab a role or RSVP:");
	});
});

describe("openRolesLine (#1719)", () => {
	// protects=each open role once, with ×n for repeats, in the agenda order of its first open slot; fails_when=a role listed per slot, the count in the wrong form, or alphabetical order; no_claim=none beyond protects
	it("groups repeats with ×n and keeps agenda order", () => {
		const a = buildLineupBlast(
			data([
				slot("Speaker", "open", null, 0),
				slot("Speaker", "open", null, 1),
				slot("Timer", "open", null),
			]),
		);
		expect(a.openLine).toBe("🙋 Still open (3): Speaker ×2, Timer");
		const b = buildLineupBlast(
			data([
				slot("Timer", "open", null),
				slot("Speaker", "open", null, 0),
				slot("Speaker", "open", null, 1),
			]),
		);
		expect(b.openLine).toBe("🙋 Still open (3): Timer, Speaker ×2");
		expect(openRolesLine([])).toBeNull();
	});

	// protects=a claimed slot whose holder was deleted counts as open and is not printed as a filled line; fails_when=it printed as 'Timer – ' or dropped from the open count; no_claim=none beyond protects
	it("counts a claimed slot with no holder as open, never as a filled line", () => {
		const blast = buildLineupBlast(
			data([
				slot("Toastmaster", "confirmed", "Ann Lee"),
				slot("Timer", "claimed", null),
			]),
		);
		expect(blast.openLine).toBe("🙋 Still open (1): Timer");
		expect(blast.text).not.toContain("Timer –");
		expect(blast.text.split("\n\n")[1]).toBe("Toastmaster – Ann Lee ✅");
	});
});

describe("the builder's line parts (what the sheet's preview renders)", () => {
	// protects=each line's label, name and mark come from the builder, so the sheet never re-decides wording; fails_when=a mark is moved out of the builder or a state's mark changes; no_claim=how the sheet styles them (lineup-blast-sheet.test.tsx)
	it("carries each line's mark, so no surface re-decides the wording", () => {
		const blast = buildLineupBlast(LINEUP);
		expect(blast.lines.map((l) => [l.label, l.name, l.mark])).toEqual([
			["Toastmaster", "Lauren Keeler", CONFIRMED_MARK],
			["Table Topics Master", "Mari Wondimu", ""],
			["Speaker 1", "Ada Lovelace", CONFIRMED_MARK],
			["Speaker 2", "Grace Hopper", ""],
			["Speaker 3", null, ""],
			["Timer", null, ""],
			["Ah-Counter", null, ""],
		]);
		expect(blast.lines.map((l) => l.roleName)).toEqual([
			"Toastmaster",
			"Table Topics Master",
			"Speaker",
			"Speaker",
			"Speaker",
			"Timer",
			"Ah-Counter",
		]);
		expect(blast.openLine).toBe(
			"🙋 Still open (3): Speaker, Timer, Ah-Counter",
		);
		expect(buildLineupBlast(data([])).openLine).toBeNull();
	});

	it("links the origin the DATA carries, whatever else is around", () => {
		const blast = buildLineupBlast({ ...LINEUP, origin: "https://other.test" });
		expect(blast.text).toContain(
			"https://other.test/club/downtown/meeting/2026-10-01",
		);
	});
});

describe("lineupMailtoHref", () => {
	it("carries the plain text and subject, with no recipient", () => {
		const blast = buildLineupBlast(LINEUP);
		const href = lineupMailtoHref(blast);
		expect(href?.startsWith("mailto:?subject=")).toBe(true);
		const body = new URL(href ?? "").searchParams.get("body");
		expect(body).toBe(blast.text);
	});

	it("is null when the draft is too long for a mail link", () => {
		const many = data(
			Array.from({ length: 60 }, (_, i) =>
				slot("Speaker", "confirmed", `Member Number ${i}`, i),
			),
		);
		expect(lineupMailtoHref(buildLineupBlast(many))).toBeNull();
	});
});

describe("mayDraftLineupBlast (#1024 decision: who)", () => {
	it("admits an admin, an officer, or the Toastmaster, and nobody else", () => {
		const cases: [boolean, boolean, boolean, boolean][] = [
			[false, false, false, false],
			[true, false, false, true],
			[false, true, false, true],
			[false, false, true, true],
			[true, true, true, true],
		];
		for (const [isAdmin, isOfficer, holdsToastmasterSlot, expected] of cases) {
			expect(
				mayDraftLineupBlast({ isAdmin, isOfficer, holdsToastmasterSlot }),
			).toBe(expected);
		}
	});
});

/**
 * The meeting's video-call link never reaches a lineup draft (#731/#754).
 *
 * Two halves. The builder's input type has no field for it, so no value can
 * flow in; and every module on the lineup path is swept RAW for any spelling
 * of the field, comments included, so nobody adds one. The route's own
 * join-url guard (`join-url-not-on-print-surfaces.guard.test.ts`) keeps its
 * list of withheld modules; these are this feature's.
 */
describe("the join link is never in a lineup draft (#731)", () => {
	const JOIN_URL = /join[_-]?url/i;
	const root = resolve(__dirname, "..", "..");
	const LINEUP_MODULES = [
		"src/lib/lineup-blast.ts",
		"src/components/club/lineup-blast-sheet.tsx",
		"src/server/lineup-blast.ts",
		"src/server/lineup-blast-logic.ts",
		"src/server/mcp/tools/get-lineup-blast.ts",
	];

	it("the pattern fires on a module that does name the field (vacuity floor)", () => {
		const route = readFileSync(
			resolve(root, "src/routes/club.$clubId.meeting.$meetingId.tsx"),
			"utf8",
		);
		expect(JOIN_URL.test(route)).toBe(true);
	});

	for (const rel of LINEUP_MODULES) {
		it(`${rel} never names the field`, () => {
			expect(JOIN_URL.test(readFileSync(resolve(root, rel), "utf8"))).toBe(
				false,
			);
		});
	}

	it("a draft built from data smuggling a link does not carry it", () => {
		// Belt to the type's brace: an object with an extra field (a future
		// loader that spread a meeting row) still drafts only what the builder
		// reads.
		const smuggled = {
			...LINEUP,
			meeting: { ...LINEUP.meeting, joinUrl: "https://zoom.example/j/123" },
		} as LineupBlastData;
		const blast = buildLineupBlast(smuggled);
		expect(JSON.stringify(blast)).not.toContain("zoom.example");
	});
});

describe("RSVP line (#1442), removed by #1719", () => {
	// protects=the draft carries no separate RSVP link, while rsvpPageUrl stays importable for the two routes; fails_when=the /rsvp URL or the weekday sentence returning to the blast, or the re-export going; no_claim=none beyond protects
	it("has no RSVP URL, and keeps rsvpPageUrl exported", () => {
		const blast = buildLineupBlast(LINEUP);
		expect(blast.text).not.toContain("/rsvp");
		expect(blast.html).not.toContain("/rsvp");
		expect(blast.text).not.toContain("Coming Thursday");
		expect(rsvpPageUrl(`${ORIGIN}/club/downtown/meeting/2026-10-01`)).toBe(
			`${ORIGIN}/club/downtown/meeting/2026-10-01/rsvp`,
		);
	});
});
