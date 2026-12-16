// src/components/timer/timer-presets.ts
//
// The public `/timer` page's presets and mark validation (#1248). Pure: no
// React, nothing from `#/server` or `#/db`.
//
// Marks are held as `m:ss` TEXT while being edited and become `TimingMarks`
// (float minutes, the unit `timerSignal` reads) only once they validate. The
// disqualification point is NOT a setting here: it is `timerSignal(..., "speech")`
// reading red + `TIMING_GRACE_MINUTES`, and `disqualifiedAfter` below only
// PRINTS that same number.
import type { TimingMarks } from "#/lib/agenda-runsheet";
import { formatElapsedSeconds, parseStopwatch } from "#/lib/timer-state";
import { TIMING_GRACE_MINUTES } from "#/lib/timing-window";

export type PresetId = "ice-breaker" | "speech" | "table-topics" | "evaluation";
export type Selection = PresetId | "custom";

export type MarkFields = { green: string; yellow: string; red: string };

export const PRESETS: readonly {
	id: PresetId;
	label: string;
	marks: TimingMarks;
}[] = [
	{ id: "ice-breaker", label: "Ice Breaker", marks: mk(4, 5, 6) },
	{ id: "speech", label: "Speech", marks: mk(5, 6, 7) },
	{ id: "table-topics", label: "Table Topics", marks: mk(1, 1.5, 2) },
	{ id: "evaluation", label: "Evaluation", marks: mk(2, 2.5, 3) },
];

function mk(green: number, yellow: number, red: number): TimingMarks {
	return { green, yellow, red };
}

/** Float minutes → the `m:ss` a field shows. */
export function minutesToField(minutes: number): string {
	return formatElapsedSeconds(Math.round(minutes * 60));
}

export function fieldsForMarks(marks: TimingMarks): MarkFields {
	return {
		green: minutesToField(marks.green),
		yellow: minutesToField(marks.yellow),
		red: minutesToField(marks.red),
	};
}

export function presetById(id: PresetId) {
	const preset = PRESETS.find((p) => p.id === id);
	if (!preset) throw new Error(`unknown preset ${id}`);
	return preset;
}

export type MarksResult =
	| { ok: true; marks: TimingMarks }
	| { ok: false; message: string };

/** A mark as typed, in seconds, or null. `m:ss` as the stopwatch writes it, OR
 *  bare digits, because the phone's numeric keypad has no colon: the last two
 *  digits are the seconds and anything before them the minutes ("500" is 5:00,
 *  "1030" is 10:30, "45" is 0:45, "5" is 0:05). Seconds above 59 are refused
 *  ("75" is not 1:15), never guessed at. */
export function parseMark(text: string): number | null {
	const t = text.trim();
	const m = /^(\d{1,3})(\d{2})$/.exec(t) ?? /^()(\d{1,2})$/.exec(t);
	if (!m) return parseStopwatch(t);
	const sec = Number(m[2]);
	if (sec > 59) return null;
	return Number(m[1] || 0) * 60 + sec;
}

/** 0 < green < yellow < red, each typed as `m:ss` or bare digits. */
export function validateMarks(fields: MarkFields): MarksResult {
	const g = parseMark(fields.green);
	const y = parseMark(fields.yellow);
	const r = parseMark(fields.red);
	if (g === null || y === null || r === null) {
		return {
			ok: false,
			message: "Enter each mark as minutes and seconds, like 5:00 or 500.",
		};
	}
	if (g <= 0) return { ok: false, message: "Green must be after 0:00." };
	if (!(g < y && y < r)) {
		return {
			ok: false,
			message: "Marks must run green, then yellow, then red, each later.",
		};
	}
	return { ok: true, marks: { green: g / 60, yellow: y / 60, red: r / 60 } };
}

/** "6:30" for a red of 6:00. The same instant `timerSignal` flips to `over`. */
export function disqualifiedAfter(marks: TimingMarks): string {
	return minutesToField(marks.red + TIMING_GRACE_MINUTES);
}

const STORAGE_KEY = "gavelup:timer";

export type Remembered = {
	selection: Selection;
	fields: MarkFields;
	showClock: boolean;
};

/** Best-effort: storage can be absent, blocked or full, and the page must work
 *  without it. Anything malformed reads as "nothing remembered". */
export function loadRemembered(): Remembered | null {
	try {
		const raw = window.localStorage.getItem(STORAGE_KEY);
		if (!raw) return null;
		const v = JSON.parse(raw) as Partial<Remembered>;
		const f = v.fields;
		const okSel =
			v.selection === "custom" || PRESETS.some((p) => p.id === v.selection);
		if (
			!okSel ||
			!f ||
			typeof f.green !== "string" ||
			typeof f.yellow !== "string" ||
			typeof f.red !== "string" ||
			typeof v.showClock !== "boolean"
		) {
			return null;
		}
		return {
			selection: v.selection as Selection,
			fields: { green: f.green, yellow: f.yellow, red: f.red },
			showClock: v.showClock,
		};
	} catch {
		return null;
	}
}

export function saveRemembered(value: Remembered): void {
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
	} catch {
		// Not remembering is the whole cost.
	}
}

export const RESULTS_KEY = "gavelup:timer:results";

/** Saved results kept on this device; the 201st evicts the oldest. */
export const MAX_RESULTS = 200;
export const MAX_NAME_LENGTH = 80;

/** One saved time (#1695). `marks` are minutes, as `TimingMarks`. `entered` is
 *  true when the time was typed rather than measured. */
export type TimerResult = {
	id: string;
	name: string;
	elapsedSeconds: number;
	marks: TimingMarks;
	presetLabel: string;
	entered: boolean;
	savedAt: number;
};

function isPositive(n: unknown): n is number {
	return typeof n === "number" && Number.isFinite(n) && n > 0;
}

/** A stored entry, or null when it fails any check. */
function parseResult(raw: unknown): TimerResult | null {
	if (typeof raw !== "object" || raw === null) return null;
	const v = raw as Record<string, unknown>;
	const m = v.marks as Record<string, unknown> | null | undefined;
	if (
		typeof v.id !== "string" ||
		v.id === "" ||
		typeof v.name !== "string" ||
		v.name.length < 1 ||
		v.name.length > MAX_NAME_LENGTH ||
		typeof v.elapsedSeconds !== "number" ||
		!Number.isInteger(v.elapsedSeconds) ||
		v.elapsedSeconds < 0 ||
		typeof m !== "object" ||
		m === null ||
		!isPositive(m.green) ||
		!isPositive(m.yellow) ||
		!isPositive(m.red) ||
		!(m.green < m.yellow && m.yellow < m.red) ||
		typeof v.presetLabel !== "string" ||
		v.presetLabel === "" ||
		typeof v.entered !== "boolean" ||
		typeof v.savedAt !== "number" ||
		!Number.isFinite(v.savedAt)
	) {
		return null;
	}
	return {
		id: v.id,
		name: v.name,
		elapsedSeconds: v.elapsedSeconds,
		marks: { green: m.green, yellow: m.yellow, red: m.red },
		presetLabel: v.presetLabel,
		entered: v.entered,
		savedAt: v.savedAt,
	};
}

export type ReadResults =
	| { ok: true; list: TimerResult[] }
	| { ok: false; list: [] };

/** Reads the stored list. `ok: false` when storage cannot be read or holds
 *  something that is not a list, so a page can say "couldn't load" rather than
 *  "none saved". A bad entry is dropped on its own, a repeated id keeps its
 *  first, and past `MAX_RESULTS` the NEWEST by `savedAt` are kept, the same
 *  rule `appendResult` evicts by (storage order is kept; on a tie the later
 *  entry stays). */
export function readResults(): ReadResults {
	try {
		const raw = window.localStorage.getItem(RESULTS_KEY);
		if (!raw) return { ok: true, list: [] };
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return { ok: false, list: [] };
		const seen = new Set<string>();
		let out: TimerResult[] = [];
		for (const entry of parsed) {
			const r = parseResult(entry);
			if (!r || seen.has(r.id)) continue;
			seen.add(r.id);
			out.push(r);
		}
		if (out.length > MAX_RESULTS) {
			const keep = new Set(
				out
					.map((r, i) => ({ r, i }))
					.sort((a, b) => b.r.savedAt - a.r.savedAt || b.i - a.i)
					.slice(0, MAX_RESULTS)
					.map((x) => x.r.id),
			);
			out = out.filter((r) => keep.has(r.id));
		}
		return { ok: true, list: out };
	} catch {
		return { ok: false, list: [] };
	}
}

/** `readResults` for a caller that treats "unreadable" as "empty". */
export function loadResults(): TimerResult[] {
	return readResults().list;
}

/** Newest first. On a tie the entry stored later comes first. */
export function newestFirst(list: readonly TimerResult[]): TimerResult[] {
	return list
		.map((r, i) => ({ r, i }))
		.sort((a, b) => b.r.savedAt - a.r.savedAt || b.i - a.i)
		.map((x) => x.r);
}

/** A trimmed name of 1..MAX_NAME_LENGTH characters, or null. */
export function cleanName(raw: string): string | null {
	const name = raw.trim();
	return name.length >= 1 && name.length <= MAX_NAME_LENGTH ? name : null;
}

export const NAME_ERROR = `Enter a name, up to ${MAX_NAME_LENGTH} characters.`;
export const TIME_ERROR =
	"Enter the time as minutes and seconds, like 5:30 or 530.";

/** One entry from a name and a time (`null` = the time did not parse), or the
 *  message to show. The one path both the measured and the typed save take. */
export function buildResult(input: {
	name: string;
	seconds: number | null;
	marks: TimingMarks;
	presetLabel: string;
	entered: boolean;
}): { entry: TimerResult; error: null } | { entry: null; error: string } {
	const name = cleanName(input.name);
	if (!name) return { entry: null, error: NAME_ERROR };
	if (input.seconds === null) return { entry: null, error: TIME_ERROR };
	return {
		error: null,
		entry: {
			id: newResultId(),
			name,
			elapsedSeconds: input.seconds,
			marks: input.marks,
			presetLabel: input.presetLabel,
			entered: input.entered,
			savedAt: Date.now(),
		},
	};
}

export const RESULT_GONE = "That result is no longer saved on this device.";

/** `list` with the entry `id` given a new name and time, or the message to
 *  show. Keeps `id`, `marks`, `presetLabel` and `savedAt`, so the list order
 *  does not move. `entered` turns true once the time differs from the measured
 *  one, and never turns back: a typed time stays "typed". */
export function editResult(
	list: readonly TimerResult[],
	id: string,
	input: { name: string; seconds: number | null },
): { list: TimerResult[]; error: null } | { list: null; error: string } {
	const name = cleanName(input.name);
	if (!name) return { list: null, error: NAME_ERROR };
	if (input.seconds === null) return { list: null, error: TIME_ERROR };
	const seconds = input.seconds;
	if (!list.some((r) => r.id === id)) {
		return { list: null, error: RESULT_GONE };
	}
	return {
		error: null,
		list: list.map((r) =>
			r.id === id
				? {
						...r,
						name,
						elapsedSeconds: seconds,
						entered: r.entered || seconds !== r.elapsedSeconds,
					}
				: r,
		),
	};
}

/** Writes the list, or removes the key for an empty one. False when storage
 *  refused, so the caller can keep the time on screen. */
export function saveResults(list: readonly TimerResult[]): boolean {
	try {
		if (list.length === 0) window.localStorage.removeItem(RESULTS_KEY);
		else window.localStorage.setItem(RESULTS_KEY, JSON.stringify(list));
		return true;
	} catch {
		return false;
	}
}

/** `list` plus `next`; past `MAX_RESULTS` the entry with the smallest
 *  `savedAt` is dropped (the first such one on a tie). */
export function appendResult(
	list: readonly TimerResult[],
	next: TimerResult,
): { list: TimerResult[]; evicted: boolean } {
	const out = [...list, next];
	if (out.length <= MAX_RESULTS) return { list: out, evicted: false };
	let oldest = 0;
	for (let i = 1; i < out.length; i++) {
		if (out[i].savedAt < out[oldest].savedAt) oldest = i;
	}
	out.splice(oldest, 1);
	return { list: out, evicted: true };
}

export function newResultId(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID()
		: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
