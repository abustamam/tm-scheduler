/**
 * Render smoke tests for the shared role-sheet layout (#310, #311). Guarantees
 * every sheet renders to a valid PDF both blank (the static-template path) and
 * pre-filled (the meeting-aware path), and that the fill path tolerates more
 * speakers than the table has pre-drawn rows. This module has no #/db import, so
 * it renders directly without a database.
 */
import { renderToBuffer } from "@react-pdf/renderer";
import { describe, expect, it } from "vitest";
import { GREEN, RED, YELLOW } from "#/components/agenda/print-theme";
import { ROLE_SHEETS } from "#/data/role-sheets";
import type { AgendaSlot } from "#/lib/agenda-runsheet";
import {
	buildRunOfShow,
	EVALUATION_MARKS,
	EVALUATION_TIMING_ASK,
	expandRunSheet,
	SPEECH_OBJECTIVES_ASK,
	TABLE_TOPICS_MARKS,
} from "#/lib/agenda-runsheet";
import { TABLE_TOPICS_ROLE_KEY } from "#/lib/table-topics-limits";
import { formatTimingClock } from "#/lib/timing-window";
import { WOD_LIMITS } from "#/lib/wod-limits";
import {
	buildRoleSheetDoc,
	buildRoleSheetPages,
	CANONICAL_SHEET_ROLE_NAMES,
	capFill,
	GE_CLOSING_LINE,
	GE_CLOSING_OUTLINE,
	GE_ORDER_ROWS,
	geOrderLines,
	RENDER_CAPS,
	type RoleSheetFill,
	type RoleSheetKey,
	roleSheetByKey,
	type SheetRoleNames,
	sheetScripts,
	standardTimingRows,
	WOD_TALLY_PARTS,
	WOD_TALLY_ROWS,
} from "./role-sheet-layout";

const fill: RoleSheetFill = {
	club: "Harborlight Toastmasters",
	date: "Jul 22",
	speakers: ['Alice — "My Icebreaker"', "Bob", "Cara"],
	wod: { word: "ebullient", note: "cheerful and full of energy" },
};

/** Every string in a react-pdf element tree, in document order. */
function textOf(node: unknown): string[] {
	if (node == null || node === false) return [];
	if (typeof node === "string") return [node];
	if (Array.isArray(node)) return node.flatMap(textOf);
	const el = node as { props?: { children?: unknown } };
	return el.props ? textOf(el.props.children) : [];
}

async function isPdf(doc: ReturnType<typeof buildRoleSheetDoc>) {
	const buf = await renderToBuffer(doc as Parameters<typeof renderToBuffer>[0]);
	return {
		ok: buf.subarray(0, 5).toString("latin1") === "%PDF-",
		size: buf.length,
	};
}

describe("role-sheet layout (#311)", () => {
	for (const { key } of ROLE_SHEETS) {
		it(`renders "${key}" blank as a valid PDF`, async () => {
			const { ok, size } = await isPdf(buildRoleSheetDoc(key));
			expect(ok).toBe(true);
			expect(size).toBeGreaterThan(500);
		});

		it(`renders "${key}" pre-filled as a valid PDF`, async () => {
			const { ok, size } = await isPdf(buildRoleSheetDoc(key, fill));
			expect(ok).toBe(true);
			expect(size).toBeGreaterThan(500);
		});
	}

	it("tolerates more speakers than the table has pre-drawn rows", async () => {
		const many: RoleSheetFill = {
			...fill,
			speakers: Array.from({ length: 30 }, (_, i) => `Speaker ${i + 1}`),
		};
		const { ok } = await isPdf(buildRoleSheetDoc("timer", many));
		expect(ok).toBe(true);
	});

	it("resolves known keys and rejects unknown ones", () => {
		expect(roleSheetByKey("timer")?.title).toBe("Timer's log");
		expect(roleSheetByKey("nope")).toBeUndefined();
	});
});

// #507 — the Timer's sheet is the surface that shipped saying "Amber" while the
// live layout said "Yellow", because every test asserted `standardTimingRows()`
// DATA and none asserted the printed words. Walk the doc tree for them.
describe("Timer sheet prints yellow, never amber (#507)", () => {
	const words = textOf(buildRoleSheetDoc("timer")).join(" | ");

	it("uses yellow in the column header and the instruction", () => {
		expect(words).toContain("Yellow");
		expect(words).toContain("green / yellow / red");
	});

	it("says amber nowhere", () => {
		expect(words.toLowerCase()).not.toContain("amber");
	});
});

// The club logo shipped on this sheet with NO coverage: deleting the whole
// `fill?.logoDataUri ? Image : null` branch from header() left all 22 tests in
// this file green, because every one of them asserts either DATA or "is it a
// PDF" — the same blind spot #507 above was written for. These assert the
// rendered element tree.
describe("club logo on the role sheet (#496)", () => {
	/** Every element in a react-pdf tree, flattened. */
	function nodesOf(node: unknown): { props?: Record<string, unknown> }[] {
		if (node == null || node === false || typeof node === "string") return [];
		if (Array.isArray(node)) return node.flatMap(nodesOf);
		const el = node as { props?: Record<string, unknown> };
		if (!el.props) return [];
		return [el, ...nodesOf(el.props.children)];
	}

	const LOGO = "data:image/png;base64,AAAA";

	function nodes(withFill?: RoleSheetFill) {
		return nodesOf(buildRoleSheetDoc("timer", withFill));
	}

	function imageSources(withFill?: RoleSheetFill) {
		return nodes(withFill)
			.map((n) => n.props?.src)
			.filter((src): src is string => typeof src === "string");
	}

	function plates(withFill?: RoleSheetFill) {
		return nodes(withFill).filter((n) => {
			const style = n.props?.style as { backgroundColor?: string } | undefined;
			return style?.backgroundColor === "#fff";
		});
	}

	it("renders the club's logo when the fill carries one", () => {
		expect(imageSources({ ...fill, logoDataUri: LOGO })).toContain(LOGO);
	});

	it("renders no image at all when the fill has no logo", () => {
		expect(imageSources(fill)).toHaveLength(0);
		expect(imageSources()).toHaveLength(0);
	});

	it("backs the logo with a light plate, and only when there is a logo", () => {
		expect(plates({ ...fill, logoDataUri: LOGO })).toHaveLength(1);
		expect(plates(fill)).toHaveLength(0);
	});

	it("still renders a valid PDF with a logo present", async () => {
		const { ok } = await isPdf(
			buildRoleSheetDoc("timer", { ...fill, logoDataUri: LOGO }),
		);
		expect(ok).toBe(true);
	});

	// #496 AC5: "Page counts unchanged on the WOD poster and role sheets, with
	// and without a logo — counted from rendered PDF output, not eyeballed."
	// `isPdf` above only checks the %PDF- magic bytes, so a logo that pushed the
	// header tall enough to spill onto page 2 would still read as "a valid PDF".
	// This repo has shipped exactly that failure before: a missing print reset
	// added a blank second page and got past 6 test files, typecheck, lint and
	// two reviews, because print CSS has no gate here. Count the pages.
	async function pageCount(doc: ReturnType<typeof buildRoleSheetDoc>) {
		const buf = await renderToBuffer(
			doc as Parameters<typeof renderToBuffer>[0],
		);
		// Page objects are `/Type /Page`; the tree root is `/Type /Pages`, so the
		// negative lookahead is what keeps this from counting the container.
		return (buf.toString("latin1").match(/\/Type\s*\/Page(?![s])/g) ?? [])
			.length;
	}

	for (const { key, pages } of ROLE_SHEETS) {
		it(`"${key}" stays ${pages} page(s) whether or not the club has a logo`, async () => {
			const without = await pageCount(buildRoleSheetDoc(key, fill));
			const withLogo = await pageCount(
				buildRoleSheetDoc(key, { ...fill, logoDataUri: LOGO }),
			);
			expect(without).toBe(pages);
			expect(withLogo).toBe(without);
		});
	}
});

// #507 — the agenda now prints the same windows as coloured marks, so the two
// surfaces hold the same numbers in two places. Pin them together: whoever
// changes one gets a failure naming the other, instead of a Timer signalling at
// 2:30 while the agenda beside them prints something else.
describe("agenda marks agree with the Timer sheet's published windows (#507)", () => {
	const rows = standardTimingRows();
	const published = (assignment: string) =>
		rows.find((r) => r[0] === assignment);

	// Both cases go through a LITERAL, and that is the fix #679 asked for. The
	// pairing was previously stated as `sheet === formatTimingClock(MARKS.*)`,
	// which is relative to the very constant it guards: change `TABLE_TOPICS_MARKS`
	// to 3/4/5 and both sides move together, the test passes, and every printed
	// Timer sheet in the product now says something else. Comparing each side to
	// the same absolute triple keeps the agreement this block exists for AND
	// makes a drift that moves both surfaces at once fail — which is the one
	// defect a pure parity test cannot see (CLAUDE.md's parity trap).
	const clocks = (m: { green: number; yellow: number; red: number }) => [
		formatTimingClock(m.green),
		formatTimingClock(m.yellow),
		formatTimingClock(m.red),
	];

	it("evaluation", () => {
		expect(published("Evaluation")?.slice(1, 4)).toEqual([
			"2:00",
			"2:30",
			"3:00",
		]);
		expect(clocks(EVALUATION_MARKS)).toEqual(["2:00", "2:30", "3:00"]);
	});

	it("table topics", () => {
		expect(published("Table Topics")?.slice(1, 4)).toEqual([
			"1:00",
			"1:30",
			"2:00",
		]);
		expect(clocks(TABLE_TOPICS_MARKS)).toEqual(["1:00", "1:30", "2:00"]);
	});
});

// #357 — the Timer needs the qualifying window, not just the signal times.
describe("Timer sheet standard timing windows (#357)", () => {
	const rows = standardTimingRows();

	it("keeps the published green/yellow/red times, deriving yellow as the midpoint", () => {
		expect(rows).toContainEqual([
			"Prepared speech",
			"5:00",
			"6:00",
			"7:00",
			"4:30–7:30",
		]);
		expect(rows).toContainEqual([
			"Evaluation",
			"2:00",
			"2:30",
			"3:00",
			"1:30–3:30",
		]);
	});

	// #720 replaced this case. It used to assert `0:30–2:30` under the heading
	// "never prints a negative lower bound on a short assignment" — the clamp is
	// real and still tested (`timing-window.test.ts`), but this row was never the
	// place it could fire, and the number it pinned was the bug: it told the
	// Timer a 31-second Table Topics answer was eligible for the vote.
	it("floors the Table Topics row at green, with no grace below it", () => {
		expect(rows).toContainEqual([
			"Table Topics",
			"1:00",
			"1:30",
			"2:00",
			"1:00–2:30",
		]);
	});
});

// ---------------------------------------------------------------------------
// #443 — a club's own Table Topics window reaches the Timer.
//
// This is the surface the first cut of #443 left out, and leaving it out was
// worse than not shipping: the club printed an agenda row saying red at 2:30
// and stapled a Timer's sheet beside it saying red at 2:00, in one packet
// (`meeting-packet.ts` staples them), with a script telling the Timer to say
// the wrong number out loud.
//
// Every expected value below is ABSOLUTE. Stated as `formatTimingClock(
// resolveTableTopicsMarks(CLUB).yellow)` these would pass for every possible
// midpoint rule, including the one that put 1:30 on the sheet in the first
// place.
// ---------------------------------------------------------------------------
describe("a club's own Table Topics window on the Timer sheet (#443)", () => {
	/** MCF's printed rule: 1:00 minimum, 2:30 maximum. */
	const CLUB = { minSeconds: 60, maxSeconds: 150 };
	const clubFill: RoleSheetFill = { ...fill, tableTopicsLimits: CLUB };

	/** Every string in a react-pdf element tree. Duplicated from the #509 suite
	 *  below rather than hoisted, so neither block can be deleted by the other. */
	const wordsOf = (key: RoleSheetKey, f?: RoleSheetFill) =>
		textOf(buildRoleSheetDoc(key, f)).join(" | ");

	it("replaces the Table Topics row, and only that row", () => {
		const rows = standardTimingRows(CLUB);
		expect(rows).toContainEqual([
			"Table Topics",
			"1:00",
			"1:45",
			"2:30",
			// Green to red + 0:30 (#1258): the club's 2:30 cap plus the standard
			// grace is 3:00, and the deck beside this sheet projects "3:01+
			// disqualified".
			"1:00–3:00",
		]);
		// The other three are the standard windows, untouched — a club states a
		// Table Topics rule, not a speech rule.
		expect(rows).toContainEqual([
			"Prepared speech",
			"5:00",
			"6:00",
			"7:00",
			"4:30–7:30",
		]);
		expect(rows).toContainEqual([
			"Evaluation",
			"2:00",
			"2:30",
			"3:00",
			"1:30–3:30",
		]);
	});

	it("leaves the blank sheet on the standard window", () => {
		// The control, and it is load-bearing rather than decorative: the committed
		// PDFs in `public/role-sheets/` serve every club, so they cannot adopt one
		// club's rule. Without this, wiring the override unconditionally would look
		// identical to wiring it correctly.
		expect(standardTimingRows()).toEqual(standardTimingRows(null));
		expect(standardTimingRows()).toContainEqual([
			"Table Topics",
			"1:00",
			"1:30",
			"2:00",
			// Since #720 the blank sheet floors at green too. "Standard window"
			// means the standard MARKS, not the speech grace rule applied to them.
			"1:00–2:30",
		]);
	});

	it("moves the sentence the Timer reads ALOUD, not just the table", () => {
		const said = sheetScripts(CANONICAL_SHEET_ROLE_NAMES, CLUB)
			.timer.map((c) => c.say)
			.join(" | ");
		expect(said).toContain(
			"For Table Topics: green at 1:00, yellow at 1:45, red at 2:30",
		);
		// The evaluation half of the same sentence is NOT a per-club rule and must
		// not move with it.
		expect(said).toContain(
			"For each evaluation: green at 2:00, yellow at 2:30, red at 3:00",
		);
		// The number this replaced. Without a negative the assertion above passes
		// on a sheet that prints both.
		expect(said).not.toContain(
			"For Table Topics: green at 1:00, yellow at 1:30",
		);
	});

	it("prints both halves on the rendered sheet, from the fill", () => {
		// Through `buildRoleSheetDoc`, because the two functions above can each be
		// correct while the Timer sheet passes neither — which is exactly the bug
		// this feature already shipped once, one hop up from a correct function.
		const words = wordsOf("timer", clubFill);
		// The TABLE half, pinned on the one cell the script does not also say —
		// "2:30" alone would pass with the table reverted, since the spoken
		// sentence carries it too, and the two halves are wired separately.
		expect(words).toContain("1:00–3:00");
		expect(words).not.toContain("0:30–2:30");
		// The SPOKEN half.
		expect(words).toContain("green at 1:00, yellow at 1:45, red at 2:30");
		expect(words).not.toContain("green at 1:00, yellow at 1:30, red at 2:00");
		// And the blank sheet still says the standard thing.
		expect(wordsOf("timer")).toContain(
			"green at 1:00, yellow at 1:30, red at 2:00",
		);
	});

	it("ignores a window the renderers must not trust", () => {
		// `hasTableTopicsLimits` is the gate, and it is re-applied here rather than
		// assumed from the write path: a row predating the ceiling, or written by a
		// script, must not reach the Timer's card.
		for (const bad of [
			{ minSeconds: 60, maxSeconds: null },
			{ minSeconds: 150, maxSeconds: 60 },
			{ minSeconds: 60, maxSeconds: 601 },
			{ minSeconds: 60.5, maxSeconds: 150 },
		]) {
			expect(standardTimingRows(bad), JSON.stringify(bad)).toContainEqual([
				"Table Topics",
				"1:00",
				"1:30",
				"2:00",
				"1:00–2:30",
			]);
		}
	});
});

// ---------------------------------------------------------------------------
// #720 — the Timer's sheet said a 31-second Table Topics answer was eligible.
//
// TWO surfaces on one sheet, and they are wired separately: the "Qualifies"
// column the Timer signals from, and the note underneath that they READ ALOUD.
// #443 already shipped this sheet once with only the table wired, so both are
// asserted, through the rendered document rather than through the two functions
// that feed it.
// ---------------------------------------------------------------------------
describe("Table Topics eligibility on the Timer sheet (#720)", () => {
	const timerWords = (f?: RoleSheetFill) =>
		textOf(buildRoleSheetDoc("timer", f)).join(" | ");

	it("the Qualifies cell and the spoken rule agree, on the blank sheet", () => {
		const words = timerWords();
		// The cell.
		expect(words).toContain("1:00–2:30");
		expect(words).not.toContain("0:30–2:30");
		// The rule read aloud, stated for BOTH kinds of row in the table above it.
		expect(words).toContain(
			"A speech qualifies from 0:30 before green through 0:30 after red.",
		);
		expect(words).toContain(
			"A Table Topics response qualifies from green through 0:30 after red.",
		);
		// The old note said "Outside that window …" beside a table with two
		// different windows in it.
		expect(words).not.toContain("Outside that window");
	});

	it("says the same two things on a club's own sheet", () => {
		const words = timerWords({
			...fill,
			tableTopicsLimits: { minSeconds: 60, maxSeconds: 150 },
		});
		expect(words).toContain("1:00–3:00");
		expect(words).toContain(
			"A Table Topics response qualifies from green through 0:30 after red.",
		);
	});

	it("leaves the three speech rows graced", () => {
		// The control: dropping the grace everywhere would satisfy every
		// assertion above and disqualify a prepared speech that actually
		// qualifies — the error #357 exists to prevent, inverted.
		const words = timerWords();
		expect(words).toContain("4:30–7:30");
		expect(words).toContain("1:30–3:30");
	});
});

// ---------------------------------------------------------------------------
// #509 — every sheet carries a script its holder can read aloud, and the
// Ah-Counter stops being handed a list of the booked speakers.
//
// The existing suites above are SMOKE tests: "renders as a valid PDF, size >
// 500". Every one of them passes with the script block deleted, which is why
// these walk the element tree for the actual words — the same lesson #507 paid
// for when five PDFs shipped saying "Amber" past a green suite.
// ---------------------------------------------------------------------------
describe("role sheets carry a spoken script (#509)", () => {
	const wordsOf = (key: RoleSheetKey, f?: RoleSheetFill) =>
		textOf(buildRoleSheetDoc(key, f)).join(" | ");

	for (const { key } of ROLE_SHEETS) {
		it(`"${key}" prints a What to say block with every one of its cues`, () => {
			const words = wordsOf(key);
			expect(words).toContain("What to say");
			const cues = sheetScripts()[key];
			// A sheet with no cues would pass the "What to say" check vacuously.
			expect(cues.length).toBeGreaterThan(0);
			for (const c of cues) {
				expect(words).toContain(c.when);
				expect(words).toContain(c.say);
			}
		});
	}

	// The script is read ALOUD off a sheet that also prints the numbers as a
	// table. Transcribing them into the prose would let one page contradict
	// itself, which is the failure #357 removed from the columns.
	it("derives the Timer's spoken times from the published windows, never transcribing them", () => {
		const words = wordsOf("timer");
		for (const assignment of ["Table Topics", "Evaluation"]) {
			const row = standardTimingRows().find((r) => r[0] === assignment);
			expect(row).toBeDefined();
			const [, green, yellow, red] = row as string[];
			expect(words).toContain(
				`green at ${green}, yellow at ${yellow}, red at ${red}`,
			);
		}
	});

	// #508 put these cues on the printed agenda. The sheet in the holder's hand
	// has to say the same thing, or one person is told two different things.
	// #508 put these cues on the printed agenda. The sheet in the holder's hand
	// has to say the same thing, or one person is told two different things.
	//
	// These read the REAL run sheet. The first version compared `sheetScripts`
	// to hardcoded literals — two copies of the same English, one surface checked
	// against itself — and review caught it by rewording the agenda cue and
	// watching all 41 tests stay green. Beats are located STRUCTURALLY (by the
	// gate they set, by their marks) rather than by matching their prose, so the
	// lookup itself cannot go stale when the wording changes.
	describe("agrees with the agenda cues it answers (#508)", () => {
		const template = buildRunOfShow({ geIntroducesFunctionaries: false });

		it("speaks the same evaluation-timing ask the agenda prints", () => {
			// The only beat carrying `alsoRequiresAnyOf` is the evaluation-timing
			// cue — a structural handle, so this does not break on a reword.
			const beat = template.filter((b) => b.alsoRequiresAnyOf != null);
			expect(beat).toHaveLength(1);
			expect(beat[0].detail).toContain(EVALUATION_TIMING_ASK);

			// The GE's sheet and the agenda row read the SAME exported constant, so a
			// reword moves both together or fails to compile.
			const ge = sheetScripts()
				["general-evaluator"].map((c) => c.say)
				.join(" ");
			expect(ge).toContain(EVALUATION_TIMING_ASK);

			// The Timer answers that ask. Its cue is deliberately merged (it also
			// covers the Table Topics Master's ask), so it carries the shared verb
			// phrase rather than the whole constant.
			const timerWhen = sheetScripts()
				.timer.map((c) => c.when)
				.join(" | ");
			expect(timerWhen).toContain("explain the timing");
			expect(
				sheetScripts()
					.timer.map((c) => c.say)
					.join(" | "),
			).toContain("For each evaluation:");
		});

		// #719's acceptance criterion 8: the Toastmaster now has a sheet, and the
		// line on it must be the SAME instruction the agenda row carries rather
		// than a second copy of the same English. `EVALUATION_TIMING_ASK` above is
		// the pattern; this is the pair it was a pattern for.
		it("speaks the same speech-objectives ask the agenda prints", () => {
			// Structural, like every lookup in this describe: `preamble` is set on
			// exactly one beat in the whole run of show, so a reword of the row
			// cannot send this hunting for prose that has moved.
			const preambles = template.flatMap((b) =>
				"preamble" in b && b.preamble != null ? [b.preamble] : [],
			);
			expect(preambles).toHaveLength(1);
			expect(preambles[0].detail).toContain(SPEECH_OBJECTIVES_ASK);

			// The sheet and the row read the SAME exported constant, so a reword
			// moves both together or fails to compile. Asserted on the RENDERED
			// document, not on `sheetScripts`: a builder that stopped calling
			// `script()` would leave the strings correct and the page blank — the
			// #319 shape this file's own #520 suite was rewritten for.
			expect(wordsOf("toastmaster")).toContain(SPEECH_OBJECTIVES_ASK);
		});

		// The control for the pair above. Both assertions there are "contains",
		// which pass for any constant long enough to be distinctive — including one
		// reworded down to a word the surrounding prose happens to use. Pin that
		// the sheet does not merely echo the ask but carries the other half of the
		// beat too, in its own words: WHO is being introduced, which is the thing
		// the room could not hear before #719.
		it("introduces the evaluator as well as asking for the objectives", () => {
			const words = wordsOf("toastmaster");
			expect(words).toContain("Evaluating this speech is our Evaluator");
			expect(words).toContain("Before each prepared speech");
		});

		// The lookup is by ROLE KEY, not by `b.marks === TABLE_TOPICS_MARKS` (#679).
		// Reference equality only ever worked by accident: `resolveTableTopicsMarks`
		// returns the shared constant OBJECT on its fallback branch and a fresh
		// literal on the club-window branch, so the old filter silently meant "the
		// default-club beat" and returned NOTHING for the club the whole feature
		// exists for. `TABLE_TOPICS_ROLE_KEY` is the handle named for exactly this —
		// two derivations having to agree which row is the Table Topics segment —
		// and `flex` stays in the predicate because it is what distinguishes the
		// segment from the Table Topics Master's other beats.
		const tableTopicsSegment = (beats: typeof template) =>
			beats.filter(
				(b) =>
					b.kind === "role" &&
					b.flex === true &&
					b.roleKey === TABLE_TOPICS_ROLE_KEY,
			);

		it("has the Timer ready for the Table Topics ask the agenda makes", () => {
			const [segment] = tableTopicsSegment(template);
			expect(segment).toBeDefined();
			expect(segment.detail).toContain("to explain the timing");

			const says = sheetScripts()
				.timer.map((c) => c.say)
				.join(" | ");
			expect(says).toContain("For Table Topics:");
			expect(says).toContain("For each evaluation:");
		});

		it("finds the same segment for a club that states its own window", () => {
			// The half the reference-equality lookup could not reach, and the reason
			// the change above is a fix rather than a tidy-up: with MCF's window the
			// beat's marks are a fresh object, so the old predicate matched nothing
			// and this whole case was unwritable. ABSOLUTE minutes.
			const own = buildRunOfShow({
				geIntroducesFunctionaries: false,
				tableTopicsLimits: { minSeconds: 60, maxSeconds: 150 },
			});
			const [segment] = tableTopicsSegment(own);
			expect(segment).toBeDefined();
			expect(segment.kind === "role" && segment.marks).toEqual({
				green: 1,
				yellow: 1.75,
				red: 2.5,
			});
			// Exactly one, on the CLUB-WINDOW build this case is about — asserted
			// against `own`, not the default-window `template` above it, which the
			// sibling case already covers and which cannot see a beat that only the
			// club branch emits.
			expect(tableTopicsSegment(own)).toHaveLength(1);
		});

		it("has the Grammarian give the Word of the Day where the agenda says", () => {
			// Expand against a real club so this reads the RESOLVED row, tokens and
			// fallbacks included, not the template string.
			const club: AgendaSlot[] = [
				{
					id: "tm",
					roleKey: "toastmaster_of_the_day",
					roleName: "Toastmaster of the Day",
					category: "leadership",
					assigneeName: "Faisal",
				},
				{
					id: "gr",
					roleKey: "grammarian",
					roleName: "Grammarian",
					category: "functionary",
					assigneeName: "Gina",
				},
			].map((x) => ({
				isSpeakerRole: false,
				slotIndex: 0,
				speechTitle: null,
				projectLevel: null,
				minMinutes: null,
				maxMinutes: null,
				evaluatesSlotId: null,
				evaluates: null,
				...x,
			})) as AgendaSlot[];
			const intro = expandRunSheet(club).find((r) =>
				r.detail.includes("; each explains their role"),
			);
			expect(intro?.detail).toContain("Word of the Day");

			const [first] = sheetScripts().grammarian;
			expect(first.when).toContain("Word of the Day");
			expect(first.say).toContain("Word of the Day");
		});
	});
});

describe("the Ah-Counter is not handed the booked speakers (#509)", () => {
	const named = (key: RoleSheetKey) =>
		textOf(buildRoleSheetDoc(key, fill)).join(" | ");

	it("prints none of the speaker names, even when the fill carries them", () => {
		const words = named("ah-counter");
		for (const speaker of fill.speakers) expect(words).not.toContain(speaker);
	});

	it("says plainly that it covers everyone who speaks", () => {
		expect(named("ah-counter")).toContain("not just the prepared speakers");
	});

	it("asks 'Who spoke', not 'Speaker'", () => {
		const words = named("ah-counter");
		expect(words).toContain("Who spoke");
	});

	/**
	 * The double-clutch column and the sentence that explains it (#587).
	 *
	 * BOTH, in one test, because either alone is the bug. A column headed
	 * "Double clutch" with nothing defining it is a column a first-time
	 * Ah-Counter leaves blank — the term is opaque to anyone who has not held the
	 * role, which is exactly who picks this sheet up. A definition with no column
	 * has nowhere to write the tally.
	 */
	it("gives the Ah-Counter a double-clutch column and says what one is", () => {
		const words = named("ah-counter");
		expect(words).toContain("Double clutch");
		expect(words).toContain('A "double clutch" is a restart');
		// The spoken cue names it too, so the sheet and the words read off it
		// agree — the pairing `sheetScripts` exists to keep (#509). It used to
		// say "repeated words", gesturing at the thing without naming it.
		expect(words).toContain("double clutches");
		expect(words).not.toContain("and for repeated words");
	});

	// The other half of the decision: the Timer's log DOES keep its pre-fill,
	// because those rows are assignments with booked times, not an audit of who
	// talked. Without this, "drop the pre-fill" could be over-applied and no test
	// would notice.
	it("leaves the Timer's log pre-filled", () => {
		const words = named("timer");
		for (const speaker of fill.speakers) expect(words).toContain(speaker);
	});
});

describe("the Grammarian tallies Word of the Day usage, Table Topics included (#965)", () => {
	const words = (key: RoleSheetKey, f?: RoleSheetFill) =>
		textOf(buildRoleSheetDoc(key, f));

	type El = { props?: { children?: unknown } };
	const kids = (el: El): El[] =>
		([] as unknown[])
			.concat(el.props?.children ?? [])
			.filter((c): c is El => c != null && typeof c === "object");
	function elementsOf(node: unknown): El[] {
		if (node == null || typeof node !== "object") return [];
		if (Array.isArray(node)) return node.flatMap(elementsOf);
		const el = node as El;
		return el.props ? [el, ...kids(el).flatMap(elementsOf)] : [];
	}

	/**
	 * The rendered body rows under one half's heading, each as its cells' text.
	 * Read off the element tree rather than off `WOD_TALLY_ROWS`, so the count
	 * is what the sheet PRINTS: the half is a View whose first child is the
	 * heading Text and whose second is `table()` — a header row, then the body.
	 */
	function bodyRows(part: string, f?: RoleSheetFill): string[][] {
		const half = elementsOf(buildRoleSheetDoc("grammarian", f)).find((el) => {
			const [first] = kids(el);
			return first?.props?.children === part;
		});
		if (half == null) throw new Error(`no tally half headed "${part}"`);
		const [, tbl] = kids(half);
		const [, ...rows] = kids(tbl);
		return rows.map((row) => kids(row).map((cell) => textOf(cell).join("")));
	}

	it("prints exactly the two halves, prepared speakers then Table Topics", () => {
		expect(WOD_TALLY_PARTS).toEqual([
			"Prepared speakers",
			"Table Topics speakers",
		]);
		for (const f of [undefined, fill]) {
			const text = words("grammarian", f);
			expect(text).toContain("Word of the Day tally");
			expect(
				text.filter((t) => (WOD_TALLY_PARTS as readonly string[]).includes(t)),
			).toEqual(["Prepared speakers", "Table Topics speakers"]);
		}
	});

	it("gives each half a name column and a tally column", () => {
		const text = words("grammarian");
		// One header row per half: each column label appears exactly twice.
		for (const label of ["Who spoke", "Tally", "Total"]) {
			expect(text.filter((t) => t === label)).toHaveLength(2);
		}
	});

	it("draws the same number of blank rows to write in, in each half", () => {
		for (const part of WOD_TALLY_PARTS) {
			for (const f of [undefined, fill]) {
				const rows = bodyRows(part, f);
				expect(rows).toHaveLength(WOD_TALLY_ROWS);
				expect(rows.length).toBeGreaterThanOrEqual(4);
				// Blank, three cells each: nothing pre-filled, no booked speaker.
				for (const row of rows) expect(row).toEqual(["", "", ""]);
			}
		}
	});

	it("does not pre-fill the tally with the booked speakers", () => {
		const text = words("grammarian", fill).join(" | ");
		for (const speaker of fill.speakers) expect(text).not.toContain(speaker);
	});

	it("puts the tally on no other sheet", () => {
		for (const { key } of ROLE_SHEETS) {
			if (key === "grammarian") continue;
			expect(words(key, fill)).not.toContain("Word of the Day tally");
		}
	});
});

// ---------------------------------------------------------------------------
// Page count. These are HANDHELD sheets — one page each is the product, not a
// detail. Adding the "What to say" block (#509) silently pushed three of the
// five onto a second page, and nothing caught it: the smoke tests above assert
// "valid PDF, size > 500", which a two-page PDF satisfies comfortably. It took
// rendering them and counting by hand to notice.
//
// Reads the page tree's `/Count`, so it measures the real rendered output
// rather than anything the layout claims about itself. Related: #502 wants this
// same harness for the printed agenda, which has the same blind spot.
// ---------------------------------------------------------------------------
describe("every role sheet renders the page count its registry entry says", () => {
	async function pageCount(
		doc: ReturnType<typeof buildRoleSheetDoc>,
	): Promise<number> {
		const buf = await renderToBuffer(
			doc as Parameters<typeof renderToBuffer>[0],
		);
		const m = buf.toString("latin1").match(/\/Count\s+(\d+)/);
		if (m == null) throw new Error("no /Count in the PDF page tree");
		return Number(m[1]);
	}

	// Fills chosen for the values that are USER DATA and therefore unbounded.
	// The first version of this suite ran only the narrow `fill` above (24-char
	// club) and reported green while a 34-character club name — "Sunrise
	// Speakers Toastmasters Club", an ordinary length — already put the Timer's
	// sheet on two pages. A one-page guarantee tested at one width is not a
	// guarantee.
	const FILLS: { label: string; fill?: RoleSheetFill }[] = [
		{ label: "blank template", fill: undefined },
		{ label: "typical fill", fill },
		{
			label: "long club name",
			fill: { ...fill, club: "Sunrise Speakers Toastmasters Club" },
		},
		{
			label: "absurd club name",
			fill: { ...fill, club: "C".repeat(80) },
		},
		{
			// The speaker COUNT axis, added after the adversarial pass found the
			// original matrix stopped at four and the sheet spilled at five. The
			// driver is not label width — five single-letter names spilled it too —
			// it is that a filled cell is taller than a blank one.
			label: "ten speakers with speech titles",
			fill: {
				...fill,
				speakers: Array.from(
					{ length: 10 },
					(_, i) => `Speaker ${i + 1} — "A Speech Title"`,
				),
			},
		},
		{
			label: "four speakers with speech titles",
			fill: {
				...fill,
				speakers: [
					'Alice — "My Icebreaker"',
					'Bob — "Why We Run"',
					'Cara — "The Long Road Home"',
					'Dev — "Ten Minutes"',
				],
			},
		},
		{
			// Every unbounded field at once, PLUS the club logo #496 added to these
			// sheets. Landing #496 and #509 in either order leaves this cross-product
			// untested by both sides: #496's logo tests use a three-speaker fixture,
			// and #509's hostile fills carried no logo. The combination spilled the
			// Timer's sheet, and neither suite saw it.
			//
			// EIGHT speakers here, not ten, and that is the honest bound: the logo
			// costs roughly two log rows of headroom, and past eight the rows come
			// from the speakers themselves so no blank-row budget can absorb them.
			// Eight booked prepared speeches is already past any real meeting; the
			// ten-speaker fill below still pins the no-logo case.
			label: "everything at once, with a club logo",
			fill: {
				club: "C".repeat(80),
				date: "Wednesday, July 22, 2026",
				logoDataUri:
					"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
				speakers: Array.from(
					{ length: 8 },
					(_, i) => `Speaker ${i + 1} — "A Speech Title"`,
				),
				wod: {
					word: "ebullient",
					note: "cheerful and full of energy, used well by three speakers today",
				},
			},
		},
		{
			// A Word of the Day note at the length the write schema ACCEPTS
			// (#965 review). The "everything at once" fills carry a ~63-character
			// note, and the Grammarian's tally was measured against that: it
			// fit, and a 250-character note — well inside what an officer may
			// save — put the sheet on two pages. The cap, not a typical value,
			// is the honest bound for user data.
			label: "Word of the Day note at the cap, with a club logo",
			fill: {
				club: "C".repeat(80),
				date: "Wednesday, July 22, 2026",
				logoDataUri:
					"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
				speakers: [],
				wod: {
					word: "w".repeat(RENDER_CAPS.word),
					note: "word ".repeat(RENDER_CAPS.note / 5),
				},
			},
		},
		{
			// A mid length as well as the cap: 200 characters already spilled the
			// sheet with a logo before the note was clamped, so a gate only at
			// 500 would not show where the budget actually runs out.
			label: "Word of the Day note at 200 characters, with a club logo",
			fill: {
				...fill,
				club: "C".repeat(80),
				logoDataUri:
					"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
				wod: { word: "ebullient", note: "word ".repeat(40) },
			},
		},
		{
			label: "Word of the Day note at 200 characters, no logo",
			fill: { ...fill, wod: { word: "ebullient", note: "word ".repeat(40) } },
		},
		{
			label: "Word of the Day note at the cap, no logo",
			fill: {
				...fill,
				wod: { word: "ebullient", note: "word ".repeat(RENDER_CAPS.note / 5) },
			},
		},
		{
			// Every unbounded field at once, which is the case no single-variable
			// fixture catches.
			label: "everything at once",
			fill: {
				club: "C".repeat(80),
				date: "Wednesday, July 22, 2026",
				speakers: [
					'Alice — "My Icebreaker"',
					'Bob — "Why We Run"',
					'Cara — "The Long Road Home"',
					'Dev — "Ten Minutes"',
				],
				wod: {
					word: "ebullient",
					note: "cheerful and full of energy, used well by three speakers today",
				},
			},
		},
	];

	// protects=the printed page count of every sheet under every fill, read from
	// the rendered PDF's /Count; fails_when=a sheet spills onto an extra page, or
	// the General Evaluator's checklist collapses back to one, or the registry's
	// `pages` is edited without the layout (or vice versa); no_claim=that the
	// content on each page is right (the tests below read it), and the fills are
	// hand-picked long values, not every possible user string.
	for (const { key, pages } of ROLE_SHEETS) {
		for (const { label, fill: f } of FILLS) {
			it(`"${key}" is ${pages} page(s) — ${label}`, async () => {
				expect(await pageCount(buildRoleSheetDoc(key, f))).toBe(pages);
			});
		}
	}

	// protects=the registry's page counts (only the GE is two pages), which the
	// packet's page arithmetic and duplex blanks read; fails_when=a sheet's
	// `pages` changes without this list; no_claim=that the layout renders that
	// many pages (the per-fill test above does).
	it("only the General Evaluator's sheet is two pages", () => {
		expect(
			Object.fromEntries(ROLE_SHEETS.map((r) => [r.key, r.pages])),
		).toEqual({
			toastmaster: 1,
			timer: 1,
			"ah-counter": 1,
			grammarian: 1,
			"ballot-counter": 1,
			"general-evaluator": 2,
		});
	});
});

/** A club that renamed its roles (#520); shared by the script and GE tests. */
const RENAMED = {
	...CANONICAL_SHEET_ROLE_NAMES,
	timer: "Timekeeper",
	grammarian: "Wordsmith",
	general_evaluator: "Lead Evaluator",
	evaluator: "Coach",
	table_topics_master: "Topics Host",
	vote_counter: "Teller",
	toastmaster_of_the_day: "Host",
};

describe("General Evaluator back-page checklist (#1883)", () => {
	const CHECKLIST = [
		"Started at the posted time",
		"Guests were greeted and made welcome",
		"The room was ready before the start",
		"Members came ready for their roles",
		"Explained how the meeting runs",
		"Set each speaker up with a clear introduction",
		"Kept the energy up between parts",
		"Handed over smoothly",
		"Handled surprises calmly",
		"Questions were clear and short",
		"Gave many people a turn, guests included",
		"Kept the part to its time",
		"Made it feel safe to try",
		"Named specific strengths",
		"Gave at least one thing to try next",
		"Pointed to real moments in the speech",
		"Were kind and direct",
		"Kept to time",
		"Explained their role at the start",
		"Did what the role asks",
		"Gave short, useful reports",
		"The audience was attentive",
		"Members supported each other",
		"Little dead time",
		"Kept to the agenda's times",
		"Felt like a place to learn",
	];
	/** Each text node on page i, so a heading can be matched whole. */
	const pageNodes = (i: number, f?: RoleSheetFill) =>
		textOf(buildRoleSheetPages("general-evaluator", f, "t")[i]);
	const pageText = (i: number, f?: RoleSheetFill) =>
		pageNodes(i, f).join(" | ");

	// protects=the back page carries all 26 checklist items, the six group
	// headings and the Notes block; fails_when=an item or heading is dropped,
	// reworded, or moved to the front page; no_claim=layout (checkbox drawing,
	// column balance), which only the rendered-page-count test and a look cover.
	it("page 2 prints all 26 items, the six headings and the Notes block", () => {
		expect(CHECKLIST).toHaveLength(26);
		const back = pageText(1);
		for (const item of CHECKLIST) expect(back).toContain(item);
		// Whole text nodes: "Toastmaster" also appears inside the footer's
		// "Toastmasters International", so a substring match could not fail.
		const nodes = pageNodes(1);
		for (const heading of [
			"Opening",
			"Toastmaster",
			"Table Topics Master",
			"Speech Evaluators",
			"Evaluation team",
			"The meeting overall",
			"What to watch for",
			"Tick what went well. Note what to change beside it.",
			"Notes",
			"For each note: what happened \u00b7 why it mattered \u00b7 keep it or change it",
			"General Evaluator notes, continued",
		]) {
			expect(nodes).toContain(heading);
		}
		// The header prints on page 1 only.
		expect(back).not.toContain("GAVELUP");
		expect(pageText(0)).toContain("GAVELUP");
	});

	// protects=the club's own role names in the checklist headings (#520);
	// fails_when=a heading keeps our canonical name after the club renamed the
	// role; no_claim=the Opening/Evaluation team/overall headings, which name no
	// role and so are fixed.
	it("page 2's headings use the club's own role names", () => {
		// Whole text nodes: "Host" is also a substring of "Topics Host", so only
		// an exact node proves the Toastmaster heading itself was renamed.
		const nodes = pageNodes(1, { ...fill, roleNames: RENAMED });
		expect(nodes).toContain("Host");
		expect(nodes).toContain("Topics Host");
		expect(nodes).toContain("Speech Coachs");
		expect(nodes).not.toContain("Toastmaster");
		expect(nodes).not.toContain("Table Topics Master");
		expect(nodes).not.toContain("Speech Evaluators");
	});

	// protects=page 1 no longer carries the three blocks the checklist replaced;
	// fails_when=any of the three headings is still printed on the front;
	// no_claim=that page 1 keeps its other blocks (the one-page budget test and
	// the script tests do).
	it("page 1 no longer prints the three replaced blocks", () => {
		const front = pageText(0);
		expect(front).not.toContain("Meeting flow & timing");
		expect(front).not.toContain("Evaluators (evaluate the evaluators)");
		expect(front).not.toContain("Environment & Sergeant at Arms");
		expect(front).not.toContain("Overall commendations");
		expect(front).not.toContain("Overall recommendations");
	});

	// protects=buildRoleSheetPages refuses a layout whose page count differs from
	// the registry; fails_when=the guard is removed and a sheet prints with a
	// page count the packet did not plan for; no_claim=that the registry is
	// right. The registry entry is flipped in place and restored.
	it("buildRoleSheetPages throws when the registry disagrees with the layout", () => {
		const entry = ROLE_SHEETS.find((r) => r.key === "general-evaluator");
		if (entry == null) throw new Error("no GE entry");
		const real = entry.pages;
		try {
			entry.pages = 1;
			expect(() => buildRoleSheetPages("general-evaluator", fill, "t")).toThrow(
				/rendered 2 pages; ROLE_SHEETS says 1/,
			);
		} finally {
			entry.pages = real;
		}
		expect(buildRoleSheetPages("general-evaluator", fill, "t")).toHaveLength(2);
	});

	// protects=the two GE pages carry distinct React keys, so they are safe
	// siblings when the packet concatenates sheets; fails_when=the key suffix is
	// dropped or both pages share one; no_claim=the keys' exact format beyond
	// "<prefix>-<page index>".
	it("keys each page so they are safe siblings in the packet", () => {
		const pages = buildRoleSheetPages("general-evaluator", fill, "sheet-ge");
		expect(pages.map((p) => (p as { key: string }).key)).toEqual([
			"sheet-ge-0",
			"sheet-ge-1",
		]);
	});
});

describe("General Evaluator closing-evaluation outline (#1884)", () => {
	const front = (f?: RoleSheetFill) =>
		textOf(buildRoleSheetPages("general-evaluator", f, "t")[0]);
	const ownFill: RoleSheetFill = { ...fill, roleNames: RENAMED };

	// protects=page 1 prints the heading, the five numbered prompts and the
	// closing line, in that order, and the two old blocks are gone;
	// fails_when=a prompt or the closing line is dropped, reordered or reworded,
	// or an old heading survives; no_claim=layout (overlap, clipping), which the
	// two-page FILLS test and a rendered look cover.
	it("page 1 prints the outline in order and drops the old blocks", () => {
		const nodes = front();
		const text = nodes.join(" | ");
		const outline = GE_CLOSING_OUTLINE();
		expect(outline).toHaveLength(5);
		const wanted = [
			"Your closing evaluation",
			"About 2\u20133 minutes, or the time on your agenda.",
			...outline.map((p, i) => `${i + 1}. ${p.prompt}`),
			`\u201c${GE_CLOSING_LINE()}\u201d`,
		];
		let at = -1;
		for (const w of wanted) {
			const idx = nodes.indexOf(w);
			expect(idx, `${w} missing from page 1`).toBeGreaterThan(at);
			at = idx;
		}
		expect(text).not.toContain("Overall commendations");
		expect(text).not.toContain("Overall recommendations");
	});

	// protects=the prompt wording and writing-line counts the issue fixed;
	// fails_when=a prompt is reworded or a lines count changes; no_claim=that
	// the lines are drawn (the render tests cover that).
	it("holds the agreed prompts and line counts", () => {
		expect(GE_CLOSING_OUTLINE()).toEqual([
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
			{ prompt: "To our speech Evaluators: ______.", lines: 2 },
		]);
	});

	// protects=prompt 5 and the closing line print the club's names (#520);
	// fails_when=either keeps the canonical name after a rename, or the builder
	// does not pass fill.roleNames through; no_claim=other role names, covered
	// by the rename suite.
	it("prints the club's own evaluator and Toastmaster names", () => {
		const nodes = front(ownFill);
		expect(nodes).toContain("5. To our speech Coachs: ______.");
		expect(nodes).toContain(
			"\u201cWe're not aiming for a perfect meeting \u2014 just a better one each time. Back to you, Host.\u201d",
		);
	});

	// protects=with no fill the canonical names print; fails_when=a renamed
	// default or an undefined leaks in; no_claim=none beyond protects.
	it("prints the canonical names with no fill", () => {
		const text = front().join(" | ");
		expect(text).toContain("5. To our speech Evaluators: ______.");
		expect(text).toContain("Back to you, Toastmaster.");
	});

	// protects=the 4th cue is gone and the other three remain; fails_when=the
	// cue returns or another is removed; no_claim=cue wording (other tests).
	it("the GE script has exactly 3 cues", () => {
		const cues = sheetScripts()["general-evaluator"];
		expect(cues).toHaveLength(3);
		expect(cues.map((c) => c.say).join(" ")).not.toContain(
			"Here is how the meeting ran overall",
		);
	});
});

describe("General Evaluator evaluation order and reports (#1885)", () => {
	const front = (f?: RoleSheetFill) =>
		textOf(buildRoleSheetPages("general-evaluator", f, "t")[0]);
	const withOrder = (
		evaluationOrder: RoleSheetFill["evaluationOrder"],
	): RoleSheetFill => ({ ...fill, evaluationOrder });

	// protects=the filled pairing list sits under cue 2 and before cue 3, with a
	// blank rule for a missing side, and the report list sits under cue 3 in
	// order; fails_when=a row is dropped, a blank side prints "null", or a list
	// lands under the wrong cue; no_claim=layout (the page-count test covers fit).
	it("prints each pairing under cue 2 and each report under cue 3", () => {
		const nodes = front(
			withOrder({
				evaluations: [
					{ evaluator: "Blake", speaker: "Sam" },
					{ evaluator: null, speaker: "Seth" },
					{ evaluator: "Avery", speaker: null },
				],
				reports: [
					{ role: "Timekeeper", holder: "Tia" },
					{ role: "Wordsmith", holder: "Wes" },
				],
			}),
		);
		const wanted = [
			"When you introduce the speech evaluators",
			"1. Blake evaluates Sam",
			"2. ______ evaluates Seth",
			"3. Avery evaluates ______",
			"When you call for the functionary reports",
			"\u201cNow the reports from our functionaries.\u201d",
			"Timekeeper: Tia",
			"Wordsmith: Wes",
		];
		let at = -1;
		for (const w of wanted) {
			const idx = nodes.indexOf(w);
			expect(idx, `${w} missing`).toBeGreaterThan(at);
			at = idx;
		}
		expect(nodes.join(" | ")).not.toContain("null");
	});

	// protects=the committed blank prints 4 empty pairing rows and 4 empty
	// report rows; fails_when=the blank has a different row count; no_claim=the
	// PDF bytes (role-sheet-artifacts.test.ts).
	it("the blank template prints 4 empty pairing rows and 4 empty report rows", () => {
		const lines = geOrderLines(undefined);
		expect(lines.evaluations).toEqual([
			"1. ______ evaluates ______",
			"2. ______ evaluates ______",
			"3. ______ evaluates ______",
			"4. ______ evaluates ______",
		]);
		expect(lines.reports).toEqual(Array(4).fill("______: ______"));
		const nodes = front(undefined);
		for (const l of [...lines.evaluations, ...lines.reports])
			expect(nodes).toContain(l);
	});

	// protects=the sheet is static: a meeting with fewer than 4 of each still
	// prints 4 rows, the unused ones blank; fails_when=the list shrinks to the
	// filled rows; no_claim=none beyond protects.
	it("pads unused rows with the blank form so the layout never changes", () => {
		const lines = geOrderLines({
			evaluations: [{ evaluator: "Blake", speaker: "Sam" }],
			reports: [{ role: "Timekeeper", holder: "Tia" }],
		});
		expect(lines.evaluations).toEqual([
			"1. Blake evaluates Sam",
			"2. ______ evaluates ______",
			"3. ______ evaluates ______",
			"4. ______ evaluates ______",
		]);
		expect(lines.reports).toEqual([
			"Timekeeper: Tia",
			"______: ______",
			"______: ______",
			"______: ______",
		]);
	});

	// protects=nothing past 4 prints and there is no "+N more" line; fails_when=
	// a fifth row or an overflow note is printed; no_claim=none beyond protects.
	it("prints only 4 of 6 pairings and 6 reports, with no overflow note", () => {
		const lines = geOrderLines({
			evaluations: Array.from({ length: 6 }, (_, i) => ({
				evaluator: `E${i}`,
				speaker: `S${i}`,
			})),
			reports: Array.from({ length: 6 }, (_, i) => ({
				role: `R${i}`,
				holder: `H${i}`,
			})),
		});
		expect(lines.evaluations).toHaveLength(4);
		expect(lines.evaluations[3]).toBe("4. E3 evaluates S3");
		expect(lines.reports).toEqual(["R0: H0", "R1: H1", "R2: H2", "R3: H3"]);
	});

	// protects=the cap on rows and on every string; fails_when=a fifth row, an
	// over-long name or an over-long role name reaches the renderer; no_claim=
	// that the capped text fits a line (the page-count test below).
	it("capFill bounds the rows and every string", () => {
		const long = "x".repeat(1000);
		const capped = capFill({
			...fill,
			evaluationOrder: {
				evaluations: Array.from({ length: 20 }, () => ({
					evaluator: long,
					speaker: long,
				})),
				reports: Array.from({ length: 20 }, () => ({
					role: long,
					holder: long,
				})),
			},
		}).evaluationOrder;
		expect(capped?.evaluations).toHaveLength(GE_ORDER_ROWS);
		expect(capped?.reports).toHaveLength(GE_ORDER_ROWS);
		for (const e of capped?.evaluations ?? []) {
			expect(e.evaluator?.length).toBeLessThanOrEqual(RENDER_CAPS.speakerLabel);
			expect(e.speaker?.length).toBeLessThanOrEqual(RENDER_CAPS.speakerLabel);
		}
		for (const r of capped?.reports ?? []) {
			expect(r.role.length).toBeLessThanOrEqual(RENDER_CAPS.roleName);
			expect(r.holder.length).toBeLessThanOrEqual(RENDER_CAPS.speakerLabel);
		}
	});

	// protects=the GE sheet stays exactly two pages at 4 pairings, 4 reports,
	// every name at its cap, and a logo; fails_when=the lists push page 1 onto a
	// third page or the back page onto one more; no_claim=that nothing is
	// clipped by the one-line ellipsis (names at the cap are deliberately cut).
	it("stays two pages with 4 pairings, 4 reports, capped names and a real PNG logo", async () => {
		const name = (c: string) => c.repeat(RENDER_CAPS.speakerLabel);
		const doc = buildRoleSheetDoc("general-evaluator", {
			...fill,
			club: "C".repeat(80),
			logoDataUri:
				"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
			evaluationOrder: {
				evaluations: Array.from({ length: 4 }, () => ({
					evaluator: name("E"),
					speaker: name("S"),
				})),
				reports: Array.from({ length: 4 }, () => ({
					role: "R".repeat(RENDER_CAPS.roleName),
					holder: name("H"),
				})),
			},
		});
		const buf = await renderToBuffer(
			doc as Parameters<typeof renderToBuffer>[0],
		);
		const m = buf.toString("latin1").match(/\/Count\s+(\d+)/);
		expect(Number(m?.[1])).toBe(2);
	});
});

// ---------------------------------------------------------------------------
// The header's three meta fields (#509 review). Two separate decisions live in
// `metaField`, and the page-count suite above sees only one of them.
//
// The one-line clamp IS covered there — dropping `maxLines`/`textOverflow`
// spills the Timer's and the Ballot Counter's sheets onto a second page, and
// that suite fails. The `flex` WEIGHTS are not: reverting them to equal thirds
// leaves all 61 tests green, because an equal-thirds header is still one line
// tall. What changes is where the ellipsis lands — a 34-character club name
// truncating mid-name instead of printing in full — and nothing could see it.
//
// So these read the header structurally. The rendered PDF is no help: react-pdf
// subsets its fonts and encodes glyph ids, so the club name is not recoverable
// from the buffer as text, and truncation is invisible to a byte search.
// ---------------------------------------------------------------------------
describe("role-sheet header meta fields (#509)", () => {
	interface MetaField {
		label: string;
		flexGrow: unknown;
		maxLines: unknown;
		textOverflow: unknown;
	}

	/**
	 * The three header fields, in printed order. Identified by the SHAPE
	 * `metaField` gives them — a style ARRAY whose override carries `maxLines` —
	 * rather than by their label text, so the lookup survives a reworded label.
	 */
	function metaFields(node: unknown): MetaField[] {
		if (node == null || typeof node !== "object") return [];
		if (Array.isArray(node)) return node.flatMap(metaFields);
		const el = node as { props?: { style?: unknown; children?: unknown } };
		if (el.props == null) return [];
		const style = el.props.style;
		const override = Array.isArray(style)
			? (style.find(
					(x) => x != null && typeof x === "object" && "maxLines" in x,
				) as Record<string, unknown> | undefined)
			: undefined;
		const here: MetaField[] =
			override == null
				? []
				: [
						{
							// The label is the field's first string child ("Club: "); a
							// filled field's value is a nested Text after it.
							label: (Array.isArray(el.props.children)
								? el.props.children.find((c) => typeof c === "string")
								: el.props.children) as string,
							flexGrow: override.flexGrow,
							maxLines: override.maxLines,
							textOverflow: override.textOverflow,
						},
					];
		return [...here, ...metaFields(el.props.children)];
	}

	const fields = metaFields(buildRoleSheetDoc("timer", fill));

	it("clamps every header field to a single line", () => {
		// The half the page-count suite already enforces, stated where a reader
		// looking at the header can see it. A wrapped field adds a line, and one
		// line spills the densest sheets.
		expect(fields).toHaveLength(3);
		for (const f of fields) {
			expect(f.maxLines).toBe(1);
			expect(f.textOverflow).toBe("ellipsis");
		}
	});

	it("gives the club name the most room and the date the least", () => {
		// Once every field is clamped to one line, the flex weights decide which
		// text survives to the ellipsis. The club name is much the longest of the
		// three and is USER DATA; the date is generated by us and short.
		const [club, date, yourName] = fields;
		expect(club.label).toContain("Club");
		expect(date.label).toContain("Date");
		expect(yourName.label).toContain("Your name");
		expect(Number(club.flexGrow)).toBeGreaterThan(Number(yourName.flexGrow));
		expect(Number(yourName.flexGrow)).toBeGreaterThan(Number(date.flexGrow));
	});
});

// ---------------------------------------------------------------------------
// #519 — the public role-sheet PDF route renders user text synchronously inside
// the single Node process, so an unbounded value is the whole server stopped,
// not a slow download. Measured on the pre-cap layout: a 50,000-character
// Word-of-the-Day note took 3,596ms against an 87ms baseline, and 500 speaker
// rows took 2,059ms.
//
// These assert the OBSERVABLE the cap controls — what actually reaches the
// document — rather than wall-clock time, which would be flaky on CI and would
// pass for the wrong reason on a fast machine.
// ---------------------------------------------------------------------------
describe("render caps bound what a public request can make us lay out (#519)", () => {
	const hostile = (over: Partial<RoleSheetFill> = {}): RoleSheetFill => ({
		club: "Harborlight Toastmasters",
		date: "Jul 22",
		speakers: [],
		...over,
	});

	it("truncates a Word-of-the-Day note far beyond the cap", () => {
		const note = "a".repeat(50_000);
		const words = textOf(
			buildRoleSheetDoc("grammarian", hostile({ wod: { word: "x", note } })),
		).join(" | ");
		expect(words).not.toContain(note);
		// The longest single string in the doc is bounded, not merely "shorter".
		const longest = Math.max(
			...textOf(
				buildRoleSheetDoc("grammarian", hostile({ wod: { word: "x", note } })),
			).map((t) => t.length),
		);
		expect(longest).toBeLessThanOrEqual(RENDER_CAPS.note);
	});

	it("caps the number of pre-filled log rows", () => {
		const many = Array.from({ length: 5_000 }, (_, i) => `Speaker ${i}`);
		const capped = capFill(hostile({ speakers: many }));
		expect(capped.speakers).toHaveLength(RENDER_CAPS.speakerRows);
		// The survivors are the FIRST 24 of the input, in order — a Timer reading
		// the log needs the meeting's own order, so a `.slice(-24)` regression
		// that kept the TAIL has to fail here. Pin both ends.
		expect(capped.speakers[0]).toBe("Speaker 0");
		expect(capped.speakers.at(-1)).toBe("Speaker 7");
	});

	it("costs time proportional to the CAP, not to the input", () => {
		// The one assertion here that is about WALL CLOCK, and deliberately so:
		// the defect it guards has no other observable. `cap` used to spread the
		// whole string (`[...value]`) BEFORE deciding to truncate, so an 8MB
		// speech title cost 473ms and tens of MB of heap to produce a 160-char
		// output — the same DoS this file exists to stop, moved inside the fix.
		// `speeches.title` is unbounded and written by PUBLIC no-session paths
		// (`claimSlot`, `updateSpeakerDetails`), so it is reachable.
		//
		// The margin makes it non-flaky: 8MB now takes ~2ms, the bug took ~473ms,
		// and the threshold sits at 150ms — 75x headroom under the fix, 3x under
		// the bug.
		const huge = "a".repeat(8_000_000);
		const started = performance.now();
		const capped = capFill({
			club: "c",
			date: "d",
			speakers: Array.from({ length: 8 }, () => huge),
		} as RoleSheetFill);
		const elapsed = performance.now() - started;
		expect(capped.speakers[0].length).toBe(RENDER_CAPS.speakerLabel);
		expect(elapsed).toBeLessThan(150);
	});

	it("keeps the row cap inside the one-page guarantee, logo included", () => {
		// The cap exists to bound cost, but it must not permit a shape that breaks
		// the one-page promise. A club logo (#496) costs about two rows, so the
		// binding case is WITH a logo — measured: 8 holds one page, 9 spills.
		// Two earlier values (24, then 10) were set without this case and both
		// were wrong. Assert the relationship, not just the number.
		expect(RENDER_CAPS.speakerRows).toBeLessThanOrEqual(8);
	});

	it("caps a single absurd speaker label", () => {
		const [label] = capFill(
			hostile({ speakers: [`Ann — "${"z".repeat(50_000)}"`] }),
		).speakers;
		expect(label.length).toBeLessThanOrEqual(RENDER_CAPS.speakerLabel);
	});

	it("caps the club name and the date", () => {
		const capped = capFill(
			hostile({ club: "c".repeat(50_000), date: "d".repeat(50_000) }),
		);
		expect(capped.club.length).toBeLessThanOrEqual(RENDER_CAPS.club);
		expect(capped.date.length).toBeLessThanOrEqual(RENDER_CAPS.date);
	});

	it("caps the Word of the Day itself, not only its note", () => {
		// Every other WOD assertion here passes `word: "x"` and pushes the hostile
		// payload through `note`, so `word: fill.wod.word` — the cap deleted from
		// the word alone — left the FULL suite green (3,023 tests, verified by
		// mutation). The word is not the harmless half: `metaField` clamps it to
		// one line so it costs no PAGES, but react-pdf still measures every glyph
		// synchronously, which is the cost #519 is about. It is also the field the
		// public Grammarian edit path (#296) writes, and the only WOD value that
		// reaches this document by any route other than the note.
		const capped = capFill(
			hostile({ wod: { word: "w".repeat(50_000), note: "fine" } }),
		);
		expect(capped.wod?.word.length).toBeLessThanOrEqual(RENDER_CAPS.word);
		expect(capped.wod?.note).toBe("fine");
	});

	it("truncates on a code-point boundary, never mid-surrogate-pair", () => {
		// `cap` slices `[...value]`, not `value.slice()`, and the reason is stated
		// in its doc comment — a UTF-16 slice through an astral character emits a
		// LONE SURROGATE, which react-pdf renders as a tombstone. Nothing asserted
		// it: swapping `[...value]` for `value.split("")` left the full suite
		// green. Reachable through a speaker label, since member names and speech
		// titles carry no write-side cap and emoji in a speech title are ordinary.
		//
		// The fixture has to put the cut INSIDE a pair or it proves nothing: `cap`
		// keeps `max - 1` units and appends "…", so the ASCII run is two short of
		// the cap and the emoji run starts exactly on the unit a UTF-16 slice would
		// bisect. A first attempt padded to the full cap, which lands the cut in
		// the ASCII prefix — both implementations agree there, and the mutation
		// survived.
		const label = `${"a".repeat(RENDER_CAPS.speakerLabel - 2)}${"🎤".repeat(20)}`;
		const [capped] = capFill(hostile({ speakers: [label] })).speakers;
		// No unpaired surrogate anywhere in the result.
		expect(capped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
		expect(capped).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
		// ...and the cap is still measured in code points, so an emoji-heavy label
		// is bounded by the same count a plain one is.
		expect([...capped].length).toBeLessThanOrEqual(RENDER_CAPS.speakerLabel);
	});

	it("leaves realistic values completely untouched", () => {
		// The bound is only useful if it never fires in practice. These are
		// realistic values — a little above the largest on record (longest club
		// name 20, longest note 50) and comfortably inside every cap.
		const real = hostile({
			club: "Mission City Flyers Toastmasters",
			date: "Wednesday, July 22, 2026",
			speakers: ['Alice — "My Icebreaker"', "Bob", "Cara"],
			wod: {
				word: "Cumbersomeness",
				note: "clumsy or unwieldy; used well by three speakers today",
			},
		});
		expect(capFill(real)).toEqual(real);
	});

	it("accounts for every field of the fill, so a new one cannot slip in uncapped", () => {
		// `capFill` spreads `...fill` and then overrides four keys, so a FIFTH key
		// added to `RoleSheetFill` later reaches react-pdf uncapped and nothing
		// else in this file notices — every other assertion is written against the
		// fields that exist today. This is the canary. `Required<RoleSheetFill>`
		// makes `tsc` demand the new key here, and the key comparison then forces
		// whoever added it to classify it rather than default to "unbounded".
		//
		// `logoDataUri` is exempt on purpose: it is bounded upstream by
		// `isDecodeSafe`/`MAX_LOGO_DIMENSION`, a pixel bound rather than a string
		// one, and truncating base64 here would only corrupt a valid image.
		const CAPPED = [
			"club",
			"date",
			"speakers",
			"wod",
			"roleNames",
			"evaluationOrder",
		];
		// `tableTopicsLimits` is BOUNDED_ELSEWHERE and not capped, and the canary
		// is what forced the classification (#443). It is two integers, never a
		// string, and it reaches react-pdf only through `hasTableTopicsLimits` —
		// which refuses a non-integer, a negative and anything over
		// `MAX_TABLE_TOPICS_SECONDS`, falling back to the standard window. A cap
		// measured in characters has nothing to say about it.
		const BOUNDED_ELSEWHERE = ["logoDataUri", "tableTopicsLimits"];
		const every: Required<RoleSheetFill> = {
			club: "Harborlight Toastmasters",
			date: "Jul 22",
			logoDataUri: null,
			speakers: ["Ann"],
			wod: { word: "Cumbersomeness", note: "clumsy or unwieldy" },
			// CAPPED, and the canary is what forced the classification (#520). A club
			// role name is unbounded user data — the write schema validates only
			// non-empty — and since #520 it is interpolated mid-sentence into a sheet
			// with a pinned one-page budget, rendered by react-pdf in this process.
			roleNames: CANONICAL_SHEET_ROLE_NAMES,
			tableTopicsLimits: { minSeconds: 60, maxSeconds: 150 },
			// CAPPED (#1885): club-controlled names and role names.
			evaluationOrder: { evaluations: [], reports: [] },
		};
		expect(Object.keys(capFill(every)).sort()).toEqual(
			[...CAPPED, ...BOUNDED_ELSEWHERE].sort(),
		);
	});

	it("never mutates the caller's fill", () => {
		// The route reuses the fill to build the download filename after rendering.
		const original = hostile({
			club: "c".repeat(50_000),
			speakers: ["A", "B"],
		});
		const snapshot = { ...original, speakers: [...original.speakers] };
		capFill(original);
		expect(original).toEqual(snapshot);
	});

	it("applies through buildRoleSheetDoc, so every caller is bounded", () => {
		// Not just the public route — `scripts/build-role-sheets.ts` renders through
		// the same entry point, and a future caller will too.
		const note = "q".repeat(50_000);
		const words = textOf(
			buildRoleSheetDoc("grammarian", hostile({ wod: { word: "w", note } })),
		).join(" ");
		expect(words).not.toContain(note);
	});

	it("keeps every cap at a value that actually bounds the layout cost", () => {
		// EVERY other assertion in this describe is stated relative to
		// `RENDER_CAPS` itself — `toHaveLength(RENDER_CAPS.speakerRows)`,
		// `<= RENDER_CAPS.club` — so all of them pass for ANY cap value. Setting
		// `speakerRows: 5_000` leaves all 90 tests in this file green (verified by
		// mutation) while one public request costs 129,433ms of blocked event
		// loop; `club`/`date`/`speakerLabel` at 5_000_000 are green too. A test
		// that only proves "capFill applies RENDER_CAPS" cannot see the number
		// being wrong, and the number is the whole fix.
		//
		// Absolute ceilings instead, generous enough that no realistic value or
		// future tweak trips them (~4x the shipped caps; the longest club name on
		// record is 20 characters and no meeting has more than 3 speakers), and
		// tight enough to stay on the flat part of the cost curve. Measured on the
		// shipped layout: 24 rows of 160-character labels renders in 146ms against
		// a 23ms baseline; 500 rows takes 2,087ms.
		expect(RENDER_CAPS.club).toBeLessThanOrEqual(500);
		expect(RENDER_CAPS.date).toBeLessThanOrEqual(240);
		expect(RENDER_CAPS.speakerLabel).toBeLessThanOrEqual(640);
		expect(RENDER_CAPS.speakerRows).toBeLessThanOrEqual(60);
		// The two WOD caps are pinned by `wod-limits.test.ts`, which they derive
		// from; restate them here so deriving them from something else later is
		// still bounded at this end.
		expect(RENDER_CAPS.word).toBeLessThanOrEqual(240);
		expect(RENDER_CAPS.note).toBeLessThanOrEqual(2_000);
	});

	it("keeps the write cap inside the render cap, so nothing valid is elided", () => {
		// Both halves read `#/lib/wod-limits`, so this cannot drift — the assertion
		// documents the invariant and fails loudly if someone splits them again.
		expect(WOD_LIMITS.word).toBeLessThanOrEqual(RENDER_CAPS.word);
		expect(WOD_LIMITS.definition).toBeLessThanOrEqual(RENDER_CAPS.note);
	});
});

/**
 * The scripts speak the CLUB's word for a role (#520).
 *
 * The printed agenda has resolved role names through `clubRoleName` since #445,
 * and the sheets did not — so a club that renamed Timer to "Timekeeper" got
 * "Asks the Timekeeper to explain the timing" on the agenda and "Timer, would
 * you…" on the General Evaluator's sheet. Two documents in the same hand, one of
 * them naming a role the club does not run. This is the thread #445, #462 and
 * #464 pulled everywhere else.
 *
 * Asserted on `sheetScripts` rather than through a rendered PDF because the
 * defect is in the STRINGS: a react-pdf render would prove the words reached a
 * buffer and tell you nothing about which words. The one-page budget is already
 * gated separately, and `capFill` bounds the length.
 */
describe("sheet scripts adopt the club's role names (#520)", () => {
	/**
	 * Everything a RENDERED sheet says, as one string.
	 *
	 * Through `buildRoleSheetDoc`, not `sheetScripts` — and that distinction cost
	 * a mutation to find. An earlier version of these cases asserted on
	 * `sheetScripts(RENAMED)` directly, so reverting ONE builder to
	 * `sheetScripts()` (canonical names, ignoring the fill) left all of them
	 * green: they proved the function substitutes and said nothing about whether
	 * the five sheets pass it anything. That is the #319 shape — a well-tested
	 * function reached through a wrong argument — and the builders are exactly
	 * where a name goes missing.
	 */
	const spoken = (names: SheetRoleNames | undefined, key: RoleSheetKey) =>
		textOf(
			buildRoleSheetDoc(key, names ? { ...fill, roleNames: names } : fill),
		).join(" | ");

	it("names the sheet's OWN role as the club does", () => {
		expect(spoken(RENAMED, "toastmaster")).toContain("I'm your Host");
		expect(spoken(RENAMED, "timer")).toContain("I'm your Timekeeper");
		expect(spoken(RENAMED, "grammarian")).toContain("I'm your Wordsmith");
		expect(spoken(RENAMED, "ballot-counter")).toContain("I'm your Teller");
		expect(spoken(RENAMED, "general-evaluator")).toContain(
			"I'm your Lead Evaluator",
		);
	});

	// The cross-references are the half that actually shipped the complaint: the
	// General Evaluator's sheet cueing a role by OUR name while the agenda in the
	// same hand used the club's.
	it("names OTHER roles as the club does, in cross-references", () => {
		// The Toastmaster's sheet cross-references more roles than any other, and
		// the #719 cue names one NO other sheet does: a speech evaluator, which a
		// club renames independently of its General Evaluator.
		expect(spoken(RENAMED, "toastmaster")).toContain("that speech's Coach");
		expect(spoken(RENAMED, "toastmaster")).toContain("our Coach, named on");
		expect(spoken(RENAMED, "toastmaster")).toContain("Timekeeper, your report");
		expect(spoken(RENAMED, "general-evaluator")).toContain("Timekeeper, would");
		expect(spoken(RENAMED, "timer")).toContain(
			"When the Topics Host or the Lead Evaluator asks you",
		);
		expect(spoken(RENAMED, "ballot-counter")).toContain(
			"pass them to the Host",
		);
	});

	it("leaves no canonical name behind on a fully renamed club", () => {
		// The set, not one string: a substitution missed on ONE cue is the shape
		// this would ship as, and a per-sentence assertion would not see it.
		const all = (
			[
				"toastmaster",
				"timer",
				"ah-counter",
				"grammarian",
				"ballot-counter",
				"general-evaluator",
			] as const
		)
			.map((k) => spoken(RENAMED, k))
			.join(" | ");
		for (const canonical of [
			"I'm your Toastmaster",
			"that speech's Evaluator",
			"I'm your Timer",
			"I'm your Grammarian",
			"I'm your Ballot Counter",
			"I'm your General Evaluator",
			"Table Topics Master",
		]) {
			expect(all, `${canonical} survived the rename`).not.toContain(canonical);
		}
	});

	it("falls back to our names when there is no club to ask", () => {
		// The STATIC blanks in `public/role-sheets/` serve every club, so canonical
		// is the right answer there rather than a degraded one — which is why
		// `sheetScripts()` takes no argument and `RoleSheetFill.roleNames` is
		// optional.
		expect(spoken(undefined, "timer")).toContain("I'm your Timer");
		expect(spoken(undefined, "general-evaluator")).toContain("Timer, would");
		expect(spoken(undefined, "toastmaster")).toContain("I'm your Toastmaster");
	});

	it("caps a role name before it reaches the renderer", () => {
		// Unbounded user data — the write schema validates only non-empty — now
		// interpolated mid-sentence into a sheet with a pinned one-page budget.
		const capped = capFill({
			...fill,
			roleNames: { ...CANONICAL_SHEET_ROLE_NAMES, timer: "T".repeat(5_000) },
		});
		expect(capped.roleNames?.timer.length).toBe(RENDER_CAPS.roleName);
	});
});

// #1772 — the Timer's log draws the Green / Yellow / Red VALUES like the printed
// agenda's `TimingTrio`: bold, in print-theme's GREEN / YELLOW / RED.
describe("Timer sheet timing cells are coloured like the printed agenda (#1772)", () => {
	type El = { type?: unknown; props?: Record<string, unknown> };
	/** Every Text element in a react-pdf tree whose only child is a string. */
	function textNodes(node: unknown): { text: string; style: unknown[] }[] {
		if (node == null || typeof node === "string") return [];
		if (Array.isArray(node)) return node.flatMap(textNodes);
		const el = node as El;
		const children = el.props?.children;
		const own =
			typeof children === "string" && el.props?.style !== undefined
				? [{ text: children, style: [el.props.style].flat(Infinity) }]
				: [];
		return [...own, ...textNodes(children)];
	}
	const nodes = textNodes(buildRoleSheetDoc("timer"));
	/** The sheet's body ink (`C.ink`), which a cell that is not a timing value keeps. */
	const INK = "#1f2933";
	const BOLD = "Helvetica-Bold";
	/** The five cells of the row whose Assignment reads `assignment`, in column
	 *  order. Selected by ROW, not by text: a mark like "1:00" can repeat across
	 *  rows, but an Assignment names one row. Throws unless it names exactly one
	 *  and the next four nodes are the row's other cells. */
	function rowCells(assignment: string, expected: string[]) {
		const at = nodes.flatMap((n, i) => (n.text === assignment ? [i] : []));
		if (at.length !== 1)
			throw new Error(`"${assignment}" is not one row (${at.length} cells)`);
		const cells = nodes.slice(at[0], at[0] + expected.length);
		expect(cells.map((c) => c.text)).toEqual(expected);
		return cells.map(
			(c) =>
				Object.assign({}, ...c.style) as {
					color?: string;
					fontFamily?: string;
				},
		);
	}

	// protects=on the Timer's sheet the Green, Yellow and Red cell VALUES of a standard-window row are bold and drawn in print-theme's GREEN / YELLOW / RED, and that row's Assignment and Qualifies cells are in the sheet's ink and not bold;
	// fails_when=a value cell falls back to the header's colour or ink, loses bold, or colour or bold moves onto the Assignment or Qualifies cell;
	// no_claim=the cell TEXT of the other rows, page fit (the one-page suite), or the committed PDF (role-sheet-artifacts.test.ts)
	it("draws Green, Yellow and Red values bold in GREEN / YELLOW / RED", () => {
		const row = standardTimingRows()[0];
		const [assignment, green, yellow, red, qualifies] = rowCells(row[0], row);
		for (const [cell, hex] of [
			[green, GREEN],
			[yellow, YELLOW],
			[red, RED],
		] as const) {
			expect(cell.color).toBe(hex);
			expect(cell.fontFamily).toBe(BOLD);
		}
		for (const cell of [assignment, qualifies]) {
			expect(cell.color).toBe(INK);
			expect(cell.fontFamily).not.toBe(BOLD);
		}
	});

	// protects=every cell of every standardTimingRows row still appears as its own Text in the Timer sheet, so colouring did not reword, drop or merge a cell;
	// fails_when=a cell's text changes, is dropped, or is merged into a neighbour's;
	// no_claim=the cells' order or style (the test above), or that a word appears in the right row (a repeated word would satisfy it elsewhere)
	it("leaves the cell text exactly as standardTimingRows gives it", () => {
		const words = new Set(nodes.map((n) => n.text));
		for (const row of standardTimingRows())
			for (const cell of row) expect(words.has(cell), cell).toBe(true);
	});
});
