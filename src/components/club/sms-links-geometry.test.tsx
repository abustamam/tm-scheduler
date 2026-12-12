// @vitest-environment jsdom

// AC 10 (#1758): the SMS link added beside every WhatsApp link overflows
// nothing. The markup is the REAL agenda slot card and the REAL roster route,
// mounted in jsdom and serialised; headless Chrome then
// lays it out with the app's compiled Tailwind in an IFRAME of the width under
// test (src/test/iframe-batch.ts: a window will not size below 500px, a frame
// will). No hand-typed classes. Each case asserts the frame's own innerWidth
// and that the measured cell is visible (non-zero width) before trusting its
// overflow numbers.
//
// Not measured here: the season grid phone cell (an auto-layout <td> grows to
// fit and the grid scrolls in its own container, so no wrapper class makes a
// measurement there fail; `bun run mutate` SURVIVED four wrapper variants) and
// the attendance panel (its buttons are in a closed menu).
//
// Browser-backed: skipped without Chrome (macOS: set CHROME_PATH to a
// Playwright `chrome-headless-shell`); in CI a missing Chrome fails the first
// test rather than skipping.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { measureInFrames } from "#/test/iframe-batch";
import { buildAppCss, candidatesIn } from "#/test/pinned-column-scroll";
import { CHROME_TEST_TIMEOUT_MS, findChrome } from "#/test/print-page-count";
import { renderUnderMemoryRouter } from "#/test/router-harness";

vi.mock("#/db", () => ({ db: {} }));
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

import { meetingViewer } from "#/lib/meeting-viewer";
import { Route as RosterRoute } from "../../routes/_authed/roster";
import { type AgendaSlot, MeetingAgenda } from "../agenda/meeting-agenda";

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

// The agenda slot card is the surface that really gains a THIRD visible inline
// button: NudgeButtons' default `layout="inline"` shows SMS + WhatsApp + Email
// as text buttons (the attendance panel folds them into a menu).
async function agendaHtml(
	preferredContact: string | null = null,
): Promise<string> {
	const slots = [
		{
			id: "s1",
			roleName: "Timer",
			roleDefinitionId: "rd1",
			category: "functionary",
			isSpeakerRole: false,
			slotIndex: 0,
			status: "claimed",
			assigneeId: "other",
			assigneeName: LONG,
			holderPhone: PHONE,
			holderEmail: "bartholomew.featherstonehaugh@example.com",
			holderPreferredContact: preferredContact,
			speechTitle: null,
			pathwayPath: null,
			projectName: null,
			projectLevel: null,
			minMinutes: null,
			maxMinutes: null,
			description: null,
			evaluates: null,
		} as unknown as AgendaSlot,
	];
	const noop = async () => {};
	const { container } = render(
		<QueryClientProvider client={new QueryClient()}>
			<MeetingAgenda
				slots={slots}
				viewer={meetingViewer({
					currentMemberId: "me",
					canManage: true,
					isTmod: false,
					isGrammarian: false,
					isEditableWindow: true,
				})}
				actions={{
					claim: noop,
					release: noop,
					addSpeaker: noop,
					removeSpeaker: noop,
					confirm: noop,
					unconfirm: noop,
					moveSpeaker: noop,
					removeRole: noop,
					takeover: noop,
					onMutated: noop,
				}}
				roster={[]}
				roleRecency={{}}
				roleByMemberId={{ other: "Timer" }}
				unavailableMemberIds={[]}
				shareUrl="https://gavelup.app/club/test/meeting/m1"
				meetingDate="Jan 1, 2026"
				meeting={
					{
						id: "m1",
						clubId: "c1",
						scheduledAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
						status: "scheduled",
						lengthMinutes: 90,
					} as unknown as React.ComponentProps<typeof MeetingAgenda>["meeting"]
				}
				meetingOver={false}
				contactedMemberIds={[]}
			/>
		</QueryClientProvider>,
	);
	const html = container.innerHTML;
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
	rowRight: number;
	rowSms: number;
	cardWidth: number;
	cardOverflow: number;
	maxButtonRight: number;
	minButtonLeft: number;
	cardLeft: number;
	nButtons: number;
	hasReassign: boolean;
};

/**
 * Inside each frame. The case id (URL hash) picks the measured cell: the
 * ancestor of the real `sms-phone` anchor that is the roster's
 * `xl:block` div / the agenda's inline contact row. The cell must have a width and its
 * content must fit it.
 */
const PROBE = `<script>
addEventListener("load", function () {
	var d = document.documentElement;
	var id = location.hash.slice(1);
	var sms = document.querySelector('[data-slot="sms-phone"]');
	var cell = null;
	var hrefSms = document.querySelector('a[href^="sms:"]');
	var rowEl = hrefSms && hrefSms.parentElement;
	if (id.indexOf("agenda") === 0) cell = rowEl;
	else cell = sms && sms.closest("div.truncate");
	var card = document.querySelector('li[id^="slot-"]');
	var btns = card ? Array.prototype.slice.call(card.querySelectorAll("button, a")) : [];
	var maxRight = 0, minLeft = 9999;
	btns.forEach(function (b) { var br = b.getBoundingClientRect(); maxRight = Math.max(maxRight, br.right); minLeft = Math.min(minLeft, br.left); });
	var hasReassign = btns.some(function (b) { return /Reassign/.test(b.textContent || ""); });
	var cr = cell ? cell.getBoundingClientRect() : { width: 0, right: 0 };
	parent.postMessage({
		id: id,
		frame: {
			innerWidth: innerWidth, clientWidth: d.clientWidth,
			docOverflow: d.scrollWidth - d.clientWidth,
			cellWidth: cr.width,
			cellOverflow: cell ? cell.scrollWidth - cell.clientWidth : 999,
			smsPastCell: sms ? sms.getBoundingClientRect().right - cr.right : 0,
			nSms: document.querySelectorAll('[data-slot="sms-phone"]').length,
			rowRight: cell ? cr.right : 0,
			cardWidth: card ? card.getBoundingClientRect().width : 0,
			cardOverflow: card ? card.scrollWidth - card.clientWidth : 999,
			maxButtonRight: maxRight, minButtonLeft: minLeft, cardLeft: card ? card.getBoundingClientRect().left : 0, nButtons: btns.length, hasReassign: hasReassign,
			rowSms: id.indexOf("agenda") === 0 && cell ? cell.querySelectorAll('a[href^="sms:"]').length : 0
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
				agenda: await agendaHtml(),
				"agenda-email": await agendaHtml("email"),
				"agenda-call": await agendaHtml("call"),
				"agenda-sms": await agendaHtml("sms"),
				roster: await rosterHtml(),
			};
			const css = await buildAppCss(
				Object.values(html).flatMap((h) => candidatesIn(h)),
			);
			// The meeting page pads its content (px-4), which is what pushed the
			// 353px nudge row past x=375 in prod; a bare body would hide it.
			const doc = (h: string, pad = 0) =>
				`<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body style="margin:0;padding:0 ${pad}px">${h}</body></html>`;
			for (const [id, f] of measureInFrames<Frame>(
				[
					{ id: "agenda", html: doc(html.agenda), width: 375 },
					...(["agenda-email", "agenda-call", "agenda-sms"] as const).map(
						(id) => ({ id, html: doc(html[id], 16), width: 375 }),
					),
					{ id: "roster", html: doc(html.roster), width: 1280 },
				],
				{ probe: PROBE, frameHeight: 812 },
			))
				results.set(id, f);
		});

		// protects=the agenda slot card's INLINE contact row (SMS + WhatsApp + Email, the third visible button this change adds) stays inside a real 375px viewport; fails_when=the row cannot wrap or shrink and spills past the frame, or the page scrolls sideways; no_claim=the attendance panel (its buttons sit in a closed Contact menu, layout=menu, so the SMS item never reaches a measured row)
		it("agenda slot inline contact row fits 375px", () => {
			const r = results.get("agenda") as Frame;
			expect(r.innerWidth).toBe(375);
			expect(r.cellWidth).toBeGreaterThan(0);
			expect(r.rowSms).toBe(1);
			expect(r.rowRight).toBeLessThanOrEqual(r.clientWidth + 0.5);
			expect(r.cellOverflow).toBeLessThanOrEqual(0.5);
			expect(r.docOverflow).toBeLessThanOrEqual(0);
		});

		// protects=the held agenda slot card at 375px when the holder PREFERS email, call or SMS (the inline row then carries a "Preferred" badge on top of SMS + WhatsApp + Email, 353px wide, #1764); fails_when=the nudge row cannot wrap or the card does not stack the controls column under the info column below sm, so the card scrolls sideways or Reassign/Release/Confirm sit past x=375; no_claim=desktop widths and the no-preference holder (the test above)
		it.each([
			"email",
			"call",
			"sms",
		])("agenda slot card with a %s-preferring holder fits 375px", (pref) => {
			const r = results.get(`agenda-${pref}`) as Frame;
			expect(r.innerWidth).toBe(375);
			expect(r.cardWidth).toBeGreaterThan(0);
			expect(r.hasReassign).toBe(true);
			expect(r.nButtons).toBeGreaterThan(3);
			expect(r.cardOverflow).toBeLessThanOrEqual(0.5);
			expect(r.maxButtonRight).toBeLessThanOrEqual(375);
			// A bounded column whose row cannot wrap overflows to the LEFT
			// (items-end), over the info column, so the left edge is checked too.
			expect(r.minButtonLeft).toBeGreaterThanOrEqual(r.cardLeft);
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
