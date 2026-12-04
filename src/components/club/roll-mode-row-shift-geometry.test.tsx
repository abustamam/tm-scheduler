// @vitest-environment jsdom
/**
 * Marking a member or guest changes no other row's position (#1680).
 *
 * The in person / online choice used to be a SECOND line under a Present row's
 * chip, so marking someone present grew their row and moved every row below it.
 * It is now an item of the status menu. jsdom does no layout, so this renders
 * the REAL `MeetingAttendancePanel` (its own markup and classes, nothing typed
 * by hand), hands the HTML to headless Chrome inside the meeting route's real
 * wrapper classes (read from source) and measures `getBoundingClientRect().top`
 * of every roster row before and after one is marked.
 *
 * Browser-backed: skipped without Chrome (on macOS set `CHROME_PATH` to a
 * Playwright `chrome-headless-shell`), and in CI a missing Chrome fails the
 * first test below rather than skipping.
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readSource } from "#/test/guard-source";
import { openingTag, tagClassName } from "#/test/jsx-tag";
import {
	buildAppCss,
	candidatesIn,
	renderAndReadTitle,
} from "#/test/pinned-column-scroll";
import { CHROME_TEST_TIMEOUT_MS, findChrome } from "#/test/print-page-count";

vi.mock("#/server/guest-pipeline", () => ({ updateGuest: vi.fn() }));
vi.mock("#/server/guests", () => ({
	getGuestProfile: vi.fn().mockResolvedValue(null),
	updateGuestProfile: vi.fn(),
}));

import { MeetingAttendancePanel } from "./meeting-attendance-panel";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROUTE = resolve(HERE, "../../routes/club.$clubId.meeting.$meetingId.tsx");
const MEETING_TABS = resolve(HERE, "meeting-tabs.tsx");

const hasChrome = findChrome() !== null;

describe("roll-mode row-shift harness availability", () => {
	it("has a browser to measure with when running in CI", () => {
		if (!process.env.CI) return;
		expect(
			hasChrome,
			"CI has no Chrome, so the row-shift measurement would skip and the suite would still report green.",
		).toBe(true);
	});
});

const ROSTER = [
	{ id: "m1", name: "Ayesha Khan", phone: "+15551234567", email: null },
	{ id: "m2", name: "Bo Lin", phone: null, email: "bo@example.test" },
	{ id: "m3", name: "Cleo Park", phone: null, email: null },
	{ id: "m4", name: "Dev Rao", phone: null, email: null },
];

type Recorded = {
	memberId: string;
	status: "present" | "absent" | "excused";
	mode?: "in_person" | "online";
};

/** The real panel's HTML for one roll state. */
function panelHtml(opts: {
	attendance: Recorded[];
	onlineAvailable: boolean;
	guestMode?: "in_person" | "online";
}): string {
	const { container } = render(
		<MeetingAttendancePanel
			mode="roll"
			roster={ROSTER}
			plan={[]}
			attendance={opts.attendance}
			rungOverride={{}}
			roleByMemberId={{}}
			meetingDate="August 20, 2026"
			shareUrl="https://example.test/m"
			locked={false}
			onWriteRung={vi.fn()}
			onContacted={vi.fn()}
			onSetAttendance={vi.fn()}
			onlineAvailable={opts.onlineAvailable}
			guests={[
				{
					guestId: "g1",
					name: "Gus Guest",
					fromRole: false,
					mode: opts.guestMode ?? "in_person",
				},
			]}
			clubGuests={[]}
			onSetGuestMode={vi.fn()}
		/>,
	);
	const html = container.innerHTML;
	cleanup();
	return html;
}

type Measure = {
	rowTops: number[];
	rowHeights: number[];
	guestTop: number;
	guestHeight: number;
	overflow: number;
};

const PROBE = `<script>
(function () {
	var rows = Array.prototype.slice.call(document.querySelectorAll('ul[role="list"] > li'));
	var guest = document.querySelector('[data-slot="badge"]');
	var rr = function (el) { return el.getBoundingClientRect(); };
	var out = {
		rowTops: rows.map(function (r) { return Math.round(rr(r).top * 100) / 100; }),
		rowHeights: rows.map(function (r) { return Math.round(rr(r).height * 100) / 100; }),
		guestTop: guest ? Math.round(rr(guest).top * 100) / 100 : -1,
		guestHeight: guest ? Math.round(rr(guest).height * 100) / 100 : -1,
		overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
	};
	document.title = JSON.stringify(out);
})();
</script>`;

describe.skipIf(!hasChrome)(
	"marking a row moves no other row (#1680)",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		let pageBox = "";
		let tabPanel = "";
		let css = "";
		const cases = {
			// What an officer starts from, and each thing they can then do to row 1.
			start: { attendance: [] as Recorded[] },
			presentOnline: {
				attendance: [{ memberId: "m1", status: "present", mode: "online" }],
			},
			presentInPerson: {
				attendance: [{ memberId: "m1", status: "present", mode: "in_person" }],
			},
			presentNoMode: {
				attendance: [{ memberId: "m1", status: "present" }],
			},
			absent: { attendance: [{ memberId: "m1", status: "absent" }] },
			excused: { attendance: [{ memberId: "m1", status: "excused" }] },
		} as const;
		type CaseName = keyof typeof cases;

		const htmlOf = new Map<string, string>();
		function html(
			name: CaseName,
			onlineAvailable: boolean,
			guestMode?: "in_person" | "online",
		): string {
			const key = `${name}/${onlineAvailable}/${guestMode ?? ""}`;
			let h = htmlOf.get(key);
			if (h === undefined) {
				h = panelHtml({
					attendance: [...cases[name].attendance] as Recorded[],
					onlineAvailable,
					guestMode,
				});
				htmlOf.set(key, h);
			}
			return h;
		}

		function measure(
			panel: string,
			viewport: { width: number; height: number },
			pagePx?: number,
		): Measure {
			const page = `<div class="${pageBox}"><div class="${tabPanel}" data-state="active">${panel}</div></div>`;
			const body =
				pagePx === undefined
					? page
					: `<div style="width:${pagePx}px">${page}</div>`;
			return JSON.parse(
				renderAndReadTitle({
					bodyHtml: `<div class="bg-background text-foreground">${body}</div>`,
					css,
					script: PROBE,
					viewport,
					tmpPrefix: "roll-row-shift-",
				}),
			) as Measure;
		}

		beforeAll(async () => {
			const m = /const containerClass = canManage\s*\?\s*"([^"]*)"/.exec(
				readSource(ROUTE),
			);
			expect(m, "route containerClass not found").not.toBeNull();
			pageBox = m?.[1] ?? "";
			tabPanel =
				tagClassName(openingTag(readSource(MEETING_TABS), "TabsContent")) ?? "";
			expect(tabPanel, "<TabsContent> className not found").not.toBe("");
			const all = Object.keys(cases).flatMap((n) =>
				[true, false].map((online) =>
					html(n as CaseName, online, online ? "online" : "in_person"),
				),
			);
			css = await buildAppCss(
				candidatesIn(`${all.join("")}<div class="${pageBox} ${tabPanel}">`),
			);
		});
		afterEach(() => cleanup());

		const VIEWPORTS = [
			["a 375px phone", { width: 500, height: 800 }, 375],
			["the 1024px full-width tab", { width: 1024, height: 800 }, undefined],
		] as const;

		for (const online of [true, false]) {
			for (const [where, viewport, pagePx] of VIEWPORTS) {
				const link = online
					? "a meeting with a video link"
					: "an in-person one";
				for (const after of [
					"presentOnline",
					"presentInPerson",
					"presentNoMode",
					"absent",
					"excused",
				] as const) {
					// `presentOnline` is not offered without a link, but a row recorded
					// online (the link was removed since) must still not shift anything.
					it(`${link}, ${where}: marking Ayesha ${after} leaves every other row where it was`, () => {
						const before = measure(html("start", online), viewport, pagePx);
						const marked = measure(html(after, online), viewport, pagePx);
						expect(before.rowTops).toHaveLength(ROSTER.length);
						expect(marked.rowTops).toHaveLength(ROSTER.length);
						// The rows BELOW the marked one: same top, same height.
						expect(marked.rowTops.slice(1)).toEqual(before.rowTops.slice(1));
						expect(marked.rowHeights.slice(1)).toEqual(
							before.rowHeights.slice(1),
						);
						// The marked row itself keeps its height (no second line), and the
						// Guests group below the list does not move either.
						expect(marked.rowHeights[0]).toBe(before.rowHeights[0]);
						expect(marked.guestTop).toBe(before.guestTop);
						expect(marked.overflow, "scrolls sideways").toBeLessThanOrEqual(0);
					});
				}
			}
		}

		it("CONTROL: the old shape, a second line under a Present row's chip, DOES move every row below it", () => {
			// Proves the measurement can see a shift: the pre-#1680 row grew a
			// `justify-end` line holding the mode toggle (one inline control, `min-h-6`)
			// under the chip of a present row only. Rebuilt here by adding that line to
			// the real present row's HTML, then measuring it as the cases above do.
			const withSecondLine = (panel: string) =>
				panel.replace(
					"</li>",
					'<div class="flex justify-end"><button type="button" class="inline-flex min-h-6 items-center px-2 text-xs">In person</button></div></li>',
				);
			for (const [, viewport, pagePx] of VIEWPORTS) {
				const before = measure(html("start", true), viewport, pagePx);
				const old = measure(
					withSecondLine(html("presentInPerson", true)),
					viewport,
					pagePx,
				);
				expect(old.rowHeights[0]).toBeGreaterThan(before.rowHeights[0] ?? 0);
				expect(old.rowTops[1]).toBeGreaterThan(before.rowTops[1] ?? 0);
				expect(old.guestTop).toBeGreaterThan(before.guestTop);
			}
		});

		it("a guest's mode change moves nothing: the Guests group is the same size either way", () => {
			for (const [, viewport, pagePx] of VIEWPORTS) {
				const a = measure(html("start", true, "in_person"), viewport, pagePx);
				const b = measure(html("start", true, "online"), viewport, pagePx);
				expect(b.guestTop).toBe(a.guestTop);
				expect(b.guestHeight).toBe(a.guestHeight);
				expect(b.rowTops).toEqual(a.rowTops);
			}
		});
	},
);

describe("what the menu offers (#1680)", () => {
	afterEach(() => cleanup());

	it("a meeting without a link renders no 'online' anywhere, rows or guests", () => {
		const h = panelHtml({
			attendance: [{ memberId: "m1", status: "present", mode: "in_person" }],
			onlineAvailable: false,
		});
		expect(h.toLowerCase()).not.toContain("online");
	});

	it("a meeting with a link renders the guest's mode control", () => {
		const h = panelHtml({ attendance: [], onlineAvailable: true });
		expect(h).toContain("Gus Guest attended: in person");
	});
});
