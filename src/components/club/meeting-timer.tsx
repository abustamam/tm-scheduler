// src/components/club/meeting-timer.tsx
//
// The Timer's stopwatch (#729) — one clock per timed segment, on the phone of
// the person whose whole job is a measurement.
//
// ## Why the markup is here and not in the route
//
// `club.$clubId.meeting.$meetingId_.me_.timer.tsx` imports `#/server/meetings`,
// which reaches `#/db` and throws `DATABASE_URL is not set` on import — so
// anything left in the route file is untestable by construction. That is the
// same boundary `personal-meeting-editors.tsx` sits on, and the same reason:
// `personal-duty-routes.guard.test.ts` can only assert the route's WIRING
// against its source text, while everything below is an ordinary render test.
//
// ## What gets a clock
//
// Every row with `marks !== null`, in run-sheet order, including the rows whose
// `slotId` is null. An officer who put timing marks on an event beat wants to
// time it, and a null `slotId` costs only the ability to RECORD (#730) — never
// the ability to measure. `buildTimerSegments` below is that rule, exported so
// it is asserted rather than described.
//
// ## The clock is not a counter
//
// `timer-state.ts` holds the phase machine and computes elapsed time from the
// wall clock on every read; the interval here carries NO state and exists only
// to force a re-render. A dropped tick — a backgrounded tab, a throttled timer,
// a phone that dimmed — therefore costs a stale pixel and never a stale
// measurement. See that module's header for why the obvious shape drifts.
import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, Loader2 } from "lucide-react";
import {
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";
import {
	type RecordOutcome,
	SegmentClock,
	SegmentMarksLine,
	type TimerGroup,
	type TimerSegment,
	type UnrecordableReason,
} from "#/components/timer/timer-clock";
import { TimingResult } from "#/components/timer/timing-result";
import { Button } from "#/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog";
import { Input } from "#/components/ui/input";
import { useWakeLock } from "#/hooks/use-wake-lock";
import type { AgendaRow, AgendaSlot, TimingMarks } from "#/lib/agenda-runsheet";
import {
	hasTableTopicsLimits,
	TABLE_TOPICS_ROLE_KEY,
	type TableTopicsLimits,
} from "#/lib/table-topics-limits";
import { SPEAKER_NAME_MAX } from "#/lib/table-topics-timer-speakers";
import { isTimeableRole } from "#/lib/timeable-roles";
import {
	elapsedSeconds,
	formatElapsedSeconds,
	IDLE_TIMER,
	type TimerAction,
	type TimerState,
	timerReducer,
} from "#/lib/timer-state";
import { storedTimingPill } from "#/lib/timing-band";
import {
	addTableTopicsSpeakerAsTimerFn,
	listTableTopicsSpeakersForTimerFn,
	moveTableTopicsSpeakerAsTimerFn,
	recordTiming,
	removeTableTopicsSpeakerAsTimerFn,
} from "#/server/timings";

// The clock/display half lives in `#/components/timer/timer-clock` (#1248) so
// the public `/timer` page can render it without reaching `#/server`. These
// types stay importable from here for the callers that already do.
export type { TimerGroup, TimerSegment, UnrecordableReason };

/** The columns `isTimeableRole` reads, per slot. A `Map` so the lookup is not
 *  a scan per row on an agenda that can carry dozens of slots. */
type SlotColumns = { isSpeakerRole: boolean; category: string };

/** Which section a clock sits in (#1897). From slot COLUMNS only, never from
 *  `roleLabel` or `who`: clubs rename roles, and a club that calls Speaker
 *  "Presenter" must still group under Prepared speeches. Order matters: Table
 *  Topics wins over everything, even a row with no slot. */
function groupOf(
	kind: TimerSegment["kind"],
	slot: SlotColumns | undefined,
): TimerGroup {
	if (kind === "tableTopics") return "tableTopics";
	if (slot?.category === "evaluator") return "evaluations";
	if (slot?.isSpeakerRole === true) return "speeches";
	return "other";
}

const GROUP_HEADING: Record<TimerGroup, string> = {
	speeches: "Prepared speeches",
	tableTopics: "Table Topics",
	evaluations: "Evaluations",
	other: "Other timed segments",
};

/**
 * The timed rows of a run sheet, in order.
 *
 * `marks !== null` is the ONLY filter on WHICH ROWS APPEAR, deliberately: the
 * printed agenda decides which rows carry a trio of marks, and this surface
 * must clock exactly those. Adding a second condition here (only slot-backed
 * rows, only speeches) would put the phone and the paper into disagreement
 * about what the Timer is timing.
 *
 * `recordable` is a separate question with a separate answer, and keeping the
 * two apart is the whole shape of #729/#730: every marked row gets a CLOCK,
 * and only a slot-backed timeable one gets a RECORD.
 */
export function buildTimerSegments(
	rows: readonly AgendaRow[],
	slots: readonly Pick<AgendaSlot, "id" | "isSpeakerRole" | "category">[] = [],
): TimerSegment[] {
	const columns = new Map<string, SlotColumns>(
		slots.map((s) => [
			s.id,
			{ isSpeakerRole: s.isSpeakerRole, category: s.category },
		]),
	);
	const segments: TimerSegment[] = [];
	rows.forEach((row, index) => {
		if (!row.marks) return;
		const slotId = row.slotId ?? null;
		const slot = slotId ? columns.get(slotId) : undefined;
		// `slot` is undefined when the row names no slot AND when the caller
		// passed no slots at all — #729's shape, where nothing is recordable
		// because nothing can be. The two are told apart below by `slotId`.
		const recordable = slot !== undefined && isTimeableRole(slot);
		const kind =
			row.roleKey === TABLE_TOPICS_ROLE_KEY ? "tableTopics" : "speech";
		segments.push({
			key: slotId ?? `row-${index}`,
			slotId,
			// `roleLabel`/`holder` rather than splitting `who`: that string is
			// genuinely ambiguous (#463) and its own docblock says so.
			roleLabel: row.roleLabel ?? row.who,
			holder: row.holder ?? null,
			marks: row.marks,
			kind,
			group: groupOf(kind, slot),
			recordable,
			unrecordableReason: recordable
				? null
				: slotId === null
					? "no-single-slot"
					: slot === undefined
						? null
						: "not-timeable",
		});
	});
	return segments;
}

/** A clock that may be about a Table Topics speaker rather than an agenda slot
 *  (#1696). Still a `TimerSegment` to `SegmentClock`. */
type SpeakerAwareSegment = TimerSegment & { tableTopicsSpeakerId?: string };

export type MeetingTimerProps = {
	/** The meeting's date line, for the page's eyebrow. */
	when: string;
	/** Where "back to your meeting page" goes — the duty registry owns that
	 *  path (`personalMeetingHref`), so the route passes it in rather than this
	 *  component spelling a second copy of it. */
	backHref: string;
	/** The run sheet, already resolved by the caller through the SAME
	 *  `resolveAgendaRows` seam the printed agenda and the deck use. */
	rows: readonly AgendaRow[];
	/** The club's Table Topics window (#443), for the disqualification point.
	 *  Null when the club has stated none, in which case a Table Topics clock
	 *  runs the standard window and disqualifies after 2:30 — see `timerSignal`. */
	tableTopicsLimits: TableTopicsLimits | null;
	/** The meeting's slots, for the two `role_definitions` columns
	 *  `isTimeableRole` reads. Omit to get #729's pure stopwatch: with no slot
	 *  columns nothing is recordable, which is the honest default. */
	slots?: readonly Pick<AgendaSlot, "id" | "isSpeakerRole" | "category">[];
	/**
	 * Present when this surface may write (#730); absent for a viewer who cannot.
	 *
	 * `canRecord` is an AFFORDANCE, re-decided server-side on every request — the
	 * client computes it from the meeting's own slots (am I the Timer, the TMOD,
	 * or an officer) so a member who is none of those is not shown a control that
	 * would only produce an error. It grants nothing.
	 */
	recording?: {
		/** The meeting's UUID. NEVER the `$meetingId` URL segment — that is a
		 *  club-local date key and the writer validates a uuid. */
		meetingId: string;
		/** Self-asserted roster identity (#317). Club-scoped server-side. */
		actorMemberId: string;
		canRecord: boolean;
	};
};

/** The groups that have a clock, in the order the run sheet first reaches each. */
function groupOrder(segments: readonly TimerSegment[]): TimerGroup[] {
	const order: TimerGroup[] = [];
	for (const s of segments) {
		const g = s.group ?? "other";
		if (!order.includes(g)) order.push(g);
	}
	return order;
}

export function MeetingTimer({
	when,
	backHref,
	rows,
	tableTopicsLimits,
	slots,
	recording,
}: MeetingTimerProps) {
	const segments = buildTimerSegments(rows, slots);
	const canRecord = recording?.canRecord ?? false;
	// The Table Topics segment's card carries the speakers list (#1696). The
	// FIRST one only: the list is per meeting, not per card.
	const ttSegment = segments.find((s) => s.kind === "tableTopics") ?? null;
	const speakers = useTableTopicsSpeakers(
		canRecord && ttSegment ? (recording?.meetingId ?? null) : null,
		recording?.actorMemberId ?? null,
	);
	const speakerSegments: SpeakerAwareSegment[] = ttSegment
		? speakers.list.speakers.map((sp) => ({
				key: `tt:${sp.id}`,
				slotId: null,
				tableTopicsSpeakerId: sp.id,
				roleLabel: sp.name,
				// The subtitle slot, where a speech clock shows its holder.
				holder: "Table Topics speaker",
				group: "tableTopics" as const,
				// The Table Topics segment's own marks: the window this club's
				// speakers are judged by, and what the server copies onto the row.
				marks: ttSegment.marks,
				kind: "tableTopics" as const,
				recordable: true,
				unrecordableReason: null,
			}))
		: [];
	// Without recording rights there is no speaker list, but a reader can still
	// time someone: one clock that cannot be recorded, on the TT row's marks.
	const readOnlySegment: TimerSegment | null =
		ttSegment && !canRecord
			? {
					key: "tt:read-only",
					slotId: null,
					roleLabel: "Table Topics speaker",
					holder: null,
					marks: ttSegment.marks,
					kind: "tableTopics",
					group: "tableTopics",
					recordable: false,
					unrecordableReason: null,
				}
			: null;
	const [states, setStates] = useState<Record<string, TimerState>>({});
	/**
	 * The authoritative clock store; `states` is its render mirror.
	 *
	 * INVARIANT: `setStates` is called from `dispatch` and nowhere else, and
	 * every call writes this ref first. Two sources of truth are worth it here
	 * for the reason `dispatch` sets out — the reducer has to run outside the
	 * state updater, so it needs a synchronous read of the current clocks that a
	 * render snapshot cannot give it.
	 */
	const statesRef = useRef<Record<string, TimerState>>({});
	const [outcomes, setOutcomes] = useState<Record<string, RecordOutcome>>({});
	/**
	 * Per-segment generation (#1791): which measurement a save belongs to.
	 *
	 * It increments on every `dispatch` for the segment and when a typed time's
	 * save is applied; starting a save does not. `record` captures it and applies
	 * its result only while it is unchanged, so a response for a card that has
	 * since been reset, restarted or re-measured lands nowhere.
	 */
	const generationsRef = useRef<Record<string, number>>({});
	const bumpGeneration = useCallback((key: string) => {
		generationsRef.current[key] = (generationsRef.current[key] ?? 0) + 1;
	}, []);
	/** Writes in flight per segment (#1899). A count, so overlapping saves are
	 *  handled: Remove stays disabled until the last one settles. */
	const [inFlight, setInFlight] = useState<Record<string, number>>({});
	const countWrite = useCallback((key: string, delta: 1 | -1) => {
		setInFlight((prev) => ({ ...prev, [key]: (prev[key] ?? 0) + delta }));
	}, []);
	/** The time each save on this device stored (#1899). Reset does not clear it:
	 *  it clears the clock, not the stored row, which a Remove would delete. */
	const [savedTimes, setSavedTimes] = useState<Record<string, SavedTime>>({});
	/** The time of a save that failed, which may be stored all the same (the
	 *  response was lost) or may exist only on this card. */
	const [unconfirmed, setUnconfirmed] = useState<Record<string, number>>({});
	/** Saves in flight per segment, and the segments where two ran at once. */
	const savingRef = useRef<Record<string, number>>({});
	const overlappedRef = useRef(new Set<string>());
	const { lastListIssued, refresh } = speakers;
	// The tick. State, not a ref, because its only job is to make React render
	// again — see the module header on why it carries no measurement.
	const [now, setNow] = useState(() => Date.now());
	const running = [
		...segments,
		...speakerSegments,
		...(readOnlySegment ? [readOnlySegment] : []),
	].some((s) => (states[s.key] ?? IDLE_TIMER).phase === "running");

	useEffect(() => {
		if (!running) return;
		// 200ms rather than 1000ms: at one second the displayed number lags the
		// real one by up to a full second, which on a surface whose job is a
		// boundary instant is the difference between a red card and a green one.
		const id = setInterval(() => setNow(Date.now()), 200);
		return () => clearInterval(id);
	}, [running]);

	useWakeLock(running);

	/**
	 * Store what a stopped clock measured (#730).
	 *
	 * Fired from the STOP transition and from nowhere else — a pause is not a
	 * finished measurement, and `timer-state.ts` refuses to resume a stopped
	 * clock precisely so the surface cannot end up showing a number the stored
	 * row no longer matches.
	 *
	 * Everything it decides is an affordance: the server re-runs the timeable
	 * check and the whole actor ladder, and its refusal is what the Timer sees.
	 * Both refusals are shown VERBATIM, because they mean different things —
	 * "this segment has no one speaker" and "not you" send the Timer to two
	 * different places, which is why the server throws two named errors rather
	 * than one.
	 */
	const record = useCallback(
		async (
			segment: SpeakerAwareSegment,
			elapsedSeconds: number,
			// A typed time (#1694) shows a refusal in its own editor, so the card's
			// outcome line must not repeat it.
			typed = false,
			// The marks to send in place of the segment's: a retry (#1791) is judged
			// against the marks in force when the clock stopped.
			marksToSend: TimingMarks = segment.marks,
		): Promise<{ refusal: string | null; applied: boolean }> => {
			const subject = segment.tableTopicsSpeakerId
				? { tableTopicsSpeakerId: segment.tableTopicsSpeakerId }
				: segment.slotId
					? { slotId: segment.slotId }
					: null;
			if (!recording?.canRecord || !segment.recordable || !subject) {
				return { refusal: null, applied: true };
			}
			const generation = generationsRef.current[segment.key] ?? 0;
			const current = () =>
				(generationsRef.current[segment.key] ?? 0) === generation;
			const sentMarks = {
				green: marksToSend.green,
				yellow: marksToSend.yellow,
				red: marksToSend.red,
			};
			// A typed time keeps the receipt it is about to replace until the server
			// answers, so a refusal leaves the card as it was.
			if (!typed) {
				setOutcomes((prev) => ({
					...prev,
					[segment.key]: { status: "saving" },
				}));
			}
			countWrite(segment.key, 1);
			const others = savingRef.current[segment.key] ?? 0;
			savingRef.current[segment.key] = others + 1;
			if (others > 0) overlappedRef.current.add(segment.key);
			try {
				const saved = await recordTiming({
					data: {
						meetingId: recording.meetingId,
						// Exactly one subject (#1696): a slot, or a Table Topics speaker.
						...subject,
						elapsedSeconds,
						// The marks the clock was JUDGED against travel with the
						// measurement, so the row records the window in force at the time
						// and a later agenda edit cannot re-decide it.
						marks: sentMarks,
						actorMemberId: recording.actorMemberId,
					},
				});
				// Before the generation check: the row is stored either way (#1899).
				const listAtSettle = lastListIssued();
				setSavedTimes((prev) => ({
					...prev,
					[segment.key]: { seconds: saved.elapsedSeconds, listAtSettle },
				}));
				setUnconfirmed((prev) => {
					const { [segment.key]: _drop, ...rest } = prev;
					return rest;
				});
				// A response for a measurement the card has moved on from changes
				// nothing (#1791).
				if (!current()) return { refusal: null, applied: false };
				if (typed) bumpGeneration(segment.key);
				setOutcomes((prev) => ({
					...prev,
					[segment.key]: {
						status: "saved",
						elapsedSeconds: saved.elapsedSeconds,
						// Derived from what the SERVER stored, not from what this render
						// happens to hold: if the two ever differ, the record is the
						// truth and the Timer should be reading it.
						// The kind comes from the stored ROW: a Table Topics speaker is
						// judged against the window stored on it, not against marks.
						...storedTimingPill(saved),
					},
				}));
			} catch (err) {
				// Before the generation check: a Reset does not make the doubt go away.
				setUnconfirmed((prev) => ({
					...prev,
					[segment.key]: elapsedSeconds,
				}));
				const message =
					err instanceof Error
						? err.message
						: typed
							? "Couldn't save that time. Try again."
							: "Couldn't save that time. The clock still shows it.";
				if (typed) return { refusal: message, applied: false };
				if (!current()) return { refusal: null, applied: false };
				setOutcomes((prev) => ({
					...prev,
					[segment.key]: {
						status: "error",
						message,
						// What this request sent, so "Try again" resends the same thing.
						retry: { elapsedSeconds, marks: sentMarks },
					},
				}));
			} finally {
				savingRef.current[segment.key] -= 1;
				// Neither send nor response order is commit order, so after saves
				// for one speaker overlapped, only a new list says which time is
				// stored (#1899). Remove stays off until that list lands or fails.
				if (
					savingRef.current[segment.key] === 0 &&
					overlappedRef.current.delete(segment.key) &&
					segment.tableTopicsSpeakerId
				) {
					countWrite(segment.key, 1);
					void refresh().settled.then(() => countWrite(segment.key, -1));
				}
				countWrite(segment.key, -1);
			}
			return { refusal: null, applied: true };
		},
		[recording, bumpGeneration, countWrite, lastListIssued, refresh],
	);

	const dispatch = useCallback(
		(segment: SpeakerAwareSegment, action: TimerAction) => {
			const key = segment.key;
			bumpGeneration(key);
			// The reducer runs OUTSIDE the state updater, against the ref.
			//
			// It used to run inside `setStates((prev) => …)` with the record fired
			// from there, which is a side effect in a place React is allowed to run
			// twice: StrictMode double-invokes updaters and a concurrent render can
			// replay them, so one Stop could send TWO `recordTiming` POSTs — a
			// duplicated measurement of a real speech. A test that renders outside
			// StrictMode cannot see it, which is why there is one below that does.
			//
			// This is an event handler, which React never double-invokes, so the
			// synchronous ref write here is safe — and it is also what makes two
			// dispatches inside one tick read each other rather than both seeing the
			// render's stale snapshot. `use-offline-minutes.ts` keeps `meetingIdRef`
			// and `drainingRef` for the same "a synchronous read the render cycle
			// cannot give me" reason.
			const next = timerReducer(statesRef.current[key] ?? IDLE_TIMER, action);
			statesRef.current = { ...statesRef.current, [key]: next };
			setStates(statesRef.current);
			// Read the elapsed time off the state the reducer just produced, not off
			// a fresh `Date.now()` a tick later: a stop is a closed interval, and
			// re-measuring afterwards would record whatever the render loop happened
			// to see. `action.now` is passed for form only — a `stopped` state has no
			// open interval, so `elapsedSeconds` does not read it — and it is the
			// stop instant rather than an arbitrary later one.
			if (action.type === "stop" && next.phase === "stopped") {
				void record(segment, elapsedSeconds(next, action.now));
			}
			// Clearing the clock clears its receipt too: leaving "Recorded 6:11"
			// under a 0:00 clock invites a re-read of a number that is no longer on
			// screen. The stored row is untouched — a reset is a display action, and
			// re-recording is what replaces the row.
			if (action.type === "reset") {
				setOutcomes((prev) => {
					if (!(key in prev)) return prev;
					const { [key]: _dropped, ...rest } = prev;
					return rest;
				});
			}
			// Repaint immediately rather than waiting up to 200ms for the next tick —
			// a Start whose clock still reads 0:00 for a fifth of a second reads as a
			// tap that did not land, and the Timer taps again.
			setNow(Date.now());
		},
		[record, bumpGeneration],
	);

	// A typed time goes through the same `record` as Stop. On success the clock
	// returns to idle WITHOUT clearing the receipt (`dispatch`'s reset would).
	const enterTime = useCallback(
		async (segment: SpeakerAwareSegment, seconds: number) => {
			const { refusal, applied } = await record(segment, seconds, true);
			// Not applied and not refused: the card moved on while this was in
			// flight (#1791), so it neither shows the receipt nor resets the clock.
			if (refusal === null && applied) {
				statesRef.current = {
					...statesRef.current,
					[segment.key]: timerReducer(
						statesRef.current[segment.key] ?? IDLE_TIMER,
						{ type: "reset" },
					),
				};
				setStates(statesRef.current);
			}
			return refusal;
		},
		[record],
	);

	// "Try again" on a failed save (#1791): the same elapsed time and the marks
	// that request sent, whatever the agenda says now.
	const retrySave = useCallback(
		(segment: SpeakerAwareSegment) => {
			const outcome = outcomes[segment.key];
			if (outcome?.status !== "error" || !outcome.retry) return;
			void record(
				segment,
				outcome.retry.elapsedSeconds,
				false,
				outcome.retry.marks,
			);
		},
		[outcomes, record],
	);

	const sectionId = useId();
	const limits = hasTableTopicsLimits(tableTopicsLimits)
		? tableTopicsLimits
		: null;

	return (
		<div className="mx-auto w-full max-w-reading space-y-4 p-4 pb-10">
			<header className="space-y-1 pt-2">
				<p className="text-muted-foreground text-xs font-semibold uppercase tracking-[0.04em]">
					{when}
				</p>
				<h1 className="font-display text-2xl font-semibold tracking-tight">
					Time the meeting
				</h1>
				<p className="text-muted-foreground text-sm">
					One clock per timed segment, with this meeting's own green, yellow and
					red. Everything runs on this device — it keeps going with no signal.
				</p>
			</header>

			{segments.length === 0 ? (
				// Explicit, never a blank page: an agenda with no timed row is a real
				// state (a club that has set no min/max on anything), and a Timer
				// staring at an empty screen cannot tell it from a broken link.
				<p className="rounded-md border border-border p-3 text-muted-foreground text-sm">
					Nothing on this agenda has timing marks yet, so there is nothing to
					time. Whoever edits the agenda can add a minimum and maximum to a
					segment.
				</p>
			) : (
				<div className="space-y-8">
					{groupOrder(segments)
						.filter((group) => group !== "tableTopics" || ttSegment)
						.map((group) => (
							<section
								key={group}
								aria-labelledby={`${sectionId}-${group}`}
								className="space-y-3"
							>
								<h2
									id={`${sectionId}-${group}`}
									className="font-display text-2xl font-semibold tracking-tight"
								>
									{GROUP_HEADING[group]}
								</h2>
								{group === "tableTopics" ? (
									ttSegment ? (
										<>
											<p className="text-sm">
												{ttSegment.holder
													? `Run by ${ttSegment.holder}`
													: "No Table Topics Master yet"}
											</p>
											<SegmentMarksLine segment={ttSegment} limits={limits} />
											{canRecord && recording ? (
												<TableTopicsSpeakers
													speakers={speakers}
													segments={speakerSegments}
													states={states}
													outcomes={outcomes}
													now={now}
													limits={limits}
													meetingId={recording.meetingId}
													actorMemberId={recording.actorMemberId}
													onAction={dispatch}
													onEnterTime={enterTime}
													onRetry={retrySave}
													inFlight={inFlight}
													savedTimes={savedTimes}
													unconfirmed={unconfirmed}
													countWrite={countWrite}
												/>
											) : readOnlySegment ? (
												<SegmentClock
													segment={readOnlySegment}
													state={states[readOnlySegment.key] ?? IDLE_TIMER}
													now={now}
													limits={limits}
													outcome={undefined}
													canRecord={false}
													headingLevel={3}
													onAction={(action) =>
														dispatch(readOnlySegment, action)
													}
												/>
											) : null}
										</>
									) : null
								) : (
									<ul className="space-y-3">
										{segments
											.filter((s) => s.group === group)
											.map((segment) => (
												<li key={segment.key}>
													<SegmentClock
														segment={segment}
														state={states[segment.key] ?? IDLE_TIMER}
														now={now}
														limits={limits}
														outcome={outcomes[segment.key]}
														canRecord={canRecord}
														headingLevel={3}
														onAction={(action) => dispatch(segment, action)}
														onEnterTime={(seconds) =>
															enterTime(segment, seconds)
														}
														onRetry={() => retrySave(segment)}
													/>
												</li>
											))}
									</ul>
								)}
							</section>
						))}
				</div>
			)}

			<div className="flex flex-wrap gap-x-4 gap-y-2">
				<Link
					to={backHref}
					className="inline-block text-sm text-primary hover:underline"
				>
					Back to your meeting page
				</Link>
				{/* The same clock with no meeting behind it (#1248): a contest
				    practice, another club's meeting, a speech rehearsed at home. */}
				<Link
					to="/timer"
					className="inline-block text-sm text-primary hover:underline"
				>
					Standalone timer
				</Link>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Table Topics speakers (#1696)
// ---------------------------------------------------------------------------

/** A time this device stored, and the number of the last list request issued
 *  before its save settled. A list requested after that knows about the save, so
 *  its `timing` wins. */
type SavedTime = { seconds: number; listAtSettle: number };

type SpeakersList = Awaited<
	ReturnType<typeof listTableTopicsSpeakersForTimerFn>
>;
type Speaker = SpeakersList["speakers"][number];

const NO_SPEAKERS: SpeakersList = {
	speakers: [],
	candidates: { members: [], guests: [] },
};

/**
 * Load this meeting's Table Topics speakers for the Timer. `null` meetingId
 * means "not this viewer's surface": nothing is fetched. The server re-runs the
 * whole actor ladder, so a refusal arrives as `error` and the list stays empty.
 */
function useTableTopicsSpeakers(
	meetingId: string | null,
	actorMemberId: string | null,
) {
	const [list, setList] = useState<SpeakersList>(NO_SPEAKERS);
	const [error, setError] = useState<string | null>(null);
	// Each request carries an increasing number. A response is applied only when
	// its number beats every one applied so far, so an older response arriving
	// late never takes a speaker back out of the list (#1898). `appliedSeq` is
	// state so a chip hidden "until the next refresh" can read it.
	const issued = useRef(0);
	const applied = useRef(0);
	const [appliedSeq, setAppliedSeq] = useState(0);
	/** The last list applied, for a callback older than it (a toast's Undo). */
	const latest = useRef(NO_SPEAKERS);
	const lastListIssued = useCallback(() => issued.current, []);
	/** Starts a refresh. `seq` is its number; `settled` resolves once it has
	 *  been applied, superseded or has failed. */
	const refresh = useCallback(() => {
		const seq = ++issued.current;
		const load = async () => {
			if (!meetingId) return;
			try {
				const next = await listTableTopicsSpeakersForTimerFn({
					data: {
						meetingId,
						...(actorMemberId ? { actorMemberId } : {}),
					},
				});
				if (seq <= applied.current) return;
				applied.current = seq;
				latest.current = next;
				setList(next);
				setAppliedSeq(seq);
				// Only the newest request may clear an error: an older success
				// arriving after a newer failure does not have what that one asked.
				if (seq === issued.current) setError(null);
			} catch (err) {
				// Only the NEWEST request's failure shows: an older one failing
				// after a newer one was issued or applied says nothing current.
				if (seq !== issued.current || seq <= applied.current) return;
				setError(
					err instanceof Error ? err.message : "Couldn't load the speakers.",
				);
			}
		};
		return { seq, settled: load() };
	}, [meetingId, actorMemberId]);
	useEffect(() => {
		refresh();
	}, [refresh]);
	return { list, latest, error, refresh, appliedSeq, lastListIssued };
}

function TableTopicsSpeakers({
	speakers,
	segments,
	states,
	outcomes,
	now,
	limits,
	meetingId,
	actorMemberId,
	onAction,
	onEnterTime,
	onRetry,
	inFlight,
	savedTimes,
	unconfirmed,
	countWrite,
}: {
	speakers: ReturnType<typeof useTableTopicsSpeakers>;
	segments: SpeakerAwareSegment[];
	states: Record<string, TimerState>;
	outcomes: Record<string, RecordOutcome>;
	now: number;
	limits: TableTopicsLimits | null;
	meetingId: string;
	actorMemberId: string;
	onAction: (segment: SpeakerAwareSegment, action: TimerAction) => void;
	onEnterTime: (
		segment: SpeakerAwareSegment,
		seconds: number,
	) => Promise<string | null>;
	onRetry: (segment: SpeakerAwareSegment) => void;
	inFlight: Record<string, number>;
	savedTimes: Record<string, SavedTime>;
	unconfirmed: Record<string, number>;
	countWrite: (key: string, delta: 1 | -1) => void;
}) {
	const { list, refresh, appliedSeq } = speakers;
	const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
	// Being removed, or removed and waiting for the refresh that drops them: the
	// whole card is off, so nothing can be timed on a row about to be deleted and
	// a second tap cannot offer a second Undo. The ref is what the callbacks read,
	// for a call a disabled fieldset does not stop.
	const leavingRef = useRef(new Set<string>());
	const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
	const setIsLeaving = (speakerId: string, is: boolean) => {
		if (is) leavingRef.current.add(speakerId);
		else leavingRef.current.delete(speakerId);
		setLeaving(new Set(leavingRef.current));
	};
	useEffect(() => {
		// An id the list no longer has is done leaving: a row later re-created
		// with it (a chip replaying its add) is live.
		const listed = new Set(speakers.list.speakers.map((sp) => sp.id));
		let changed = false;
		for (const id of leavingRef.current) {
			if (!listed.has(id)) changed = leavingRef.current.delete(id);
		}
		if (changed) setLeaving(new Set(leavingRef.current));
	}, [speakers.list]);
	// A move sends an absolute index read off the rendered list. So after any
	// write here that changes who is listed or in what order, no move until a
	// list requested AFTER that write settled has been applied. A failed refresh
	// leaves Move off; Reload issues a newer one.
	const [writesInFlight, setWritesInFlight] = useState(0);
	const [awaitedSeq, setAwaitedSeq] = useState(0);
	const movesLocked = writesInFlight > 0 || appliedSeq < awaitedSeq;
	const beginListWrite = () => setWritesInFlight((n) => n + 1);
	/** Returns the number of the refresh that will show the write. */
	const endListWrite = () => {
		const { seq } = refresh();
		setAwaitedSeq(seq);
		setWritesInFlight((n) => n - 1);
		return seq;
	};
	// Chip key of each person an Undo is putting back: null while it runs, then
	// the number of the refresh that will show them.
	const [restoring, setRestoring] = useState<Record<string, number | null>>({});
	// Chip keys put back (by their chip or by Undo) since their last removal, so
	// an older toast's Undo does not add them twice.
	const putBackRef = useRef(new Set<string>());
	// Chip key -> the row id of an add not yet seen to land, shared by the chip
	// and Undo: the server dedupes on it, so the two cannot add a person twice.
	const addIds = useRef(new Map<string, string>());
	// The Move button that had focus when tapped: disabling it drops focus.
	const refocusRef = useRef<{ id: string; direction: "up" | "down" } | null>(
		null,
	);
	const [confirming, setConfirming] = useState<{
		speaker: Speaker;
		key: string;
		seconds: number;
		unconfirmed: boolean;
	} | null>(null);
	// The dialog has no trigger of its own, so focus is put back by hand: on the
	// Remove button that opened it, or on the list once the row is going.
	const listRef = useRef<HTMLDivElement>(null);
	const returnFocusRef = useRef<HTMLElement | null>(null);

	useEffect(() => {
		const wanted = refocusRef.current;
		if (movesLocked || !wanted) return;
		refocusRef.current = null;
		// Only if focus was lost: never taken from something focused since.
		const active = document.activeElement;
		if (active && active !== document.body && !active.matches(":disabled")) {
			return;
		}
		const find = (direction: "up" | "down") =>
			listRef.current?.querySelector<HTMLButtonElement>(
				`[data-move="${wanted.id}:${direction}"]:not(:disabled)`,
			);
		(
			find(wanted.direction) ?? find(wanted.direction === "up" ? "down" : "up")
		)?.focus();
	}, [movesLocked]);

	/** One remove or move: counted as a write on the speaker, its failure shown
	 *  under the card, and the list re-read either way. True on success. */
	const write = async (
		key: string,
		speakerId: string,
		fallback: string,
		send: () => Promise<unknown>,
	): Promise<boolean> => {
		setRowErrors((prev) => {
			const { [speakerId]: _drop, ...rest } = prev;
			return rest;
		});
		countWrite(key, 1);
		beginListWrite();
		try {
			await send();
			return true;
		} catch (err) {
			setRowErrors((prev) => ({
				...prev,
				[speakerId]: err instanceof Error ? err.message : fallback,
			}));
			return false;
		} finally {
			countWrite(key, -1);
			endListWrite();
		}
	};

	const move = (key: string, speakerId: string, toIndex: number) =>
		write(key, speakerId, "Couldn't move that speaker.", () =>
			moveTableTopicsSpeakerAsTimerFn({
				data: { meetingId, id: speakerId, toIndex, actorMemberId },
			}),
		);

	/** Put a removed speaker back: a new row, then one move to the old place,
	 *  which is after the nearest of `before` still listed. */
	const restore = async (
		name: string,
		subject: { memberId: string } | { guestId: string },
		before: string[],
	) => {
		const chipKey = chipKeyOf(subject);
		const id = addIdFor(addIds.current, chipKey);
		const keys = speakers.latest.current.speakers
			.filter((sp) => !leavingRef.current.has(sp.id))
			.map(speakerKey);
		const previous = [...before].reverse().find((k) => keys.includes(k));
		const toIndex = previous ? keys.indexOf(previous) + 1 : 0;
		putBackRef.current.add(chipKey);
		setRestoring((prev) => ({ ...prev, [chipKey]: null }));
		// Counted on the new row, which another refresh may reveal early.
		countWrite(`tt:${id}`, 1);
		beginListWrite();
		let added = false;
		try {
			await addTableTopicsSpeakerAsTimerFn({
				data: { meetingId, id, actorMemberId, ...subject },
			});
			added = true;
			addIds.current.delete(chipKey);
			await moveTableTopicsSpeakerAsTimerFn({
				data: { meetingId, id, toIndex, actorMemberId },
			});
		} catch (err) {
			if (added) toast(`Restored ${name} at the end of the list`);
			else {
				toast.error(`Couldn't restore ${name}`, {
					description: err instanceof Error ? err.message : undefined,
				});
			}
		}
		countWrite(`tt:${id}`, -1);
		const seq = endListWrite();
		if (added) setRestoring((prev) => ({ ...prev, [chipKey]: seq }));
		else {
			putBackRef.current.delete(chipKey);
			setRestoring((prev) => {
				const { [chipKey]: _drop, ...rest } = prev;
				return rest;
			});
		}
	};

	/** Already put back, or being: an add chip since the removal, or a row in
	 *  the latest list. Read at Undo time, never from the toast's own render. */
	const isBack = (subject: { memberId: string } | { guestId: string }) =>
		putBackRef.current.has(chipKeyOf(subject)) ||
		speakers.latest.current.speakers.some(
			(sp) =>
				!leavingRef.current.has(sp.id) &&
				("memberId" in subject
					? sp.memberId === subject.memberId
					: sp.guestId === subject.guestId),
		);

	const remove = async (speaker: Speaker, key: string, offerUndo: boolean) => {
		if (leavingRef.current.has(speaker.id)) return;
		// Who was above, leaving rows included: their removal may yet fail.
		const before = list.speakers
			.slice(
				0,
				list.speakers.findIndex((sp) => sp.id === speaker.id),
			)
			.map(speakerKey);
		// Offered only where the add would be accepted again: a member still
		// linked, or a guest on this meeting's list.
		const subject = speaker.memberId
			? { memberId: speaker.memberId }
			: speaker.guestId &&
					list.candidates.guests.some((g) => g.id === speaker.guestId)
				? { guestId: speaker.guestId }
				: null;
		setIsLeaving(speaker.id, true);
		refocusRef.current = null;
		if (subject) putBackRef.current.delete(chipKeyOf(subject));
		const ok = await write(
			key,
			speaker.id,
			"Couldn't remove that speaker.",
			() =>
				removeTableTopicsSpeakerAsTimerFn({
					data: { meetingId, id: speaker.id, actorMemberId },
				}),
		);
		if (!ok) {
			setIsLeaving(speaker.id, false);
			return;
		}
		if (!offerUndo) return;
		// One Undo per toast: only the first tap sends it.
		let undone = false;
		toast(`Removed ${speaker.name}`, {
			duration: 6000,
			...(subject
				? {
						action: {
							label: "Undo",
							onClick: () => {
								if (undone || isBack(subject)) return;
								undone = true;
								void restore(speaker.name, subject, before);
							},
						},
					}
				: {}),
		});
	};

	return (
		// Focusable only so a confirmed remove has somewhere stable to put focus.
		// biome-ignore lint/a11y/useSemanticElements: a fieldset here would be a form group, which this is not
		<div
			ref={listRef}
			role="group"
			aria-label="Table Topics speakers"
			tabIndex={-1}
			className="space-y-2 focus:outline-none"
		>
			{speakers.error ? (
				<div className="flex flex-wrap items-center gap-2">
					<p className="text-destructive text-xs">{speakers.error}</p>
					<Button
						type="button"
						variant="outline"
						className="min-h-11 sm:min-h-0"
						onClick={() => speakers.refresh()}
					>
						Reload
					</Button>
				</div>
			) : null}
			{segments.length === 0 && !speakers.error ? (
				<p className="text-muted-foreground text-xs">
					No speakers yet. Add each one as they stand up, then time them.
				</p>
			) : null}
			<ul className="space-y-4">
				{segments.map((segment) => {
					const index = list.speakers.findIndex(
						(sp) => sp.id === segment.tableTopicsSpeakerId,
					);
					const speaker = list.speakers[index];
					const stored = speaker.timing;
					const saved = savedTimes[segment.key];
					const recordedSeconds =
						saved && appliedSeq <= saved.listAtSettle
							? saved.seconds
							: stored?.elapsedSeconds;
					const doubtfulSeconds = unconfirmed[segment.key];
					const gone = leaving.has(speaker.id);
					const busy = (inFlight[segment.key] ?? 0) > 0;
					const running =
						(states[segment.key] ?? IDLE_TIMER).phase === "running";
					return (
						<li key={segment.key} className="space-y-2">
							<fieldset disabled={gone} className="min-w-0">
								<SegmentClock
									segment={segment}
									state={states[segment.key] ?? IDLE_TIMER}
									now={now}
									limits={limits}
									outcome={outcomes[segment.key]}
									canRecord
									headingLevel={3}
									onAction={(action) => {
										if (leavingRef.current.has(speaker.id)) return;
										onAction(segment, action);
									}}
									onEnterTime={async (seconds) =>
										leavingRef.current.has(speaker.id)
											? "That speaker is being removed."
											: onEnterTime(segment, seconds)
									}
									onRetry={() => {
										if (leavingRef.current.has(speaker.id)) return;
										onRetry(segment);
									}}
								/>
							</fieldset>
							{stored && !outcomes[segment.key] ? (
								<p className="flex flex-wrap items-center gap-x-2 text-muted-foreground text-xs">
									Already recorded
									<TimingResult
										size="md"
										elapsedSeconds={stored.elapsedSeconds}
										// The window STORED on the row, not the club's current
										// limits (which may have changed since); an older cached
										// response has none, which reads as null.
										{...storedTimingPill({
											tableTopicsSpeakerId: segment.tableTopicsSpeakerId,
											windowMinSeconds: stored.windowMinSeconds ?? null,
											windowMaxSeconds: stored.windowMaxSeconds ?? null,
											markGreen: null,
											markRed: null,
											elapsedSeconds: stored.elapsedSeconds,
										})}
									/>
								</p>
							) : null}
							<div className="flex flex-wrap gap-2">
								<Button
									type="button"
									variant="outline"
									className="min-h-11"
									aria-label={`Move up ${speaker.name}`}
									data-move={`${speaker.id}:up`}
									disabled={gone || movesLocked || index === 0}
									onClick={(e) => {
										refocusRef.current =
											document.activeElement === e.currentTarget
												? { id: speaker.id, direction: "up" }
												: null;
										void move(segment.key, speaker.id, index - 1);
									}}
								>
									<ArrowUp className="size-4" aria-hidden />
									Move up
								</Button>
								<Button
									type="button"
									variant="outline"
									className="min-h-11"
									aria-label={`Move down ${speaker.name}`}
									data-move={`${speaker.id}:down`}
									disabled={
										gone || movesLocked || index === list.speakers.length - 1
									}
									onClick={(e) => {
										refocusRef.current =
											document.activeElement === e.currentTarget
												? { id: speaker.id, direction: "down" }
												: null;
										void move(segment.key, speaker.id, index + 1);
									}}
								>
									<ArrowDown className="size-4" aria-hidden />
									Move down
								</Button>
								<Button
									type="button"
									variant="ghost"
									className="ml-auto min-h-11 text-destructive hover:text-destructive"
									aria-label={`Remove ${speaker.name}`}
									disabled={gone || running || busy}
									onClick={(e) => {
										const seconds = recordedSeconds ?? doubtfulSeconds;
										if (seconds === undefined) {
											void remove(speaker, segment.key, true);
											return;
										}
										returnFocusRef.current = e.currentTarget;
										setConfirming({
											speaker,
											key: segment.key,
											seconds,
											unconfirmed: recordedSeconds === undefined,
										});
									}}
								>
									Remove
								</Button>
							</div>
							{rowErrors[speaker.id] ? (
								<p className="text-destructive text-xs" role="alert">
									{rowErrors[speaker.id]}
								</p>
							) : null}
						</li>
					);
				})}
			</ul>
			<Dialog
				open={confirming !== null}
				onOpenChange={(open) => {
					if (!open) setConfirming(null);
				}}
			>
				{confirming ? (
					<DialogContent
						onCloseAutoFocus={(e) => {
							e.preventDefault();
							returnFocusRef.current?.focus();
						}}
					>
						<DialogHeader>
							<DialogTitle>Remove {confirming.speaker.name}?</DialogTitle>
							<DialogDescription>
								{confirming.unconfirmed
									? "Their time of "
									: "Their recorded time of "}
								<span className="tabular-nums">
									{formatElapsedSeconds(confirming.seconds)}
								</span>
								{confirming.unconfirmed
									? " may not have been saved. Removing them deletes it."
									: " is deleted too."}
							</DialogDescription>
						</DialogHeader>
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								className="min-h-11"
								onClick={() => setConfirming(null)}
							>
								Keep
							</Button>
							<Button
								type="button"
								variant="destructive"
								className="min-h-11"
								onClick={() => {
									returnFocusRef.current = listRef.current;
									setConfirming(null);
									void remove(confirming.speaker, confirming.key, false);
								}}
							>
								Remove
							</Button>
						</DialogFooter>
					</DialogContent>
				) : null}
			</Dialog>
			<AddSpeakerControls
				speakers={speakers}
				meetingId={meetingId}
				actorMemberId={actorMemberId}
				restoring={restoring}
				putBackRef={putBackRef}
				addIds={addIds}
			/>
		</div>
	);
}

/** The add chip's key for a member or a guest. */
const chipKeyOf = (subject: { memberId: string } | { guestId: string }) =>
	"memberId" in subject
		? `member:${subject.memberId}`
		: `guest:${subject.guestId}`;

/** A listed speaker's chip key; the row id when nobody is linked. */
const speakerKey = (sp: Speaker) =>
	sp.memberId
		? chipKeyOf({ memberId: sp.memberId })
		: sp.guestId
			? chipKeyOf({ guestId: sp.guestId })
			: sp.id;

function addIdFor(ids: Map<string, string>, chipKey: string) {
	const id = ids.get(chipKey) ?? crypto.randomUUID();
	ids.set(chipKey, id);
	return id;
}

/** More chips than this and the "Find someone" box appears (#1898). Judged on
 *  the unfiltered count, never on what a query leaves visible. */
const CHIP_SEARCH_THRESHOLD = 12;

const ADD_SPEAKER_FAILED = "Couldn't add that speaker.";

type Chip = {
	key: string;
	kind: "member" | "guest";
	id: string;
	name: string;
	label: string;
};

/** One-tap chips for everyone already known, and an always-on new-guest field
 *  (#1898). Every add mints its ids once and keeps them across a failure, until
 *  the person is listed, so a replay of a lost acknowledgement adds nothing
 *  twice. */
function AddSpeakerControls({
	speakers,
	meetingId,
	actorMemberId,
	restoring,
	putBackRef,
	addIds,
}: {
	speakers: ReturnType<typeof useTableTopicsSpeakers>;
	meetingId: string;
	actorMemberId: string;
	/** Marked while a chip's add runs and after it succeeds. */
	putBackRef: RefObject<Set<string>>;
	/** Chip key -> row id, shared with Undo. */
	addIds: RefObject<Map<string, string>>;
	/** People an Undo is putting back (#1899): no chip, so it cannot add them a
	 *  second time. Same shape as `hidden`, with null while the add runs. */
	restoring: Record<string, number | null>;
}) {
	const { list, appliedSeq, refresh } = speakers;
	const searchId = useId();
	const nameId = useId();
	const [query, setQuery] = useState("");
	const [pending, setPending] = useState<Record<string, true>>({});
	const [failed, setFailed] = useState<Record<string, string>>({});
	// chip key -> the number of the refresh that follows its successful add.
	// Hidden until a refresh with that number (or a later one) is applied; from
	// then on the server's `speakers` alone decide.
	const [hidden, setHidden] = useState<Record<string, number>>({});
	// A listed person's add has landed: a later one, after a removal, is a new
	// row with a new id and no old error.
	useEffect(() => {
		const listed = list.speakers.map(speakerKey);
		for (const key of listed) addIds.current.delete(key);
		setFailed((f) =>
			Object.fromEntries(
				Object.entries(f).filter(([key]) => !listed.includes(key)),
			),
		);
	}, [list.speakers, addIds]);

	const inList = new Set<string>();
	for (const sp of list.speakers) {
		if (sp.memberId) inList.add(`member:${sp.memberId}`);
		if (sp.guestId) inList.add(`guest:${sp.guestId}`);
	}
	const byName = (a: { name: string }, b: { name: string }) =>
		a.name.localeCompare(b.name);
	// Guests, then members with no role tonight, then members with one; by name
	// within each group.
	const chips: Chip[] = [
		...[...list.candidates.guests].sort(byName).map(
			(g): Chip => ({
				key: `guest:${g.id}`,
				kind: "guest",
				id: g.id,
				name: g.name,
				label: g.name,
			}),
		),
		...[...list.candidates.members]
			.sort(
				(a, b) =>
					Number(a.roleTonight !== null) - Number(b.roleTonight !== null) ||
					byName(a, b),
			)
			.map(
				(m): Chip => ({
					key: `member:${m.id}`,
					kind: "member",
					id: m.id,
					name: m.name,
					label:
						m.roleTonight === null ? m.name : `${m.name} · ${m.roleTonight}`,
				}),
			),
	].filter(
		(c) =>
			!inList.has(c.key) &&
			!(c.key in hidden && appliedSeq < hidden[c.key]) &&
			!(c.key in restoring && appliedSeq < (restoring[c.key] ?? Infinity)),
	);
	const showSearch = chips.length > CHIP_SEARCH_THRESHOLD;
	useEffect(() => {
		if (!showSearch) setQuery("");
	}, [showSearch]);
	const needle = showSearch ? query.trim().toLowerCase() : "";
	const visible = needle
		? chips.filter((c) => c.name.toLowerCase().includes(needle))
		: chips;

	const tap = async (chip: Chip) => {
		const id = addIdFor(addIds.current, chip.key);
		putBackRef.current.add(chip.key);
		setPending((p) => ({ ...p, [chip.key]: true }));
		setFailed((f) => {
			const { [chip.key]: _drop, ...rest } = f;
			return rest;
		});
		try {
			await addTableTopicsSpeakerAsTimerFn({
				data: {
					meetingId,
					id,
					actorMemberId,
					...(chip.kind === "member"
						? { memberId: chip.id }
						: { guestId: chip.id }),
				},
			});
			addIds.current.delete(chip.key);
			setQuery("");
			const { seq } = refresh();
			setHidden((h) => ({ ...h, [chip.key]: seq }));
		} catch (err) {
			putBackRef.current.delete(chip.key);
			setFailed((f) => ({
				...f,
				[chip.key]: err instanceof Error ? err.message : ADD_SPEAKER_FAILED,
			}));
		} finally {
			setPending((p) => {
				const { [chip.key]: _drop, ...rest } = p;
				return rest;
			});
		}
	};

	// New guest: ids are minted for the text being sent and kept across a
	// failure; different text is a different guest and gets fresh ones.
	const [newName, setNewName] = useState("");
	const [guestBusy, setGuestBusy] = useState(false);
	const [guestError, setGuestError] = useState<string | null>(null);
	const guestIds = useRef<{
		name: string;
		id: string;
		newGuestId: string;
	} | null>(null);
	const nameRef = useRef<HTMLInputElement>(null);
	const submitGuest = async () => {
		const name = newName.trim();
		if (!name || guestBusy) return;
		if (guestIds.current?.name !== name) {
			guestIds.current = {
				name,
				id: crypto.randomUUID(),
				newGuestId: crypto.randomUUID(),
			};
		}
		const { id, newGuestId } = guestIds.current;
		setGuestBusy(true);
		setGuestError(null);
		try {
			await addTableTopicsSpeakerAsTimerFn({
				data: { meetingId, id, actorMemberId, newGuest: { name }, newGuestId },
			});
			guestIds.current = null;
			// The field stays editable during the call: clear only what was sent.
			setNewName((typed) => (typed.trim() === name ? "" : typed));
			refresh();
			nameRef.current?.focus();
		} catch (err) {
			setGuestError(err instanceof Error ? err.message : ADD_SPEAKER_FAILED);
		} finally {
			setGuestBusy(false);
		}
	};

	// A chip that has left the list (the add landed after all) takes its error
	// with it: there is no Retry left to offer.
	const chipKeys = new Set(chips.map((c) => c.key));
	const failedMessages = Object.entries(failed)
		.filter(([key]) => chipKeys.has(key))
		.map(([, message]) => message);
	return (
		<div className="space-y-3">
			{showSearch ? (
				<div className="space-y-1 text-sm">
					<label className="block font-semibold" htmlFor={searchId}>
						Find someone
					</label>
					<Input
						id={searchId}
						type="search"
						className="min-h-11 sm:min-h-0"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
					/>
				</div>
			) : null}
			{chips.length > 0 ? (
				<ul className="flex flex-wrap gap-2" aria-label="Add a speaker">
					{visible.map((chip) => (
						<li key={chip.key}>
							<Button
								type="button"
								variant="outline"
								className="min-h-11 rounded-full sm:min-h-0"
								disabled={chip.key in pending}
								onClick={() => void tap(chip)}
							>
								{chip.key in pending ? (
									<Loader2 className="size-4 animate-spin" aria-hidden />
								) : null}
								{chip.key in failed ? `Retry ${chip.name}` : chip.label}
							</Button>
						</li>
					))}
				</ul>
			) : null}
			{failedMessages.length > 0 ? (
				<p className="text-destructive text-xs" role="alert">
					{failedMessages[failedMessages.length - 1]}
				</p>
			) : null}
			<form
				className="space-y-1 text-sm"
				onSubmit={(e) => {
					e.preventDefault();
					void submitGuest();
				}}
			>
				<label className="block font-semibold" htmlFor={nameId}>
					New guest name
				</label>
				<div className="flex gap-2">
					<Input
						id={nameId}
						ref={nameRef}
						className="min-h-11 sm:min-h-0"
						value={newName}
						maxLength={SPEAKER_NAME_MAX}
						placeholder="Name"
						onChange={(e) => setNewName(e.target.value)}
					/>
					<Button
						type="submit"
						className="min-h-11 sm:min-h-0"
						disabled={guestBusy}
					>
						Add
					</Button>
				</div>
				{guestError ? (
					<p className="text-destructive text-xs" role="alert">
						{guestError}
					</p>
				) : null}
			</form>
		</div>
	);
}
