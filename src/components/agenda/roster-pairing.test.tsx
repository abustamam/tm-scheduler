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
import { beforeAll, describe, expect, it } from "vitest";
import type { RosterSlot } from "#/lib/agenda";
import { runClientEntry } from "#/test/client-bundle-chrome";
import { CHROME_TEST_TIMEOUT_MS, findChrome } from "#/test/print-page-count";
import type { RosterReport } from "#/test/roster-pairing-entry";
import type { SpacerReport } from "#/test/roster-spacer-entry";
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

// Speaker 1 was deleted: speakers are numbers 1 and 2, evaluators 0, 1 and 2,
// so Evaluator 0 has no speaker and Speaker N must still sit beside Evaluator N
// (#1684). `slot()` takes a 1-based number, so these pass number + 1.
const GAP_SLOTS: RosterSlot[] = [
	slot("Toastmaster of the Day", 1, "leadership", "Muhammad Ali"),
	slot("Speaker", 2, "speaker", "Jagpal Singh", true),
	slot("Speaker", 3, "speaker", "Sudheer Isanaka", true),
	slot("Evaluator", 1, "evaluator", "Rasheed Bustamam"),
	slot("Evaluator", 2, "evaluator", "Riyaz Mohammed"),
	slot("Evaluator", 3, "evaluator", "Mahbuba Khan"),
	slot("Timer", 1, "functionary", "Diego Nuci"),
];

// Three speakers and two evaluators, then Timer: Speaker 3 has no evaluator and
// Timer must not land in the cell beside it.
const TRAIL_SLOTS: RosterSlot[] = [
	slot("Speaker", 1, "speaker", "Jagpal Singh", true),
	slot("Speaker", 2, "speaker", "Faisal Ali", true),
	slot("Speaker", 3, "speaker", "Sudheer Isanaka", true),
	slot("Evaluator", 1, "evaluator", "Rasheed Bustamam"),
	slot("Evaluator", 2, "evaluator", "Riyaz Mohammed"),
	slot("Timer", 1, "functionary", "Diego Nuci"),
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

		// protects=a deleted speaker is a blank cell in the left column and the pairs after it still share rows
		// fails_when=pairing goes back to list position (Speaker 2 beside Evaluator 1) or the spacer is not drawn
		// no_claim=the cell's tint or rule, covered by the gap tests
		describe.each(LAYOUTS)("%s: a deleted Speaker 1", (layout) => {
			let r: SpacerReport;
			beforeAll(async () => {
				const all = await runClientEntry<Record<string, SpacerReport>>(
					"src/test/roster-spacer-entry.tsx",
					PRINT_PAGE_CSS,
					{ layouts: [layout], slots: GAP_SLOTS },
				);
				r = all[layout] as SpacerReport;
			}, 120_000);

			const named = (name: string) => {
				const c = r.cells.find((x) => x.text.includes(name));
				if (!c) throw new Error(`no cell holding ${name}`);
				return c;
			};

			it("draws a blank aria-hidden spacer left of Evaluator 1, and pairs the rest by number", () => {
				const mid = (r.grid.left + r.grid.right) / 2;
				const spacers = r.cells.filter((c) => c.spacer);
				expect(spacers).toHaveLength(1);
				const sp = spacers[0] as SpacerReport["cells"][number];
				expect(sp.ariaHidden).toBe(true);
				expect(sp.text).toBe("");
				expect(sp.leader).toBeNull();
				expect(sp.right).toBeLessThanOrEqual(mid + 1);
				const e1 = named("Rasheed Bustamam");
				expect(Math.abs(sp.top - e1.top)).toBeLessThanOrEqual(1);
				for (const [s, e] of [
					["Jagpal Singh", "Riyaz Mohammed"],
					["Sudheer Isanaka", "Mahbuba Khan"],
				]) {
					const a = named(s as string);
					const b = named(e as string);
					expect(Math.abs(a.top - b.top), `${s}/${e}`).toBeLessThanOrEqual(1);
					expect(a.left).toBeLessThan(mid);
					expect(b.left).toBeGreaterThanOrEqual(mid - 1);
				}
			});

			// protects=every entry's leader is a visible dotted rule, not an empty element
			// fails_when=a leader collapses to zero width or loses its border
			// no_claim=how many dots print
			it("every entry's leader is a dotted rule with real width", () => {
				const withLeader = r.cells.filter((c) => c.leader);
				expect(withLeader.length).toBeGreaterThanOrEqual(7);
				for (const c of withLeader) {
					expect(c.leader?.borderStyle).toBe("dotted");
					expect(c.leader?.borderWidth).toBeGreaterThan(0);
					expect(c.leader?.width).toBeGreaterThan(0);
				}
			});

			// protects=the mounted page, with FitPage's real measurement, still fits one sheet with the spacer
			// fails_when=the spacer row pushes the sheet past what FitPage can fit (a second sheet)
			// no_claim=the print-to-PDF page count (the static-markup test below)
			it("the mounted page is one sheet and FitPage's fit holds", () => {
				expect(r.sheets).toHaveLength(1);
				const sheet = r.sheets[0] as SpacerReport["sheets"][number];
				expect(sheet.scale).toBeGreaterThan(0);
				expect(sheet.natural * sheet.scale).toBeLessThanOrEqual(
					sheet.height + 1,
				);
			});
		});

		// protects=the editorial sheet, mounted with FitPage's real measurement, is ONE sheet and fits with the gap row
		// fails_when=the added spacer or row break pushes the sheet to two sheets, or FitPage's scaled height overflows
		// no_claim=that the grid layout is one page (it can scale or flow by design)
		it("editorial prints on one page (mounted, FitPage's fit)", async () => {
			const all = await runClientEntry<Record<string, SpacerReport>>(
				"src/test/roster-spacer-entry.tsx",
				PRINT_PAGE_CSS,
				{ layouts: ["editorial"], slots: MCF_SLOTS },
			);
			const r = all.editorial as SpacerReport;
			expect(r.sheets).toHaveLength(1);
			const sheet = r.sheets[0] as SpacerReport["sheets"][number];
			expect(sheet.scale).toBeGreaterThan(0);
			expect(sheet.natural * sheet.scale).toBeLessThanOrEqual(sheet.height + 1);
		});

		// protects=a role after a trailing speaker-only pair starts a new row in the LEFT column, never beside the unpartnered speaker
		// fails_when=no right spacer is emitted after the last speaker, so Timer sits in the right cell beside Speaker 3
		// no_claim=the page count
		describe.each(
			LAYOUTS,
		)("%s: 3 speakers, 2 evaluators, then Timer", (layout) => {
			it("Timer opens a new row in the left column", async () => {
				const all = await runClientEntry<Record<string, SpacerReport>>(
					"src/test/roster-spacer-entry.tsx",
					PRINT_PAGE_CSS,
					{ layouts: [layout], slots: TRAIL_SLOTS },
				);
				const r = all[layout] as SpacerReport;
				const mid = (r.grid.left + r.grid.right) / 2;
				const named = (name: string) => {
					const c = r.cells.find((x) => x.text.includes(name));
					if (!c) throw new Error(`no cell holding ${name}`);
					return c;
				};
				const s3 = named("Sudheer Isanaka");
				const timer = named("Diego Nuci");
				const msg = JSON.stringify({ s3, timer });
				expect(s3.left, msg).toBeLessThan(mid);
				expect(timer.left, msg).toBeLessThan(mid);
				expect(timer.top, msg).toBeGreaterThan(s3.top + 1);
			});
		});
	},
);
