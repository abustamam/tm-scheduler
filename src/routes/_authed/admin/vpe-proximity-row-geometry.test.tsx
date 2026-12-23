// @vitest-environment jsdom

// #1905: the "Close to a level" rows at 375px. The markup is the REAL
// VpeDashboard route component, page wrapper (`PageContainer`) included, mounted
// in jsdom and serialised; headless Chrome then lays it out with the app's
// compiled Tailwind in an IFRAME of the width under test
// (src/test/iframe-batch.ts). No hand-typed classes.
//
// The `_authed` shell adds no padding around a page (`app-shell.tsx`'s content
// `<section>` only clips x), so the body here is bare. Its lg+ sidebar is not
// reproduced: the 1280px case has a wider column than the app's, which changes
// no assertion below (the actions are compared with the row's own edges).
//
// Browser-backed: skipped without Chrome (macOS: set CHROME_PATH to a
// Playwright `chrome-headless-shell`); in CI a missing Chrome fails the first
// test rather than skipping.

import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
	LevelNudgeMeeting,
	LevelProximityRow,
} from "#/lib/level-proximity";
import { measureInFrames } from "#/test/iframe-batch";
import { buildAppCss, candidatesIn } from "#/test/pinned-column-scroll";
import { CHROME_TEST_TIMEOUT_MS, findChrome } from "#/test/print-page-count";
import { renderUnderMemoryRouter } from "#/test/router-harness";

vi.mock("#/server/reporting", () => ({
	getSpeakerRotation: vi.fn(),
	getOverdueMembers: vi.fn(),
	getAttendanceLapse: vi.fn(),
	getEvaluatorPairings: vi.fn(),
	getLevelProximity: vi.fn(),
	getOrientationRoster: vi.fn(),
}));
vi.mock("#/server/speech-requests", () => ({
	getSpeechRequestQueue: vi.fn(),
	getSchedulableSpeakerSlots: vi.fn(),
	scheduleRequestedSpeech: vi.fn(),
}));

import { Route } from "./vpe-dashboard";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const hasChrome = findChrome() !== null;

describe("Close to a level geometry harness availability", () => {
	it("has a browser to measure with when running in CI", () => {
		if (!process.env.CI) return;
		expect(
			hasChrome,
			"CI has no Chrome, so the row measurements would skip and the suite would still report green.",
		).toBe(true);
	});
});

const LONG = "Bartholomew Featherstonehaugh-Cholmondeley";

function row(
	over: Partial<LevelProximityRow> & { memberId: string },
): LevelProximityRow {
	return {
		name: LONG,
		pathName: "Presentation Mastery",
		level: 2,
		kind: "close",
		projectsLeft: 1,
		projectNames: ["Inspire Your Audience"],
		electivesToChoose: 0,
		email: "b@example.com",
		phone: "+15551234567",
		preferredName: null,
		...over,
	};
}

const ROWS: LevelProximityRow[] = [
	// (a) two projects left, three nudge buttons (SMS, WhatsApp, Email).
	row({
		memberId: "three",
		projectsLeft: 2,
		projectNames: ["Inspire Your Audience", "Active Listening"],
	}),
	// (b) one project left, two buttons (no email).
	row({ memberId: "two", email: null }),
	// (c) already speaking: no nudge, and nothing in the right cell on a phone.
	row({
		memberId: "speaking",
		upcomingSpeakerAt: new Date("2026-10-14T00:30:00Z"),
	}),
];

const NEXT: LevelNudgeMeeting = {
	id: "55555555-5555-4555-8555-555555555555",
	urlKey: "2026-10-13",
	scheduledAt: new Date("2026-10-14T00:30:00Z"),
	location: "Room 4",
};

async function dashboardHtml(): Promise<string> {
	vi.spyOn(Route, "useLoaderData").mockReturnValue({
		rotation: [],
		overdue: [],
		lapse: [],
		pairings: [],
		proximity: ROWS,
		orientation: [],
		speechRequests: [],
		timezone: "America/Chicago",
		now: Date.parse("2026-09-15T12:00:00Z"),
		clubName: "Downtown Club",
		clubId: "11111111-1111-4111-8111-111111111111",
		clubSlug: "downtown",
		nextMeeting: NEXT,
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);
	const Component = Route.options.component as () => React.ReactElement;
	await renderUnderMemoryRouter(<Component />);
	// The nudge links appear once the origin effect has run.
	await screen.findAllByLabelText(/on WhatsApp/);
	const html = document.body.innerHTML;
	cleanup();
	return html;
}

type Box = { left: number; right: number; top: number; bottom: number };
type Row = {
	/** The row's content box (inside its padding and border). */
	content: Box;
	/** The avatar + name + detail column. */
	text: Box;
	detail: Box;
	nameWidth: number;
	/** The status text or pill that is displayed; null when none is. */
	status: Box | null;
	buttons: Box[];
	rowOverflow: number;
};
type Frame = {
	innerWidth: number;
	docOverflow: number;
	rows: Record<string, Row>;
};

const PROBE = `<script>
addEventListener("load", function () {
	var d = document.documentElement;
	function box(el) { var r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; }
	var rows = {};
	["three", "two", "speaking"].forEach(function (id) {
		var link = document.querySelector('a[href="/members/' + id + '"]');
		var text = link.parentElement;
		var row = text.parentElement;
		var actions = row.children[1];
		var r = row.getBoundingClientRect(), s = getComputedStyle(row);
		var status = Array.prototype.filter.call(actions.querySelectorAll("span"), function (el) { return el.getClientRects().length > 0; })[0];
		rows[id] = {
			content: {
				left: r.left + parseFloat(s.paddingLeft),
				right: r.right - parseFloat(s.paddingRight),
				top: r.top + parseFloat(s.paddingTop),
				bottom: r.bottom - parseFloat(s.paddingBottom) - parseFloat(s.borderBottomWidth)
			},
			text: box(text),
			detail: box(text.children[1]),
			nameWidth: link.querySelector("span.truncate").getBoundingClientRect().width,
			status: status ? box(status) : null,
			buttons: Array.prototype.map.call(actions.querySelectorAll("a"), box),
			rowOverflow: row.scrollWidth - row.clientWidth
		};
	});
	parent.postMessage({
		id: location.hash.slice(1),
		frame: { innerWidth: innerWidth, docOverflow: d.scrollWidth - d.clientWidth, rows: rows }
	}, "*");
});
</script>`;

describe.skipIf(!hasChrome)(
	"the Close to a level rows",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		let phone: Frame;
		let desktop: Frame;

		beforeAll(async () => {
			const html = await dashboardHtml();
			const css = await buildAppCss(candidatesIn(html));
			const doc = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body style="margin:0">${html}</body></html>`;
			const results = measureInFrames<Frame>(
				[
					{ id: "phone", html: doc, width: 375 },
					{ id: "desktop", html: doc, width: 1280 },
				],
				{ probe: PROBE, frameHeight: 812 },
			);
			phone = results.get("phone") as Frame;
			desktop = results.get("desktop") as Frame;
		});

		// protects=at 375px the status and nudge links sit on their own line under the detail, aligned with its text, and the text column has the whole row; fails_when=the row is two columns again, squeezing the name and detail; no_claim=widths between 375px and sm
		it.each([
			["three", 3],
			["two", 2],
		])("stacks the actions under the text at 375px (%s buttons)", (id, count) => {
			expect(phone.innerWidth).toBe(375);
			const r = phone.rows[id];
			expect(r.buttons).toHaveLength(count);
			const status = r.status as Box;
			for (const b of [status, ...r.buttons]) {
				expect(b.top).toBeGreaterThanOrEqual(r.detail.bottom - 0.5);
				expect(b.right).toBeLessThanOrEqual(r.content.right + 0.5);
			}
			// Past the 38px avatar and its 12px gap, like the detail text.
			expect(status.left).toBeCloseTo(r.text.left + 50, 0);
			expect(r.text.left).toBeCloseTo(r.content.left, 0);
			expect(r.text.right).toBeCloseTo(r.content.right, 0);
			// The row's width less the avatar; two letters was about 20px.
			expect(r.nameWidth).toBeGreaterThan(200);
			expect(r.rowOverflow).toBeLessThanOrEqual(0);
		});

		// protects=a speaking row ends at its "Speaking" line on a phone; fails_when=the empty right cell stays in the stacked grid and keeps an 8px row gap under the text; no_claim=rows with a status or links (above)
		it("leaves no blank gap under a speaking row at 375px", () => {
			const r = phone.rows.speaking;
			expect(r.status).toBeNull();
			expect(r.buttons).toHaveLength(0);
			expect(r.text.right).toBeCloseTo(r.content.right, 0);
			expect(r.nameWidth).toBeGreaterThan(200);
			expect(r.content.bottom - r.text.bottom).toBeCloseTo(0, 0);
		});

		// protects=no sideways scroll on a phone; fails_when=a row or anything else on the page is wider than 375px; no_claim=content the Section card's overflow-hidden clips (rowOverflow above covers these rows)
		it("does not overflow 375px", () => {
			expect(phone.docOverflow).toBeLessThanOrEqual(0);
		});

		// protects=from sm up the actions stay beside the text, right-justified; fails_when=the phone layout or its indent leaks above sm; no_claim=the app shell's sidebar width
		it.each([
			"three",
			"two",
			"speaking",
		])("keeps the actions beside the text at 1280px (%s)", (id) => {
			expect(desktop.innerWidth).toBe(1280);
			const r = desktop.rows[id];
			const status = r.status as Box;
			const all = [status, ...r.buttons];
			for (const b of all) {
				expect(b.left).toBeGreaterThanOrEqual(r.text.right);
				expect(b.top).toBeLessThan(r.text.bottom);
				expect(b.bottom).toBeGreaterThan(r.text.top);
			}
			// The 14px column gap and nothing more: a leaked phone indent adds 50px.
			expect(status.left - r.text.right).toBeCloseTo(14, 0);
			expect(Math.max(...all.map((b) => b.right))).toBeCloseTo(
				r.content.right,
				0,
			);
		});
	},
);
