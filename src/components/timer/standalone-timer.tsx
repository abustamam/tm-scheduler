// src/components/timer/standalone-timer.tsx
//
// The public `/timer` page's body (#1248): a Toastmasters stopwatch with no
// club, meeting, identity or server write. Everything runs on this device.
//
// It renders the SAME `SegmentClock` the meeting timer does, with recording off
// (`canRecord: false`), and the band is `timerSignal(..., "speech")` — the rule
// whose `over` begins strictly after red + 0:30. Table Topics is a "speech" here
// too: the "tableTopics" kind reads a club's cap, and this page has no club.
import { useCallback, useEffect, useRef, useState } from "react";
import {
	SegmentClock,
	type TimerSegment,
	useWakeLock,
} from "#/components/timer/timer-clock";
import {
	appendResult,
	disqualifiedAfter,
	fieldsForMarks,
	loadRemembered,
	loadResults,
	MAX_NAME_LENGTH,
	MAX_RESULTS,
	type MarkFields,
	newResultId,
	PRESETS,
	parseMark,
	presetById,
	type Selection,
	saveRemembered,
	saveResults,
	type TimerResult,
	validateMarks,
} from "#/components/timer/timer-presets";
import { Button } from "#/components/ui/button";
import {
	elapsedSeconds,
	formatElapsedSeconds,
	IDLE_TIMER,
	type TimerAction,
	type TimerState,
	timerReducer,
} from "#/lib/timer-state";
import { TIMING_VERDICT_LABEL, timingVerdict } from "#/lib/timing-verdict";

const DEFAULT_PRESET = presetById("speech");

const SAVE_FAILED = "Couldn't save on this device";
const EVICTED = "Oldest result removed (200 max).";

const inputClass =
	"block min-h-11 w-full rounded-md border border-border bg-background px-3 text-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive";

const FIELD_LABELS: { key: keyof MarkFields; label: string; dot: string }[] = [
	{ key: "green", label: "Green", dot: "bg-timer-green" },
	{ key: "yellow", label: "Yellow", dot: "bg-timer-yellow" },
	{ key: "red", label: "Red", dot: "bg-timer-red" },
];

export function StandaloneTimer() {
	// Defaults on the server and on first client render so hydration agrees;
	// whatever was remembered is applied after mount.
	const [selection, setSelection] = useState<Selection>(DEFAULT_PRESET.id);
	const [fields, setFields] = useState<MarkFields>(() =>
		fieldsForMarks(DEFAULT_PRESET.marks),
	);
	const [showClock, setShowClock] = useState(true);
	const [state, setState] = useState<TimerState>(IDLE_TIMER);
	const stateRef = useRef<TimerState>(IDLE_TIMER);
	const [now, setNow] = useState(() => Date.now());
	const [loaded, setLoaded] = useState(false);
	// Saved results (#1695): none on the server and on first client render, read
	// after mount like the settings above.
	const [results, setResults] = useState<TimerResult[]>([]);
	const [saveName, setSaveName] = useState("");
	const [saveError, setSaveError] = useState<string | null>(null);
	const [typedName, setTypedName] = useState("");
	const [typedTime, setTypedTime] = useState("");
	const [typedError, setTypedError] = useState<string | null>(null);
	const [listNotice, setListNotice] = useState<string | null>(null);
	const [confirmClear, setConfirmClear] = useState(false);
	const saveCardRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		setResults(loadResults());
		const saved = loadRemembered();
		if (saved) {
			setSelection(saved.selection);
			setFields(saved.fields);
			setShowClock(saved.showClock);
		}
		setLoaded(true);
	}, []);

	useEffect(() => {
		if (loaded) saveRemembered({ selection, fields, showClock });
	}, [loaded, selection, fields, showClock]);

	const running = state.phase === "running";
	// Marks are fixed from Start until Reset: running, paused or stopped.
	const locked = state.phase !== "idle";
	const clockRef = useRef<HTMLDivElement>(null);
	const scrollOnStartRef = useRef(false);

	// Once Start has grown the block to full height, scroll it into view: asked
	// before that render, the browser clamps the target to the idle page's
	// short scroll range and the block lands low on the screen.
	useEffect(() => {
		if (state.phase === "idle" || !scrollOnStartRef.current) return;
		scrollOnStartRef.current = false;
		clockRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
	}, [state.phase]);

	useEffect(() => {
		if (!running) return;
		const id = setInterval(() => setNow(Date.now()), 200);
		return () => clearInterval(id);
	}, [running]);

	useWakeLock(running);

	const dispatch = useCallback((action: TimerAction) => {
		const leavingIdle =
			action.type === "start" && stateRef.current.phase === "idle";
		stateRef.current = timerReducer(stateRef.current, action);
		setState(stateRef.current);
		setNow(Date.now());
		// A phone held in landscape shows only a strip of page: bring the colour
		// block, which holds Start/Pause/Reset, to fill the screen once it runs.
		// Idle, the block is only as tall as its contents (#1270), so the scroll
		// waits for the render that grows it (see the effect above).
		if (leavingIdle) scrollOnStartRef.current = true;
	}, []);

	const result = validateMarks(fields);
	// Invalid marks show no clock at all (never a stale set): Start cannot be
	// reached, and the fields are only editable while idle.
	const segment: TimerSegment | null = result.ok
		? {
				key: "standalone",
				slotId: null,
				roleLabel: "Timer",
				holder: null,
				marks: result.marks,
				kind: "speech",
				recordable: false,
				unrecordableReason: null,
			}
		: null;

	const presetLabel =
		selection === "custom" ? "Custom" : presetById(selection).label;

	/** Appends, writes, and reports. Nothing changes on screen unless the write
	 *  took, so a refused write never costs the measured time. */
	const commit = (entry: TimerResult): string | null => {
		const { list, evicted } = appendResult(results, entry);
		if (!saveResults(list)) return SAVE_FAILED;
		setResults(list);
		setListNotice(evicted ? EVICTED : null);
		return null;
	};

	const cleanName = (raw: string): string | null => {
		const name = raw.trim();
		return name.length >= 1 && name.length <= MAX_NAME_LENGTH ? name : null;
	};

	const saveMeasured = () => {
		if (!result.ok) return;
		const name = cleanName(saveName);
		if (!name) {
			setSaveError(`Enter a name, up to ${MAX_NAME_LENGTH} characters.`);
			return;
		}
		const failure = commit({
			id: newResultId(),
			name,
			elapsedSeconds: elapsedSeconds(state, now),
			marks: result.marks,
			presetLabel,
			entered: false,
			savedAt: Date.now(),
		});
		setSaveError(failure);
		if (failure) return;
		setSaveName("");
		dispatch({ type: "reset" });
	};

	const saveTyped = () => {
		if (!result.ok) return;
		const name = cleanName(typedName);
		if (!name) {
			setTypedError(`Enter a name, up to ${MAX_NAME_LENGTH} characters.`);
			return;
		}
		const seconds = parseMark(typedTime);
		if (seconds === null) {
			setTypedError("Enter the time as minutes and seconds, like 5:30 or 530.");
			return;
		}
		const failure = commit({
			id: newResultId(),
			name,
			elapsedSeconds: seconds,
			marks: result.marks,
			presetLabel,
			entered: true,
			savedAt: Date.now(),
		});
		setTypedError(failure);
		if (failure) return;
		setTypedName("");
		setTypedTime("");
	};

	const remove = (id: string) => {
		const next = results.filter((r) => r.id !== id);
		if (!saveResults(next)) {
			setListNotice(SAVE_FAILED);
			return;
		}
		setResults(next);
		setListNotice(null);
	};

	const clearAll = () => {
		if (!confirmClear) {
			setConfirmClear(true);
			return;
		}
		setConfirmClear(false);
		if (!saveResults([])) {
			setListNotice(SAVE_FAILED);
			return;
		}
		setResults([]);
		setListNotice(null);
	};

	// Stopping puts the Name field in reach: the clock is the whole screen, so
	// the save card sits a screen below it. Instant, not smooth: a smooth scroll
	// that never finishes (a hidden tab) would leave Save off screen.
	useEffect(() => {
		if (state.phase === "stopped") {
			saveCardRef.current?.scrollIntoView?.({
				block: "center",
			});
		}
	}, [state.phase]);

	const pick = (next: Selection) => {
		setSelection(next);
		if (next !== "custom") setFields(fieldsForMarks(presetById(next).marks));
	};
	const edit = (key: keyof MarkFields, value: string) => {
		setSelection("custom");
		setFields((prev) => ({ ...prev, [key]: value }));
	};

	return (
		<main>
			<div className="mx-auto w-full max-w-reading space-y-4 px-4 pt-4 pb-4 sm:space-y-5 sm:pt-10 sm:pb-5">
				<header className="space-y-1">
					<h1 className="font-display text-2xl font-semibold sm:text-3xl tracking-tight">
						Toastmasters timer
					</h1>
					<p className="text-muted-foreground text-sm">
						Green, yellow and red cards for any speech. Runs on this device.
						Results you save stay on this device; nothing is sent.
					</p>
				</header>

				<div className="flex flex-wrap gap-2">
					{[...PRESETS, { id: "custom" as const, label: "Custom" }].map((p) => (
						<button
							key={p.id}
							type="button"
							aria-pressed={selection === p.id}
							disabled={locked}
							onClick={() => pick(p.id)}
							className={`min-h-11 cursor-pointer rounded-full border px-4 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 ${
								selection === p.id
									? "border-primary bg-primary text-primary-foreground"
									: "border-border hover:bg-muted"
							}`}
						>
							{p.label}
						</button>
					))}
				</div>

				<div className="grid grid-cols-3 gap-3">
					{FIELD_LABELS.map(({ key, label, dot }) => (
						<label key={key} className="space-y-1.5 text-sm font-semibold">
							<span className="flex items-center gap-1.5">
								<span
									aria-hidden
									className={`inline-block size-2.5 rounded-full ${dot}`}
								/>
								{label}
							</span>
							<input
								value={fields[key]}
								onChange={(e) => edit(key, e.target.value)}
								disabled={locked}
								inputMode="numeric"
								autoComplete="off"
								placeholder="m:ss"
								aria-invalid={!result.ok}
								className="block min-h-11 w-full rounded-md border border-border bg-background px-3 text-base tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 aria-invalid:border-destructive"
							/>
						</label>
					))}
				</div>

				<div className="flex flex-wrap items-center justify-between gap-x-4">
					{result.ok ? (
						<p className="text-muted-foreground text-sm">
							Disqualified after {disqualifiedAfter(result.marks)}
						</p>
					) : (
						<p role="alert" className="text-destructive text-sm">
							{result.message}
						</p>
					)}

					<label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-semibold">
						<input
							type="checkbox"
							checked={showClock}
							onChange={(e) => setShowClock(e.target.checked)}
							className="size-5 cursor-pointer accent-primary"
						/>
						Show clock
					</label>
				</div>
			</div>

			{/* Idle, the clock is a card in the same column as the settings above;
			    from Start it is the whole screen (`min-h-svh`), edge to edge. */}
			<div
				ref={clockRef}
				className={
					locked ? undefined : "mx-auto w-full max-w-reading px-4 pb-12"
				}
			>
				{segment ? (
					<SegmentClock
						variant="screen"
						segment={segment}
						state={state}
						now={now}
						limits={null}
						outcome={undefined}
						canRecord={false}
						showClock={showClock}
						onAction={dispatch}
					/>
				) : (
					<p className="p-4 text-muted-foreground text-sm">
						Fix the marks above to start the clock.
					</p>
				)}
				{state.phase === "stopped" && segment ? (
					<div
						ref={saveCardRef}
						className="mx-auto w-full max-w-reading space-y-2 px-4 py-4"
					>
						<p className="font-semibold text-sm">
							Stopped at {formatElapsedSeconds(elapsedSeconds(state, now))}
						</p>
						<form
							className="flex flex-wrap items-end gap-2"
							onSubmit={(e) => {
								e.preventDefault();
								saveMeasured();
							}}
						>
							<label className="min-w-40 flex-1 space-y-1.5 text-sm font-semibold">
								Name
								<input
									value={saveName}
									onChange={(e) => {
										setSaveName(e.target.value);
										setSaveError(null);
									}}
									maxLength={MAX_NAME_LENGTH}
									autoComplete="off"
									aria-invalid={saveError !== null}
									className={inputClass}
								/>
							</label>
							<Button type="submit" className="min-h-11">
								Save result
							</Button>
						</form>
						{saveError ? (
							<p role="alert" className="text-destructive text-sm">
								{saveError}
							</p>
						) : null}
					</div>
				) : null}
			</div>

			<div className="mx-auto w-full max-w-reading space-y-6 px-4 pb-12">
				<section aria-labelledby="enter-time" className="space-y-2">
					<h2 id="enter-time" className="font-display text-lg font-semibold">
						Enter a time
					</h2>
					<p className="text-muted-foreground text-sm">
						Timed it on another stopwatch? Type it in. It uses the marks above.
					</p>
					<form
						className="flex flex-wrap items-end gap-2"
						onSubmit={(e) => {
							e.preventDefault();
							saveTyped();
						}}
					>
						<label className="min-w-40 flex-1 space-y-1.5 text-sm font-semibold">
							Speaker name
							<input
								value={typedName}
								onChange={(e) => {
									setTypedName(e.target.value);
									setTypedError(null);
								}}
								maxLength={MAX_NAME_LENGTH}
								autoComplete="off"
								className={inputClass}
							/>
						</label>
						<label className="w-28 space-y-1.5 text-sm font-semibold">
							Time
							<input
								value={typedTime}
								onChange={(e) => {
									setTypedTime(e.target.value);
									setTypedError(null);
								}}
								inputMode="numeric"
								autoComplete="off"
								placeholder="m:ss"
								className={`${inputClass} tabular-nums`}
							/>
						</label>
						<Button
							type="submit"
							variant="outline"
							className="min-h-11"
							disabled={!result.ok}
						>
							Save time
						</Button>
					</form>
					{typedError ? (
						<p role="alert" className="text-destructive text-sm">
							{typedError}
						</p>
					) : null}
				</section>

				<section aria-labelledby="results" className="space-y-2">
					<div className="flex items-center justify-between gap-2">
						<h2 id="results" className="font-display text-lg font-semibold">
							Results
						</h2>
						{results.length > 0 ? (
							<div className="flex items-center gap-1">
								{confirmClear ? (
									<Button
										variant="ghost"
										className="min-h-11"
										onClick={() => setConfirmClear(false)}
									>
										Cancel
									</Button>
								) : null}
								<Button
									variant={confirmClear ? "destructive" : "ghost"}
									className="min-h-11"
									onClick={clearAll}
								>
									{confirmClear ? "Tap again to clear all" : "Clear all"}
								</Button>
							</div>
						) : null}
					</div>
					{listNotice ? (
						<output className="block text-muted-foreground text-sm">
							{listNotice}
						</output>
					) : null}
					{results.length === 0 ? (
						<p className="text-muted-foreground text-sm">
							No results saved yet. Stop the clock and name a time to keep it,
							up to {MAX_RESULTS}.
						</p>
					) : (
						<ul className="divide-y divide-border rounded-md border border-border">
							{[...results]
								.reverse()
								.sort((a, b) => b.savedAt - a.savedAt)
								.map((r) => (
									<li
										key={r.id}
										className="flex items-center justify-between gap-2 px-3 py-2"
									>
										<div className="min-w-0">
											<p className="truncate font-semibold">{r.name}</p>
											<p className="text-muted-foreground text-sm">
												<span className="tabular-nums">
													{formatElapsedSeconds(r.elapsedSeconds)}
												</span>{" "}
												·{" "}
												{
													TIMING_VERDICT_LABEL[
														timingVerdict(
															r.elapsedSeconds,
															{
																markGreen: r.marks.green,
																markRed: r.marks.red,
															},
															"speech",
														)
													]
												}{" "}
												· {r.presetLabel}
												{r.entered ? " · typed" : ""}
											</p>
										</div>
										<Button
											variant="ghost"
											className="min-h-11"
											aria-label={`Delete ${r.name}`}
											onClick={() => remove(r.id)}
										>
											Delete
										</Button>
									</li>
								))}
						</ul>
					)}
				</section>
			</div>
		</main>
	);
}
