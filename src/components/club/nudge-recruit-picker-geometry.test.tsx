// @vitest-environment jsdom

// AC (#1727): at 375px the Nudge sheet's rows and its draft step do not
// overflow sideways. The markup is the REAL NudgeRecruitPicker, mounted in
// jsdom and serialised (portal included); headless Chrome then lays it out
// with the app's compiled Tailwind. No hand-typed classes.

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import {
	NudgeRecruitPicker,
	type RecruitTarget,
} from "#/components/club/nudge-recruit-picker";
import {
	buildAppCss,
	candidatesIn,
	renderAndReadTitle,
} from "#/test/pinned-column-scroll";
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

describe.skipIf(!hasChrome)(
	"the nudge sheet at 375px",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		async function measure(step: "rows" | "draft") {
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
			const css = await buildAppCss(candidatesIn(html));
			const script = `<script>
				const dlg=document.querySelector("[role=dialog]");
				const r=dlg.getBoundingClientRect();
				const sel=${JSON.stringify(step)}==="rows"?"[role=option],[role=option] *":"a,button,label";
				const els=[...dlg.querySelectorAll(sel)];
				const worst=Math.max(...els.map(e=>e.getBoundingClientRect().right-innerWidth));
				document.title="doc="+(document.documentElement.scrollWidth>innerWidth)
					+";dlgOver="+(r.right-innerWidth)
					+";dlgScroll="+(dlg.scrollWidth-dlg.clientWidth)
					+";n="+els.length+";worst="+worst;
			</script>`;
			const title = renderAndReadTitle({
				bodyHtml: html,
				css,
				script,
				viewport: { width: 375, height: 812 },
				tmpPrefix: "nudge-sheet-",
			});
			const num = (k: string) =>
				Number(new RegExp(`${k}=([-\\d.]+)`).exec(title)?.[1]);
			return {
				scrolls: /doc=true/.test(title),
				dialogOver: num("dlgOver"),
				dialogScroll: num("dlgScroll"),
				measured: num("n"),
				worst: num("worst"),
			};
		}

		for (const step of ["rows", "draft"] as const) {
			it(`${step}: nothing runs past the 375px viewport`, async () => {
				const r = await measure(step);
				expect(r.measured).toBeGreaterThanOrEqual(2);
				expect(r.scrolls).toBe(false);
				expect(r.dialogOver).toBeLessThanOrEqual(0.5);
				expect(r.dialogScroll).toBeLessThanOrEqual(0.5);
				expect(r.worst).toBeLessThanOrEqual(0.5);
			});
		}
	},
);
