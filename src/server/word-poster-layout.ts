/**
 * The Word of the Day poster as a `@react-pdf/renderer` PAGE, for the meeting
 * packet (#589).
 *
 * A SECOND renderer for a surface that already has one — the HTML poster at
 * `components/agenda/word-of-the-day-poster.tsx`, printed from
 * `/club/:clubId/meeting/:key/word`. That is a real cost and the reason it is
 * paid: the packet is one PDF assembled server-side with no browser (the
 * property `role-sheets-pdf-logic.ts` exists for), and the five role sheets
 * that make up its bulk are already react-pdf. Re-implementing THEM in HTML to
 * match the poster would be the same duplication pointed the other way, over
 * five surfaces instead of one.
 *
 * WHAT IS SHARED IS THE PART THAT WAS MEASURED. `posterWordSize` /
 * `posterBodySize` (`#/lib/word-poster`) are derived by a harness
 * (`scripts/measure-word-poster.ts`) so a long word shrinks to fit instead of
 * breaking mid-word on a wall poster; that table is not something to eyeball a
 * second time. This module converts their px to points and lays the page out.
 * So the two renderers differ in LAYOUT only — if they ever disagree about how
 * big a word should be, the bug is here, not in two places.
 *
 * THE TWO SIZES TRAVEL DIFFERENTLY, and conflating them shipped a bug (#718).
 *
 * `posterWordSize` is MEASURE-RELATIVE: it is the largest size at which the
 * widest word of that length still fits `CONTENT_W`. What carries across to
 * this page is the FRACTION OF THE MEASURE it occupies, so it converts through
 * the ratio of the two measures — 524pt here against the poster's `CONTENT_W`.
 * That ratio is what makes it orientation-proof: turn the poster and both the
 * size and the measure move together, so this page does not.
 *
 * `posterBodySize` is ABSOLUTE: a 20–32px clamp chosen for legibility from the
 * back of a room, with no relationship to the measure at all. It converts by
 * the UNIT ALONE. Running it through the measure ratio is wrong, and was
 * invisible for as long as that ratio was ~0.99 — the poster's portrait
 * `CONTENT_W` of 704px is 528pt against this page's 524pt, so the ratio sat at
 * 0.992 and the error was under one percent.
 *
 * #718 turned the poster landscape and `CONTENT_W` became 944px = 708pt, a 35%
 * gap rather than a 1% one. The word was fine (its ratio is the point) and the
 * definition and example shrank 25.4% on every packet, gated by nothing. Hence
 * two converters below instead of one, and `word-poster-layout.test.ts` pinning
 * both in absolute points.
 *
 * Original content, NO Toastmasters International copyrighted material, same
 * as the role sheets. `React.createElement` rather than JSX so this stays a
 * `.ts` module, matching `role-sheet-layout.ts` and `minutes-pdf-logic.ts`.
 * No `#/db` import, so it never reaches the browser bundle.
 */
import {
	Document,
	Image,
	Page,
	renderToBuffer,
	StyleSheet,
	Text,
	View,
} from "@react-pdf/renderer";
import { createElement as h, type ReactNode } from "react";
import { pxToPt } from "#/lib/agenda-print-type";
import { TOASTMASTERS_DISCLAIMER } from "#/lib/brand";
import { cap } from "#/lib/cap";
import { WOD_LIMITS } from "#/lib/wod-limits";
import { CONTENT_W, posterBodySize, posterWordSize } from "#/lib/word-poster";

/**
 * LETTER content width in points, at this page's horizontal padding.
 *
 * THIS PAGE'S OWN measure, and the only width this module is entitled to lay
 * out against. It is a property of the packet's letter-LANDSCAPE page (792pt
 * wide) and its 44pt padding — nothing about the HTML poster's sheet may move
 * it. Landscape since the maintainer asked for the packet's poster to match the
 * one printed from `/word`; before that it was portrait (612pt, a 524pt
 * measure) and #718 had kept it so on purpose.
 */
const PAGE_W_PT = 792;
export const CONTENT_PT = PAGE_W_PT - 44 * 2;

/**
 * A MEASURE-RELATIVE px size → pt on this page. For the word, and only the
 * word.
 *
 * Reads as "what fraction of the poster's measure does this size occupy, and
 * what is that fraction of MINE". Both `CONTENT_W` and `posterWordSize` move
 * together when the poster's sheet changes, so the quotient — and therefore
 * this page — does not: the ≤6 bucket was 173px of 704 (24.57%) portrait and is
 * 233px of 944 (24.68%) landscape, which lands 172.9pt and 173.8pt here.
 *
 * The `* 0.75` converts `CONTENT_W` from px to pt so both sides of the ratio
 * are in the same unit.
 */
export function posterWordPt(px: number): number {
	return pxToPt(px) * (CONTENT_PT / (CONTENT_W * 0.75));
}

/**
 * An ABSOLUTE px size → pt on this page. For the definition and example.
 *
 * No measure ratio: `posterBodySize` is a legibility clamp, not a fraction of
 * anything, so the only correct conversion is the unit. This is a plain alias
 * for `pxToPt` and exists ANYWAY, rather than being inlined, so the call sites
 * below state which of the two rules each size follows — inlining it is how the
 * distinction goes back to being invisible.
 */
export function posterBodyPt(px: number): number {
	return pxToPt(px);
}

const C = { ink: "#1f2933", soft: "#52606d", line: "#b8c1cc" };

const s = StyleSheet.create({
	page: {
		paddingTop: 56,
		paddingBottom: 54,
		paddingHorizontal: 44,
		fontFamily: "Helvetica",
		color: C.ink,
		display: "flex",
		flexDirection: "column",
	},
	kicker: {
		fontSize: 11,
		fontFamily: "Helvetica-Bold",
		color: C.soft,
		letterSpacing: 2.4,
		textAlign: "center",
	},
	// The block is centred VERTICALLY as well as horizontally: this hangs on a
	// wall and is read from across the room, where a top-weighted page reads as
	// a mistake rather than as a design.
	middle: {
		flexGrow: 1,
		display: "flex",
		flexDirection: "column",
		justifyContent: "center",
		alignItems: "center",
	},
	word: { fontFamily: "Times-Bold", textAlign: "center" },
	body: { color: C.ink, textAlign: "center", marginTop: 18 },
	example: { color: C.soft, textAlign: "center", marginTop: 10 },
	footer: {
		borderTopWidth: 1,
		borderTopColor: C.line,
		paddingTop: 8,
		flexDirection: "row",
		justifyContent: "space-between",
		alignItems: "flex-end",
	},
	footerText: { fontSize: 8, color: C.soft },
	logo: { height: 26, objectFit: "contain" },
});

export interface WordPosterFill {
	word: string;
	definition: string | null;
	example: string | null;
	clubName: string;
	dateLong: string;
	/** The club's own logo as a base64 data URI, or absent. A URL would make
	 *  react-pdf fetch back into this app; the bytes are already to hand. */
	logoDataUri?: string | null;
}

/**
 * One poster page.
 *
 * `reactKey` is required because packets render several of these as siblings —
 * three by default, "3 pieces of paper that have the same thing, so we can put
 * it in various places of the meeting room".
 */
export function buildWordPosterPage(
	fill: WordPosterFill,
	reactKey: string,
	/** Multiplies the word and body sizes. From `fitWordPosterScale`; 1 is the
	 *  measured size, and anything less is only ever a long definition being
	 *  kept on one sheet. */
	scale = 1,
): ReactNode {
	// Trimmed for sizing AND rendering, so padding can never widen the word —
	// the same rule the HTML poster states. Capped on the way out because this
	// reaches a public PDF and the columns are unbounded `text`.
	const word = cap(fill.word.trim(), WOD_LIMITS.word);
	// Whitespace runs collapse to one space, as the HTML poster's `white-space:
	// normal` collapses them. react-pdf honours "\n", so 250 line breaks in a
	// 500-character definition were 250 lines that no scale fits on one page;
	// collapsed, the longest definition is bounded by its width alone, which is
	// what `POSTER_FIT_SCALES`' floor was measured against. Collapsed AFTER the
	// cap, so the regex's cost scales with the cap rather than the stored value
	// (the columns are unbounded `text`, and this renders up to 8 times per GET).
	const def = fill.definition?.trim()
		? collapseWhitespace(cap(fill.definition.trim(), WOD_LIMITS.definition))
		: null;
	const ex = fill.example?.trim()
		? collapseWhitespace(cap(fill.example.trim(), WOD_LIMITS.example))
		: null;

	return h(
		Page,
		// Landscape, like the HTML poster: one short word set as large as it will
		// go wants the sheet's long edge. `withDuplexBlanks` reads `orientation`
		// off these props, so a duplex blank behind a poster is landscape too.
		{ key: reactKey, size: "LETTER", orientation: "landscape", style: s.page },
		h(Text, { style: s.kicker }, "WORD OF THE DAY"),
		h(
			View,
			{ style: s.middle },
			// Measure-relative: the word is sized to fill the poster's measure, so
			// it is ported as a fraction of this page's.
			h(
				Text,
				{
					style: [
						s.word,
						{ fontSize: posterWordPt(posterWordSize(word)) * scale },
					],
				},
				word,
			),
			// Absolute: a legibility clamp, ported by the unit alone. Running this
			// one through the measure ratio is the #718 bug.
			def
				? h(
						Text,
						{
							style: [
								s.body,
								{ fontSize: posterBodyPt(posterBodySize(word)) * scale },
							],
						},
						def,
					)
				: null,
			// Italic, and quoted, so a sentence USING the word cannot be misread as
			// a second definition of it.
			ex
				? h(
						Text,
						{
							style: [
								s.example,
								{
									// Absolute, like the definition it sits under — times the
									// same 0.82 it always carried.
									fontSize: posterBodyPt(posterBodySize(word)) * 0.82 * scale,
									fontFamily: "Times-Italic",
								},
							],
						},
						`“${ex}”`,
					)
				: null,
		),
		h(
			View,
			{ style: s.footer },
			h(Text, { style: s.footerText }, `${fill.clubName} · ${fill.dateLong}`),
			fill.logoDataUri
				? h(Image, { src: fill.logoDataUri, style: s.logo })
				: null,
		),
		h(
			Text,
			{ style: [s.footerText, { marginTop: 6 }] },
			TOASTMASTERS_DISCLAIMER,
		),
	);
}

/**
 * The scales `fitWordPosterScale` tries, largest first. The floor is what the
 * longest content the columns allow (a 60-character word, a 500-character
 * definition and a 500-character example, in the widest glyphs) needs to fit.
 */
export const POSTER_FIT_SCALES = [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4] as const;

function collapseWhitespace(text: string): string {
	return text.trim().replace(/\s+/g, " ");
}

/** Pages in a react-pdf buffer, read off the page tree's `/Count` — not by
 *  counting `/Type /Page`, which a definition's own text could contain.
 *
 *  The LARGEST `/Count` of every match, not the first: an embedded image's
 *  bytes (a club logo's JPEG comment) can spell `/Type /Pages /Count 1` ahead
 *  of the real page tree. A decoy can only add matches, so the maximum is never
 *  below the true count — at worst a crafted logo shrinks its own poster. */
export function pdfPageCount(bytes: Uint8Array): number {
	let pages = 0;
	for (const m of Buffer.from(bytes)
		.toString("latin1")
		.matchAll(/\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)/gs)) {
		pages = Math.max(pages, Number(m[1]));
	}
	return pages;
}

/**
 * The largest scale at which this poster renders on ONE page.
 *
 * react-pdf flows overflowing text onto a new page rather than shrinking it,
 * so a long definition used to print the poster across two sheets — already
 * true on the portrait page, and more often on the landscape one, which is
 * 180pt shorter. The sizes come from a table measured against the word alone,
 * so nothing upstream knows how tall the definition makes the page.
 *
 * Measured by RENDERING the page, not by estimating glyph widths: the renderer
 * is the only thing that knows where its lines break. Each try is one page;
 * ordinary definitions fit at 1 and cost one render.
 */
export async function fitWordPosterScale(
	fill: WordPosterFill,
): Promise<number> {
	for (const scale of POSTER_FIT_SCALES) {
		const buf = await renderToBuffer(
			h(Document, {}, buildWordPosterPage(fill, "fit", scale)) as Parameters<
				typeof renderToBuffer
			>[0],
		);
		if (pdfPageCount(new Uint8Array(buf)) <= 1) return scale;
	}
	return POSTER_FIT_SCALES[POSTER_FIT_SCALES.length - 1];
}
