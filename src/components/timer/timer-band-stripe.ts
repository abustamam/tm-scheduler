// src/components/timer/timer-band-stripe.ts
//
// The left stripe of a saved `/timer` result (#1878): the card the clock showed
// when it stopped, readable down the whole list at a glance. The pill beside
// the time (`timing-result.tsx`, #1771) already names the card inside the row;
// this is the same colour, outside it. Tokens only, never hex (DESIGN.md).
// `under` is transparent: before green there is no card to name.
import type { TimerBand } from "#/lib/timer-signal";

export const BAND_STRIPE_CLASS: Record<TimerBand, string> = Object.freeze({
	under: "border-l-transparent",
	green: "border-l-timer-green",
	yellow: "border-l-timer-yellow",
	red: "border-l-timer-red",
	over: "border-l-timer-over",
});
