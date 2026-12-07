// src/components/timer/results-list.tsx
//
// The saved results of `/timer` (#1695): loading, error, empty and list.
import { useState } from "react";
import {
	MAX_RESULTS,
	newestFirst,
	type TimerResult,
} from "#/components/timer/timer-presets";
import type { ResultsStatus } from "#/components/timer/use-timer-results";
import { Button } from "#/components/ui/button";
import { formatElapsedSeconds } from "#/lib/timer-state";
import { TIMING_VERDICT_LABEL, timingVerdict } from "#/lib/timing-verdict";

export function ResultsList({
	results,
	status,
	notice,
	onRemove,
	onClearAll,
}: {
	results: readonly TimerResult[];
	status: ResultsStatus;
	notice: string | null;
	onRemove: (id: string) => void;
	onClearAll: () => void;
}) {
	const [confirmClear, setConfirmClear] = useState(false);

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
					{newestFirst(results).map((r) => (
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
												{ markGreen: r.marks.green, markRed: r.marks.red },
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
								onClick={() => onRemove(r.id)}
							>
								Delete
							</Button>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
