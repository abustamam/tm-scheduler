/**
 * The card a recorded time shows (#1771), derived off a STORED row.
 *
 * `timer-signal.ts` answers "what colour is the card right now" for a running
 * clock; `timing-verdict.ts` answers "did it count". A recorded time is shown
 * with BOTH: the colour is the card showing when the clock stopped, the words
 * are the verdict, and the two may disagree (a 6:11 speech is yellow and
 * Qualified). This module only picks the card, by calling `timerSignal` with
 * the marks or window the row stored; it never restates a band threshold.
 *
 * Pure, and imports nothing from `#/server` or `#/db`: the public `/timer`
 * page renders the pill, and `timer-route.guard.test.ts` walks its imports.
 */
import { TIMER_SIGNAL_HEX } from "./slide-palette";
import { resolveTableTopicsMarks } from "./table-topics-limits";
import { type TimerBand, timerSignal } from "./timer-signal";
import {
	type StoredTimingRow,
	type TimingVerdict,
	timingVerdictForRow,
} from "./timing-verdict";

/** A stored row plus the one mark `StoredTimingRow` does not carry. Optional
 *  and nullable because a snapshot from before #1771 has no `markYellow`; absent
 *  reads as null. */
export type BandedTimingRow = StoredTimingRow & {
	markYellow?: number | null;
};

/**
 * The card showing when the clock stopped, or null when the row stored no
 * complete window to judge it against (any of the three speech marks null, or a
 * half-stated Table Topics window). Null is "cannot colour", never "grey".
 *
 * A Table Topics row reads the window STORED on it, never the club's current
 * limits, which may have changed since the time was measured.
 */
export function storedTimingBand(
	row: BandedTimingRow & { elapsedSeconds: number },
): TimerBand | null {
	if (row.tableTopicsSpeakerId != null) {
		const minSeconds = row.windowMinSeconds ?? null;
		const maxSeconds = row.windowMaxSeconds ?? null;
		if (minSeconds === null || maxSeconds === null) return null;
		const limits = { minSeconds, maxSeconds };
		return timerSignal(
			row.elapsedSeconds * 1000,
			resolveTableTopicsMarks(limits),
			"tableTopics",
			limits,
		);
	}
	const green = row.markGreen;
	const yellow = row.markYellow ?? null;
	const red = row.markRed;
	if (green === null || yellow === null || red === null) return null;
	return timerSignal(
		row.elapsedSeconds * 1000,
		{ green, yellow, red },
		"speech",
	);
}

/**
 * What the pill shows for a stored row: the card and the words together.
 *
 * The mixed-null rule lives here: when no card can be named, the words are
 * "No window set" even if `timingVerdictForRow` could read a verdict from green
 * and red alone. A pill never claims a verdict it cannot colour.
 */
export function storedTimingPill(
	row: BandedTimingRow & { elapsedSeconds: number },
): { band: TimerBand | null; verdict: TimingVerdict } {
	const band = storedTimingBand(row);
	if (band === null) return { band, verdict: "unknown" };
	return { band, verdict: timingVerdictForRow(row.elapsedSeconds, row) };
}

/**
 * The same pairs as `SCREEN_BG_CLASS` / `SCREEN_TEXT_CLASS`, as hex, for
 * react-pdf (`minutes-pdf-logic.ts`), which cannot read a CSS token. The green,
 * yellow and red fills are `TIMER_SIGNAL_HEX` (`slide-palette.ts`, which the
 * PPTX export also reads, so there is one hex for each card); `under`, the ink
 * and `over` are the only hexes restated here. `timing-band.test.ts` parses
 * `styles.css` and fails when a value drifts.
 */
export const TIMER_BAND_HEX: Record<TimerBand, { fill: string; ink: string }> =
	Object.freeze({
		under: { fill: "#e7f0e8", ink: "#416166" },
		green: { fill: TIMER_SIGNAL_HEX.green, ink: "#ffffff" },
		yellow: { fill: TIMER_SIGNAL_HEX.yellow, ink: "#1a1405" },
		red: { fill: TIMER_SIGNAL_HEX.red, ink: "#ffffff" },
		over: { fill: "#7a1218", ink: "#ffffff" },
	});
