/**
 * Did that speech count (#730).
 *
 * The SETTLED question, and deliberately not the live one. `timer-signal.ts`
 * (#729) answers "what colour is the card at this instant" off a running clock;
 * this answers "was that inside the qualifying window" off a stored
 * measurement, once, after the fact. Both read `timing-window.ts`; neither
 * imports the other, because they are different questions asked at different
 * times and a module that answered both would invite a caller to use the wrong
 * one.
 *
 * ## Derived, never stored
 *
 * `meeting_timings` stores the elapsed seconds and a COPY of the marks in force
 * when the clock stopped. It does not store a verdict, and it must not: a
 * verdict is the marks plus a RULE, and the rule is the club's — a stored
 * `qualified` would freeze today's rule into a row nobody can re-read. Storing
 * the marks and deriving the verdict stays true both ways: an officer editing
 * the agenda's min/max next month cannot re-decide a past speech (the marks are
 * on the row), and a change to the grace rule itself correctly re-reads every
 * historical row through the new one.
 *
 * `qualifyingWindow` is what supplies the rule, so the 30-second grace is
 * stated in exactly one place in this repo (`TIMING_GRACE_MINUTES`) and this
 * module never restates it.
 */
import { tableTopicsLastQualifyingSeconds } from "./table-topics-limits";
import { qualifyingWindow } from "./timing-window";

/**
 * `unknown` is a real answer and not an error case: a beat can carry a partial
 * or absent trio of marks, `meeting_timings` records that honestly as nulls,
 * and "we measured 6:11 against no stated window" is the truth about such a
 * row. Reporting `qualified` there would invent a window the club never set.
 */
export type TimingVerdict = "qualified" | "under" | "over" | "unknown";

/** The marks as `meeting_timings` stores them — minutes, each independently
 *  nullable, because that is what the column allows. */
export interface StoredTimingMarks {
	markGreen: number | null;
	markRed: number | null;
}

/** A Table Topics row's stored window, in SECONDS (#1696): the club's
 *  qualifying window copied onto the row when it was measured. */
export interface StoredTableTopicsWindow {
	windowMinSeconds: number | null;
	windowMaxSeconds: number | null;
}

/**
 * The verdict for a stored measurement.
 *
 * `kind` is REQUIRED, and each member carries its own rule, so a new kind has
 * to state its own rule rather than silently inheriting another's (the
 * two-walls failure `agenda-template-slides.ts` records).
 *
 * - `"speech"`: the window is the marks' green/red with 0:30 grace either side,
 *   INCLUSIVE at both ends (#357), so exactly 4:30 and 7:30 both count.
 * - `"tableTopics"` (#1696, maintainer decision 2026-12-09): a response
 *   qualifies from the CLUB's minimum exactly (no lower grace) to its maximum
 *   plus the 30 s upper grace (`tableTopicsLastQualifyingSeconds`, the same
 *   derivation the live clock reads), INCLUSIVE at both ends: on a 1:00-2:00
 *   window 2:30 qualifies and 2:31 is over. Both bounds null is "unknown"; a
 *   half-stated window is unknown too, never half-judged.
 */
export function timingVerdict(
	elapsedSeconds: number,
	marks: StoredTimingMarks,
	kind: "speech",
): TimingVerdict;
export function timingVerdict(
	elapsedSeconds: number,
	window: StoredTableTopicsWindow,
	kind: "tableTopics",
): TimingVerdict;
export function timingVerdict(
	elapsedSeconds: number,
	stored: StoredTimingMarks | StoredTableTopicsWindow,
	kind: "speech" | "tableTopics",
): TimingVerdict {
	if (kind === "tableTopics") {
		const w = stored as StoredTableTopicsWindow;
		if (w.windowMinSeconds === null || w.windowMaxSeconds === null) {
			return "unknown";
		}
		if (elapsedSeconds < w.windowMinSeconds) return "under";
		if (
			elapsedSeconds >
			tableTopicsLastQualifyingSeconds({ maxSeconds: w.windowMaxSeconds })
		) {
			return "over";
		}
		return "qualified";
	}
	const marks = stored as StoredTimingMarks;
	// `qualifyingWindow` is null unless BOTH edges are set — `speechWindow`'s
	// rule, shared with the printed agenda — so a half-stated trio is unknown
	// here rather than half-judged.
	const window = qualifyingWindow(marks.markGreen, marks.markRed);
	if (!window) return "unknown";
	const minutes = elapsedSeconds / 60;
	if (minutes < window.fromMinutes) return "under";
	if (minutes > window.toMinutes) return "over";
	return "qualified";
}

/** A stored timing as the three callers hold it (the timer receipt, the minutes
 *  screen, the minutes PDF): either a slot row with marks or a Table Topics row
 *  with a window. The window fields are optional because an offline snapshot
 *  from an earlier deploy has none. */
export interface StoredTimingRow {
	markGreen: number | null;
	markRed: number | null;
	tableTopicsSpeakerId?: string | null;
	windowMinSeconds?: number | null;
	windowMaxSeconds?: number | null;
}

/**
 * The verdict for a stored row, picking the kind FROM THE ROW (#1696): a row
 * with a Table Topics speaker is judged against its stored window, anything
 * else by the speech rule. One decision in one place, so the receipt, the
 * minutes screen and the PDF cannot pick differently.
 */
export function timingVerdictForRow(
	elapsedSeconds: number,
	row: StoredTimingRow,
): TimingVerdict {
	if (row.tableTopicsSpeakerId != null) {
		return timingVerdict(
			elapsedSeconds,
			{
				windowMinSeconds: row.windowMinSeconds ?? null,
				windowMaxSeconds: row.windowMaxSeconds ?? null,
			},
			"tableTopics",
		);
	}
	return timingVerdict(elapsedSeconds, row, "speech");
}

/** What the verdict says on a printed record. Sentence case, because these land
 *  in the minutes PDF beside a name rather than as a badge. */
export const TIMING_VERDICT_LABEL: Record<TimingVerdict, string> =
	Object.freeze({
		qualified: "Qualified",
		under: "Under time",
		over: "Over time",
		unknown: "No window set",
	});
