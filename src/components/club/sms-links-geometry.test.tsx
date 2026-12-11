// @vitest-environment jsdom

// AC 10 (#1758): the SMS link added beside every WhatsApp link overflows
// nothing. The markup is the REAL attendance panel, the REAL season grid and
// the REAL roster route, mounted in jsdom and serialised; headless Chrome then
// lays it out with the app's compiled Tailwind in an IFRAME of the width under
// test (src/test/iframe-batch.ts: a window will not size below 500px, a frame
// will). No hand-typed classes. Each case asserts the frame's own innerWidth
// and that the measured cell is visible (non-zero width) before trusting its
// overflow numbers.
//
// Browser-backed: skipped without Chrome (macOS: set CHROME_PATH to a
// Playwright `chrome-headless-shell`); in CI a missing Chrome fails the first
// test rather than skipping.

import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { measureInFrames } from "#/test/iframe-batch";
import { buildAppCss, candidatesIn } from "#/test/pinned-column-scroll";
import { CHROME_TEST_TIMEOUT_MS, findChrome } from "#/test/print-page-count";
import { renderUnderMemoryRouter } from "#/test/router-harness";

vi.mock("#/server/guest-pipeline", () => ({ updateGuest: vi.fn() }));
vi.mock("#/server/guests", () => ({
	getGuestProfile: vi.fn().mockResolvedValue(null),
	updateGuestProfile: vi.fn(),
}));
vi.mock("#/server/slots", () => ({
	claimSlot: vi.fn(),
	releaseSlot: vi.fn(),
}));
vi.mock("#/server/availability", () => ({
	clearAvailability: vi.fn(),
	markUnavailableReleasing: vi.fn(),
	setAvailability: vi.fn(),
}));
vi.mock("#/server/account-invite", () => ({
	inviteAllMembers: vi.fn(),
	inviteMember: vi.fn(),
}));
vi.mock("#/server/club", () => ({ listClubMembers: vi.fn() }));
vi.mock("#/server/clubs", () => ({
	loadClubTimezoneSettings: vi.fn(async () => ({ timezone: "UTC", zones: [] })),
}));
vi.mock("#/server/meetings", () => ({ listUpcomingMeetings: vi.fn() }));
vi.mock("#/server/members", () => ({
	bulkImportMembers: vi.fn(),
	mergeMembers: vi.fn(),
}));
vi.mock("#/server/pathways-read", () => ({ listClubMemberPathways: vi.fn() }));
vi.mock("#/server/upload-members", () => ({
	commitMemberUpload: vi.fn(),
	previewMemberUpload: vi.fn(),
}));
vi.mock("sonner", () => ({
	toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import type { SeasonGridData } from "#/server/season-grid";
import { Route as RosterRoute } from "../../routes/_authed/roster";
import { MeetingAttendancePanel } from "./meeting-attendance-panel";
import { SeasonGrid } from "./season-grid";

Element.prototype.scrollIntoView = vi.fn();

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const hasChrome = findChrome() !== null;

describe("SMS link geometry harness availability", () => {
	it("has a browser to measure with when running in CI", () => {
		if (!process.env.CI) return;
		expect(
			hasChrome,
			"CI has no Chrome, so the SMS overflow measurements would skip and the suite would still report green.",
		).toBe(true);
	});
});

const LONG = "Bartholomew Featherstonehaugh-Cholmondeley the Third";
const PHONE = "+14155552671";

async function attendanceHtml(): Promise<string> {
	const { container } = render(
		<MeetingAttendancePanel
			mode="roll"
			roster={[
				{
					id: "m1",
					name: LONG,
					phone: PHONE,
					email: "bartholomew.featherstonehaugh@example.com",
				},
			]}
			plan={[]}
			attendance={[]}
			rungOverride={{}}
			roleByMemberId={{}}
			meetingDate="August 20, 2026"
			shareUrl="https://example.test/m"
			locked={false}
			onWriteRung={vi.fn()}
			onContacted={vi.fn()}
			onSetAttendance={vi.fn()}
		/>,
	);
	const html = container.innerHTML;
	cleanup();
	return html;
}

const gridData: SeasonGridData = {
	meetings: [
		{
			id: "m1",
			scheduledAt: "2026-07-01T19:00:00Z",
			timezone: "UTC",
			urlKey: "2026-07-01",
			openCount: 1,
			totalSlots: 1,
			isPast: false,
			isAnchor: true,
			isCompleted: false,
		},
	],
	rows: [
		{
			roleDefinitionId: "ti",
			slotIndex: 0,
			label: "Timer",
			shortCode: "Time",
			sortOrder: 0,
			isSpeakerRole: false,
		},
	],
	members: [
		{
			id: "c1",
			name: LONG,
			email: "bartholomew.featherstonehaugh@example.com",
			phone: PHONE,
		},
	],
	memberNames: [{ id: "c1", name: LONG }],
	guestNames: [],
	cells: [],
	unavailable: [],
	contacted: [],
};

async function gridHtml(): Promise<string> {
	await renderUnderMemoryRouter(
		<SeasonGrid
			data={gridData}
			orientation="members"
			count="all"
			currentMemberId="admin-1"
			canManageOthers
			showContact
			clubId="club-1"
		/>,
	);
	const html = document.body.innerHTML;
	cleanup();
	return html;
}

async function rosterHtml(): Promise<string> {
	const CLUB_ID = "11111111-1111-4111-8111-111111111111";
	vi.spyOn(RosterRoute, "useRouteContext").mockReturnValue({
		clubs: [
			{ clubId: CLUB_ID, name: "C", clubNumber: "1", clubRole: "member" },
		],
		activeClubId: CLUB_ID,
		officerPositions: [],
		impersonating: null,
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);
	vi.spyOn(RosterRoute, "useLoaderData").mockReturnValue({
		members: [
			{
				id: "a0000000-0000-4000-8000-000000000001",
				name: "Amy Email",
				email: "x@example.com",
				// The coalescer keeps a value it cannot normalise VERBATIM, so a
				// long digit-bearing phone is real data and the worst cell.
				phone: "+44 20 7946 0958 ext. 12345 (office, weekdays)",
				preferredContact: null,
				officerPositions: [] as string[],
				userId: null,
				invitedAt: null,
				status: "active" as const,
				createdAt: new Date("2024-01-15T00:00:00Z"),
				joinedAt: new Date("2024-01-15T00:00:00Z"),
				originalJoinDate: null,
				speeches: 0,
			},
		],
		openRoles: 0,
		pathways: {},
		formerPathwaysRequested: false,
		timezone: "UTC",
		now: Date.parse("2026-09-15T12:00:00Z"),
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);
	const Component = RosterRoute.options.component as () => React.ReactElement;
	await renderUnderMemoryRouter(<Component />);
	const html = document.body.innerHTML;
	cleanup();
	return html;
}

type Frame = {
	innerWidth: number;
	clientWidth: number;
	docOverflow: number;
	cellWidth: number;
	cellOverflow: number;
	smsPastCell: number;
	nSms: number;
};

/**
 * Inside each frame. The case id (URL hash) picks the measured cell: the
 * ancestor of the real `sms-phone` anchor that is a table cell / the roster's
 * `xl:block` div / the attendance row. The cell must have a width and its
 * content must fit it.
 */
const PROBE = `<script>
addEventListener("load", function () {
	var d = document.documentElement;
	var id = location.hash.slice(1);
	var sms = document.querySelector('[data-slot="sms-phone"]');
	var cell = null;
	if (id === "attendance") cell = document.querySelector("ul[role=list] > li");
	else if (id === "grid") cell = sms && sms.closest("td");
	else cell = sms && sms.closest("div.truncate");
	var cr = cell ? cell.getBoundingClientRect() : { width: 0, right: 0 };
	parent.postMessage({
		id: id,
		frame: {
			innerWidth: innerWidth, clientWidth: d.clientWidth,
			docOverflow: d.scrollWidth - d.clientWidth,
			cellWidth: cr.width,
			cellOverflow: cell ? cell.scrollWidth - cell.clientWidth : 999,
			smsPastCell: sms ? sms.getBoundingClientRect().right - cr.right : 0,
			nSms: document.querySelectorAll('[data-slot="sms-phone"]').length
		}
	}, "*");
});
</script>`;

describe.skipIf(!hasChrome)(
	"the SMS link at the widths its surfaces render",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		const results = new Map<string, Frame>();

		beforeAll(async () => {
			const html = {
				attendance: await attendanceHtml(),
				grid: await gridHtml(),
				roster: await rosterHtml(),
			};
			const css = await buildAppCss(
				Object.values(html).flatMap((h) => candidatesIn(h)),
			);
			const doc = (h: string) =>
				`<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>${h}</body></html>`;
			for (const [id, f] of measureInFrames<Frame>(
				[
					{ id: "attendance", html: doc(html.attendance), width: 375 },
					{ id: "grid", html: doc(html.grid), width: 375 },
					{ id: "roster", html: doc(html.roster), width: 1280 },
				],
				{ probe: PROBE, frameHeight: 812 },
			))
				results.set(id, f);
		});

		// protects=the attendance panel's roll row, which now holds an SMS draft in its Contact menu, still fits a real 375px viewport; fails_when=the row grows past the viewport or the frame is not 375 wide; no_claim=the menu's open state (the SMS item lives in a closed menu, so this guards the row, not the item)
		it("attendance panel row fits 375px", () => {
			const r = results.get("attendance") as Frame;
			expect(r.innerWidth).toBe(375);
			expect(r.cellWidth).toBeGreaterThan(0);
			expect(r.docOverflow).toBeLessThanOrEqual(0);
			expect(r.cellOverflow).toBeLessThanOrEqual(0.5);
		});

		// protects=the season grid's phone cell holds the number plus the SMS icon without its content spilling the cell, at 375px; fails_when=the SMS anchor sticks out of the cell or the document scrolls sideways; no_claim=the grid's own scroller clipping (season-grid-geometry.test.ts)
		it("season grid phone cell fits 375px", () => {
			const r = results.get("grid") as Frame;
			expect(r.innerWidth).toBe(375);
			expect(r.nSms).toBe(1);
			expect(r.cellWidth).toBeGreaterThan(0);
			expect(r.cellOverflow).toBeLessThanOrEqual(0.5);
			expect(r.smsPastCell).toBeLessThanOrEqual(0.5);
			expect(r.docOverflow).toBeLessThanOrEqual(0);
		});

		// protects=the roster's xl-only phone cell holds the number plus the SMS icon at 1280px; fails_when=the icon is clipped by the cell's truncate or spills it; no_claim=mobile (the cell is hidden below xl and stays so)
		it("roster phone cell fits 1280px", () => {
			const r = results.get("roster") as Frame;
			expect(r.innerWidth).toBe(1280);
			expect(r.nSms).toBe(1);
			expect(r.cellWidth).toBeGreaterThan(0);
			expect(r.cellOverflow).toBeLessThanOrEqual(0.5);
			expect(r.smsPastCell).toBeLessThanOrEqual(0.5);
		});
	},
);
