// src/components/timer/results-list.tsx
//
// The saved results of `/timer` (#1695): loading, error, empty and list.
import { useEffect, useId, useRef, useState } from "react";
import { inputClass } from "#/components/timer/enter-time-form";
import { BAND_STRIPE_CLASS } from "#/components/timer/timer-band-stripe";
import {
	cleanName,
	MAX_NAME_LENGTH,
	MAX_RESULTS,
	newestFirst,
	parseMark,
	type TimerResult,
} from "#/components/timer/timer-presets";
import { TimingResult } from "#/components/timer/timing-result";
import type { ResultsStatus } from "#/components/timer/use-timer-results";
import { Button } from "#/components/ui/button";
import { formatElapsedSeconds } from "#/lib/timer-state";
import { storedTimingPill } from "#/lib/timing-band";
import { cn } from "#/lib/utils";

type EditInput = { name: string; seconds: number | null };

/** One row in edit mode (#1878). The error to show comes back from `onEdit`;
 *  the row stays open until the write took. */
function EditRow({
	result,
	onEdit,
	onDone,
}: {
	result: TimerResult;
	onEdit: (id: string, input: EditInput) => string | null;
	onDone: () => void;
}) {
	const [name, setName] = useState(result.name);
	const [time, setTime] = useState(formatElapsedSeconds(result.elapsedSeconds));
	const [error, setError] = useState<string | null>(null);
	const errorId = useId();
	// The Edit button this form replaced held focus; without this it falls to
	// <body>.
	const nameRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		nameRef.current?.focus();
	}, []);
	return (
		<form
			aria-label="Edit result"
			className="flex flex-wrap items-end gap-2"
			onSubmit={(e) => {
				e.preventDefault();
				const failure = onEdit(result.id, {
					name,
					seconds: parseMark(time),
				});
				setError(failure);
				if (!failure) onDone();
			}}
		>
			<label className="min-w-40 flex-1 space-y-1.5 text-sm font-semibold">
				Name
				<input
					ref={nameRef}
					value={name}
					onChange={(e) => {
						setName(e.target.value);
						setError(null);
					}}
					maxLength={MAX_NAME_LENGTH}
					autoComplete="off"
					aria-invalid={error !== null && cleanName(name) === null}
					aria-describedby={error ? errorId : undefined}
					className={inputClass}
				/>
			</label>
			<label className="w-28 space-y-1.5 text-sm font-semibold">
				Time
				<input
					value={time}
					onChange={(e) => {
						setTime(e.target.value);
						setError(null);
					}}
					inputMode="numeric"
					autoComplete="off"
					placeholder="m:ss"
					aria-invalid={error !== null && parseMark(time) === null}
					aria-describedby={error ? errorId : undefined}
					className={cn(inputClass, "tabular-nums")}
				/>
			</label>
			<div className="flex gap-1">
				<Button type="submit" variant="outline" className="min-h-11">
					Save
				</Button>
				<Button
					type="button"
					variant="ghost"
					className="min-h-11"
					onClick={onDone}
				>
					Cancel
				</Button>
			</div>
			{error ? (
				<p
					id={errorId}
					role="alert"
					className="basis-full text-destructive text-sm"
				>
					{error}
				</p>
			) : null}
		</form>
	);
}

export function ResultsList({
	results,
	status,
	notice,
	onRemove,
	onEdit,
	onClearAll,
}: {
	results: readonly TimerResult[];
	status: ResultsStatus;
	notice: string | null;
	onRemove: (id: string) => void;
	/** The error to show, or null once the edit was saved. Without it a row has
	 *  no Edit button (a render that only lists results). */
	onEdit?: (id: string, input: EditInput) => string | null;
	onClearAll: () => void;
}) {
	const [confirmClear, setConfirmClear] = useState(false);
	// One row at a time: opening another drops the first without saving.
	const [editingId, setEditingId] = useState<string | null>(null);
	// Closing the form (Save or Cancel) hands focus back to that row's Edit
	// button, which is mounted again by then.
	const editButtons = useRef(new Map<string, HTMLButtonElement>());
	const refocusId = useRef<string | null>(null);
	useEffect(() => {
		if (editingId !== null || refocusId.current === null) return;
		editButtons.current.get(refocusId.current)?.focus();
		refocusId.current = null;
	}, [editingId]);

	const clearAll = () => {
		if (!confirmClear) {
			setConfirmClear(true);
			return;
		}
		setConfirmClear(false);
		onClearAll();
	};

	return (
		<section aria-labelledby="results" className="space-y-2">
			<div className="flex items-center justify-between gap-2">
				<h2 id="results" className="font-semibold text-xl">
					Results
				</h2>
				{status === "ready" && results.length > 0 ? (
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
			{notice ? (
				<output className="block text-muted-foreground text-sm">
					{notice}
				</output>
			) : null}
			{status === "loading" ? (
				<p aria-busy="true" className="text-muted-foreground text-sm">
					Loading saved results…
				</p>
			) : status === "error" ? (
				<p role="alert" className="text-destructive text-sm">
					Couldn't read the results saved on this device. You can still save new
					ones.
				</p>
			) : results.length === 0 ? (
				<p className="text-muted-foreground text-sm">
					No results saved yet. Stop the clock and name a time to keep it, up to{" "}
					{MAX_RESULTS}.
				</p>
			) : (
				<ul className="divide-y divide-border rounded-md border border-border">
					{newestFirst(results).map((r) => {
						const pill = storedTimingPill({
							markGreen: r.marks.green,
							markYellow: r.marks.yellow,
							markRed: r.marks.red,
							elapsedSeconds: r.elapsedSeconds,
						});
						return (
							<li
								key={r.id}
								data-band={pill.band ?? "none"}
								className={cn(
									"border-l-4 px-3 py-2",
									pill.band
										? BAND_STRIPE_CLASS[pill.band]
										: "border-l-transparent",
								)}
							>
								{onEdit && editingId === r.id ? (
									<EditRow
										result={r}
										onEdit={onEdit}
										onDone={() => {
											refocusId.current = r.id;
											setEditingId(null);
										}}
									/>
								) : (
									<div className="flex items-center justify-between gap-2">
										<div className="min-w-0">
											<p className="truncate font-semibold">{r.name}</p>
											<div className="space-y-0.5 text-muted-foreground text-sm">
												<p>
													<TimingResult
														elapsedSeconds={r.elapsedSeconds}
														{...pill}
													/>
												</p>
												<p>
													{r.presetLabel}
													{r.entered ? " · typed" : ""}
												</p>
											</div>
										</div>
										<div className="flex shrink-0 items-center">
											{onEdit ? (
												<Button
													ref={(el) => {
														if (el) editButtons.current.set(r.id, el);
														else editButtons.current.delete(r.id);
													}}
													variant="ghost"
													className="min-h-11"
													aria-label={`Edit ${r.name}`}
													onClick={() => setEditingId(r.id)}
												>
													Edit
												</Button>
											) : null}
											<Button
												variant="ghost"
												className="min-h-11"
												aria-label={`Delete ${r.name}`}
												onClick={() => onRemove(r.id)}
											>
												Delete
											</Button>
										</div>
									</div>
								)}
							</li>
						);
					})}
				</ul>
			)}
		</section>
	);
}
