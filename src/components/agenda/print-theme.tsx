// src/components/agenda/print-theme.tsx
//
// Shared print/agenda primitives: the GavelUp brand tokens, the one-page
// `FitPage` scale-to-fit sheet, the `Kick` section label, and the `DarkFooter`
// (with the non-affiliation disclaimer). Extracted per #345 so the meeting
// agenda print layouts (`meeting-agenda-print.tsx`) and the club role sheet
// (`club-role-sheet.tsx`) share one copy instead of each carrying their own.
import { QRCodeSVG } from "qrcode.react";
import { useEffect, useRef, useState } from "react";
import { TOASTMASTERS_DISCLAIMER } from "#/lib/brand";

// Brand palette transcribed from templates/meeting-agenda/MeetingAgenda.dc.html.
export const INK = "#173a40";
export const LAGOON = "#328f97";
/** The deepest lagoon step: white text on it is 5.8:1 (`--lagoon-ink`). */
export const LAGOON_INK = "#246f76";
export const TEAL = "#4fb8b2";
export const MUTED = "#416166";
export const GREEN = "#2f9e5b";
export const FOREST = "#2f6a4a";
export const YELLOW = "#d99a2e";
export const RED = "#c8482f";
export const OPEN = "#a8761a";
export const MINT = "#f3faf5";
/** The app's light `--sand` (the shadcn `--accent` fill in light theme). */
export const SAND = "#e7f0e8";
/** The app's light `--line` (hairline borders and inputs in light theme). */
export const LINE = "rgba(23, 58, 64, 0.14)";
export const SEAFOAM = "#8fd6d0";
export const SERIF = "'Fraunces', Georgia, serif";
export const SANS = "'Manrope', ui-sans-serif, system-ui, sans-serif";
export const HAIR = "1px solid rgba(23,58,64,.08)";

// US Letter at 96 CSS px/in. The outer sheet is fixed at exactly this so one
// .agenda-page always maps to one printed page.
export const PAGE_W = 816;
export const PAGE_H = 1056;

/**
 * Which way round a print SURFACE turns its sheet.
 *
 * Orientation used to be a property of the shared stylesheet — one hardcoded
 * `size: letter portrait` that every print route inherited whether it suited
 * the content or not. It suits five of the six: an agenda, a role sheet and a
 * packet are columns of rows, and the long axis is the one they need. The Word
 * of the Day poster is the exception (#718) and it is the exception by
 * construction: it is ONE SHORT WORD set as large as it will go, so the binding
 * constraint is the measure's WIDTH, and portrait hands it the narrow axis.
 * Landscape is 1056px of sheet against 816px — 29% more measure, which
 * `posterWordSize` spends directly on type size.
 *
 * A parameter and not a second stylesheet. `CODING_STANDARDS.md`'s "print
 * routes share one stylesheet" is the rule, and a fork is exactly the drift it
 * exists to prevent — three divergent copies is where `PRINT_PAGE_CSS` came
 * from in the first place.
 */
export type PageOrientation = "portrait" | "landscape";

/**
 * The sheet's box in CSS px for an orientation.
 *
 * Landscape is the SAME letter page turned, so it swaps `PAGE_W`/`PAGE_H`
 * rather than introducing a second pair of constants that could drift from
 * them — 1056 x 816 is one edit away from wrong if it is typed out anywhere.
 */
export function pageBox(orientation: PageOrientation = "portrait"): {
	width: number;
	height: number;
} {
	return orientation === "landscape"
		? { width: PAGE_H, height: PAGE_W }
		: { width: PAGE_W, height: PAGE_H };
}

/**
 * The sheet's box as CSS custom properties, which `FitPage` sets inline on every
 * `.agenda-page` and `SCREEN_FIT_CSS` reads. A variable rather than a second
 * rule per orientation, so the stylesheet stays orientation-independent outside
 * its `@page` rule (`print-page-reset.guard.test.ts` holds that).
 *
 * `--sheet-h` is the height the sheet actually RENDERS at, not the page box: a
 * sheet `FitPage` has let flow is taller than `PAGE_H`, and the screen fit's
 * negative bottom margin has to give back the scaled share of all of it, or a
 * phone scrolls through a blank band below a long contest agenda.
 */
export const SHEET_W_VAR = "--sheet-w";
export const SHEET_H_VAR = "--sheet-h";

/**
 * The gap `SCREEN_FIT_CSS` leaves each side of a sheet it has shrunk. 16px and
 * not less, because it doubles as the allowance for a classic scrollbar: `100vw`
 * INCLUDES the scrollbar, so on a narrow desktop window a smaller gutter puts the
 * sheet's right edge under it (measured: an 8px gutter left 7px of a 375px-wide
 * sheet behind a 15px scrollbar). Phones draw overlay scrollbars and lose nothing.
 */
export const SCREEN_FIT_GUTTER_PX = 16;

/**
 * SCREEN ONLY: shrink a sheet wider than the window so all of it is visible
 * (#964).
 *
 * A sheet is a fixed 816px box (`PAGE_OUTER`), laid out at page width because
 * that is what prints. On a 375px phone it was wider than the screen, and
 * nothing was scrollable to reach the rest: the two-page layouts centre their
 * sheets in a flex column, so both edges spilled past the viewport and the left
 * one landed at a NEGATIVE x no scroll can reach (measured: -228px at 375 wide),
 * while `styles.css` gives `body` `overflow-x: hidden`, which takes the right
 * edge of the one-page layouts too.
 *
 * So on screen a sheet is scaled, whole and in proportion, by
 *
 *     1                                   when 100vw >= the sheet's width
 *     (100vw - 2 * gutter) / sheet width  when it is narrower
 *
 * A window the sheet already fitted renders exactly as it did before this
 * rule — `scale(1)`, zero margins — including the 816-847px band (portrait
 * iPads are 820 and 834) where a plain `min(1, (100vw - gutter) / width)` would
 * have shrunk it by a few percent for no reason. The step between the two
 * branches is `--screen-fits`, 1 or 0: `(100vw - width + 1px) * 1000 / width`
 * clamped to [0, 1], which is 0 a pixel short of the width and past 1 at it.
 *
 * Why each piece is the way it is:
 *
 *  · `transform`, NOT `zoom`. `zoom` was tried first and it REFLOWS the text:
 *    at a phone's scale the editorial sheet's natural height measured 1282px
 *    against 1256px unzoomed (grid 1432 vs 1387). `FitPage` measures that height
 *    ON SCREEN and prints at the scale it derives, so `zoom` would have made a
 *    phone print a different, smaller page from a laptop. A transform changes no
 *    layout metric, so `FitPage`'s measurement — and the print density gates,
 *    whose harness measures at a 780px window — see exactly what they saw.
 *  · A transform leaves the layout box full size, so the negative right and
 *    bottom margins give back what the scale took: without them the page keeps
 *    an 816px-wide invisible box to the right and a band of empty space below
 *    every sheet. The margin box comes out exactly the window's width, which is
 *    also what lets the two-page layouts' flex centring land it at x = 0.
 *  · `tan(atan2(a, b))` is how CSS divides one length by another to get a plain
 *    number, and `scale()` needs a number.
 *  · `inline-block`, because a BLOCK sheet's negative bottom margin collapses
 *    through every ancestor without padding or a border — the editorial and grid
 *    sheets sit in exactly such a chain — and a collapsed margin leaves the
 *    ancestors full height: measured, a 375px document stayed 1056px tall below
 *    a 444px sheet. An inline-level box's margins never collapse. `top` keeps
 *    the line box from adding a descender gap under it. (The two-page layouts
 *    and the poster are flex items, which are blockified and never collapsed.)
 *  · The gutter appears only when the sheet is shrunk (the `100000px` multiplier
 *    turns any fit below 1 into the full gutter and exactly 1 into none), so a
 *    desktop's left-aligned sheet does not move.
 *
 * On an engine without the trig functions these declarations do NOT fail at
 * parse time — anything containing `var()` is accepted there — but at
 * computed-value time, where each becomes `unset`: `transform: none` and all
 * three margins 0. That renders the sheet exactly as before this rule, but it
 * also means a margin anyone later gives `.agenda-page` from a stylesheet is
 * WIPED on those engines, since this rule is what sets them. Put a sheet's
 * spacing on its wrapper, not on the sheet.
 *
 * `@media screen`, so print never sees it: the page size, `FitPage`'s scale and
 * the page count are what they were (rasterised print output diffed identical).
 */
export const SCREEN_FIT_CSS = `
	@media screen {
		.agenda-page {
			--screen-fits: clamp(0, tan(atan2((100vw - var(${SHEET_W_VAR}, ${PAGE_W}px) + 1px) * 1000, var(${SHEET_W_VAR}, ${PAGE_W}px))), 1);
			--screen-fit: min(1, tan(atan2(100vw - ${2 * SCREEN_FIT_GUTTER_PX}px, var(${SHEET_W_VAR}, ${PAGE_W}px))) + var(--screen-fits));
			--screen-gutter: min(${SCREEN_FIT_GUTTER_PX}px, calc((1 - var(--screen-fit)) * 100000px));
			display: inline-block;
			vertical-align: top;
			transform: scale(var(--screen-fit));
			transform-origin: top left;
			margin-left: var(--screen-gutter);
			margin-right: calc(var(${SHEET_W_VAR}, ${PAGE_W}px) * (var(--screen-fit) - 1) + var(--screen-gutter));
			margin-bottom: calc(var(${SHEET_H_VAR}, ${PAGE_H}px) * (var(--screen-fit) - 1));
		}
	}
`;

/**
 * The stylesheet every print route serves. One copy, because three diverged.
 *
 * `orientation` is the ONLY thing a caller may vary, it defaults to portrait,
 * and it changes the `@page` rule and nothing else — so the agenda, the roles
 * sheet and the packet routes print exactly the page they printed before #718
 * and only the poster and meeting-sign routes pass anything. (#964 added `SCREEN_FIT_CSS`,
 * which is `@media screen` and orientation-independent, so neither half of
 * that changed; the rasterised print output was diffed identical.) See
 * `PageOrientation` above for why the poster is the one surface that differs
 * and why this is a parameter rather than a second stylesheet.
 *
 * The rules are not cosmetic and the reset is the load-bearing one: `@page` sets
 * `margin: 0` and each sheet is exactly `PAGE_H` tall, so leaving the screen-only
 * 28px `.pgwrap` padding in place pushes 28 + 1056 + 28 = 1112px into a 1056px
 * page box and emits a blank second sheet. That shipped once (v1.3.0.0) and got
 * past six test files, typecheck, lint and two reviews, because nothing in this
 * repo rendered a page and counted it. `print-page-count.test.tsx` does now, and
 * deleting the reset below fails it.
 *
 * This is the UNION of what the three routes carried, and each addition is inert
 * where it is not needed:
 *
 *   · `gap: 0 !important` exists for the agenda alone. `TwoPage` sets an inline
 *     `gap: 26` to space its two sheets on screen; unreset, that gap becomes a
 *     26px band between printed pages. The other surfaces have no `.pgwrap` gap
 *     for it to touch.
 *   · `break-after: page` paired with `.agenda-page:last-child { break-after:
 *     auto }` is the multi-sheet pagination the poster used to omit. The pair is
 *     harmless on a one-sheet page precisely because the only sheet is also the
 *     last child. Keep them together — half of this pair is how you get a
 *     trailing blank page.
 *   · `.footer-qr { break-inside: avoid }` (#510) keeps the scan-to-vote QR and
 *     its caption from splitting apart. `.agenda-page` is already a fixed
 *     `overflow: hidden` box, so nothing here can add a page — this only
 *     protects against a paged-media backend fragmenting the QR internally,
 *     the same defensive reasoning as the `break-after` pair above.
 *
 * What is deliberately NOT here: centring the sheet. Both single-sheet surfaces
 * centre — the roles route through a `.pgwrap` rule, the poster route through an
 * inline style on the same wrapper — but the agenda cannot, because `TwoPage`
 * stacks two sheets inside one `.pgwrap` and flex defaults to a row, which would
 * print them side by side. Two surfaces expressing one intent through two
 * mechanisms is exactly the drift this constant exists to end, so it is worth
 * knowing they are both still out here.
 *
 * The roles rule also used to apply when PRINTING (it sat outside any media
 * query); it is now scoped to `@media screen`. That is safe only because the
 * sheet is 816px and the letter page box is 816px, so block layout and centred
 * flex land on the same pixel — verified by rasterising both and diffing. It
 * stops being safe the moment those two numbers diverge. (It is also why the
 * poster route does NOT use that rule: it centres its landscape sheet through
 * an inline style on its own wrapper, where a 1056px sheet inside an 816px
 * screen viewport is a different problem from the printed page box.)
 */
export function printPageCss(
	orientation: PageOrientation = "portrait",
): string {
	return `
	@media screen { body { background: #d8e6dd; } }
	${SCREEN_FIT_CSS}
	.pgwrap { padding: 28px 0; }
	@media print {
		.no-print { display: none !important; }
		body { background: #fff; }
		.pgwrap { padding: 0 !important; gap: 0 !important; }
		/* Every sheet is an .agenda-page — covers the single-page editorial and
		   grid layouts too, which aren't wrapped in .pgwrap at all. */
		.agenda-page { box-shadow: none !important; break-after: page; break-inside: avoid; }
		.agenda-page:last-child { break-after: auto; }
		.footer-qr { break-inside: avoid; }
		@page { size: letter ${orientation}; margin: 0; }
	}
`;
}

/**
 * The portrait stylesheet, which is what five of the six print surfaces serve.
 *
 * Kept as a constant rather than made every caller write `printPageCss()`: it
 * is the default and the overwhelmingly common case, three routes already
 * import this name, and `print-page-reset.guard.test.ts` discovers print routes
 * by looking for it. A route that wants the other orientation calls the
 * function; everything else keeps importing this.
 */
export const PRINT_PAGE_CSS = printPageCss();

/**
 * The screen-only toolbar each print route shows above its sheet.
 *
 * It sits IN THE DOCUMENT FLOW, top-right, and scrolls away with the page
 * (#998). It used to be `position: fixed` over the sheet, and on a 375px phone
 * the agenda's six controls wrap into a card ~112px tall that covered the club
 * name, the date, the time and most of the roles block. Since #964's screen fit
 * made the editorial and grid sheets exactly one screen tall there, no scroll
 * position revealed them, and on the two-page layouts the header sat at the
 * document top, permanently under the card. Taking part in the flow reserves
 * the card's own height above the sheet, so no part of a sheet is ever under it
 * at any scroll position and at any width. `print-toolbar-geometry.test.tsx`
 * measures that in Chrome against a fixed-position control.
 *
 * `flexWrap` and `justifyContent` let the agenda's four layout tabs plus Share
 * and Print wrap on a phone instead of running off the right edge, and keep the
 * card right-aligned. On the two-control toolbars both are no-ops.
 *
 * `leading` is a left-hand item in the same row: the roles sheet's back link.
 * Passing it here, rather than floating it separately, is what keeps it off the
 * sheet too.
 */
// Module-private: `PrintToolbar` is the surface, so a route cannot go back to
// hand-assembling a toolbar from the raw style object.
const PRINT_TOOLBAR_ROW_STYLE: React.CSSProperties = {
	// A stacking context above the sheet, so the offline banner mounted inside
	// the toolbar (`OfflineBadge`, which pins itself) still paints on top.
	position: "relative",
	zIndex: 10,
	display: "flex",
	flexWrap: "wrap",
	alignItems: "flex-start",
	gap: 8,
	padding: "12px 12px 0",
};

/**
 * The toolbar card pins its OWN light palette (#998). The card is always
 * white, whatever the app theme, but the shadcn controls inside it (the
 * Share button) take their ink and fills from the theme tokens. Under
 * `html.dark` the Share button's text inherited `#d7ece8` and read 1.23:1 on
 * this white. The tokens are custom properties, so re-declaring the light
 * values here re-themes every descendant without touching `ShareLinkButton`,
 * which is correct on the themed surfaces it also renders on. Literals, not
 * `var(--sea-ink)`: under `.dark` those names already hold the dark values.
 */
type ThemedStyle = React.CSSProperties & Record<`--${string}`, string>;

const PRINT_TOOLBAR_STYLE: ThemedStyle = {
	display: "flex",
	flexWrap: "wrap",
	justifyContent: "flex-end",
	gap: 8,
	alignItems: "center",
	marginLeft: "auto",
	minWidth: 0,
	background: "#fff",
	borderRadius: 10,
	padding: 6,
	boxShadow: "0 6px 20px rgba(23,58,64,.18)",
	colorScheme: "light",
	color: INK,
	"--background": MINT,
	"--foreground": INK,
	"--accent": SAND,
	"--accent-foreground": INK,
	"--border": LINE,
	"--input": LINE,
	"--ring": LAGOON,
};

/** The screen-only toolbar. `no-print` is what `PRINT_PAGE_CSS` hides. */
export function PrintToolbar({
	children,
	leading,
}: {
	children: React.ReactNode;
	leading?: React.ReactNode;
}) {
	return (
		<div
			className="no-print"
			data-print-toolbar=""
			style={PRINT_TOOLBAR_ROW_STYLE}
		>
			{leading}
			<div style={PRINT_TOOLBAR_STYLE}>{children}</div>
		</div>
	);
}

/**
 * Brand button style. The fill is the deep lagoon step (`--lagoon-ink` in
 * `styles.css`), not `LAGOON`: white 13px text on `LAGOON` measures 3.8:1,
 * under AA, and #998 holds every text control in the toolbar to 4.5:1.
 */
const PRINT_BUTTON_STYLE: React.CSSProperties = {
	padding: "6px 14px",
	background: LAGOON_INK,
	color: "#fff",
	border: 0,
	borderRadius: 7,
	fontSize: 13,
	fontWeight: 700,
	cursor: "pointer",
};

/** The Print button. Identical at all three call sites before this existed. */
export function PrintButton() {
	return (
		<button
			type="button"
			onClick={() => window.print()}
			style={PRINT_BUTTON_STYLE}
		>
			Print
		</button>
	);
}

/** The letter-sized sheet: fixed size, clipped, prints its background fills. */
export const PAGE_OUTER: React.CSSProperties = {
	width: PAGE_W,
	height: PAGE_H,
	background: "#fff",
	boxShadow: "0 14px 44px rgba(23,58,64,.22)",
	overflow: "hidden",
	position: "relative",
	color: INK,
	fontFamily: SANS,
	// Browsers drop background colors/images when printing by default; this keeps
	// the signal dots, dark footer, header gradient, mint cards, and zebra rows.
	printColorAdjust: "exact",
	WebkitPrintColorAdjust: "exact",
};

/**
 * One letter page that never overflows onto a second sheet.
 *
 * Renders its children at the sheet's natural width, measures the real content
 * height once (after webfonts settle), and if it's taller than the sheet,
 * reflows the content at a wider virtual width and scales it back down. Because
 * the pre-scale width is width/scale, the scaled result is exactly the sheet's
 * width (full-bleed preserved) and no taller than the sheet (nothing clipped) —
 * true WYSIWYG: the on-screen card matches the printed page.
 *
 * EVERY number above comes from `pageBox(orientation)`, never from `PAGE_W` /
 * `PAGE_H` directly (#718). Those two constants ARE the portrait box, so
 * closing over them looked correct for as long as every surface was portrait —
 * and a landscape sheet measured against a 1056px ceiling it can never reach
 * would silently never scale, then clip its tail against an 816px
 * `overflow: hidden` box with the page count still reporting 1. The scale-to-
 * fit maths is wrong by 29% in that direction, which is precisely the amount no
 * gate in this repo can see.
 */
/**
 * The smallest scale `FitPage` will apply before it gives up and lets the sheet
 * FLOW across pages instead (#agenda-templates).
 *
 * Scale-to-fit is right for a normal agenda, which overruns by a little. It is
 * actively wrong for a long one: a speech contest runs ~40 rows at four
 * contestants and ~58 at seven, and squeezing that onto one sheet printed the
 * body text at **3.5pt and 2.6pt** — measured, not estimated. Nothing else in
 * the repo can see it, which is the whole reason `print-density.test.tsx`
 * exists: the page count reports 1 whether the sheet is comfortable or
 * unreadable.
 *
 * 0.72 is just under the tightest scale a real standard agenda has needed
 * (~0.75 for the longest MCF fixture), so every existing sheet keeps scaling
 * exactly as it did, and only a genuinely long agenda takes the new path.
 */
export const MIN_FIT_SCALE = 0.72;

/** Inline style plus the custom properties `FitPage` hands `SCREEN_FIT_CSS`. */
type SheetStyle = React.CSSProperties & Record<`--${string}`, string>;

export function FitPage({
	children,
	orientation = "portrait",
	onWouldFlow,
}: {
	children: React.ReactNode;
	/** The sheet this page is measured and clipped against. Portrait unless the
	 *  route also serves `printPageCss("landscape")` — the two have to agree, or
	 *  the sheet is a different shape from the page box it prints into. */
	orientation?: PageOrientation;
	/** Called once, right after this sheet decides to FLOW (the scale it needs is
	 *  under `MIN_FIT_SCALE`), so a caller that promised a page count can react
	 *  (#1225). Absent: the sheet flows and nobody is told, as before. */
	onWouldFlow?: () => void;
}) {
	const innerRef = useRef<HTMLDivElement>(null);
	// The latest callback, read when the measurement lands rather than listed as
	// an effect dependency: a caller passing an inline arrow would otherwise
	// re-run the measuring effect on every render.
	const onWouldFlowRef = useRef(onWouldFlow);
	onWouldFlowRef.current = onWouldFlow;
	const [fit, setFit] = useState<number | null>(null);
	/** Set when the content is too long to scale legibly — see MIN_FIT_SCALE.
	 *  The sheet then drops its fixed height and paginates instead. */
	const [flowHeight, setFlowHeight] = useState<number | null>(null);
	const flow = flowHeight !== null;
	const { width: sheetW, height: sheetH } = pageBox(orientation);

	useEffect(() => {
		const el = innerRef.current;
		if (!el || fit !== null || flow) return; // measure once, at natural width
		let cancelled = false;
		const measure = () => {
			if (cancelled) return;
			const h = el.scrollHeight;
			// -2px guard against the "content == page height" phantom blank page.
			if (h <= sheetH) return;
			const scale = (sheetH - 2) / h;
			// Too long to shrink and stay readable: print it across several sheets
			// rather than one unreadable one.
			// The measured height is kept: it is what the flowing sheet renders at,
			// and the screen fit needs it (see SHEET_H_VAR).
			if (scale < MIN_FIT_SCALE) {
				setFlowHeight(h);
				// After the state, so a caller that swaps this layout out (#1225)
				// does so with the decision already made.
				onWouldFlowRef.current?.();
			} else setFit(scale);
		};
		const fonts = (
			document as Document & { fonts?: { ready: Promise<unknown> } }
		).fonts;
		if (fonts?.ready) fonts.ready.then(measure);
		else measure();
		return () => {
			cancelled = true;
		};
	}, [fit, flow, sheetH]);

	// PAGE_OUTER is the PORTRAIT sheet — every other property on it (the fills,
	// the clip, the print-colour-adjust) is orientation-independent, so the box
	// is overridden here rather than duplicated into a second style object.
	//
	// The two custom properties are what `SCREEN_FIT_CSS` shrinks a sheet
	// against on a narrow screen (#964). Set from the same `pageBox` as the box
	// itself, so a landscape sheet is fitted as 1056px wide, not as 816 — and the
	// height is the one the sheet RENDERS at, which for a flowing sheet is its
	// measured content height rather than the page box.
	const outer: SheetStyle = {
		...PAGE_OUTER,
		width: sheetW,
		height: sheetH,
		[SHEET_W_VAR]: `${sheetW}px`,
		[SHEET_H_VAR]: `${flowHeight ?? sheetH}px`,
	};

	return (
		<div
			className="agenda-page"
			style={
				flow
					? // Flowing: drop the fixed height and the clip so the browser
						// paginates. `overflow: hidden` on a full-height box would CLIP the
						// tail of a long agenda rather than carrying it to sheet two.
						{ ...outer, height: undefined, overflow: undefined }
					: outer
			}
		>
			<div
				ref={innerRef}
				// Test hook only — nothing renders off it. It names the element whose
				// `scrollHeight` the effect above measures, so a test can measure the
				// same number in a real browser (`measuredHeight`, src/test/print-page-count.ts).
				// That number IS the printed type size on this surface: everything here
				// is scaled by the sheet height / height, so a layout that grows 20%
				// taller prints 20% smaller, silently and with the page count
				// unchanged. Nothing else in the repo can see that — jsdom does no
				// layout, and the page-count gate reports 1 either way.
				data-fit-inner=""
				style={{
					width: fit ? sheetW / fit : sheetW,
					// No sheet-height floor when flowing — the sheet is as tall as it
					// needs to be and the browser breaks it into pages.
					minHeight: fit || flow ? undefined : sheetH,
					transform: fit ? `scale(${fit})` : undefined,
					transformOrigin: "top left",
					display: "flex",
					flexDirection: "column",
					flex: "none",
				}}
			>
				{children}
			</div>
		</div>
	);
}

/** A small uppercase section label ("Meeting Roles", "Run of Show", …). */
export function Kick({
	children,
	style,
}: {
	children: React.ReactNode;
	style?: React.CSSProperties;
}) {
	return (
		<div
			style={{
				textTransform: "uppercase",
				letterSpacing: ".09em",
				fontSize: 9,
				fontWeight: 700,
				color: FOREST,
				...style,
			}}
		>
			{children}
		</div>
	);
}

/**
 * The printed meeting-page QR's edge, in CSS px. ONE number for every printed
 * agenda QR, all rendered by `PrintedMeetingQr` below. Two literals is how
 * the first two copies drifted (#717).
 *
 * It shipped at 32, which is ~8.5mm at the 96dpi `@page` assumes, and less than
 * that in the hand: the one-page layouts sit inside `FitPage`, so the code
 * PRINTS at 32 × the sheet's scale — measured 23.6px (6.2mm) on editorial. The
 * encoded value is an origin plus `/club/<slug>/meeting/<key>/vote`, which lands
 * at QR version 3-4, so that is a ~0.2mm module: about half what a phone camera
 * resolves across a table.
 *
 * 72 (~19mm), the size #717 asked for. It first shipped at 56 because the
 * editorial sheet then stood 20.9px from `FitPage`'s flow cliff (1464px of
 * content, the height past which a sheet needs a scale under `MIN_FIT_SCALE`
 * and flows onto a second page), and 72 would have left it 4.9px — inside one
 * wrapped line of cross-platform font variance. The agenda has since slimmed,
 * and re-measured on the real MCF 2026-08-13 agenda through
 * `print-page-count.ts`'s harness (Linux, Playwright's headless shell) the
 * cliff is far off:
 *
 *                 flow slack          printed edge
 *                ed      grid        ed      grid
 *   QR 56 ..... 225.9    78.9       47.7    42.6
 *   QR 64 ..... 217.9    70.9       54.1    48.4
 *   QR 72 ..... 209.9    62.9       60.5    54.2   ←
 *   QR 80 ..... 201.9    54.9       66.8    59.8
 *
 * GRID is now the binding surface (it has no footer stack for the code to hide
 * beside, so it takes the full square). `ballot-qr-print-fit.test.tsx`'s
 * `MIN_FLOW_SLACK_PX` requires 16px; 72 leaves grid ~4 wrapped lines clear.
 *
 * The code hangs beside the whole footer stack rather than inside the
 * left/right row where #510 had it: there a ~39px square is free and every
 * pixel past it costs the band one. Inside the row it cost its full height.
 */
export const FOOTER_QR_PX = 72;

/**
 * The footer QR's caption, one line per entry (#1282). The code opens the
 * meeting page in the room, whose strip now leads with Vote and "Leave
 * feedback", so the caption names both. Rendered by `PrintedMeetingQr`.
 */
export const FOOTER_QR_CAPTION_LINES = [
	"Scan for",
	"meeting & feedback",
] as const;

/**
 * Where a printed meeting-page QR sits, which decides its spacing, caption size
 * and which side the caption is on. One entry per print site; the code's edge
 * is `FOOTER_QR_PX` on all of them.
 *
 * - `footer`: `DarkFooter`. The caption is two lines (#913), down from the
 *   ballot code's three: the band is short of WIDTH, since every pixel the
 *   caption takes comes off the disclaimer beside it, and a disclaimer pushed
 *   from two printed lines to three is 10px the sheet has to find. The lines
 *   are broken by hand, not by a width cap, so the wrap points read well
 *   whatever fallback font the platform picks.
 * - `header`: editorial's `HeaderBand`. A white quiet zone around the code,
 *   because the band is a dark gradient and a code printed edge-to-edge on it
 *   scans worse than one with a margin of its own background.
 * - `spacious`: `SpaciousLayout`'s page-1 officer band, with a slightly larger
 *   caption.
 * - `grid`: `GridLayout`'s officer footer, which has no headroom (see that
 *   layout's file-header note): the code before the caption, the smallest
 *   caption and the smallest gap, and not `flex: none`, because it sits inside
 *   an inline run rather than beside a stack.
 */
type PrintedQrPlacement = "footer" | "header" | "spacious" | "grid";

const PRINTED_QR_SPEC: Record<
	PrintedQrPlacement,
	{
		gap: number;
		captionPx: number;
		captionLineHeight: number;
		/** The caption after the code instead of before it. */
		codeFirst?: boolean;
		/** In an inline run: no `flex: none`, no right-aligned caption. */
		inline?: boolean;
		quietZone?: boolean;
		/** Adds `data-header-qr`, the hook the header-placement tests select. */
		headerHook?: boolean;
	}
> = {
	footer: { gap: 7, captionPx: 6.5, captionLineHeight: 1.2 },
	header: {
		gap: 8,
		captionPx: 6.5,
		captionLineHeight: 1.2,
		quietZone: true,
		headerHook: true,
	},
	spacious: { gap: 7, captionPx: 7, captionLineHeight: 1.2 },
	grid: {
		gap: 5,
		captionPx: 6,
		captionLineHeight: 1.15,
		codeFirst: true,
		inline: true,
	},
};

/**
 * The printed meeting-page QR with its "Scan for / meeting & feedback"
 * caption. Every printed agenda renders the code through this, so the size, the
 * caption and the `footer-qr` class cannot drift between sites.
 *
 * The class keeps its historical name: `PRINT_PAGE_CSS`'s break-inside rule and
 * every QR test select on `.footer-qr` as "the printed meeting-page QR", which
 * includes editorial's copy in the header.
 */
export function PrintedMeetingQr({
	url,
	placement,
}: {
	url: string;
	placement: PrintedQrPlacement;
}) {
	const spec = PRINTED_QR_SPEC[placement];
	const caption = (
		<span
			style={{
				fontSize: spec.captionPx,
				lineHeight: spec.captionLineHeight,
				color: "rgba(255,255,255,.85)",
				fontWeight: 700,
				...(spec.inline ? {} : { textAlign: "right" as const }),
			}}
		>
			{FOOTER_QR_CAPTION_LINES[0]}
			<br />
			{FOOTER_QR_CAPTION_LINES[1]}
		</span>
	);
	const svg = <QRCodeSVG value={url} size={FOOTER_QR_PX} marginSize={0} />;
	const code = spec.quietZone ? (
		<span
			style={{
				display: "inline-flex",
				background: "#fff",
				padding: 3,
				borderRadius: 3,
			}}
		>
			{svg}
		</span>
	) : (
		svg
	);
	return (
		<span
			className="footer-qr"
			{...(spec.headerHook ? { "data-header-qr": "" } : {})}
			style={{
				...(spec.inline ? {} : { flex: "none" }),
				display: "inline-flex",
				alignItems: "center",
				gap: spec.gap,
			}}
		>
			{spec.codeFirst ? code : caption}
			{spec.codeFirst ? caption : code}
		</span>
	);
}

/**
 * The dark page footer: a left/right line plus the non-affiliation disclaimer.
 *
 * `qrUrl`, when set, adds the meeting-page QR at the band's right edge. It
 * began as a scan-to-vote code (#510) and since #913 opens the meeting page "in
 * the room" (`meetingHubUrlFor`), whose strip leads with Vote while a category
 * is open — so it prints whether or not the club votes on phones. It is
 * optional only because the print route learns its origin in an effect, and
 * since #717 it is threaded to EVERY sheet of a layout rather than the last:
 * BOTH two-sheet layouts print two sides, and a club printing either
 * double-sided was handing out a front side with no code on it.
 * `GridLayout` and `SpaciousLayout`'s page 1 hand-roll their own officer bands
 * instead of this component (see `GridLayout`'s "NO HEADROOM LEFT" note); all
 * of them, and editorial's header, render the code through `PrintedMeetingQr`.
 *
 * The QR is a flex sibling of the ENTIRE footer stack — the left/right line and
 * the disclaimer both — not a member of the left/right row. That is the whole
 * reason `FOOTER_QR_PX` can be 72 instead of 32: beside a two-line disclaimer
 * the code is free up to ~39px and cheap past it, where inside the row every
 * pixel of it was height the sheet had to find. It is still INLINE
 * (`display: inline-flex`) and still inside the same band — a block-level
 * addition below the band is the shape of change that pushes a printed page
 * (`print-page-reset.guard.test.ts`).
 */
export function DarkFooter({
	left,
	right,
	qrUrl,
	legend,
}: {
	left: React.ReactNode;
	right: React.ReactNode;
	qrUrl?: string;
	/** The (V) key (#1164), set only on a sheet that shows a (V). It leads the
	 *  disclaimer paragraph in the same 7.5px type: no new element, and no new
	 *  line unless the paragraph itself wraps. */
	legend?: string;
}) {
	return (
		<div
			// Test hook only — nothing renders off it, same idiom as `data-fit-inner`
			// above. It names the BAND, which is the box `ballot-qr-print-fit.test.tsx`
			// has to measure directly: a sheet-height delta cannot tell "the footer
			// grew" from "the run of show did", and the band growing when there is NO
			// ballot URL is exactly what #717's AC 7 forbids.
			data-print-footer=""
			style={{
				marginTop: "auto",
				background: INK,
				padding: "11px 38px",
			}}
		>
			<div style={{ display: "flex", alignItems: "center", gap: 14 }}>
				<div style={{ flex: 1, minWidth: 0 }}>
					<div
						style={{
							display: "flex",
							justifyContent: "space-between",
							alignItems: "center",
							gap: 12,
						}}
					>
						<span style={{ fontSize: 11, fontWeight: 600, color: "#fff" }}>
							{left}
						</span>
						<span
							style={{
								fontSize: 11,
								fontWeight: 700,
								color: SEAFOAM,
								letterSpacing: ".03em",
							}}
						>
							{right}
						</span>
					</div>
					<p
						style={{
							margin: "6px 0 0",
							fontSize: 7.5,
							lineHeight: 1.35,
							color: "rgba(255,255,255,0.5)",
						}}
					>
						{legend
							? `${legend} · ${TOASTMASTERS_DISCLAIMER}`
							: TOASTMASTERS_DISCLAIMER}
					</p>
				</div>
				{qrUrl ? <PrintedMeetingQr url={qrUrl} placement="footer" /> : null}
			</div>
		</div>
	);
}
