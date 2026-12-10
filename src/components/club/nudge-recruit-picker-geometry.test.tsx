// @vitest-environment jsdom

// AC (#1727): at 375px the Nudge sheet's rows and its draft step do not
// overflow sideways. The markup is the REAL NudgeRecruitPicker, mounted in
// jsdom and serialised (portal included); headless Chrome then lays it out
// with the app's compiled Tailwind. No hand-typed classes.
//
// Each case loads in an IFRAME 375px wide (src/test/iframe-batch.ts): regular
// headless Chrome, which CI runs, will not size a WINDOW below 500px, so
// `--window-size=375` would silently measure 500. Each case asserts the
// frame's own innerWidth is 375 before its overflow numbers are trusted, and
// edges are read against clientWidth (the frame draws a 15px scrollbar).

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	NudgeRecruitPicker,
	type RecruitTarget,
} from "#/components/club/nudge-recruit-picker";
import { measureInFrames } from "#/test/iframe-batch";
import { buildAppCss, candidatesIn } from "#/test/pinned-column-scroll";
import { CHROME_TEST_TIMEOUT_MS, findChrome } from "#/test/print-page-count";

// cmdk measures its list on mount and scrolls the active item into view;
// jsdom has neither API.
class ResizeObserverStub {
	observe() {}
	unobserve() {}
	disconnect() {}
}
globalThis.ResizeObserver =
	ResizeObserverStub as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView = () => {};

const hasChrome = findChrome() !== null;

const LONG = "Bartholomew Featherstonehaugh-Cholmondeley the Third";

const target = (over: Partial<RecruitTarget> = {}): RecruitTarget => ({
	id: "t",
	name: LONG,
	preferredName: null,
	phone: "+15551234567",
	email: "bartholomew.featherstonehaugh@example.com",
	notAvailable: false,
	alreadyRole: null,
	contacted: false,
	...over,
});

afterEach(cleanup);

describe("nudge picker geometry harness availability", () => {
	it("has a browser when running in CI", () => {
		if (!process.env.CI) return;
		expect(hasChrome).toBe(true);
	});
});

type Frame = {
	innerWidth: number;
	clientWidth: number;
	scrollWidth: number;
	dlgRight: number;
	dlgScroll: number;
	n: number;
	worst: number;
};

const WIDTH = 375;

/** Inside each frame; the case id (the URL hash) is "rows" or "draft". */
const PROBE = `<script>
addEventListener("load", function () {
	var d = document.documentElement;
	var id = location.hash.slice(1);
	var dlg = document.querySelector("[role=dialog]");
	var sel = id === "rows" ? "[role=option],[role=option] *" : "a,button,label";
	var els = dlg ? [].slice.call(dlg.querySelectorAll(sel)) : [];
	var worst = Math.max.apply(null, els.map(function (e) {
		return e.getBoundingClientRect().right - d.clientWidth;
	}));
	parent.postMessage({
		id: id,
		frame: {
			innerWidth: innerWidth, clientWidth: d.clientWidth,
			scrollWidth: d.scrollWidth,
			dlgRight: dlg ? dlg.getBoundingClientRect().right : 999,
			dlgScroll: dlg ? dlg.scrollWidth - dlg.clientWidth : 999,
			n: els.length, worst: worst
		}
	}, "*");
});
</script>`;

async function serialise(step: "rows" | "draft") {
	const user = userEvent.setup();
	render(
		<NudgeRecruitPicker
			roleName="Table Topics Master"
			meetingDate="Thu, Jul 23"
			shareUrl="https://gavelup.app/club/mcf/meeting/abc"
			targets={[
				// Every tag at once on a long name: the worst row.
				target({
					notAvailable: true,
					alreadyRole: "General Evaluator",
					contacted: true,
					phone: null,
					email: null,
				}),
				target({ id: "u", name: "Sam Lee", contacted: true }),
			]}
		/>,
	);
	await user.click(screen.getByRole("button", { name: /nudge someone/i }));
	if (step === "draft") {
		await user.click(await screen.findByText("Sam Lee"));
		await screen.findByRole("link", { name: /whatsapp/i });
	} else {
		await screen.findByText(/General Evaluator/);
	}
	const html = document.body.innerHTML;
	cleanup();
	return html;
}

describe.skipIf(!hasChrome)(
	"the nudge sheet at 375px",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		const results = new Map<string, Frame>();

		beforeAll(async () => {
			const rowsHtml = await serialise("rows");
			const draftHtml = await serialise("draft");
			const css = await buildAppCss([
				...candidatesIn(rowsHtml),
				...candidatesIn(draftHtml),
			]);
			const doc = (html: string) =>
				`<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>${html}</body></html>`;
			for (const [id, f] of measureInFrames<Frame>(
				[
					{ id: "rows", html: doc(rowsHtml), width: WIDTH },
					{ id: "draft", html: doc(draftHtml), width: WIDTH },
				],
				{ probe: PROBE, frameHeight: 812 },
			))
				results.set(id, f);
		});

		for (const step of ["rows", "draft"] as const) {
			// protects=no row tag or draft control of the Nudge sheet runs past a REAL 375px viewport; fails_when=the tag wrapper stops wrapping, a draft control is wider than the viewport, or the frame is not 375 wide; no_claim=the 320px width or any other sheet
			it(`${step}: nothing runs past the 375px viewport`, () => {
				const r = results.get(step) as Frame;
				// The viewport really is the width under test.
				expect(r.innerWidth).toBe(WIDTH);
				expect(r.n).toBeGreaterThanOrEqual(2);
				expect(r.scrollWidth).toBeLessThanOrEqual(r.clientWidth);
				expect(r.dlgRight).toBeLessThanOrEqual(r.clientWidth + 0.5);
				expect(r.dlgScroll).toBeLessThanOrEqual(0.5);
				expect(r.worst).toBeLessThanOrEqual(0.5);
			});
		}
	},
);
