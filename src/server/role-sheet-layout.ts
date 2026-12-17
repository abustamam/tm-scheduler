/**
 * Shared `@react-pdf/renderer` layout for the club role sheets (#310, #311).
 * ONE source of truth for both the blank static sheets (built offline by
 * `scripts/build-role-sheets.ts` → `public/role-sheets/*.pdf`) and the
 * meeting-aware, server-rendered sheets pre-filled with a meeting's club, date,
 * and speakers (`role-sheets-pdf-logic.ts`). Passing no `fill` yields the blank
 * template; passing a `RoleSheetFill` pre-fills the header + speaker rows so the
 * blank and filled variants stay visually identical apart from the filled cells.
 *
 * **Editing this file makes `public/role-sheets/*.pdf` stale.** Those six files
 * are checked-in build artifacts, and `/resources` and the meeting page serve
 * THEM, not this module — so a change here that is not followed by
 * `bun run build:role-sheets` ships the old sheet to the club. It has happened
 * twice: #507 printed "Amber" on all five sheets then existing while this file
 * said "Yellow", and the
 * Ah-Counter's log sat on `main` drawing one table column ~1.25× wider than the
 * nine equal columns declared below. `role-sheet-artifacts.test.ts` (#515) now
 * fails you instead of a club noticing.
 *
 * Original content — NO Toastmasters International copyrighted material. Uses
 * `React.createElement` (not JSX) so this stays a `.ts` module, matching the
 * server minutes-PDF pattern (`minutes-pdf-logic.ts`). This module has NO `#/db`
 * import and is never imported by a client route (only the offline script and
 * the server-only render logic import it), so react-pdf never reaches the
 * browser bundle.
 */
import {
	Document,
	Image,
	Page,
	StyleSheet,
	Text,
	View,
} from "@react-pdf/renderer";
import {
	Children,
	cloneElement,
	createElement as h,
	isValidElement,
	type ReactElement,
	type ReactNode,
} from "react";
import { GREEN, RED, YELLOW } from "../components/agenda/print-theme";
import { type RoleSheetKey, roleSheetByKey } from "../data/role-sheets";
import {
	EVALUATION_TIMING_ASK,
	SPEECH_OBJECTIVES_ASK,
} from "../lib/agenda-runsheet";
import { TOASTMASTERS_DISCLAIMER } from "../lib/brand";
import { cap } from "../lib/cap";
import {
	hasTableTopicsLimits,
	resolveTableTopicsMarks,
	TABLE_TOPICS_ROLE_KEY,
	type TableTopicsLimits,
} from "../lib/table-topics-limits";
import {
	formatTimingClock,
	graceRuleSentence,
	qualifyingWindow,
	qualifyingWindowForMarks,
	segmentFor,
} from "../lib/timing-window";
import { WOD_LIMITS } from "../lib/wod-limits";

// Re-export the client-safe registry so `scripts/build-role-sheets.ts` (which
// renders every sheet) can pull the list + builder from one import.
export {
	ROLE_SHEETS,
	type RoleSheetInfo,
	type RoleSheetKey,
	roleSheetByKey,
} from "../data/role-sheets";

/** Per-meeting context used to pre-fill a sheet. Absent ⇒ blank template. */
export interface RoleSheetFill {
	/** Club name, shown in the header "Club:" field. */
	club: string;
	/**
	 * The club's own logo as a base64 data URI, or absent.
	 *
	 * A data URI rather than the public `/api/club/:id/logo` URL because
	 * `@react-pdf/renderer` runs server-side here and would have to make a real
	 * HTTP request back into this app to resolve one — the bytes are already in
	 * the database this process is talking to.
	 */
	logoDataUri?: string | null;
	/** Formatted meeting date, shown in the header "Date:" field. */
	date: string;
	/**
	 * Ordered, display-ready speaker labels (assignee name, optionally with the
	 * speech title). Pre-fills the first column of the **Timer's** log and of the
	 * **Toastmaster's** pairing table; blank rows remain for unfilled slots.
	 *
	 * Those are the two sheets whose rows are ASSIGNMENTS: the Timer compares
	 * each against a booked time, and the Toastmaster reads each one out and
	 * introduces its evaluator (#719). The Toastmaster's evaluator column stays
	 * blank to write in — the pairing is on the agenda in their other hand, and
	 * this fill carries no evaluator data to print there.
	 *
	 * The Ah-Counter's sheet used to take these too and no longer does (#509):
	 * that role listens to everyone who takes the floor, so a pre-printed list of
	 * the three booked speakers described the wrong job. The Timer's rows are
	 * assignments with booked times to compare against, which is a different
	 * thing, so they keep the fill.
	 */
	speakers: string[];
	/**
	 * Who evaluates whom, and who reports (#1885). Printed on the General
	 * Evaluator's sheet only. Absent ⇒ the blank template. The sheet is static:
	 * always GE_ORDER_ROWS evaluation rows and GE_ORDER_ROWS report rows, and
	 * anything past GE_ORDER_ROWS is not printed.
	 */
	evaluationOrder?: {
		/** One row per assigned or open speech slot, in speech order. */
		evaluations: { evaluator: string | null; speaker: string | null }[];
		/** Reporting functionaries holding a slot, in agenda order. */
		reports: { role: string; holder: string }[];
	};
	/** The meeting's Word of the Day, pre-filled on the Grammarian's sheet. */
	wod?: { word: string; note?: string };
	/**
	 * What this club calls the roles the SCRIPTS name (#520). Absent ⇒
	 * `CANONICAL_SHEET_ROLE_NAMES`, which is right for the static blanks: they
	 * ship in `public/role-sheets/` and serve every club, so they cannot adopt one
	 * club's vocabulary.
	 *
	 * Optional rather than required so the offline build script and every existing
	 * fixture keep working unchanged — and because "no club to ask" is a real state
	 * here, not an oversight.
	 */
	roleNames?: SheetRoleNames;
	/**
	 * This club's own Table Topics window (#443). Absent ⇒ the standard 1–2
	 * minutes, which is right for the committed blanks in `public/role-sheets/`:
	 * they serve every club and cannot adopt one club's rule.
	 *
	 * Present, it moves the Timer's Table Topics row AND the sentence they read
	 * aloud, because those are the numbers the person actually signals on. A
	 * club that set 2:30 was printing an agenda saying 2:30 and stapling a sheet
	 * beside it saying red at 2:00 — the same packet contradicting itself, on
	 * the one surface the whole feature exists to get right.
	 */
	tableTopicsLimits?: TableTopicsLimits | null;
}

const C = {
	ink: "#1f2933",
	soft: "#52606d",
	line: "#b8c1cc",
	faint: "#eef1f4",
	// Signal colors, mirroring the Timer's green / yellow / red cards.
	green: "#1b7f3b",
	yellow: "#b45309",
	red: "#c0392b",
};

// PAGE BUDGET. Several values below (title/metaRow/sectionTitle/note margins,
// `th`/`td` padding, `td.minHeight`, `blankLine` height) were tightened in #509
// because the "What to say" block pushed three of the five sheets then existing
// onto a second page. They are load-bearing, not cosmetic: relaxing one can silently spill a
// sheet. The constraint is pinned by "every role sheet fits on one page" in
// role-sheet-layout.test.ts — a different file, which is why it is restated here.
const s = StyleSheet.create({
	page: {
		paddingTop: 40,
		paddingBottom: 54,
		paddingHorizontal: 44,
		fontSize: 10,
		fontFamily: "Helvetica",
		color: C.ink,
		lineHeight: 1.35,
	},
	brand: {
		fontSize: 10,
		fontFamily: "Helvetica-Bold",
		color: C.soft,
		letterSpacing: 2,
	},
	// Explicit lineHeight so the 20pt title's descenders sit inside its box and
	// don't collide with the subtitle; marginBottom owns the title→subtitle gap.
	title: {
		fontSize: 20,
		fontFamily: "Helvetica-Bold",
		lineHeight: 1.3,
		marginTop: 2,
		marginBottom: 4,
	},
	subtitle: { fontSize: 10, color: C.soft },
	metaRow: { flexDirection: "row", gap: 18, marginTop: 10 },
	wodRow: { flexDirection: "row", gap: 18 },
	winnerRow: { flexDirection: "row", gap: 18, marginTop: 6 },
	metaField: {
		flexGrow: 1,
		flexBasis: 0,
		borderBottomWidth: 1,
		borderBottomColor: C.line,
		paddingBottom: 2,
		fontSize: 9,
		color: C.soft,
	},
	// The filled value inside a meta field ("Harborlight" after "Club:").
	metaValue: { color: C.ink, fontFamily: "Helvetica-Bold" },
	sectionTitle: {
		fontSize: 12,
		fontFamily: "Helvetica-Bold",
		marginTop: 8,
		marginBottom: 4,
	},
	note: { fontSize: 9, color: C.soft, marginBottom: 4 },
	/** A heading over one half of a side-by-side pair of tables (#965). */
	tallyPart: { fontSize: 9.5, fontFamily: "Helvetica-Bold", marginBottom: 3 },
	thRow: {
		flexDirection: "row",
		borderTopWidth: 1,
		borderColor: C.ink,
		backgroundColor: C.faint,
	},
	th: {
		fontSize: 9,
		fontFamily: "Helvetica-Bold",
		padding: 4,
		borderRightWidth: 1,
		borderColor: C.line,
	},
	tr: { flexDirection: "row" },
	td: {
		minHeight: 18,
		padding: 4,
		borderBottomWidth: 1,
		borderRightWidth: 1,
		borderColor: C.line,
	},
	tdText: { fontSize: 9 },
	blankLine: {
		borderBottomWidth: 1,
		borderColor: C.line,
		height: 17,
		marginTop: 5,
	},
	box: { borderWidth: 1, borderColor: C.line, padding: 10, marginTop: 8 },
	// The "What to say" block (#509). A left rule rather than a full border, so it
	// reads as speech pulled out of the page rather than another field to fill in
	// — every other bordered box on these sheets is somewhere you WRITE.
	scriptBox: {
		borderLeftWidth: 3,
		borderLeftColor: C.line,
		paddingLeft: 10,
		marginTop: 2,
		marginBottom: 2,
	},
	/** The moment a line belongs to: "When you are introduced". */
	cueWhen: {
		fontSize: 8.5,
		fontFamily: "Helvetica-Bold",
		color: C.soft,
		marginTop: 4,
	},
	/** The words to read aloud. Italic is the signal that this IS the speech. */
	cueSay: { fontSize: 9, fontFamily: "Helvetica-Oblique", marginTop: 0.5 },
	/** One line of the GE's evaluation order or report list (#1885). */
	orderRow: {
		fontSize: 8.5,
		lineHeight: 1.15,
		marginTop: 0,
		paddingLeft: 8,
		maxLines: 1,
		textOverflow: "ellipsis" as const,
	},
	/** The one-line heading on a continuation page (#1883). */
	contTitle: {
		fontSize: 14,
		fontFamily: "Helvetica-Bold",
		lineHeight: 1.3,
		marginBottom: 2,
	},
	checkCols: { flexDirection: "row", gap: 22, marginTop: 2 },
	checkCol: { flexGrow: 1, flexBasis: 0 },
	checkGroup: {
		fontSize: 10.5,
		fontFamily: "Helvetica-Bold",
		marginTop: 10,
		marginBottom: 3,
	},
	checkItem: { flexDirection: "row", alignItems: "flex-start", marginTop: 4 },
	checkBox: {
		width: 9,
		height: 9,
		borderWidth: 1,
		borderColor: C.soft,
		marginRight: 6,
		marginTop: 2,
	},
	checkText: { flexGrow: 1, flexBasis: 0, fontSize: 9.5 },
	footer: {
		position: "absolute",
		left: 44,
		right: 44,
		bottom: 26,
		fontSize: 7,
		color: C.soft,
		borderTopWidth: 1,
		borderTopColor: C.line,
		paddingTop: 6,
	},
});

type Col = {
	label: string;
	flex: number;
	/** The header's colour, and the cells' too unless `cellColor` says otherwise. */
	color?: string;
	/** The cells' own colour and weight, for a column whose VALUES are drawn
	 *  like the printed agenda's timing marks (#1772). */
	cellColor?: string;
	cellBold?: boolean;
};

/** A header row plus one row per entry in `rows` (empty strings = blank cells).
 *  A column's optional `color` tints its header label and, unless `cellColor`
 *  is set, its cell text too; `cellColor` / `cellBold` restyle the cells alone. */
function table(cols: Col[], rows: string[][]): ReactNode {
	const head = h(
		View,
		{ style: s.thRow },
		cols.map((c, i) =>
			h(
				Text,
				{
					key: i,
					style: [
						s.th,
						{ flexGrow: c.flex, flexBasis: 0, color: c.color ?? C.ink },
					],
				},
				c.label,
			),
		),
	);
	const body = rows.map((row, r) =>
		h(
			View,
			{ key: r, style: s.tr },
			cols.map((c, i) =>
				h(
					View,
					{ key: i, style: [s.td, { flexGrow: c.flex, flexBasis: 0 }] },
					h(
						Text,
						{
							style: [
								s.tdText,
								{ color: c.cellColor ?? c.color ?? C.ink },
								...(c.cellBold ? [{ fontFamily: "Helvetica-Bold" }] : []),
							],
						},
						row[i] ?? "",
					),
				),
			),
		),
	);
	return h(View, {}, head, ...body);
}

/**
 * `n` blank rows.
 *
 * Takes no width. `table()` renders one cell per COLUMN and pads a short row
 * via `row[i] ?? ""`, so a row array's own length was never observed —
 * `blank(12, 8)` and `blank(12, 9)` produced byte-identical PDFs. The width
 * argument was a hand-maintained duplicate of `cols.length` that nothing could
 * enforce: a mismatched call gave no signal at all, while adding a column and
 * forgetting to bump it sent the next reader hunting a bug that does not
 * exist (#587).
 */
function blank(n: number): string[][] {
	return Array.from({ length: n }, () => []);
}

/**
 * Pre-fill the first column with `firstCol` values, then pad with blank rows so
 * at least `min` rows are always present (leaving room to hand-write additional
 * entries). If there are more values than `min`, every value still gets a row.
 *
 * Width-free for the same reason as `blank` above: `table()` owns the column
 * count and pads every short row itself.
 */
function filledRows(firstCol: string[], min: number): string[][] {
	const rows = firstCol.map((v) => [v]);
	const pad = Math.max(0, min - rows.length);
	return [...rows, ...blank(pad)];
}

/** `n` ruled blank lines for free-text notes. */
function lines(n: number): ReactNode[] {
	return Array.from({ length: n }, (_, i) =>
		h(View, { key: i, style: s.blankLine }),
	);
}

/** One scripted moment: when it happens, and the words to read (#509). */
export interface ScriptCue {
	/** The moment — "When you are introduced". */
	when: string;
	/** The words, written to be read aloud verbatim by someone who has never
	 *  held the role. */
	say: string;
}

/**
 * The "What to say" block (#509).
 *
 * These sheets were logs: a grid to tally into, with no wording for the moment
 * the holder is handed the floor. That asks a first-timer — the person most
 * likely to be holding a functionary sheet — to already know the words.
 *
 * The lines are ORIGINAL, like everything else here: no Toastmasters
 * International material (see the module header). They are deliberately plain
 * and short, because they are meant to be read aloud by someone nervous, and
 * they say what the printed agenda's cue says, so the run sheet and the sheet in
 * the holder's hand never give one person two different instructions — the
 * cross-surface agreement #509 asked for and `role-sheet-layout.test.ts` pins.
 */
function script(
	cues: ScriptCue[],
	/** Nodes printed under the cue at that index (#1885). */
	after: Record<number, ReactNode[]> = {},
): ReactNode[] {
	return [
		h(Text, { key: "script-t", style: s.sectionTitle }, "What to say"),
		h(
			View,
			{ key: "script-b", style: s.scriptBox },
			...cues.flatMap((c, i) => [
				h(Text, { key: `w${i}`, style: s.cueWhen }, c.when),
				h(Text, { key: `s${i}`, style: s.cueSay }, `“${c.say}”`),
				...(after[i] ?? []),
			]),
		),
	];
}

/**
 * A header meta field: `label` with an optional filled `value`, else a blank
 * underline to write on.
 *
 * `flex` exists because the three header fields hold very different amounts of
 * text and equal thirds made the widest one wrap (review finding). A club named
 * "Sunrise Speakers Toastmasters Club" — 34 characters, an ordinary length —
 * took a second line, and that one line was enough to push the Timer's sheet
 * onto a second page. The club name gets the room; the date needs almost none.
 */
function metaField(label: string, value?: string, flex = 1): ReactNode {
	// Two separate jobs, and only one of them is a guarantee.
	//
	// `maxLines`/`textOverflow` make the header's HEIGHT independent of what the
	// club is called. A wrapped header adds one line, and one line is enough to
	// push the Timer's sheet — the one #509 measured with the least room to spare
	// — onto a second page.
	// This half is pinned by "every role sheet fits on one page"; removing it
	// fails that suite on the long-club-name fills.
	//
	// `flex` only decides how much text fits BEFORE the ellipsis, so the club
	// name (much the longest of the three fields) prints in full for realistic
	// names instead of truncating at an equal third. Legibility, not page count:
	// reverting it leaves the page-count suite green, so it is deliberately not
	// claimed as load-bearing.
	//
	// NOTE: both are STYLE properties in react-pdf, not props. The first attempt
	// passed them as props, which silently does nothing and measured as no change
	// at all.
	const style = [
		s.metaField,
		{ flexGrow: flex, maxLines: 1, textOverflow: "ellipsis" as const },
	];
	return value
		? h(Text, { style }, `${label} `, h(Text, { style: s.metaValue }, value))
		: h(Text, { style }, label);
}

function header(
	title: string,
	subtitle: string,
	fill?: RoleSheetFill,
): ReactNode {
	return h(
		View,
		{},
		// Brand line as a row so the club's own logo can sit opposite the product
		// name rather than stacking and pushing the form fields down — these
		// sheets are one page by design.
		h(
			View,
			{
				style: {
					flexDirection: "row",
					alignItems: "center",
					justifyContent: "space-between",
				},
			},
			h(Text, { style: s.brand }, "GAVELUP"),
			// Same light plate the HTML surfaces put behind the logo (see
			// `club-logo.tsx`), so the treatment is identical everywhere a club's
			// image appears. This page is white, so here it is invisible — it is
			// kept for consistency rather than effect, and so that a future dark
			// header on this sheet does not silently swallow a dark logo.
			fill?.logoDataUri
				? h(
						View,
						{
							style: {
								backgroundColor: "#fff",
								borderRadius: 3,
								padding: 3,
							},
						},
						h(Image, {
							src: fill.logoDataUri,
							style: { height: 26, maxWidth: 110, objectFit: "contain" },
						}),
					)
				: null,
		),
		h(Text, { style: s.title }, title),
		h(Text, { style: s.subtitle }, subtitle),
		h(
			View,
			{ style: s.metaRow },
			metaField("Club:", fill?.club, 1.7),
			metaField("Date:", fill?.date, 0.7),
			// The role-taker always writes their own name.
			metaField("Your name:", undefined, 1.1),
		),
	);
}

/**
 * One sheet as a bare PAGE, with no `Document` around it.
 *
 * Split out of `sheet` for the meeting packet (#589), which assembles several
 * sheets and several poster pages into ONE document — a `Document` per sheet
 * cannot be nested, so composing needed a seam at the page rather than at the
 * document. Every existing caller still goes through `sheet` below and gets
 * byte-identical output; this only makes the inner half reachable.
 */
function sheetPage(
	title: string,
	subtitle: string,
	body: ReactNode[],
	fill?: RoleSheetFill,
	key?: string,
): ReactNode {
	return h(
		Page,
		{ key, size: "LETTER", style: s.page },
		header(title, subtitle, fill),
		...body,
		h(Text, { style: s.footer, fixed: true }, TOASTMASTERS_DISCLAIMER),
	);
}

function sheet(
	title: string,
	subtitle: string,
	body: ReactNode[],
	fill?: RoleSheetFill,
): ReactNode {
	return h(Document, {}, sheetPage(title, subtitle, body, fill));
}

/**
 * A sheet of several pages in ONE `Document` (#1883). Page 1 carries the full
 * header; every later page gets a one-line "<title>, continued" heading
 * instead, so the title, club, date and logo print once. All pages carry the
 * footer disclaimer. Added beside `sheet` rather than changing every builder.
 */
function sheetPages(
	title: string,
	subtitle: string,
	pages: ReactNode[][],
	fill?: RoleSheetFill,
): ReactNode {
	return h(
		Document,
		{},
		...pages.map((body, i) =>
			i === 0
				? sheetPage(title, subtitle, body, fill, `p${i}`)
				: h(
						Page,
						{ key: `p${i}`, size: "LETTER", style: s.page },
						h(Text, { style: s.contTitle }, `${title}, continued`),
						...body,
						h(Text, { style: s.footer, fixed: true }, TOASTMASTERS_DISCLAIMER),
					),
		),
	);
}

// ---- The six sheets --------------------------------------------------------

/**
 * The Toastmaster's script (#719).
 *
 * The sheet that did not exist. #719's acceptance criterion 8 asked for "the
 * matching line on the Toastmaster's printed role sheet", and there was no such
 * sheet to add a line to: the other five all belong to functionaries, and the
 * person actually running the meeting — the one holding the room between every
 * segment, and now the one asked to introduce each speech's evaluator — had
 * only the agenda.
 *
 * So the sheet is built around the beat that motivated it. The pairing TABLE is
 * the half a script cannot carry: the agenda names each speech's evaluator, but
 * the Toastmaster reads it standing up, and a row to have already written the
 * pairing into is what makes the introduction land rather than being hunted for
 * mid-sentence.
 */
function toastmaster(fill?: RoleSheetFill): ReactNode {
	return sheet(
		"Toastmaster's script",
		"Host the meeting: open each segment, and introduce each speech's evaluator before the speech.",
		[
			...script(sheetScripts(fill?.roleNames).toastmaster),
			h(
				Text,
				{ key: "a", style: s.sectionTitle },
				"Speakers and their evaluators",
			),
			h(
				View,
				{ key: "b" },
				table(
					[
						{ label: "Speaker · speech", flex: 3 },
						{ label: "Evaluator", flex: 2 },
						{ label: "Objectives & time", flex: 2.4 },
					],
					// FOUR rows, not the Timer's ten. This table is the booked
					// speakers and nothing else — the Timer's log also absorbs Table
					// Topics respondents, evaluators and the functionary reports as
					// they happen, which is what its blank tail is for. No meeting on
					// record books more than three prepared speeches, and
					// `RENDER_CAPS.speakerRows` bounds the filled case at eight either
					// way; the rows this sheet does not spend go to the script above it
					// and the notes below, which is where a first-time Toastmaster
					// actually needs the room.
					filledRows(fill?.speakers ?? [], 4),
				),
			),
			h(Text, { key: "c", style: s.sectionTitle }, "Notes & announcements"),
			// FOUR ruled lines, and that is the whole remaining budget rather than a
			// round number. Measured against the "every role sheet fits on one page"
			// suite's worst fill — eight pre-filled speakers, an 80-character club
			// name and a club logo — this sheet is exactly full at four and spills at
			// five. A "Today's theme:" field sat here in the first draft and cost the
			// fifth line; it went because the script's opening cue already says the
			// theme is on the agenda, so the field asked the Toastmaster to copy out
			// something they are holding. Re-measure before adding anything; do not
			// assume there is slack, and do not assume there is none (the Ah-Counter's
			// sheet had nine rows of it — see `ahCounter`).
			h(View, { key: "c-lines" }, ...lines(4)),
		],
		fill,
	);
}

/**
 * The standard assignment windows printed on the Timer's sheet, held as MINUTES
 * so every printed column is derived rather than transcribed (#357): yellow is
 * the midpoint, and the qualifying window is the 30-second grace either side.
 */
/** The one assignment in the table a club can override (#443). Named so the
 *  lookup and the row it replaces cannot drift apart on a wording change. */
const TABLE_TOPICS_ASSIGNMENT = "Table Topics";

/**
 * The four rows, each with the `role_definitions.key` its timing rule belongs
 * to (#720).
 *
 * The KEY, not the printed label, is what decides the segment — `segmentFor` is
 * the one place that match happens, shared with the templated deck and the
 * printed agenda's grace line. Matching on `assignment === "Table Topics"` here
 * instead would have been a third statement of one rule, keyed on a display
 * string, which is the shape #720 exists to remove. `null` for the three rows
 * that are not a club-configurable segment: they are speeches as far as the
 * grace is concerned, which is exactly `segmentFor`'s default.
 */
const STANDARD_TIMING_WINDOWS: {
	assignment: string;
	roleKey: string | null;
	min: number;
	max: number;
}[] = [
	{ assignment: "Ice Breaker", roleKey: null, min: 4, max: 6 },
	{ assignment: "Prepared speech", roleKey: null, min: 5, max: 7 },
	{ assignment: "Evaluation", roleKey: null, min: 2, max: 3 },
	{
		assignment: TABLE_TOPICS_ASSIGNMENT,
		roleKey: TABLE_TOPICS_ROLE_KEY,
		min: 1,
		max: 2,
	},
];

/**
 * The Timer sheet's "Standard timing windows" table rows, as printed:
 * assignment · green · yellow · red · qualifying window.
 *
 * With a club's own Table Topics window (#443) that ONE row is replaced by it,
 * from `resolveTableTopicsMarks` — the same function the agenda's marks come
 * from, so the sheet and the row beside it cannot disagree about the midpoint.
 *
 * Its "Qualifies" cell is the same derivation as every other row's, with the
 * Table Topics segment: green to red + 0:30 (#1258, one rule, no club opt-out).
 * A club's own cap moves red; it does not change what "qualifies" means, so
 * the cell agrees with the grace sentence printed under the table and with
 * the "N+ disqualified" the deck states.
 *
 * The row for a club that has stated NOTHING used to keep the fully graced
 * standard window, `0:30–2:30`, on the ground that whether the standard Table
 * Topics window should be graced at all was a separate product question (#679).
 * #720 answered it: a response must reach the minimum to be eligible, so this
 * row is now derived with `"tableTopics"` and reads `1:00–2:30`. The committed
 * blanks change with it — the old cell told every club's Timer that a
 * 31-second answer was in the running for Best Table Topics.
 *
 * The three OTHER rows are byte-identical to before: the lower grace is dropped
 * for this one assignment and nothing else.
 */
export function standardTimingRows(
	tableTopicsLimits?: TableTopicsLimits | null,
): string[][] {
	const own = hasTableTopicsLimits(tableTopicsLimits)
		? resolveTableTopicsMarks(tableTopicsLimits)
		: null;
	return STANDARD_TIMING_WINDOWS.map(({ assignment, roleKey, min, max }) => {
		if (own && assignment === TABLE_TOPICS_ASSIGNMENT) {
			return [
				assignment,
				formatTimingClock(own.green),
				formatTimingClock(own.yellow),
				formatTimingClock(own.red),
				qualifyingWindowForMarks(own, "tableTopics")?.range ?? "",
			];
		}
		return [
			assignment,
			formatTimingClock(min),
			formatTimingClock((min + max) / 2),
			formatTimingClock(max),
			qualifyingWindow(min, max, segmentFor(roleKey))?.range ?? "",
		];
	});
}

function timer(fill?: RoleSheetFill): ReactNode {
	return sheet(
		"Timer's log",
		"Time each speaker and signal green / yellow / red at their windows.",
		[
			// BOTH halves take the club's window, or the sheet contradicts itself:
			// the table is what the Timer signals from and the script is what they
			// say out loud, and #443 shipped once with only the table wired.
			...script(sheetScripts(fill?.roleNames, fill?.tableTopicsLimits).timer),
			h(Text, { key: "a", style: s.sectionTitle }, "Standard timing windows"),
			h(
				Text,
				{ key: "b", style: s.note },
				"Confirm each speaker's assigned time before the meeting — projects vary.",
			),
			h(
				View,
				{ key: "c" },
				table(
					[
						{ label: "Assignment", flex: 2 },
						// The VALUES are bold in the printed agenda's own green / yellow /
						// red (`TimingTrio`, #1772) so the Timer's two papers look alike;
						// the headers keep the Timer-card colours they had.
						{
							label: "Green (min)",
							flex: 1,
							color: C.green,
							cellColor: GREEN,
							cellBold: true,
						},
						{
							label: "Yellow",
							flex: 1,
							color: C.yellow,
							cellColor: YELLOW,
							cellBold: true,
						},
						{
							label: "Red (max)",
							flex: 1,
							color: C.red,
							cellColor: RED,
							cellBold: true,
						},
						{ label: "Qualifies", flex: 1.6 },
					],
					standardTimingRows(fill?.tableTopicsLimits),
				),
			),
			h(
				Text,
				{ key: "c-grace", style: [s.note, { marginTop: 6 }] },
				// BOTH rules, because the table above holds both kinds of row and the
				// Timer reads this out loud (#720). One sentence about speeches sat
				// directly under a Table Topics cell that no longer obeys it.
				//
				// The closing clause names BOTH parties and says "its own window"
				// rather than "it". With two rules stated in front of it, "Outside
				// it" had two antecedents, and "a speaker" is not what a Table Topics
				// respondent is called — a wrong word in a line read aloud in a
				// meeting, which is the half of #720's AC 5 the printed cell cannot
				// carry.
				`${graceRuleSentence("speech")} ${graceRuleSentence(
					"tableTopics",
				)} Outside its own window, a speaker or respondent is out of the vote — say so in your report.`,
			),
			h(Text, { key: "d", style: s.sectionTitle }, "Timing log"),
			h(
				View,
				{ key: "e" },
				table(
					[
						{ label: "Speaker / role", flex: 3 },
						{ label: "Assigned time", flex: 2 },
						{ label: "Actual time", flex: 2 },
						{ label: "Color", flex: 1 },
					],
					// TEN rows, not the twelve this had before #509 (review finding).
					// A FILLED cell is ~2pt taller than a blank one (its line box
					// exceeds `td.minHeight`), so every pre-filled speaker eats
					// headroom, and the script block left almost none: five prepared
					// speakers — an ordinary meeting — spilled the sheet onto a second
					// page. Two fewer blank rows buys back enough for ten filled ones.
					// Rows are the right thing to spend: they are the cheapest part of
					// this sheet, and the Timer writes the rest of the meeting's items
					// in as they happen anyway.
					filledRows(fill?.speakers ?? [], 10),
				),
			),
		],
		fill,
	);
}

function ahCounter(fill?: RoleSheetFill): ReactNode {
	return sheet(
		"Ah-Counter's log",
		"Tally filler words and crutch phrases; report totals at the end.",
		[
			...script(sheetScripts(fill?.roleNames)["ah-counter"]),
			// Deliberately NOT pre-filled with the booked speakers (#509), and the
			// only sheet where that changed. The Ah-Counter listens to EVERYONE who
			// takes the floor — Table Topics respondents, evaluators, the Toastmaster,
			// the other functionaries — so three printed names invited three rows of
			// tallies and quietly excluded most of the meeting. Blank rows and a
			// column that says "Who spoke" ask the right question instead.
			//
			// The Timer's log keeps its pre-fill: those rows are ASSIGNMENTS with
			// booked times to compare against, not an audit of who talked.
			h(
				Text,
				{ key: "a-note", style: s.note },
				"Everyone who speaks, not just the prepared speakers — Table Topics, evaluations, and your fellow functionaries all count.",
			),
			// The term is opaque to anyone who has not held the role, and the sheet
			// is where a first-time Ah-Counter finds out what their job is (#587).
			// A column headed "Double clutch" with nothing explaining it is a column
			// that gets left blank.
			h(
				Text,
				{ key: "a-note-2", style: s.note },
				'A "double clutch" is a restart — the speaker begins a word or phrase, stops, and begins it again: "I— I think we should", "we should— we should go".',
			),
			h(
				View,
				{ key: "a" },
				table(
					[
						{ label: "Who spoke", flex: 2 },
						{ label: "Um / Ah", flex: 1 },
						{ label: "So", flex: 1 },
						{ label: "Like", flex: 1 },
						{ label: "And / But", flex: 1 },
						{ label: "You know", flex: 1 },
						// New in #587. Placed after the crutch phrases and before
						// "Other", because it is the same KIND of observation — something
						// heard and tallied — and putting it past "Other" would read as an
						// afterthought to a column that already means "anything else".
						//
						// flex 1, NOT 1.3. The wider column was spent on the HEADER and
						// bought nothing: "Double clutch" measures ~59.5pt at 9pt
						// Helvetica-Bold against the ~58pt a 1.3 column leaves, so it
						// wraps to two lines either way — while the extra 0.3 came out of
						// every sibling tally column (~58pt → ~51pt gross, ~50pt → ~42pt
						// writable). The rarest observation on the sheet would have taken
						// width from Um/Ah, the one a tally actually overflows.
						{ label: "Double clutch", flex: 1 },
						{ label: "Other", flex: 1 },
						{ label: "Total", flex: 1 },
					],
					// Still TWELVE rows. #587 added a ninth column and a second note and
					// paid for neither: measured against the "every role sheet fits on
					// one page" assertion (role-sheet-layout.test.ts), this sheet spills
					// at 24 blank rows and holds at 20, so there was ~9 rows of headroom
					// and nothing to trade. Recorded because the Timer's log next door
					// DID have to give up two rows in #509, which makes "adding to a
					// sheet costs rows" look like a rule here — it is a measurement, and
					// this sheet's answer is different. Re-measure, do not assume.
					blank(12),
				),
			),
		],
		fill,
	);
}

/**
 * The two halves of the Word of the Day tally (#965), in print order. Exported
 * so the test names the same headings the sheet prints rather than restating
 * them.
 */
export const WOD_TALLY_PARTS = [
	"Prepared speakers",
	"Table Topics speakers",
] as const;

/** Blank rows in EACH half of the tally. See `wodTally` for the budget. */
export const WOD_TALLY_ROWS = 5;

/** Ruled lines under each of the Grammarian's two free-text headings. */
const GRAMMARIAN_NOTE_LINES = 3;

/**
 * Printed lines the Word of the Day note may take on this sheet (#965 review).
 *
 * The note is user data capped at 500 characters, and unclamped it grows the
 * box it sits in: with the tally below it, a 200-character note put the sheet
 * on two pages with a logo, and 300 without one. Something on the page had to
 * give way to a long note, and it is the note, not the tally or the ruled
 * lines: those are where the Grammarian WRITES during the meeting, while the
 * note is a reminder of a definition that prints in full on the Word of the
 * Day poster. Two lines is roughly the first 180
 * characters, which is a whole definition for any ordinary word, and past it
 * the line ends in an ellipsis rather than silently dropping text. A third
 * line spills the logo case — see `wodTally` for the rest of the budget.
 */
export const WOD_NOTE_MAX_LINES = 2;

/**
 * The Word of the Day tally (#965): who used the word, split into prepared
 * speakers and Table Topics speakers.
 *
 * The Grammarian's report cue already says "Here is who used the Word of the
 * Day", and until this the sheet had nowhere to write it down — Table Topics
 * least of all, where the respondents are not on the agenda and a count kept in
 * the head is gone by the report.
 *
 * Blank rows with a "Who spoke" column, the Ah-Counter's pattern rather than
 * the Timer's pre-fill: the Table Topics half cannot be pre-filled (nobody knows
 * the respondents in advance), and pre-filling only the prepared half would make
 * two tables side by side different heights whenever a meeting books a speaker.
 *
 * Side by side rather than stacked, because a stacked pair costs a second header
 * row and a second heading's worth of height on a sheet that has to stay one
 * page. Five rows each; the two free-text sections below gave up two ruled
 * lines apiece (five to three) to pay for it, and the Word of the Day note
 * above is clamped to `WOD_NOTE_MAX_LINES`.
 *
 * Measured on the worst fill: an 80-character club name, a long date, a club
 * logo, a word at `RENDER_CAPS.word` and a note at `RENDER_CAPS.note` (500).
 * That holds one page. Six tally rows spills it, four note lines spills it,
 * and a third line of Word of the Day note spills it from a 200-character
 * note — so the slack is less than one printed line. The first measurement
 * here used a 63-character note and missed that; the gate now carries notes at
 * 200 and at the cap, with and without a logo. Pinned by "every role sheet
 * fits on one page"; re-measure before adding anything, do not assume.
 */
function wodTally(): ReactNode[] {
	const half = (part: string, i: number) =>
		h(
			View,
			{ key: i, style: { flexGrow: 1, flexBasis: 0 } },
			h(Text, { style: s.tallyPart }, part),
			table(
				[
					{ label: "Who spoke", flex: 2.2 },
					{ label: "Tally", flex: 1.6 },
					{ label: "Total", flex: 1 },
				],
				blank(WOD_TALLY_ROWS),
			),
		);
	return [
		h(Text, { key: "t", style: s.sectionTitle }, "Word of the Day tally"),
		h(
			Text,
			{ key: "t-note", style: s.note },
			"Mark a tick each time someone uses the word, in a prepared speech or a Table Topics answer.",
		),
		h(
			View,
			{ key: "t-grid", style: { flexDirection: "row", gap: 12 } },
			...WOD_TALLY_PARTS.map(half),
		),
	];
}

function grammarian(fill?: RoleSheetFill): ReactNode {
	return sheet(
		"Grammarian's log",
		"Introduce the Word of the Day and note memorable language.",
		[
			...script(sheetScripts(fill?.roleNames).grammarian),
			h(Text, { key: "a", style: s.sectionTitle }, "Word of the Day"),
			h(
				View,
				{ key: "b", style: s.box },
				h(
					View,
					{ style: s.wodRow },
					metaField("Word:", fill?.wod?.word),
					metaField("Part of speech:"),
				),
				h(
					Text,
					{
						style: {
							marginTop: 12,
							fontSize: 9,
							color: C.soft,
							// STYLE properties, not props: react-pdf ignores them as props
							// (see `metaField`). Pinned by the note-at-the-cap page fills.
							maxLines: WOD_NOTE_MAX_LINES,
							textOverflow: "ellipsis" as const,
						},
					},
					fill?.wod?.note
						? h(
								Text,
								{},
								"Meaning / how it was used: ",
								h(Text, { style: s.metaValue }, fill.wod.note),
							)
						: "Meaning / how it was used:",
				),
				h(View, { style: s.blankLine }),
			),
			...wodTally(),
			h(Text, { key: "c", style: s.sectionTitle }, "Good use of language"),
			h(View, { key: "c-lines" }, ...lines(GRAMMARIAN_NOTE_LINES)),
			h(Text, { key: "d", style: s.sectionTitle }, "Language to improve"),
			h(View, { key: "d-lines" }, ...lines(GRAMMARIAN_NOTE_LINES)),
		],
		fill,
	);
}

function award(title: string): ReactNode[] {
	return [
		h(Text, { key: `${title}-t`, style: s.sectionTitle }, title),
		h(
			View,
			{ key: `${title}-g` },
			table(
				[
					{ label: "Nominee", flex: 3 },
					{ label: "Tally", flex: 2 },
					{ label: "Total", flex: 1 },
				],
				blank(5),
			),
		),
		h(View, { key: `${title}-w`, style: s.winnerRow }, metaField("Winner:")),
	];
}

function ballotCounter(fill?: RoleSheetFill): ReactNode {
	return sheet(
		"Ballot / Vote Counter tally",
		"Collect and tally the votes for each award.",
		[
			...script(sheetScripts(fill?.roleNames)["ballot-counter"]),
			...award("Best Speaker"),
			...award("Best Evaluator"),
			...award("Best Table Topics"),
		],
		fill,
	);
}

/** One ticked-off line of the back-page checklist: an empty box and its text. */
function checkItem(text: string, key: string): ReactNode {
	return h(
		View,
		{ key, style: s.checkItem, wrap: false },
		h(View, { style: s.checkBox }),
		h(Text, { style: s.checkText }, text),
	);
}

/**
 * The General Evaluator's back page (#1883): a checklist for each part of the
 * meeting. Group headings that name a role use the club's own names (#520).
 */
export function generalEvaluatorChecklist(
	n: SheetRoleNames = CANONICAL_SHEET_ROLE_NAMES,
): { heading: string; items: string[] }[] {
	return [
		{
			heading: "Opening",
			items: [
				"Started at the posted time",
				"Guests were greeted and made welcome",
				"The room was ready before the start",
				"Members came ready for their roles",
			],
		},
		{
			heading: n.toastmaster_of_the_day,
			items: [
				"Explained how the meeting runs",
				"Set each speaker up with a clear introduction",
				"Kept the energy up between parts",
				"Handed over smoothly",
				"Handled surprises calmly",
			],
		},
		{
			heading: n.table_topics_master,
			items: [
				"Questions were clear and short",
				"Gave many people a turn, guests included",
				"Kept the part to its time",
				"Made it feel safe to try",
			],
		},
		{
			heading: `Speech ${n.evaluator}s`,
			items: [
				"Named specific strengths",
				"Gave at least one thing to try next",
				"Pointed to real moments in the speech",
				"Were kind and direct",
				"Kept to time",
			],
		},
		{
			heading: "Evaluation team",
			items: [
				"Explained their role at the start",
				"Did what the role asks",
				"Gave short, useful reports",
			],
		},
		{
			heading: "The meeting overall",
			items: [
				"The audience was attentive",
				"Members supported each other",
				"Little dead time",
				"Kept to the agenda's times",
				"Felt like a place to learn",
			],
		},
	];
}

/**
 * The General Evaluator's closing-evaluation outline (#1884): five prompts to
 * say, with blanks to fill in by hand, and the writing lines under each. Role
 * names use the club's own (#520). Exported so tests read the strings the
 * layout prints.
 */
export function GE_CLOSING_OUTLINE(
	n: SheetRoleNames = CANONICAL_SHEET_ROLE_NAMES,
): { prompt: string; lines: number }[] {
	return [
		{ prompt: "Overall, today's meeting was ______.", lines: 1 },
		{
			prompt: "A strength: ______ (who or what). It worked because ______.",
			lines: 2,
		},
		{ prompt: "Another strength: ______. It helped by ______.", lines: 2 },
		{
			prompt:
				"One thing to change: ______. Next time, let's ______, so that ______.",
			lines: 3,
		},
		{ prompt: `To our speech ${n.evaluator}s: ______.`, lines: 2 },
	];
}

/** The line that closes the evaluation and hands back (#1884). */
export function GE_CLOSING_LINE(
	n: SheetRoleNames = CANONICAL_SHEET_ROLE_NAMES,
): string {
	return `We're not aiming for a perfect meeting \u2014 just a better one each time. Back to you, ${n.toastmaster_of_the_day}.`;
}

/** The GE sheet's fixed row count, for evaluations and for reports (#1885). */
export const GE_ORDER_ROWS = 4;
const BLANK_RULE = "______";

/**
 * The lines printed under the GE's cues 2 and 3 (#1885): `1. B evaluates A`
 * (a missing side is a blank rule), then `Role: holder` per reporting
 * functionary; unused rows print blank, always GE_ORDER_ROWS of each. Exported so tests read the strings the layout prints.
 */
export function geOrderLines(order?: RoleSheetFill["evaluationOrder"]): {
	evaluations: string[];
	reports: string[];
} {
	const rows = (order?.evaluations ?? []).slice(0, GE_ORDER_ROWS);
	const reports = (order?.reports ?? []).slice(0, GE_ORDER_ROWS);
	return {
		evaluations: Array.from({ length: GE_ORDER_ROWS }, (_, i) => {
			const r = rows[i];
			return `${i + 1}. ${r?.evaluator ?? BLANK_RULE} evaluates ${r?.speaker ?? BLANK_RULE}`;
		}),
		reports: Array.from({ length: GE_ORDER_ROWS }, (_, i) => {
			const r = reports[i];
			return r ? `${r.role}: ${r.holder}` : `${BLANK_RULE}: ${BLANK_RULE}`;
		}),
	};
}

function generalEvaluator(fill?: RoleSheetFill): ReactNode {
	const groups = generalEvaluatorChecklist(fill?.roleNames).map((g, gi) =>
		h(
			View,
			{ key: `g${gi}` },
			h(Text, { style: s.checkGroup }, g.heading),
			...g.items.map((item, i) => checkItem(item, `g${gi}-${i}`)),
		),
	);
	const order = geOrderLines(fill?.evaluationOrder);
	const orderRows = (rows: string[], key: string) =>
		rows.map((r, i) => h(Text, { key: `${key}${i}`, style: s.orderRow }, r));
	return sheetPages(
		"General Evaluator notes",
		"Evaluate the meeting as a whole and lead the evaluation team.",
		[
			[
				...script(sheetScripts(fill?.roleNames)["general-evaluator"], {
					1: orderRows(order.evaluations, "ev"),
					2: orderRows(order.reports, "rp"),
				}),
				h(
					Text,
					{ key: "ce", style: s.sectionTitle },
					"Your closing evaluation",
				),
				h(
					Text,
					{ key: "ce-sub", style: s.note },
					"About 2\u20133 minutes, or the time on your agenda.",
				),
				...GE_CLOSING_OUTLINE(fill?.roleNames).map((p, i) =>
					h(
						View,
						{ key: `ce${i}`, wrap: false },
						h(Text, { style: s.cueWhen }, `${i + 1}. ${p.prompt}`),
						...lines(p.lines),
					),
				),
				h(
					Text,
					{ key: "ce-close", style: s.cueSay },
					`\u201c${GE_CLOSING_LINE(fill?.roleNames)}\u201d`,
				),
			],
			[
				h(Text, { key: "wt", style: s.sectionTitle }, "What to watch for"),
				h(
					Text,
					{ key: "wt-sub", style: s.note },
					"Tick what went well. Note what to change beside it.",
				),
				h(
					View,
					{ key: "cols", style: s.checkCols },
					h(View, { style: s.checkCol }, ...groups.slice(0, 3)),
					h(View, { style: s.checkCol }, ...groups.slice(3)),
				),
				h(Text, { key: "nt", style: s.sectionTitle }, "Notes"),
				h(
					Text,
					{ key: "nt-sub", style: s.note },
					"For each note: what happened \u00b7 why it mattered \u00b7 keep it or change it",
				),
				h(View, { key: "nt-lines" }, ...lines(6)),
			],
		],
		fill,
	);
}

/**
 * "green at 2:00, yellow at 2:30, red at 3:00" for a standard assignment.
 *
 * DERIVED from `standardTimingRows`, never transcribed — the same rule #357 set
 * for the printed columns, and it matters more here: the Timer reads these
 * numbers aloud while the table stating them sits on the same sheet, so a
 * transcribed copy would have one page contradicting itself. Reading the ROWS
 * rather than `STANDARD_TIMING_WINDOWS` is what carries a club's own window
 * (#443) into the spoken half too — the printed table took the override first
 * and the script did not, which is one page contradicting itself by a different
 * route. Throws on an unknown assignment rather than defaulting, because a
 * silent miss would put an invented time in someone's mouth.
 */
function signalSentence(
	assignment: string,
	tableTopicsLimits?: TableTopicsLimits | null,
): string {
	const row = standardTimingRows(tableTopicsLimits).find(
		(r) => r[0] === assignment,
	);
	if (row == null)
		throw new Error(`role-sheet script: no standard window for ${assignment}`);
	const [, green, yellow, red] = row;
	return `green at ${green}, yellow at ${yellow}, red at ${red}`;
}

/**
 * The role names the scripts SPEAK, resolved to whatever this club calls them
 * (#520).
 *
 * The scripts used to hardcode our canonical names while the printed agenda for
 * the same meeting resolved them through `clubRoleName` — so a club that renamed
 * Timer to "Timekeeper" got "Asks the Timekeeper to explain the timing" on the
 * agenda and "Timer, would you…" on the General Evaluator's sheet, two documents
 * in the same hand naming a role the club does not run. This is the thread #445,
 * #462 and #464 pulled everywhere else; the role sheets are the surface it never
 * reached.
 *
 * Keys are `role_definitions.key`. Only the roles the scripts actually name are
 * here — adding one means a script mentions it.
 */
export interface SheetRoleNames {
	timer: string;
	grammarian: string;
	ah_counter: string;
	vote_counter: string;
	general_evaluator: string;
	/** A speech evaluator — the role the Toastmaster now introduces before each
	 *  prepared speech (#719). Distinct from `general_evaluator`, which a club
	 *  may rename independently and often does. */
	evaluator: string;
	table_topics_master: string;
	toastmaster_of_the_day: string;
}

/**
 * Our names, used when there is no club to ask.
 *
 * That is the STATIC blanks (`scripts/build-role-sheets.ts`), which ship in
 * `public/role-sheets/` and serve every club — so they cannot adopt any one
 * club's vocabulary, and canonical is not a fallback there so much as the right
 * answer. Only the meeting-aware sheets adapt.
 */
export const CANONICAL_SHEET_ROLE_NAMES: SheetRoleNames = {
	timer: "Timer",
	grammarian: "Grammarian",
	ah_counter: "Ah-Counter",
	vote_counter: "Ballot Counter",
	general_evaluator: "General Evaluator",
	evaluator: "Evaluator",
	table_topics_master: "Table Topics Master",
	toastmaster_of_the_day: "Toastmaster",
};

/**
 * What each sheet's holder says, and when (#509).
 *
 * A FUNCTION of the club's role names since #520 — it was a module constant of
 * literal strings, which is what made the divergence above unavoidable.
 *
 * Exported so the tests can pin each line against the agenda cue it has to
 * agree with (#508). The pairs are the point: a Timer told one thing by the run
 * sheet and another by the paper in their hand is worse off than one told
 * nothing.
 */
export function sheetScripts(
	n: SheetRoleNames = CANONICAL_SHEET_ROLE_NAMES,
	tableTopicsLimits?: TableTopicsLimits | null,
): Record<RoleSheetKey, ScriptCue[]> {
	return {
		toastmaster: [
			{
				when: "When the President hands you the meeting",
				say: `Thank you, and welcome. I'm your ${n.toastmaster_of_the_day}. Our theme today is on your agenda — listen for it, and use it when you speak.`,
			},
			{
				when: "When you introduce the functionaries",
				// Names the Grammarian, and only the Grammarian, because the agenda
				// row this answers does the same: the Word of the Day is delivered at
				// this moment and nowhere else, while the rest of the functionaries
				// simply explain themselves. See the functionary-intro beat in
				// `agenda-runsheet.ts`, whose `{roles:…}` token lists whoever this
				// club actually runs.
				say: `Every meeting runs on the people counting, timing and listening. I'll ask each of them to explain their role — and our ${n.grammarian} will give us the Word of the Day.`,
			},
			{
				// The #719 beat, and the reason this sheet exists.
				//
				// The shared constant lands in the `when` rather than in the `say`,
				// and that is grammar rather than preference: `SPEECH_OBJECTIVES_ASK`
				// is third person ("asks for…") because its other reader is an agenda
				// ROW describing what the Toastmaster does, and no spoken sentence can
				// take it unbent. Bending it would mean a second copy of the same
				// English, which is precisely what `EVALUATION_TIMING_ASK` exists to
				// prevent. So the `when` quotes the agenda row verbatim — which is
				// also what the Toastmaster is looking at in the moment — and the
				// `say` is this sheet's own words for carrying it out. The Timer's
				// merged cue already has this shape: its `when` carries the shared
				// verb phrase and its `say` carries the derived numbers.
				when: `Before each prepared speech — your agenda row names that speech's ${n.evaluator} and ${SPEECH_OBJECTIVES_ASK}`,
				say: `Evaluating this speech is our ${n.evaluator}, named on your agenda. Before we begin — would you give us the objectives for this project, and the time our speaker is working to?`,
			},
			{
				when: "When the last prepared speech ends",
				say: `Thank you to our speakers. ${n.timer}, your report please — then we'll vote for Best Speaker.`,
			},
			{
				when: `When you hand the room to the ${n.table_topics_master}`,
				say: `Now the part nobody gets to prepare for. Our ${n.table_topics_master} will take us through Table Topics.`,
			},
			{
				when: "When you present the awards",
				say: `Our ${n.vote_counter} has the results. Please join me in congratulating today's winners.`,
			},
		],
		timer: [
			{
				when: "When you are introduced with the other functionaries",
				say: `I'm your ${n.timer}. I show a green card at your minimum time, yellow at the midpoint, and red at your maximum. When you see red, please begin to close.`,
			},
			{
				// One cue, not two. #508 has the Table Topics Master and the General
				// Evaluator each ask this at their own segment, but the Timer is looking
				// at ONE sheet in the moment and wants one place to read from — and the
				// merged form is what kept this sheet to a single page.
				when: `When the ${n.table_topics_master} or the ${n.general_evaluator} asks you to explain the timing`,
				say: `For Table Topics: ${signalSentence(
					TABLE_TOPICS_ASSIGNMENT,
					tableTopicsLimits,
				)}. For each evaluation: ${signalSentence("Evaluation")}.`,
			},
			{
				when: "When you are called for your report",
				say: "Here are the times. Anyone outside their qualifying window is not eligible for the vote.",
			},
		],
		"ah-counter": [
			{
				when: "When you are introduced with the other functionaries",
				// "and for repeated words" named the double clutch without naming it
				// (#587), so the sheet's newest column had no cue behind it. Says the
				// term now, since the Ah-Counter is about to report one.
				say: `I'm your ${n.ah_counter}. I listen for filler words — um, ah, so, like, you know — and for double clutches, where a word or phrase gets restarted, from everyone who speaks today, not just our prepared speakers.`,
			},
			{
				when: "When you are called for your report",
				say: "Here is what I counted. This is not a criticism — a pause is stronger than a filler, and noticing them is how we lose them.",
			},
		],
		grammarian: [
			{
				when: "When you are introduced, this is your moment to give the Word of the Day",
				say: `I'm your ${n.grammarian}. Our Word of the Day is on the board — please use it when you speak today. I'll also be listening for language worth repeating.`,
			},
			{
				when: "When you are called for your report",
				say: "Here is who used the Word of the Day, and some of the language that stood out.",
			},
		],
		"ballot-counter": [
			{
				when: "When you are introduced with the other functionaries",
				say: `I'm your ${n.vote_counter}. I'll collect your ballots after each voting segment — please write clearly, and hand them to me rather than calling out a name.`,
			},
			{
				when: "When you hand the results back",
				say: `The results are counted and sealed. I'll pass them to the ${n.toastmaster_of_the_day} for the awards.`,
			},
		],
		"general-evaluator": [
			{
				when: "When you take the room for the evaluation segment",
				say: `Thank you. I'm your ${n.general_evaluator}. I lead the evaluation team, and at the end I'll evaluate the meeting as a whole.`,
			},
			{
				when: "When you introduce the speech evaluators",
				// Same string the printed agenda puts in this officer's row — see
				// `EVALUATION_TIMING_ASK`. Not a copy of it.
				say: `Our evaluators will each give a spoken evaluation. ${n.timer}, would you ${EVALUATION_TIMING_ASK}?`,
			},
			{
				when: "When you call for the functionary reports",
				say: "Now the reports from our functionaries.",
			},
		],
	};
}

const BUILDERS: Record<RoleSheetKey, (fill?: RoleSheetFill) => ReactNode> = {
	toastmaster,
	timer,
	"ah-counter": ahCounter,
	grammarian,
	"ballot-counter": ballotCounter,
	"general-evaluator": generalEvaluator,
};

/**
 * Hard caps on the user-controlled values this layout renders (#519).
 *
 * `renderRoleSheetPdf` is reached by an UNAUTHENTICATED public GET that renders
 * a PDF per request (`no-store`), inside the one Node process that serves
 * everything else (ADR-0007). react-pdf lays out synchronously, so an oversized
 * value is not a slow response — it is the event loop, and therefore the whole
 * server, stopped. Measured on the pre-cap layout: a 50,000-character
 * Word-of-the-Day note took 3,596ms against an 87ms baseline, and 500 speaker
 * rows took 2,059ms.
 *
 * The caps are ~10x the largest value in real data (the longest `wod_definition`
 * on record is 50 characters, the longest club name 20, and no meeting has more
 * than 3 speaker slots), so nothing a club would actually type is truncated.
 *
 * `logoDataUri` is deliberately NOT capped here — it is bounded upstream by
 * `isDecodeSafe`/`MAX_LOGO_DIMENSION` in `role-sheets-pdf-logic.ts`, which is a
 * pixel bound rather than a string one. After this fix the logo decode is the
 * dominant per-request cost on this route (~130-160ms, re-decoded every time
 * because the route is `no-store`), so it is the next thing to look at if this
 * endpoint ever needs a lower floor.
 *
 * This is the SECOND of two layers and the load-bearing one, mirroring
 * `isDecodeSafe` on the logo path: schema `.max()` stops new oversized values
 * being stored, and this stops rows that predate the cap — including any an
 * importer, a migration, or a future write path puts there. Truncating is the
 * right failure, exactly as dropping an undecodable logo is: a sheet with an
 * elided note still prints, and the Timer still gets their log.
 */
export const RENDER_CAPS = {
	/** Club name. The header clamps to one line anyway; this bounds the string. */
	club: 120,
	/** Formatted date. Ours, not user input — capped defensively. */
	date: 60,
	// The two WOD fields read the SAME constant the write schema validates
	// against (`#/lib/wod-limits`), so a value the schema accepts can never be
	// silently elided when printed, and the two halves of this defence cannot
	// drift apart the way two hand-kept numbers would.
	word: WOD_LIMITS.word,
	note: WOD_LIMITS.definition,
	/** One `Name — "Speech title"` label. */
	speakerLabel: 160,
	/**
	 * One club role NAME, as spoken by a script (#520).
	 *
	 * These are unbounded user data — `role-definitions-logic.ts` validates only
	 * non-empty — and since #520 they are interpolated into sentences that print
	 * on a sheet with a pinned one-page budget, rendered by react-pdf inside this
	 * Node process. So they get the same treatment as every other club-controlled
	 * string reaching this renderer.
	 *
	 * 60, not `club`'s 120: a role name appears MID-SENTENCE, several times per
	 * sheet, so it costs wrapped lines rather than one clamped header row. 60 is
	 * still 4x the longest canonical name ("Table Topics Master", 19) and well
	 * past anything a club would type; the cap is a ceiling on cost, not a
	 * guess at intent.
	 */
	roleName: 60,
	/**
	 * Pre-filled log rows — EIGHT, the largest value that holds the one-page
	 * guarantee in BOTH the logo and no-logo cases.
	 *
	 * Chosen against that guarantee, not just against cost. `filledRows` pads to
	 * 10 but does not truncate, so each pre-filled speaker past the fold adds a
	 * row. Measured on the Timer's sheet, the densest of the five that existed
	 * when the measurement was taken:
	 *
	 *   speakers   no logo   with logo
	 *      8         1 page    1 page
	 *      9         1 page    2 pages   <- the club logo (#496) costs ~2 rows
	 *     10         1 page    2 pages
	 *
	 * The Toastmaster's script (#719) arrived after that table and takes these
	 * rows too (`filledRows(fill?.speakers ?? [], 4)`), so this cap bounds it as
	 * well — but the numbers above were NOT re-measured on it. Its own budget is
	 * recorded where it is spent, in `toastmaster`'s notes comment, against the
	 * same worst fill; and "every role sheet fits on one page" iterates
	 * `ROLE_SHEETS`, so the guarantee itself is gated for six sheets whichever
	 * one turns out to be tightest.
	 *
	 * Two earlier values were wrong for the same reason, each caught one review
	 * later: 24 (chosen for cost alone) and 10 (chosen against the no-logo
	 * measurement only). The logo is not an edge case — it is a shipped feature
	 * any club can turn on, so the bound has to hold with it present.
	 *
	 * The measurement above uses realistic labels. It does NOT hold for labels
	 * near `speakerLabel` (160): a long WRAPPABLE title takes two lines, so three
	 * such speakers can spill the sheet even at this cap. That is pre-existing —
	 * `cap` is a no-op below 160 and those rows rendered identically before this
	 * fix — and it is the row-height problem tracked for the print surface, not
	 * something a smaller row cap can solve.
	 *
	 * No meeting on record books more than 3 prepared speakers, so 8 is still
	 * ~2.7x the observed maximum; beyond it the Timer writes the remaining items
	 * in as they happen, which is how the log already works.
	 */
	speakerRows: 8,
} as const;

/**
 * Re-exported so this module's existing callers keep importing `cap` from here.
 *
 * The implementation moved to `#/lib/cap` in #522: the speaker-detail write
 * caps need the same code-point-safe truncation, and `#/lib/speaker-limits` is
 * client-safe — importing this `@react-pdf/renderer` module into it would pull
 * the PDF stack into the browser bundle.
 *
 * `renderRoleSheetPdf` uses it for the download FILENAME, which never passes
 * through `capFill`.
 */
export { cap };

/**
 * Apply `RENDER_CAPS` to a fill. Pure — the caller's object is never mutated,
 * because the fill is shared with the response's filename builder.
 */
export function capFill(fill: RoleSheetFill): RoleSheetFill {
	return {
		...fill,
		club: cap(fill.club, RENDER_CAPS.club),
		date: cap(fill.date, RENDER_CAPS.date),
		speakers: fill.speakers
			.slice(0, RENDER_CAPS.speakerRows)
			.map((s) => cap(s, RENDER_CAPS.speakerLabel)),
		evaluationOrder: fill.evaluationOrder && {
			evaluations: fill.evaluationOrder.evaluations
				.slice(0, GE_ORDER_ROWS)
				.map((e) => ({
					evaluator:
						e.evaluator == null
							? null
							: cap(e.evaluator, RENDER_CAPS.speakerLabel),
					speaker:
						e.speaker == null ? null : cap(e.speaker, RENDER_CAPS.speakerLabel),
				})),
			reports: fill.evaluationOrder.reports
				.slice(0, GE_ORDER_ROWS)
				.map((r) => ({
					role: cap(r.role, RENDER_CAPS.roleName),
					holder: cap(r.holder, RENDER_CAPS.speakerLabel),
				})),
		},
		wod: fill.wod && {
			word: cap(fill.wod.word, RENDER_CAPS.word),
			note:
				fill.wod.note == null
					? undefined
					: cap(fill.wod.note, RENDER_CAPS.note),
		},
		// Every value, not a listed subset: `SheetRoleNames` is a closed record, so
		// mapping it keeps a role added later capped by default rather than by
		// someone remembering. That is the opposite default from the one the canary
		// in `role-sheet-layout.test.ts` exists to catch.
		roleNames:
			fill.roleNames &&
			(Object.fromEntries(
				Object.entries(fill.roleNames).map(([k, v]) => [
					k,
					cap(v, RENDER_CAPS.roleName),
				]),
			) as unknown as SheetRoleNames),
	};
}

/**
 * Build the react-pdf `Document` for a role sheet. With `fill`, the header and
 * speaker rows are pre-filled; without it, the blank template is produced.
 *
 * Any caller that passes a `fill` gets it capped here, so the bound lives at the
 * single entry point rather than on whichever path someone remembered to guard.
 * `scripts/build-role-sheets.ts` passes no fill at all (the blank template), so
 * `capFill` correctly never runs there and the committed PDFs are unaffected.
 */
export function buildRoleSheetDoc(
	key: RoleSheetKey,
	fill?: RoleSheetFill,
): ReactNode {
	return BUILDERS[key](fill && capFill(fill));
}

/**
 * One sheet as its PAGES, for the meeting packet (#589, #1883).
 *
 * Unwraps the `Document` the builders return rather than duplicating the six
 * layouts — react-pdf documents cannot nest, and two copies of a sheet's layout
 * is exactly the drift this module exists to prevent (it was three divergent
 * copies of the print CSS until v1.8.4.0). The `Document`'s children are the
 * sheet's pages; taking them here keeps `sheet`/`sheetPage` private.
 *
 * Throws unless the sheet rendered exactly `ROLE_SHEETS[key].pages` pages: the
 * packet's page count and its duplex blanks are computed from that number, so a
 * sheet that quietly grew a page would print the wrong packet.
 *
 * Each page gets `${reactKey}-${i}`: they become siblings in an array — without
 * a key react-pdf renders them but React warns, and a warning in a PDF pipeline
 * is noise nobody reads.
 */
export function buildRoleSheetPages(
	key: RoleSheetKey,
	fill: RoleSheetFill | undefined,
	reactKey: string,
): ReactNode[] {
	const doc = BUILDERS[key](fill && capFill(fill)) as {
		props?: { children?: ReactNode };
	};
	const pages = Children.toArray(doc.props?.children).filter(isValidElement);
	if (pages.length === 0)
		throw new Error(`role sheet "${key}" rendered no page`);
	const expected = roleSheetByKey(key)?.pages;
	if (pages.length !== expected) {
		throw new Error(
			`role sheet "${key}" rendered ${pages.length} pages; ROLE_SHEETS says ${expected}`,
		);
	}
	return pages.map((page, i) =>
		// biome-ignore lint/suspicious/noArrayIndexKey: a fixed page list whose order is the print order
		cloneElement(page as ReactElement, { key: `${reactKey}-${i}` }),
	);
}
