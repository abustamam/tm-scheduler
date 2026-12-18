/**
 * How large the footer QR actually PRINTS, and what it costs the sheet (#717).
 *
 * The code was the ballot's (#510) when this file was written; since #913 it
 * opens the meeting page "in the room" (`meetingHubUrlFor`) and prints on every
 * agenda, voting or not. The geometry is the same square at the same
 * `FOOTER_QR_PX`, so every bound below still holds it. The `-none` sheets are
 * now the pre-origin render (the print route's first paint, before its effect
 * learns `window.location.origin`), not a paper-ballot club.
 *
 * Two directions, and the first review of #717 caught this file holding only
 * one of them. The bug the issue was filed about is a code too SMALL to scan;
 * the regression fixing it can ship is a sheet too TALL to stay on one page. A
 * file of ceilings gets looser as the code shrinks, so every ceiling here
 * passes at the 8mm defect. Both directions are mutation-checked below.
 *
 * Neither is visible to any other gate in this repo:
 *
 *   · `meeting-agenda-print.test.tsx` asserts the DECLARED edge off the rendered
 *     `<svg>`. jsdom performs no layout, so it cannot say what the square then
 *     does to the page around it — or what the page then does to the square.
 *   · `print-page-count.test.tsx` renders these layouts WITH a `qrUrl` and
 *     counts sheets — but its own header explains why that count cannot move:
 *     `FitPage`'s scale-and-flow decision is a `useEffect`, static SSR markup
 *     never mounts React, so every `.agenda-page` there stays `height: PAGE_H;
 *     overflow: hidden` and content volume provably cannot add a page.
 *   · `print-density.test.tsx` measures exactly the right thing — the natural
 *     height `FitPage` reads. Until #913 every fixture in it rendered with NO
 *     QR, so the margin it reported was that of a sheet the app does not
 *     print; since the code became unconditional (the meeting page "in the
 *     room", printed whether or not the club votes on phones) its fixtures
 *     carry it too. It still asserts type size, not the code's own edge.
 *
 * MUTATED IN BOTH DIRECTIONS, because arguing it is not the same as showing it.
 * Run `print-page-count` and `print-density` together on a mutation of the
 * size and they stay green — blind downward AND upward. Re-run at 72 (Linux,
 * Playwright's headless shell), this file:
 *
 *   FOOTER_QR_PX = 32 (the shipped defect) ... grid prints 24.8px, under the
 *       32px floor. 1 case.
 *   FOOTER_QR_PX = 64 ........................ passes: a smaller code than
 *       today's that still clears every bound. Nothing here asks for 72 exactly.
 *   FOOTER_QR_PX = 80 ........................ timing's `DarkFooter` band grows
 *       41px, over its 40px ceiling. 1 case.
 *   FOOTER_QR_PX = 96 ........................ that, plus editorial's header
 *       growing 61px against its 48px ceiling. 2 cases.
 *
 * The flow-cliff case did NOT fire on any of these, up to 112: the agenda has
 * slimmed since #717, and grid loses ~8px of slack per 8px of code from 62.9px
 * at 72. It is the guard for a longer agenda or a denser layout, not for the
 * code's size alone; the band and header ceilings are what catch a larger code.
 *
 * WHY THE PRINTED EDGE IS NOT THE DECLARED ONE. Both one-page layouts sit
 * inside `FitPage`, which scales the whole sheet by `(PAGE_H - 2) / height`, so
 * a 72px code prints at about 54px on grid. That factor is also why a ceiling
 * cannot stand in for a floor: shrink the code and the sheet gets shorter, the
 * scale gets larger, and every ceiling in this file gets MORE slack.
 *
 * WHAT IS MEASURED, AND WHAT IS NOT. The two ONE-PAGE layouts, because they are
 * the ones inside `FitPage` with something to lose, plus the page 1 of each
 * two-sheet layout, because those are the sheets #717 put a code on. `spacious`
 * page 2 is left out: it is already past the flow cliff on this agenda (1501px)
 * before any of this, so a QR cannot push it over something it is already over,
 * and a case that cannot fail is worse than no case.
 *
 * Same harness and the same caveat as its two neighbours: no webfonts resolve
 * here, the platform substitute differs between macOS and CI's Ubuntu and moves
 * where lines wrap, so every bound below carries margin instead of pinning the
 * measurement.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	EDITORIAL_MIN_PRINTED_PT,
	pxToPt,
	RUN_NARRATIVE_TYPE,
} from "#/lib/agenda-print-type";
import { meetingHubUrlFor } from "#/lib/meeting-hub";
import {
	MCF_EXPLAINERS,
	MCF_HEADER,
	MCF_OFFICERS,
	MCF_ROLES,
	MCF_ROWS,
} from "#/test/mcf-agenda-fixture";
import {
	CHROME_TEST_TIMEOUT_MS,
	findChrome,
	measuredHeights,
	printableDocument,
} from "#/test/print-page-count";
import { type AgendaLayout, MeetingAgendaPrint } from "./meeting-agenda-print";
import {
	FOOTER_QR_PX,
	MIN_FIT_SCALE,
	PAGE_H,
	PRINT_PAGE_CSS,
} from "./print-theme";

/**
 * The floor on what the club's printer puts on paper, in CSS px at the 96dpi
 * `@page` assumes. 32px is 8.5mm.
 *
 * ABSOLUTE, and stated in the unit the complaint was made in, for the reason
 * `EDITORIAL_MIN_PRINTED_PT` gives about its own floor: a bound stated against
 * `FOOTER_QR_PX` moves with the number it is meant to constrain and can never
 * fail. This one fails at 32.
 *
 * The value is chosen to be memorable rather than derived: the code must now
 * PRINT at least as large as the old one was DECLARED. That old declared 32
 * printed at 23.6px on editorial once `FitPage` had scaled the sheet, which is
 * the ~0.2mm module #717 was filed about. At 72, grid (the tightest surface)
 * prints 54.2px and clears it by about 22px.
 *
 * Editorial's measured box is the header tile, the square plus 3px of white
 * quiet zone on each side, so its printed figure runs ~5px above the square's
 * own edge. Grid's box is the bare square, and grid is the binding surface.
 *
 * Lowering this is a decision to print a code a phone struggles with. Make it
 * with a fresh measurement, not to turn a red test green.
 */
const MIN_PRINTED_QR_PX = 32;

/**
 * How much room a one-page layout must keep between its natural height and the
 * height at which `FitPage` gives up and flows it onto a second sheet.
 *
 * 16px is one wrapped line, which is the unit of cross-platform variance this
 * harness actually has: `agenda-print-type.ts` records that no webfont resolves
 * here, that the platform substitute differs between macOS and CI's Ubuntu, and
 * that each extra wrapped line is ~16px of sheet. A layout standing closer than
 * one line to the cliff is one wrap away from costing the club a sheet on a
 * machine that is not this one.
 *
 * This is the bound that decides `FOOTER_QR_PX`, and it is deliberately NOT the
 * "costs the footer almost nothing" delta below — that one was authored in the
 * same change as the constant and calibrated against it, so treating it as the
 * size constraint would be circular. It picked 56 when #717 landed (72 then
 * left editorial 4.9px); the agenda has since slimmed, and at 72 the tightest
 * sheet, grid, stands 62.9px clear — see `FOOTER_QR_PX`'s table.
 */
const MIN_FLOW_SLACK_PX = 16;

/**
 * The natural height at which `FitPage` stops scaling a sheet and lets it flow
 * across pages instead — `MIN_FIT_SCALE`'s threshold, expressed as the height
 * it corresponds to so the assertions below can be stated in pixels.
 *
 * Derived from the two constants `FitPage` itself branches on rather than
 * hardcoded, because the answer to "does this agenda still print on one sheet"
 * has to be asked the same way the runtime asks it.
 */
const FLOW_HEIGHT = (PAGE_H - 2) / MIN_FIT_SCALE;

/**
 * The factor `FitPage` will apply to a sheet of this natural height — and
 * therefore to everything printed on it, the QR included.
 *
 * Three branches, all of them real. Over `PAGE_H` it scales to fit. Under
 * `PAGE_H` there is no transform at all, so a sheet that already fits prints at
 * its declared sizes. And past `MIN_FIT_SCALE` it stops scaling and FLOWS,
 * which also prints at declared size — the branch `printedDetailPt` in
 * `print-density.test.tsx` mirrors for the same reason.
 */
function printScale(sheetHeight: number): number {
	const raw = (PAGE_H - 2) / sheetHeight;
	if (raw >= 1) return 1;
	return raw < MIN_FIT_SCALE ? 1 : raw;
}

/** What the print route encodes for this fixture's meeting — built by the same
 *  function, so the value's length (and with it the QR version, which is what
 *  makes the printed edge matter) is the real one. */
const MCF_QR_URL = meetingHubUrlFor(
	{ clubKey: "mcf-toastmasters", meetingKey: "2026-08-13" },
	"https://gavelup.app",
);

function sheetHtml(layout: AgendaLayout, qrUrl?: string): string {
	return renderToStaticMarkup(
		<MeetingAgendaPrint
			layout={layout}
			header={MCF_HEADER}
			roles={MCF_ROLES}
			officers={MCF_OFFICERS}
			explainers={MCF_EXPLAINERS}
			rows={MCF_ROWS}
			qrUrl={qrUrl}
		/>,
	);
}

/**
 * Every sheet this file asks about, in ONE document and therefore one browser
 * launch. Each launch is a Chrome process on a runner slower and more contended
 * than a laptop, and #624 measured what a file that launches generously does to
 * its NEIGHBOURS: fifteen launches took a sibling test from 8.5s to 75s against
 * a 60s ceiling, green locally and red in CI.
 *
 * Wrapping each sheet in a plain div is safe for HEIGHT — `PRINT_PAGE_CSS`
 * selects `.agenda-page` and `.pgwrap` by class, never as a child of `body`. It
 * would NOT be safe for a page COUNT, because `.agenda-page:last-child` then
 * matches once per wrapper.
 */
const PARTS: readonly { id: string; layout: AgendaLayout; qr: boolean }[] = [
	{ id: "ed-qr", layout: "editorial", qr: true },
	{ id: "ed-none", layout: "editorial", qr: false },
	{ id: "gr-qr", layout: "grid", qr: true },
	{ id: "gr-none", layout: "grid", qr: false },
	{ id: "tm-qr", layout: "timing", qr: true },
	{ id: "tm-none", layout: "timing", qr: false },
	{ id: "sp-qr", layout: "spacious", qr: true },
	{ id: "sp-none", layout: "spacious", qr: false },
];

/**
 * Selectors by NAME, not by position.
 *
 * The first cut of this file destructured an eight-long array, which coupled
 * every assertion to the order of a list edited somewhere else in the file, and
 * defaulted each to `0` — so a selector that came back empty made
 * `grQr - grNone > edQr - edNone` pass on two zeroes. `measure` below throws
 * instead.
 *
 * `.agenda-page:nth-of-type(n)` on the two-sheet layouts because
 * `[data-fit-inner]` alone matches the first sheet of the whole DOCUMENT, which
 * across seven wrapped surfaces is never the one meant.
 */
const SELECTORS = {
	edSheetQr: "#ed-qr [data-fit-inner]",
	edSheetNone: "#ed-none [data-fit-inner]",
	edBandQr: "#ed-qr [data-print-footer]",
	edBandNone: "#ed-none [data-print-footer]",
	edQrBox: "#ed-qr .footer-qr",
	grSheetQr: "#gr-qr [data-fit-inner]",
	grSheetNone: "#gr-none [data-fit-inner]",
	grQrBox: "#gr-qr .footer-qr",
	edHeaderQrBox: "#ed-qr [data-header-qr]",
	tmBandQr: "#tm-qr .agenda-page:nth-of-type(1) [data-print-footer]",
	tmBandNone: "#tm-none .agenda-page:nth-of-type(1) [data-print-footer]",
	tmSheet1Qr: "#tm-qr .agenda-page:nth-of-type(1) [data-fit-inner]",
	tmQrBox1: "#tm-qr .agenda-page:nth-of-type(1) .footer-qr",
	spSheet1Qr: "#sp-qr .agenda-page:nth-of-type(1) [data-fit-inner]",
	spSheet1None: "#sp-none .agenda-page:nth-of-type(1) [data-fit-inner]",
	spQrBox1: "#sp-qr .agenda-page:nth-of-type(1) .footer-qr",
} as const;

type Measured = Record<keyof typeof SELECTORS, number>;

/**
 * Memoized, and called from inside the cases rather than from the describe
 * body — `describe.skipIf` still EVALUATES its callback to collect the tests it
 * is about to skip, so measuring there would launch a browser (or throw for
 * want of one) on exactly the machines the skip exists for.
 */
let cached: Measured | null = null;
function measure(): Measured {
	if (cached) return cached;
	const body = PARTS.map(
		(p) =>
			`<div id="${p.id}">${sheetHtml(
				p.layout,
				p.qr ? MCF_QR_URL : undefined,
			)}</div>`,
	).join("");
	const names = Object.keys(SELECTORS) as (keyof typeof SELECTORS)[];
	const heights = measuredHeights(
		printableDocument(PRINT_PAGE_CSS, body),
		names.map((n) => SELECTORS[n]),
	);
	const out = {} as Measured;
	names.forEach((name, i) => {
		const h = heights[i];
		// `measuredHeights` already throws on a selector that matches nothing. A
		// ZERO is the other way a measurement goes missing — an inline box reports
		// `scrollHeight` 0 — and zero is the value every bound in this file is
		// happiest with, so it has to be fatal here rather than assertable later.
		if (!h || h <= 0) {
			throw new Error(
				`Measured ${h} for ${name} (${SELECTORS[name]}). A zero height is ` +
					"not a measurement — every ceiling in this file would pass on it.",
			);
		}
		out[name] = h;
	});
	cached = out;
	return out;
}

const hasChrome = findChrome() !== null;

describe("footer QR print-fit harness availability", () => {
	it("has a browser to measure with when running in CI", () => {
		if (!process.env.CI) return;
		expect(
			hasChrome,
			"CI has no Chrome, so every measurement here would skip and the suite " +
				"would still report green — which reads exactly like a passing " +
				"geometry gate.",
		).toBe(true);
	});
});

describe.skipIf(!hasChrome)(
	"the printed footer QR and the sheets it sits on",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		// ------------------------------------------------------------------
		// THE FLOOR — the defect #717 was actually filed about.
		// ------------------------------------------------------------------

		it("prints a code big enough to scan on every layout that carries one", () => {
			const m = measure();
			// Four surfaces, four different scales, one absolute floor. Measured at
			// 72: editorial 65.4px for the header tile (scale 0.838; the square
			// itself ~60px), grid 54.2px, timing page 1 and spacious page 1 72px
			// (both under PAGE_H, so no transform at all). The two one-page layouts are the tight ones and the reason the
			// floor is stated on the PRINTED number rather than on `FOOTER_QR_PX`:
			// the constant is identical on all four and what reaches paper is not.
			const printed = {
				editorial: m.edQrBox * printScale(m.edSheetQr),
				grid: m.grQrBox * printScale(m.grSheetQr),
				"timing page 1": m.tmQrBox1 * printScale(m.tmSheet1Qr),
				"spacious page 1": m.spQrBox1 * printScale(m.spSheet1Qr),
			};
			// Collected rather than asserted one at a time, so a failure names EVERY
			// surface that is too small instead of stopping at the first. The
			// difference matters when this fails: "editorial is 23.6px" reads like
			// one layout's problem, and the shipped defect was all four.
			const tooSmall = Object.entries(printed)
				.filter(([, px]) => px < MIN_PRINTED_QR_PX)
				.map(([surface, px]) => `${surface} ${px.toFixed(1)}px`);
			expect(
				tooSmall,
				`printed edges below the ${MIN_PRINTED_QR_PX}px floor`,
			).toEqual([]);
		});

		it("renders the constant's square through a real layout engine", () => {
			const m = measure();
			// A wiring check, NOT the floor above — it tracks `FOOTER_QR_PX` and so
			// passes at any value the constant could hold. What it adds over the
			// jsdom assertion in `meeting-agenda-print.test.tsx` is that the browser
			// BOXES the square at that edge: a `<svg width>` that CSS then overrode
			// would pass there and fail here.
			for (const box of [m.edQrBox, m.grQrBox, m.tmQrBox1, m.spQrBox1]) {
				expect(box).toBeGreaterThanOrEqual(FOOTER_QR_PX);
			}
		});

		// ------------------------------------------------------------------
		// THE CEILING — the regression raising the code can ship.
		// ------------------------------------------------------------------

		it("keeps both one-page agendas on ONE sheet, a wrapped line clear of the cliff", () => {
			const m = measure();
			// At 72, measured 209.9px of slack on editorial and 62.9px on grid,
			// against `MIN_FLOW_SLACK_PX` — see `FOOTER_QR_PX`'s table.
			//
			// Grid is the layout with the least to give and the one a club gets by
			// default: it hand-rolls its officer band, so unlike `DarkFooter` there
			// is no disclaimer for the code to sit beside and ride for free — the
			// full square lands on the sheet.
			//
			// The floors are not decorative. A sheet SHORTER than the page needs no
			// scale at all, so it would clear the slack bound while proving nothing
			// about the squeeze band this agenda actually lives in.
			for (const [name, h] of [
				["editorial", m.edSheetQr],
				["grid", m.grSheetQr],
			] as const) {
				expect(h, `${name} is not in the squeeze band at all`).toBeGreaterThan(
					PAGE_H,
				);
				expect(
					FLOW_HEIGHT - h,
					`${name} stands ${(FLOW_HEIGHT - h).toFixed(1)}px from the flow cliff`,
				).toBeGreaterThan(MIN_FLOW_SLACK_PX);
			}
		});

		it("still prints the editorial body text large enough to read", () => {
			const m = measure();
			// `print-density.test.tsx` holds this exact floor, on this exact
			// agenda. Its fixtures carry the code too since #913, so the two now
			// measure the same sheet; this copy stays because it sits beside the
			// QR's own geometry, where a change to the code's size is made.
			// Measured 6.300pt when #717 landed.
			expect(
				pxToPt(RUN_NARRATIVE_TYPE.sm.detail * printScale(m.edSheetQr)),
			).toBeGreaterThanOrEqual(EDITORIAL_MIN_PRINTED_PT);
		});

		// ------------------------------------------------------------------
		// THE STRUCTURE that makes both of the above satisfiable at once.
		// ------------------------------------------------------------------

		it("hangs the code beside the footer stack, where it costs almost nothing", () => {
			const m = measure();
			// Measured on the BAND, not inferred from the sheet: a sheet-height
			// delta cannot tell a footer that grew from a run of show that did.
			// Timing's page 1, because editorial no longer carries its code in
			// `DarkFooter` (it moved to the header, below) and timing's page 1 is
			// the `DarkFooter` sheet with a QR and a real run of show.
			//
			// The QR is a flex sibling of the ENTIRE `DarkFooter` stack — the
			// left/right line and the two-line disclaimer both — so a square up to
			// ~39px is free and 72 costs 33px. Put it back inside the left/right
			// row, where #510 had it, and the band takes the square's full height.
			//
			// An absolute pixel ceiling rather than one stated against
			// `FOOTER_QR_PX`, which would move with the number it constrains.
			expect(m.tmBandQr - m.tmBandNone).toBeLessThanOrEqual(40);
		});

		it("puts editorial's code in the header band, not the footer", () => {
			const m = measure();
			// The code sits at the header's right, after Theme and Word of the
			// Day. The header box is measured directly so a code that fell back
			// into `DarkFooter` cannot pass on the footer's copy.
			expect(m.edHeaderQrBox).toBeGreaterThanOrEqual(FOOTER_QR_PX);
			// The footer band no longer grows with the code: same height with
			// and without a URL. 2px of tolerance for sub-pixel rounding.
			expect(Math.abs(m.edBandQr - m.edBandNone)).toBeLessThanOrEqual(2);
			// What it costs the sheet instead: the header row grows to hold the
			// square and its white quiet zone. Measured 37px, against the 33px
			// the code cost in the footer; 48 allows for font variance but fails
			// a header that grows by the square's full height plus its caption.
			expect(m.edSheetQr - m.edSheetNone).toBeLessThanOrEqual(48);
		});

		it("leaves the footer band alone before the QR's URL is known (AC 7)", () => {
			const m = measure();
			// #717 AC 7: with no QR URL the footers render exactly as they did.
			// Since #913 that is only the print route's first paint, before its
			// effect learns the origin — every agenda prints a code after it.
			// The jsdom suite pins the DOM half (`.footer-qr` is absent); this pins
			// the half that matters to a printed page — the band does not GROW.
			//
			// Measured 63px, and stated as an absolute ceiling rather than against
			// the with-QR band: 84 leaves room for the disclaimer wrapping to a
			// third line on a platform whose substitute font is wider, which is
			// variance rather than regression. A block-level addition below the
			// band — the shape `print-page-reset.guard.test.ts` exists for — would
			// blow straight through it.
			//
			// Deliberately NOT paired with `bandNone < bandQr`. That reads like a
			// control and is not one: it asserts the code OVERHANGS the stack it
			// sits beside, which is true at 56 and false at any size the stack
			// already covers — so it fails on a shrink, for a reason nobody cares
			// about, and the floor case above is the assertion that should catch a
			// shrink. Non-vacuity here comes from the QR box being measured
			// directly.
			expect(m.edBandNone).toBeLessThanOrEqual(84);
		});

		// ------------------------------------------------------------------
		// THE TWO-SHEET LAYOUTS — the page-1 sheets #717 put a code on.
		// ------------------------------------------------------------------

		it("prints the page-1 code of both two-sheet layouts at full size", () => {
			const m = measure();
			// #717's other half, and the issue's premise was wrong about its
			// scope: BOTH `timing` and `spacious` print two sides, and both had a
			// page 1 with no route to the ballot. A club printing either
			// double-sided handed out a front side nobody could vote from.
			//
			// Both sheets have room — measured 928px and 890px of 1056 — so
			// `FitPage` applies no transform and the code prints at its declared
			// edge. The floor case above already holds them to the printed number;
			// this holds the reason it is the full one.
			for (const [name, h] of [
				["timing page 1", m.tmSheet1Qr],
				["spacious page 1", m.spSheet1Qr],
			] as const) {
				expect(h, `${name} is an empty sheet, not a real one`).toBeGreaterThan(
					300,
				);
				expect(
					h,
					`${name} is being scaled, so its code is not full size`,
				).toBeLessThan(PAGE_H);
			}
		});

		it("puts spacious page 1's code BESIDE its officer band, not under it", () => {
			const m = measure();
			// The officer band on that sheet is an officer grid plus the meeting
			// schedule, and it is taller than the code, so a `FOOTER_QR_PX` square
			// placed beside it mostly fits inside height the band already had.
			//
			// The bound is 32, and the first cut of it was 4 — calibrated against
			// the zero this measures on macOS, which is the same mistake as
			// calibrating a size against one platform's sheet height. CI's Ubuntu
			// renders that officer grid ~14px shorter, so the square overhangs it
			// and the sheet grows by 14px. Not a regression: the sheet is 890-904px
			// of 1056 either way, which the case above already holds.
			//
			// What this is actually for is the PLACEMENT. Under the band the code
			// costs the square plus its gap — 63px at today's constant, and more at
			// any larger one — so 32 separates "beside" from "under" with room for
			// the platform spread measured on both (0px macOS, 14px Ubuntu) and is
			// not derived from `FOOTER_QR_PX`.
			expect(m.spSheet1Qr - m.spSheet1None).toBeLessThanOrEqual(32);
		});
	},
);
