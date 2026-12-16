import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	storedTimingBand,
	storedTimingPill,
	TIMER_BAND_HEX,
} from "./timing-band";
import { TIMING_VERDICT_LABEL } from "./timing-verdict";

const SPEECH = { markGreen: 5, markYellow: 6, markRed: 7 } as const;
const speech = (elapsedSeconds: number, over = {}) => ({
	...SPEECH,
	elapsedSeconds,
	...over,
});
const tt = (elapsedSeconds: number, over = {}) => ({
	tableTopicsSpeakerId: "s1",
	windowMinSeconds: 60,
	windowMaxSeconds: 120,
	markGreen: null,
	markYellow: null,
	markRed: null,
	elapsedSeconds,
	...over,
});
const shown = (row: Parameters<typeof storedTimingPill>[0]) => {
	const p = storedTimingPill(row);
	return `${p.band ?? "outline"}/${TIMING_VERDICT_LABEL[p.verdict]}`;
};

describe("storedTimingPill, a speech on 5/6/7 (#1771)", () => {
	// protects=the 7-row table of the issue: colour is the card at stop, words are the verdict, and they may disagree; fails_when=a band or verdict flips at any listed time, or the kind passed to timerSignal is wrong; no_claim=the band thresholds themselves (timer-signal.test.ts)
	it.each([
		[260, "under/Under time"],
		[280, "under/Qualified"],
		[330, "green/Qualified"],
		[371, "yellow/Qualified"],
		[440, "red/Qualified"],
		[465, "over/Over time"],
	])("%i s reads %s", (seconds, expected) => {
		expect(shown(speech(seconds))).toBe(expected);
	});

	// protects=a speech row that stored no marks at all reads as the outline pill, No window set; fails_when=an all-null row is given a band or a verdict; no_claim=the partly-null rows (the it.each below)
	it("a row with no marks stored is the outline pill, No window set", () => {
		expect(
			shown(speech(371, { markGreen: null, markYellow: null, markRed: null })),
		).toBe("outline/No window set");
	});

	// protects=the mixed-null rule: a pill never claims a verdict it cannot colour; fails_when=a row with green and red but no yellow shows Qualified/Under/Over; no_claim=timingVerdictForRow itself, which still returns a verdict there
	it.each([
		"markGreen",
		"markYellow",
		"markRed",
	])("a null %s gives no band and No window set, even when green+red could judge", (key) => {
		const row = speech(371, { [key]: null });
		expect(storedTimingBand(row)).toBeNull();
		expect(shown(row)).toBe("outline/No window set");
	});

	// protects=a snapshot written before #1771, with no markYellow key at all, reads as a null yellow mark; fails_when=undefined is compared as a number, coloured, or throws; no_claim=a stored null (the it.each above)
	it("treats a missing markYellow (an old snapshot) as null", () => {
		const { markYellow: _omit, ...old } = speech(371);
		expect(shown(old)).toBe("outline/No window set");
	});
});

describe("storedTimingPill, a Table Topics row on its stored 1:00-2:00 (#1771)", () => {
	// protects=the Table Topics arm reads the row's window with the tableTopics rule; fails_when=the arm uses the speech rule or the club's current limits; no_claim=the verdict wording
	it.each([
		[50, "under/Under time"],
		[135, "red/Qualified"],
		[151, "over/Over time"],
	])("%i s reads %s", (seconds, expected) => {
		expect(shown(tt(seconds))).toBe(expected);
	});

	// protects=a Table Topics row with either or both window ends null is the outline pill, No window set; fails_when=a half-stated window is coloured or judged against the one end it has; no_claim=an absent window key (the next test)
	it.each([
		["min", { windowMinSeconds: null }],
		["max", { windowMaxSeconds: null }],
		["both", { windowMinSeconds: null, windowMaxSeconds: null }],
	])("a window with %s null is the outline pill", (_name, over) => {
		expect(shown(tt(90, over))).toBe("outline/No window set");
	});

	// protects=a Table Topics row with no window keys at all (an old cached response) is the outline pill, No window set; fails_when=undefined windows are read as zero, coloured, or throw; no_claim=a window stored as null (the it.each above)
	it("an absent window (an old cached response) reads as null", () => {
		expect(
			shown({
				tableTopicsSpeakerId: "s1",
				markGreen: null,
				markRed: null,
				elapsedSeconds: 90,
			}),
		).toBe("outline/No window set");
	});

	// protects=a Table Topics row is coloured from its stored window and never from the speech marks it may also carry; fails_when=the TT arm reads markGreen/markYellow/markRed; no_claim=the window arithmetic's own boundaries (the it.each above)
	it("ignores the speech marks on a Table Topics row", () => {
		expect(shown(tt(135, { markGreen: 5, markYellow: 6, markRed: 7 }))).toBe(
			"red/Qualified",
		);
	});
});

describe("TIMER_BAND_HEX (#1771)", () => {
	const css = readFileSync(
		resolve(dirname(fileURLToPath(import.meta.url)), "..", "styles.css"),
		"utf8",
	);
	const hex = (re: RegExp) => css.match(re)?.[1]?.toLowerCase() ?? null;
	const timer = (n: string) =>
		hex(new RegExp(`--color-timer-${n}:\\s*(#[0-9a-fA-F]{6})\\s*;`));
	/** A light-theme `:root` value, following one `var(--x)` hop. */
	const root = (name: string): string | null => {
		const block = css.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
		const v = block.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1]?.trim();
		if (!v) return null;
		const ref = v.match(/^var\((--[\w-]+)\)$/)?.[1];
		return ref ? root(ref) : v.toLowerCase();
	};

	// protects=TIMER_BAND_HEX equals the --color-timer-* tokens (and the light --muted pair for under) in styles.css, so the PDF and the web pill match; fails_when=either side changes without the other; no_claim=dark theme values (the PDF is always light)
	it("matches the tokens in styles.css", () => {
		const fills = {
			green: timer("green"),
			yellow: timer("yellow"),
			red: timer("red"),
			over: timer("over"),
			under: root("--muted"),
		};
		const inks = {
			green: "#ffffff",
			yellow: timer("yellow-ink"),
			red: "#ffffff",
			over: "#ffffff",
			under: root("--muted-foreground"),
		};
		for (const band of Object.keys(TIMER_BAND_HEX) as (keyof typeof fills)[]) {
			expect(fills[band], `fill token for ${band}`).not.toBeNull();
			expect(TIMER_BAND_HEX[band].fill.toLowerCase()).toBe(fills[band]);
			expect(TIMER_BAND_HEX[band].ink.toLowerCase()).toBe(inks[band]);
		}
	});
});
