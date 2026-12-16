/**
 * #1771: at 375px a Minutes Timing row (role, holder, time, pill, Correct) was
 * ONE wrapping row, so the pieces broke wherever they happened to run out of
 * room: "Correct" orphaned on its own line, the time and pill starting at a
 * different left edge on every row. The role and holder are now one group that
 * takes its own line below `sm`, so the time, pill and Correct share the next
 * line.
 *
 * Class strings come from the real sources (meeting-minutes.tsx,
 * timing-result.tsx) and the Correct button from `buttonVariants`; only the
 * markup between them is synthetic (mounting MeetingMinutes needs the router).
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { buttonVariants } from "#/components/ui/button";
import { readSource } from "#/test/guard-source";
import {
	buildAppCss,
	candidatesIn,
	renderAndReadTitle,
} from "#/test/pinned-column-scroll";
import { CHROME_TEST_TIMEOUT_MS, findChrome } from "#/test/print-page-count";

const HERE = dirname(fileURLToPath(import.meta.url));
const MINUTES_SRC = resolve(HERE, "meeting-minutes.tsx");
const RESULT_SRC = resolve(HERE, "../timer/timing-result.tsx");

const firstMatch = (file: string, re: RegExp): string => {
	const m = re.exec(readSource(file));
	expect(m, `${re} not in ${file}`).not.toBeNull();
	return m?.[1] ?? "";
};

const hasChrome = findChrome() !== null;

describe("timing row harness availability", () => {
	it("has a browser when running in CI", () => {
		if (!process.env.CI) return;
		expect(hasChrome).toBe(true);
	});
});

describe.skipIf(!hasChrome)(
	"the Minutes Timing row geometry",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		let rowClasses = "";
		let groupClasses = "";
		let resultClasses = "";
		let pillClasses = "";
		let css = "";
		const correct = buttonVariants({ variant: "ghost", size: "xs" });

		const measure = (viewport: number, group: string, short = false) => {
			const body = `<div style="width:${viewport}px;padding:0 16px;box-sizing:border-box">
				<ul><li class="${rowClasses}" id="row">
					<span class="${group}" id="group"><span class="font-semibold">${short ? "Timer:" : "General Evaluator:"}</span><span class="text-muted-foreground">${short ? "Ann" : "Omar Haddad"}</span></span>
					<span class="${resultClasses}"><span class="font-semibold tabular-nums text-base" id="time">5:30</span><span id="pill" class="${pillClasses}"><span>●</span>No window set</span></span>
					<button class="${correct}" id="fix" type="button">Correct</button>
				</li></ul></div>`;
			const script = `<script>
				const r=(id)=>document.getElementById(id).getBoundingClientRect();
				document.title="gl="+r("group").left+";gb="+r("group").bottom+";tl="+r("time").left
					+";tt="+r("time").top+";pt="+r("pill").top+";ft="+r("fix").top+";fb="+r("fix").bottom+";tb="+r("time").bottom+";gt="+r("group").top
					+";doc="+(document.documentElement.scrollWidth>innerWidth);
			</script>`;
			const title = renderAndReadTitle({
				bodyHtml: body,
				css,
				script,
				viewport: { width: viewport, height: 700 },
			});
			const n = (k: string) =>
				Number(new RegExp(`(?:^|;)${k}=([-\\d.]+)`).exec(title)?.[1]);
			return {
				groupAboveTime: n("gb") <= n("tt") + 0.5,
				timeSharesGroupEdge: Math.abs(n("gl") - n("tl")) < 0.5,
				oneLine:
					Math.abs(n("tt") - n("ft")) < 8 && Math.abs(n("tt") - n("pt")) < 8,
				sameLineAsGroup: n("gt") + 0.5 >= n("tt") - 8 && n("tt") + 8 >= n("gt"),
				docScrolls: /doc=true/.test(title),
			};
		};

		beforeAll(async () => {
			rowClasses = firstMatch(
				MINUTES_SRC,
				/function TimingRow\([\s\S]*?<li className="([^"]+)"/,
			);
			groupClasses = firstMatch(
				MINUTES_SRC,
				/function TimingRow\([\s\S]*?<li className="[^"]+">\s*(?:\{\s*\}\s*)?<span className="([^"]+)"/,
			);
			resultClasses = firstMatch(
				RESULT_SRC,
				/<span className="(inline-flex flex-wrap[^"]*)">/,
			);
			pillClasses = firstMatch(
				RESULT_SRC,
				/"(inline-flex items-center gap-1 rounded-full[^"]*)"/,
			);
			css = await buildAppCss([
				...candidatesIn(
					`<div class="${[rowClasses, groupClasses, resultClasses, pillClasses, correct, "font-semibold tabular-nums text-base text-muted-foreground"].join(" ")}">`,
				),
			]);
		});

		// protects=below sm the holder group takes its own line and the time, pill and Correct share the next, at the group's left edge, with no page scroll; fails_when=the group stops taking a full line (the pieces wrap one by one again) or the row overflows; no_claim=the pill colours or the long-name case
		it("375px: time, pill and Correct share one line under the role and holder", () => {
			// Short text on purpose: it all fits on one line at 375px, so only the
			// group's own `basis-full` can put the time below it.
			const r = measure(375, groupClasses, true);
			expect(r.groupAboveTime).toBe(true);
			expect(r.timeSharesGroupEdge).toBe(true);
			expect(r.oneLine).toBe(true);
			expect(r.docScrolls).toBe(false);
		});

		// protects=from sm up the row is one line again (no phone-only stacking above sm); fails_when=the full-line basis is not released at sm; no_claim=anything between 375 and 640
		it("1280px: everything sits on one line", () => {
			const r = measure(1280, groupClasses);
			expect(r.groupAboveTime).toBe(false);
			expect(r.sameLineAsGroup).toBe(true);
			expect(r.oneLine).toBe(true);
		});

		// protects=the stacking is the group's `basis-full` and nothing else: at 600px (below sm, wide enough for one line) the group still takes its own line, and without the class it does not; fails_when=the harness reads the wrong rects or the class stops being what forces the line; no_claim=the real component
		it("600px control: the group's own line is `basis-full`, not a lack of room", () => {
			expect(measure(600, groupClasses).groupAboveTime).toBe(true);
			const without = groupClasses
				.split(/\s+/)
				.filter((t) => t !== "basis-full")
				.join(" ");
			expect(measure(600, without).groupAboveTime).toBe(false);
		});
	},
);
