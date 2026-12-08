/**
 * Refusal texts shared by `slots-logic.ts` and `speeches-logic.ts`. They live
 * here so neither server module imports the other (`speeches-logic` already
 * imports `slots-logic`).
 */

/** A past speech (#1656) was given outside any meeting; it is a record, not a draft. */
export const PAST_SPEECH_NOT_SCHEDULABLE_MESSAGE =
	"That speech was given outside a meeting, so it can't be scheduled.";

/** The speech is still on a lineup in another club; this club's slot cannot take it. */
export const SPEECH_SCHEDULED_ELSEWHERE_MESSAGE =
	"That speech is scheduled in another club.";
