// src/components/timer/timing-result.tsx
//
// A recorded time with its colour-coded result pill (#1771). The colour is the
// card showing when the clock stopped; the words are the verdict. They can
// disagree (a 6:11 speech is yellow and "Qualified"), and both are true.
//
// Client-only and import-clean of `#/server`: the public `/timer` page renders
// it (`timer-route.guard.test.ts`).
import {
	SCREEN_BG_CLASS,
	SCREEN_TEXT_CLASS,
} from "#/components/timer/timer-clock";
import { TIMER_BAND_LABEL, type TimerBand } from "#/lib/timer-signal";
import { formatElapsedSeconds } from "#/lib/timer-state";
import { TIMING_VERDICT_LABEL, type TimingVerdict } from "#/lib/timing-verdict";
import { cn } from "#/lib/utils";

/** The pill's fill and ink. `timer-clock.tsx` imports this module and this one
 *  imports its class maps, so they are read inside the render, never at module
 *  level: a module-level read would see an uninitialised binding on whichever
 *  side loaded first. */
function pillClass(band: TimerBand | null): string {
	if (band === null) return "border border-border text-muted-foreground";
	if (band === "under") return "bg-muted text-muted-foreground";
	return cn(SCREEN_BG_CLASS[band], SCREEN_TEXT_CLASS[band]);
}

export function TimingResult({
	elapsedSeconds,
	band,
	verdict,
	size = "md",
}: {
	elapsedSeconds: number;
	/** The card showing when the clock stopped, or null when the row stored no
	 *  complete window to colour it against. */
	band: TimerBand | null;
	verdict: TimingVerdict;
	size?: "md" | "lg";
}) {
	const card =
		band === null ? null : `${TIMER_BAND_LABEL[band]} card when stopped`;
	return (
		<span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
			<span
				className={cn(
					"font-semibold tabular-nums",
					size === "lg" ? "text-2xl" : "text-base",
				)}
			>
				{formatElapsedSeconds(elapsedSeconds)}
			</span>
			<span
				data-timing-pill={band ?? "none"}
				title={card ?? undefined}
				className={cn(
					"inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-semibold text-xs",
					pillClass(band),
				)}
			>
				<span aria-hidden="true">●</span>
				{TIMING_VERDICT_LABEL[verdict]}
				{card ? <span className="sr-only"> ({card})</span> : null}
			</span>
		</span>
	);
}
