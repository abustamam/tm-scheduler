// @vitest-environment jsdom
/**
 * The roster's speaker/evaluator pairing, in a real browser (follow-up to #1678).
 *
 * #1678 made the pair block start on a fresh row, leaving the cell beside the
 * role before it empty. jsdom does no layout, so no test could see that the
 * pairs really share a row or that the leftover cell is a drawn cell and not a
 * hole in the row's rule. The roster here is built by the REAL
 * `buildRosterEntries` from slots in the MCF order — `MCF_ROLES` is a
 * hand-written list with no `pairBlockStart`, which is why no browser suite
 * ever exercised the gap.
 *
 * Heights and widths are this machine's fallback face's; assertions are about
 * relations (same row, left of, one page), not pixel counts.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { MeetingAgendaPrint } from "#/components/agenda/meeting-agenda-print";
import { buildRosterEntries, type RosterSlot } from "#/lib/agenda";
import { runClientEntry } from "#/test/client-bundle-chrome";
import { MCF_HEADER, MCF_OFFICERS, MCF_ROWS } from "#/test/mcf-agenda-fixture";
import {
	CHROME_TEST_TIMEOUT_MS,
	findChrome,
	printableDocument,
	printedPageCount,
} from "#/test/print-page-count";
import type { RosterReport } from "#/test/roster-pairing-entry";
import { PRINT_PAGE_CSS } from "./print-theme";

const slot = (
	roleName: string,
	slotIndex: number,
	category: RosterSlot["category"],
	name: string,
	isSpeakerRole = false,
): RosterSlot => ({
	roleName,
	slotIndex: slotIndex - 1,
	category,
	isSpeakerRole,
	assigneeName: name,
});

// MCF's order: three roles before the speaker block (an odd count, so the
// pair block would land in the right column without the row break).
const MCF_SLOTS: RosterSlot[] = [
	slot("Toastmaster of the Day", 1, "leadership", "Muhammad Ali"),
	slot("General Evaluator", 1, "leadership", "Faisal Ali"),
	slot("Table Topics Master", 1, "leadership", "Rasheed Bustamam"),
	slot("Speaker", 1, "speaker", "Jagpal Singh", true),
	slot("Evaluator", 1, "evaluator", "Rasheed Bustamam"),
	slot("Speaker", 2, "speaker", "Sudheer Isanaka", true),
	slot("Evaluator", 2, "evaluator", "Riyaz Mohammed"),
	slot("Timer", 1, "functionary", "Riyaz Mohammed"),
	slot("Ah-Counter", 1, "functionary", "Mahbuba Khan"),
	slot("Grammarian", 1, "functionary", "Diego Nuci"),
	slot("Vote Counter", 1, "functionary", "Rasheed Bustamam"),
];

const LAYOUTS = ["editorial", "grid"] as const;
const hasChrome = findChrome() !== null;

describe("roster pairing harness availability", () => {
	// protects=a CI run cannot go green with the Chrome scenarios below silently skipped
	// fails_when=CI is set and no browser is found (CI has no Chrome)
	// no_claim=that the browser found is the right version
	it("has a browser to measure with when running in CI", () => {
		if (!process.env.CI) return;
		expect(hasChrome, "CI has no Chrome").toBe(true);
	});
});

describe.skipIf(!hasChrome)(
	"speaker/evaluator pairs in Chrome",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		let reports: Record<string, RosterReport> = {};
		beforeAll(async () => {
			reports = await runClientEntry<Record<string, RosterReport>>(
				"src/test/roster-pairing-entry.tsx",
				PRINT_PAGE_CSS,
				{ layouts: LAYOUTS, slots: MCF_SLOTS },
			);
		}, 120_000);

		for (const layout of LAYOUTS) {
			const cell = (r: RosterReport, label: string) => {
				const c = r.cells.find((x) => x.label === label);
				if (!c)
					throw new Error(
						`no roster cell labelled ${label}; have ${r.cells.map((x) => x.label).join("|")}`,
					);
				return c;
			};

			// protects=Speaker N and Evaluator N print on one row, speaker left, evaluator right
			// fails_when=the pair block starts in the right column (a pair straddles two rows)
			// no_claim=how tall the rows are, or that the page fits
			it(`${layout}: each Speaker N shares a row with Evaluator N, speaker left`, () => {
				const r = reports[layout] as RosterReport;
				const mid = (r.grid.left + r.grid.right) / 2;
				for (const n of ["1", "2"]) {
					const s = cell(r, `Speaker ${n}`);
					const e = cell(r, `Evaluator ${n}`);
					const msg = JSON.stringify({ s, e });
					expect(Math.abs(s.top - e.top), msg).toBeLessThanOrEqual(1);
					expect(s.left, msg).toBeLessThan(mid);
					expect(s.right, msg).toBeLessThanOrEqual(mid + 1);
					expect(e.left, msg).toBeGreaterThanOrEqual(mid - 1);
				}
			});

			// protects=the cell beside Table Topics Master is a real, empty, aria-hidden cell on that row, in the right column
			// fails_when=the gap is a hole (no element) or is not on Table Topics Master's row
			// no_claim=the pair block's own placement
			it(`${layout}: the gap cell is a drawn right-column cell beside Table Topics Master`, () => {
				const r = reports[layout] as RosterReport;
				const mid = (r.grid.left + r.grid.right) / 2;
				const gaps = r.cells.filter((c) => c.gap);
				expect(gaps, "exactly one gap").toHaveLength(1);
				const g = gaps[0] as RosterReport["cells"][number];
				const ttm = cell(r, "Table Topics Master");
				expect(g.ariaHidden).toBe(true);
				expect(g.text).toBe("");
				expect(Math.abs(g.top - ttm.top), JSON.stringify({ g, ttm })).toBe(0);
				expect(g.left).toBeGreaterThanOrEqual(mid - 1);
				// It takes up the row like its neighbour does, so the row's rule is
				// unbroken across both columns.
				expect(Math.abs(g.bottom - ttm.bottom)).toBeLessThanOrEqual(1);
				expect(g.borderBottom).toBe(ttm.borderBottom);
				// Grid draws its row rules (they build the box); editorial draws none,
				// the dotted leader joins label and name instead.
				expect(g.borderBottom).toBe(layout === "grid" ? "solid" : "none");
			});
		}

		// protects=the boxed variant's tinted right column continues through the gap
		// fails_when=the gap cell has no tint (a hole in the right column)
		// no_claim=editorial, which has no tint
		it("grid: the gap carries the right column's tint", () => {
			const r = reports.grid as RosterReport;
			const g = r.cells.find((c) => c.gap) as RosterReport["cells"][number];
			const evaluator = r.cells.find((c) => c.label === "Evaluator 1");
			expect(g.background).toBe(evaluator?.background);
			expect(g.background).not.toBe("rgba(0, 0, 0, 0)");
		});

		// protects=the editorial sheet still prints on ONE page with the gap row
		// fails_when=the added spacer or row break pushes the sheet to two pages
		// no_claim=that the grid layout is one page (it can scale or flow by design)
		it("editorial prints on one page", () => {
			const html = renderToStaticMarkup(
				<MeetingAgendaPrint
					layout="editorial"
					header={MCF_HEADER}
					roles={buildRosterEntries(MCF_SLOTS)}
					officers={MCF_OFFICERS}
					explainers={[]}
					rows={MCF_ROWS}
				/>,
			);
			expect(printedPageCount(printableDocument(PRINT_PAGE_CSS, html))).toBe(1);
		});
	},
);
