import { describe, expect, it } from "vitest";
import type { LineupSlot } from "#/lib/lineup-blast";
import {
	buildMeetingRecap,
	MEETING_NOT_COMPLETED_MESSAGE,
	type MeetingRecapData,
	mayDraftMeetingRecap,
	meetingRecapMailtoHref,
} from "#/lib/meeting-recap";
import { MAILTO_MAX_LENGTH } from "#/lib/promo-template";

// Card format for every test: protects / fails_when / no_claim.

const slot = (
	roleName: string,
	slotIndex: number,
	assigneeName: string | null,
	status: LineupSlot["status"] = assigneeName ? "confirmed" : "open",
): LineupSlot => ({ roleName, slotIndex, status, assigneeName });

function fixture(over: Partial<MeetingRecapData> = {}): MeetingRecapData {
	return {
		origin: "https://gavelup.app",
		club: { name: "Acme Speakers", slug: "acme", timezone: "America/Chicago" },
		meeting: {
			id: "m1",
			urlKey: "2026-12-01",
			// Noon in Chicago.
			scheduledAt: "2026-12-01T18:00:00Z",
			theme: "Gratitude",
			meetingNumber: 57,
		},
		roles: [
			{ label: "Toastmaster", name: "Ana Diaz" },
			{ label: "Grammarian", name: "Bo Lee" },
		],
		speeches: [
			{
				label: "Speaker 1",
				name: "Cy Park",
				title: "Finding My Voice",
				project: "Presentation Mastery · Ice Breaker · Level 1",
			},
			{ label: "Speaker 2", name: "Dee Wu", title: null, project: null },
		],
		tableTopics: ["Eve Stone", "Fay", "Gus Hill"],
		awards: [
			{ label: "Best Speaker", name: "Cy Park" },
			{ label: "Best Table Topics", name: "Fay" },
		],
		attendance: { members: 18, guests: 3 },
		next: {
			scheduledAt: "2026-12-08T18:00:00Z",
			theme: "Courage",
			urlKey: "2026-12-08",
			slots: [
				slot("Toastmaster", 0, "Ana Diaz"),
				slot("Grammarian", 0, null),
				slot("Evaluator", 0, null),
				slot("Evaluator", 1, null),
			],
		},
		...over,
	};
}

describe("buildMeetingRecap (#1759)", () => {
	// protects=the recap layout a person pastes into the club chat;
	// fails_when=a heading, line, separator or URL differs from the spec;
	// no_claim=none beyond protects (pure function, fixture is hand-written)
	it("prints the full layout, subject included", () => {
		const r = buildMeetingRecap(fixture());
		expect(r.subject).toBe(
			"Acme Speakers — Meeting #57 recap, Tuesday, December 1",
		);
		expect(r.text).toBe(
			[
				"*🎤 Acme Speakers — Meeting #57 recap*",
				"📅 Tuesday, December 1 · Gratitude",
				"",
				"*Roles*",
				"Toastmaster: Ana Diaz",
				"Grammarian: Bo Lee",
				"",
				"*Speeches*",
				"Speaker 1: Cy Park — “Finding My Voice” (Presentation Mastery · Ice Breaker · Level 1)",
				"Speaker 2: Dee Wu",
				"",
				"*Table Topics*",
				"Eve Stone, Fay, Gus Hill",
				"",
				"*Awards*",
				"🏆 Best Speaker: Cy Park",
				"🏆 Best Table Topics: Fay",
				"",
				"18 members and 3 guests attended — welcome to our guests!",
				"",
				"*Next meeting*: Tuesday, December 8 · Courage",
				"🙋 Still open (3): Grammarian, Evaluator ×2",
				"Grab a role or RSVP: https://gavelup.app/club/acme/meeting/2026-12-08",
				"",
				"Meeting page: https://gavelup.app/club/acme/meeting/2026-12-01",
			].join("\n"),
		);
	});

	// protects=no orphan headings; fails_when=an empty list still prints its
	// heading, or the attendance / meeting-page lines go missing;
	// no_claim=none beyond protects
	it("omits each empty section with its heading, keeps attendance and the page link", () => {
		const r = buildMeetingRecap(
			fixture({
				roles: [],
				speeches: [],
				tableTopics: [],
				awards: [],
				next: null,
				attendance: { members: 1, guests: 0 },
			}),
		);
		expect(r.text).toBe(
			[
				"*🎤 Acme Speakers — Meeting #57 recap*",
				"📅 Tuesday, December 1 · Gratitude",
				"",
				"1 member attended.",
				"",
				"Meeting page: https://gavelup.app/club/acme/meeting/2026-12-01",
			].join("\n"),
		);
		expect(r.html).not.toContain("Roles");
		expect(r.html).not.toContain("Next meeting");
	});

	// protects=the "nothing left to fill" message; fails_when=a fully filled
	// next meeting prints a 🙋 line, or an open one drops openRolesLine's text;
	// no_claim=the open line's grouping is lineup-blast's, tested there
	it("says every role is filled when none is open", () => {
		const r = buildMeetingRecap(
			fixture({
				next: {
					scheduledAt: "2026-12-08T18:00:00Z",
					theme: null,
					urlKey: "2026-12-08",
					slots: [slot("Toastmaster", 0, "Ana Diaz")],
				},
			}),
		);
		expect(r.text).toContain(
			"*Next meeting*: Tuesday, December 8\nEvery role is filled — see you there.\n",
		);
		expect(r.text).not.toContain("🙋");
	});

	// protects=the open-roles line is the lineup's, byte for byte;
	// fails_when=the recap words it differently; no_claim=none beyond protects
	it("prints the lineup's open-roles line for an open next meeting", () => {
		const r = buildMeetingRecap(fixture());
		expect(r.text).toContain("🙋 Still open (3): Grammarian, Evaluator ×2");
		expect(r.text).not.toContain("Every role is filled");
	});

	// protects=an unnumbered meeting never prints "#null";
	// fails_when=heading or subject carries a "#"; no_claim=none beyond protects
	it("drops the number when the meeting has none", () => {
		const r = buildMeetingRecap(
			fixture({ meeting: { ...fixture().meeting, meetingNumber: null } }),
		);
		expect(r.subject).toBe(
			"Acme Speakers — Meeting recap, Tuesday, December 1",
		);
		expect(r.text.split("\n")[0]).toBe("*🎤 Acme Speakers — Meeting recap*");
		expect(r.text).not.toContain("#");
	});

	// protects=pasted HTML cannot inject markup; fails_when=a theme, name,
	// title or club name reaches html raw; no_claim=escapeHtml itself
	it("escapes every interpolated value in the html", () => {
		const evil = "<script>";
		const r = buildMeetingRecap(
			fixture({
				club: { name: evil, slug: "acme", timezone: "America/Chicago" },
				meeting: { ...fixture().meeting, theme: evil },
				roles: [{ label: evil, name: evil }],
				speeches: [{ label: evil, name: evil, title: evil, project: evil }],
				tableTopics: [evil],
				awards: [{ label: evil, name: evil }],
				next: { ...fixture().next!, theme: evil },
			}),
		);
		expect(r.html).toContain("&lt;script&gt;");
		expect(r.html).not.toContain("<script>");
	});

	// protects=a speech with only a project still shows it, one with neither
	// shows none; fails_when=an empty "()" or a dangling dash appears;
	// no_claim=none beyond protects
	it("prints the speech parenthetical only when a part is set", () => {
		const r = buildMeetingRecap(
			fixture({
				speeches: [
					{ label: "Speaker 1", name: "A", title: null, project: "Level 2" },
					{ label: "Speaker 2", name: "B", title: null, project: null },
				],
			}),
		);
		expect(r.text).toContain("Speaker 1: A (Level 2)\nSpeaker 2: B\n");
	});

	// protects=the red open-roles line survives paste (inline style, no <style>);
	// fails_when=the style block returns or the link is not an anchor;
	// no_claim=none beyond protects
	it("styles the open line inline and links both URLs", () => {
		const r = buildMeetingRecap(fixture());
		expect(r.html).toContain(
			'<span style="color:#d00000">🙋 Still open (3): Grammarian, Evaluator ×2</span>',
		);
		expect(r.html).not.toContain("<style");
		expect(r.html).toContain(
			'<a href="https://gavelup.app/club/acme/meeting/2026-12-08">',
		);
		expect(r.html).toContain(
			'<a href="https://gavelup.app/club/acme/meeting/2026-12-01">',
		);
	});

	// protects=the mailto fallback never builds an over-long URL;
	// fails_when=a draft past MAILTO_MAX_LENGTH still returns an href;
	// no_claim=none beyond protects
	it("mailto is null past MAILTO_MAX_LENGTH and set under it", () => {
		expect(meetingRecapMailtoHref(buildMeetingRecap(fixture()))).toMatch(
			/^mailto:\?subject=/,
		);
		const long = buildMeetingRecap(
			fixture({ tableTopics: ["x".repeat(MAILTO_MAX_LENGTH)] }),
		);
		expect(meetingRecapMailtoHref(long)).toBeNull();
	});
});

describe("mayDraftMeetingRecap (#1759)", () => {
	// protects=one rule with the lineup (admin, officer, this Toastmaster);
	// fails_when=any of the 8 combinations answers differently from OR;
	// no_claim=the lineup rule itself is tested in lineup-blast.test.ts
	it("is true when any one arm holds, false for none", () => {
		for (const isAdmin of [false, true]) {
			for (const isOfficer of [false, true]) {
				for (const holdsToastmasterSlot of [false, true]) {
					expect(
						mayDraftMeetingRecap({ isAdmin, isOfficer, holdsToastmasterSlot }),
					).toBe(isAdmin || isOfficer || holdsToastmasterSlot);
				}
			}
		}
		expect(MEETING_NOT_COMPLETED_MESSAGE).toMatch(/completed/);
	});
});
