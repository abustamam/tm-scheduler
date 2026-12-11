// @vitest-environment jsdom

// AC 5 (#1439): at 375px the "Who can cover?" sheet has no horizontal
// overflow and every button is 44px tall. The markup is the REAL CoverSheet,
// mounted in jsdom and serialised (portal included); headless Chrome then
// lays it out with the app's compiled Tailwind. No hand-typed classes.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#/server/cover", () => ({
	askForCover: vi.fn(),
	releaseOwnSlotForCover: vi.fn(),
	undoReleaseForCover: vi.fn(),
	loadCoverCandidates: vi.fn(async () => [
		{
			memberId: "a",
			name: "Bartholomew Featherstonehaugh-Cholmondeley the Third",
			lastServedAt: null,
		},
		{ memberId: "b", name: "Sam Lee", lastServedAt: null },
	]),
}));

import { CoverSheet, type CoverSlot } from "#/components/club/cover-sheet";
import { measureInFrames } from "#/test/iframe-batch";
import { buildAppCss, candidatesIn } from "#/test/pinned-column-scroll";
import { CHROME_TEST_TIMEOUT_MS, findChrome } from "#/test/print-page-count";

const hasChrome = findChrome() !== null;

const PHONE_WIDTH = 375;

type Frame = {
	innerWidth: number;
	clientWidth: number;
	scrollWidth: number;
	dlgOver: number;
	n: number;
	minH: number;
	dlgScrollOver: number;
	chipN: number;
	chipOver: number;
};

const slot = (id: string, roleLabel: string): CoverSlot => ({
	slotId: id,
	meetingId: "22222222-2222-4222-8222-222222222222",
	roleLabel,
	scheduledAt: new Date(Date.now() + 20 * 3_600_000).toISOString(),
	clubSlug: "demo",
	urlKey: "2026-11-04",
	timeZone: "UTC",
});

afterEach(cleanup);

describe("cover sheet geometry harness availability", () => {
	it("has a browser when running in CI", () => {
		if (!process.env.CI) return;
		expect(hasChrome).toBe(true);
	});
});

describe.skipIf(!hasChrome)(
	"the cover sheet at 375px",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		async function measure(slots: CoverSlot[]) {
			render(<CoverSheet slots={slots} onClose={() => {}} />);
			await screen.findByText(/Sam Lee/);
			const html = document.body.innerHTML;
			const css = await buildAppCss(candidatesIn(html));
			// Measured in an IFRAME: regular headless Chrome (CI) will not size a
			// WINDOW below 500px, so `--window-size=375` would measure 500.
			// Edges read `clientWidth` (a frame draws a 15px scrollbar a phone
			// does not), which is stricter than a phone.
			const probe = `<script>
addEventListener("load", function () {
	var d = document.documentElement;
	var btns = [...document.querySelectorAll("button")].filter(function (b) {
		return b.textContent.trim() && !b.closest("[data-slot=sheet-close]") && b.getAttribute("data-slot") === "button";
	});
	var hs = btns.map(function (b) { return Math.round(b.getBoundingClientRect().height); });
	var dlgEl = document.querySelector("[role=dialog]");
	var dlg = dlgEl.getBoundingClientRect();
	var fs = document.querySelector("fieldset");
	parent.postMessage({ id: location.hash.slice(1), frame: {
		innerWidth: innerWidth, clientWidth: d.clientWidth, scrollWidth: d.scrollWidth,
		dlgOver: dlg.right - d.clientWidth, n: btns.length, minH: Math.min.apply(null, hs),
		dlgScrollOver: dlgEl.scrollWidth - dlgEl.clientWidth,
		chipN: fs ? fs.querySelectorAll("button").length : 0,
		chipOver: fs ? fs.scrollWidth - fs.clientWidth : 0
	} }, "*");
});
</script>`;
			// The sheet is overflow-y-auto, so overflow-x computes to auto: chips that
			// stop wrapping scroll INSIDE it and the document and the dialog's edge
			// never see it. dlgScrollOver and chipOver read the elements' own boxes.
			const r = measureInFrames<Frame>(
				[
					{
						id: "sheet",
						width: PHONE_WIDTH,
						html: `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>${html}</body></html>`,
					},
				],
				{ probe, frameHeight: 812 },
			).get("sheet");
			if (!r) throw new Error("probe returned nothing");
			// The viewport really is the width under test.
			expect(r.innerWidth).toBe(PHONE_WIDTH);
			return {
				scrolls: r.scrollWidth > r.clientWidth,
				dialogOver: r.dlgOver,
				buttons: r.n,
				minHeight: r.minH,
				dialogScrolls: r.dlgScrollOver,
				chips: r.chipN,
				chipOverflow: r.chipOver,
			};
		}

		it("one role: no horizontal overflow, every button 44px tall", async () => {
			const r = await measure([slot("s1", "Timer")]);
			expect(r.buttons).toBeGreaterThanOrEqual(3);
			expect(r.scrolls).toBe(false);
			expect(r.dialogOver).toBeLessThanOrEqual(0.5);
			expect(r.minHeight).toBeGreaterThanOrEqual(44);
			expect(r.dialogScrolls).toBeLessThanOrEqual(0);
		});

		it("several roles: the role chips wrap instead of overflowing", async () => {
			const r = await measure([
				slot("s1", "Timer"),
				slot("s2", "Ah-Counter"),
				slot("s3", "Grammarian"),
				slot("s4", "Table Topics Master"),
			]);
			// A floor: Math.min of no buttons is Infinity and would pass the height.
			expect(r.buttons).toBeGreaterThanOrEqual(3);
			expect(r.chips).toBe(4);
			expect(r.scrolls).toBe(false);
			expect(r.dialogOver).toBeLessThanOrEqual(0.5);
			expect(r.minHeight).toBeGreaterThanOrEqual(44);
			expect(r.chipOverflow).toBeLessThanOrEqual(0);
			expect(r.dialogScrolls).toBeLessThanOrEqual(0);
		});
	},
);
