// Range cancel (#1855): the plan's shape and the refusal copy, client-safe (no
// `#/db`), so the app's dialog renders the SAME plan the server and the
// connector hash. The logic is `src/server/meeting-range-cancel-logic.ts`.

export const RANGE_CANCEL_TOOL = "cancel_meetings_in_range";

export const RANGE_BAD_DATE_MESSAGE =
	"Dates must be real calendar dates written YYYY-MM-DD.";
export const RANGE_START_PAST_MESSAGE =
	"The range can't start before today. Pick a start date from today on.";
export const RANGE_END_BEFORE_START_MESSAGE =
	"The end date can't be before the start date.";
export const RANGE_TOO_LONG_MESSAGE =
	"A range can span at most 366 days. Split it into two ranges.";
export const RANGE_TOO_MANY_DATES_MESSAGE =
	"That range has more than 52 meeting dates. Split it into two ranges.";
export const RANGE_NO_RULE_MESSAGE =
	"This club has no standing schedule, so no future dates will be blocked. Only meetings already on the calendar are cancelled.";
export const RANGE_STALE_MESSAGE =
	"The schedule changed since you previewed. Check the list again.";

/** Every refusal `validateRange` and `planRangeCancel` can throw, for identity checks. */
export const RANGE_REFUSAL_MESSAGES: readonly string[] = [
	RANGE_BAD_DATE_MESSAGE,
	RANGE_START_PAST_MESSAGE,
	RANGE_END_BEFORE_START_MESSAGE,
	RANGE_TOO_LONG_MESSAGE,
	RANGE_TOO_MANY_DATES_MESSAGE,
];

export interface RangeCancelHolder {
	roleName: string;
	name: string;
}

export type RangeSkipReason = "already_cancelled" | "completed" | "started";

export interface RangeCancelPlan {
	startDate: string;
	endDate: string;
	/** No enabled rule: no future dates are blocked, existing meetings still are cancelled. */
	noRule: boolean;
	/** Rule dates with no meeting yet: created already cancelled. */
	toCreate: { date: string; scheduledAt: string }[];
	/** Existing scheduled, not-started meetings: cancelled the normal way. */
	toCancel: {
		meetingId: string;
		date: string;
		scheduledAt: string;
		holders: RangeCancelHolder[];
	}[];
	/** Existing meetings in the range the action leaves alone, with one reason. */
	skipped: {
		meetingId: string;
		date: string;
		scheduledAt: string;
		reason: RangeSkipReason;
	}[];
}

/** What the confirm button counts: placeholders added plus meetings cancelled. */
export function rangeCancelCount(plan: RangeCancelPlan): number {
	return plan.toCreate.length + plan.toCancel.length;
}

export interface RangeCancelNotice {
	meetingId: string;
	date: string;
	text: string;
}

export type RangeCancelResult =
	| {
			ok: true;
			created: number;
			cancelled: number;
			notices: RangeCancelNotice[];
	  }
	| { ok: false; stale: true; plan: RangeCancelPlan; planHash: string };
