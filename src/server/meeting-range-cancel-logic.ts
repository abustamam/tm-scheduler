// Range cancel (#1855): cancel every meeting in a club-local date range,
// including the dates the standing schedule has not generated yet.
//
// A date the rule would generate gets a meeting created ALREADY CANCELLED. The
// top-up treats a cancelled meeting's date as taken (ADR-0021 decision 4), so it
// never regenerates that date. Meetings already in the range get the normal
// cancel (`cancelMeetingIn`). Nothing new is stored: the range is the input to
// the action, not a record.
//
// One plan (`planRangeCancel`) feeds the app's preview, the connector's preview
// and the apply's staleness check, and the apply re-plans under a lock and
// compares `planHash`, the same rule `update_meeting_schedule` uses.

import { asc, eq } from "drizzle-orm";
import { db } from "#/db";
import {
	clubMeetingRecurrence,
	clubs,
	meetings,
	roleDefinitions,
} from "#/db/schema";
import { utcToZonedWallTime, zonedWallTimeToUtc } from "#/lib/datetime";
import { planHash } from "#/lib/mcp-plan";
import {
	buildCancellationNotice,
	holdersFromSlots,
	MEETING_ALREADY_CANCELLED_MESSAGE,
	MEETING_CANCEL_COMPLETED_MESSAGE,
	MEETING_CANCEL_PAST_MESSAGE,
	meetingHasStarted,
} from "#/lib/meeting-cancellation-notice";
import {
	RANGE_BAD_DATE_MESSAGE,
	RANGE_CANCEL_TOOL,
	RANGE_END_BEFORE_START_MESSAGE,
	RANGE_START_PAST_MESSAGE,
	RANGE_TOO_LONG_MESSAGE,
	RANGE_TOO_MANY_DATES_MESSAGE,
	type RangeCancelNotice,
	type RangeCancelPlan,
	type RangeCancelResult,
} from "#/lib/meeting-range-cancel";
import { generateOccurrences } from "#/lib/meeting-recurrence";
import { buildTopUpRecurrenceInput } from "#/lib/recurrence-rule";
import { logActivity } from "./activity";
import { insertMeetingWithSlots } from "./meeting-create-logic";
import { loadMeetingSlots } from "./meeting-slots-logic";
import {
	cancelMeetingIn,
	MEETING_MOVED_OUT_OF_RANGE_MESSAGE,
} from "./meetings-logic";
import { lockRecurrenceRule } from "./recurrence-rule-logic";
import { type DbOrTx, newMeetingDefaults } from "./schedule-topup-logic";
import { venueWriteValues } from "./venue-logic";

export {
	RANGE_BAD_DATE_MESSAGE,
	RANGE_END_BEFORE_START_MESSAGE,
	RANGE_START_PAST_MESSAGE,
	RANGE_TOO_LONG_MESSAGE,
	RANGE_TOO_MANY_DATES_MESSAGE,
	type RangeCancelPlan,
	type RangeCancelResult,
};

export const MAX_RANGE_DAYS = 366;

export interface RangeInput {
	clubId: string;
	startDate: string;
	endDate: string;
}

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Days since the epoch of a real YYYY-MM-DD, or null (`2027-02-30`, `2027-2-8`). */
function dayNumber(s: string): number | null {
	const m = YMD.exec(s);
	if (!m) return null;
	const y = Number(m[1]);
	const mo = Number(m[2]);
	const d = Number(m[3]);
	const t = Date.UTC(y, mo - 1, d);
	const back = new Date(t);
	if (
		back.getUTCFullYear() !== y ||
		back.getUTCMonth() !== mo - 1 ||
		back.getUTCDate() !== d
	) {
		return null;
	}
	return Math.round(t / 86_400_000);
}

/**
 * The first four range rules; throws a `RANGE_*` constant, writes nothing.
 * `timezone` is the club's, so "today" is the club-local day.
 */
export function validateRange(
	input: { startDate: string; endDate: string },
	timezone: string,
	now: Date,
): void {
	const start = dayNumber(input.startDate);
	const end = dayNumber(input.endDate);
	if (start === null || end === null) throw new Error(RANGE_BAD_DATE_MESSAGE);
	const today = utcToZonedWallTime(now, timezone).slice(0, 10);
	if (input.startDate < today) throw new Error(RANGE_START_PAST_MESSAGE);
	if (end < start) throw new Error(RANGE_END_BEFORE_START_MESSAGE);
	if (end - start + 1 > MAX_RANGE_DAYS) throw new Error(RANGE_TOO_LONG_MESSAGE);
}

/** Today's date in the club's timezone, YYYY-MM-DD: what `validateRange`
 *  compares the start date to, so the page's `min` is the same day the server
 *  will accept. */
export async function clubLocalToday(
	conn: DbOrTx,
	clubId: string,
	now: Date = new Date(),
): Promise<string> {
	const club = await conn.query.clubs.findFirst({
		where: eq(clubs.id, clubId),
		columns: { timezone: true },
	});
	if (!club) throw new Error("Club not found.");
	return utcToZonedWallTime(now, club.timezone).slice(0, 10);
}

const byInstantThenId = (
	a: { scheduledAt: string; meetingId: string },
	b: { scheduledAt: string; meetingId: string },
) =>
	a.scheduledAt < b.scheduledAt
		? -1
		: a.scheduledAt > b.scheduledAt
			? 1
			: a.meetingId < b.meetingId
				? -1
				: a.meetingId > b.meetingId
					? 1
					: 0;

/** Build the plan from what is stored now. Reads only. */
export async function planRangeCancel(
	conn: DbOrTx,
	input: RangeInput,
	now: Date,
): Promise<RangeCancelPlan> {
	const club = await conn.query.clubs.findFirst({
		where: eq(clubs.id, input.clubId),
		columns: { timezone: true },
	});
	if (!club) throw new Error("Club not found.");
	const tz = club.timezone;
	validateRange(input, tz, now);
	const { startDate, endDate } = input;

	const rule = await conn.query.clubMeetingRecurrence.findFirst({
		where: eq(clubMeetingRecurrence.clubId, input.clubId),
	});
	const existing = await conn
		.select({
			id: meetings.id,
			scheduledAt: meetings.scheduledAt,
			status: meetings.status,
			slotDate: meetings.slotDate,
		})
		.from(meetings)
		.where(eq(meetings.clubId, input.clubId));

	// The taken-date set is the top-up's own: the club-local date of every
	// meeting of ANY status, and its `slot_date`.
	const taken = new Set<string>();
	for (const m of existing) {
		taken.add(utcToZonedWallTime(m.scheduledAt, tz).slice(0, 10));
		if (m.slotDate) taken.add(m.slotDate);
	}

	const noRule = !rule || !rule.enabled;
	const toCreate: RangeCancelPlan["toCreate"] = [];
	if (rule?.enabled) {
		const recurrence = buildTopUpRecurrenceInput(rule, startDate);
		const { occurrences, clamped } = generateOccurrences({
			...recurrence,
			bound: { kind: "until", until: endDate },
		});
		if (clamped) throw new Error(RANGE_TOO_MANY_DATES_MESSAGE);
		for (const occ of occurrences) {
			if (occ.date < startDate || occ.date > endDate) continue;
			if (taken.has(occ.date)) continue;
			const instant = zonedWallTimeToUtc(occ.wallTime, tz);
			if (instant.getTime() <= now.getTime()) continue;
			toCreate.push({ date: occ.date, scheduledAt: instant.toISOString() });
		}
		toCreate.sort((a, b) =>
			a.scheduledAt < b.scheduledAt
				? -1
				: a.scheduledAt > b.scheduledAt
					? 1
					: 0,
		);
	}

	const toCancel: RangeCancelPlan["toCancel"] = [];
	const skipped: RangeCancelPlan["skipped"] = [];
	for (const m of existing) {
		const date = utcToZonedWallTime(m.scheduledAt, tz).slice(0, 10);
		if (date < startDate || date > endDate) continue;
		const row = {
			meetingId: m.id,
			date,
			scheduledAt: m.scheduledAt.toISOString(),
		};
		// The single cancel's own refusal order: completed, started, cancelled.
		if (m.status === "completed") {
			skipped.push({ ...row, reason: "completed" });
		} else if (meetingHasStarted(m.scheduledAt, now)) {
			skipped.push({ ...row, reason: "started" });
		} else if (m.status === "cancelled") {
			skipped.push({ ...row, reason: "already_cancelled" });
		} else {
			const slots = await loadMeetingSlots(m.id, conn);
			toCancel.push({
				...row,
				holders: holdersFromSlots(slots).map((h) => ({
					roleName: h.roleName,
					name: h.name,
				})),
			});
		}
	}
	toCancel.sort(byInstantThenId);
	skipped.sort(byInstantThenId);

	return { startDate, endDate, noRule, toCreate, toCancel, skipped };
}

export function rangePlanHash(
	clubId: string,
	userId: string,
	plan: RangeCancelPlan,
): string {
	return planHash({ tool: RANGE_CANCEL_TOOL, clubId, userId, plan });
}

/** Thrown inside the transaction to roll it back and answer PLAN_STALE. */
class RangeStale extends Error {
	constructor() {
		super("range plan stale");
	}
}

const STALE_REFUSALS = new Set<string>([
	MEETING_CANCEL_COMPLETED_MESSAGE,
	MEETING_CANCEL_PAST_MESSAGE,
	MEETING_ALREADY_CANCELLED_MESSAGE,
	MEETING_MOVED_OUT_OF_RANGE_MESSAGE,
]);

/**
 * Apply a range cancel in ONE transaction.
 *
 * Locks the rule row (a concurrent rule save waits; the top-up takes no lock, so
 * steps 3 and 4 catch it), re-plans and compares `planHash`, inserts a cancelled
 * placeholder per `toCreate`, cancels every `toCancel` meeting, then plans ONCE
 * MORE: anything still to create or cancel means a writer slipped in at another
 * instant, so everything rolls back and the answer is `PLAN_STALE`.
 */
export async function applyRangeCancel(
	input: RangeInput & {
		planHash: string;
		userId: string;
		actorMemberId: string | null;
	},
	now: Date = new Date(),
): Promise<RangeCancelResult> {
	const { clubId, startDate, endDate } = input;
	try {
		return await db.transaction(async (tx): Promise<RangeCancelResult> => {
			await lockRecurrenceRule(tx, clubId);
			const plan = await planRangeCancel(tx, input, now);
			if (rangePlanHash(clubId, input.userId, plan) !== input.planHash) {
				throw new RangeStale();
			}

			const club = await tx.query.clubs.findFirst({
				where: eq(clubs.id, clubId),
			});
			if (!club) throw new Error("Club not found.");

			let created = 0;
			if (plan.toCreate.length > 0) {
				const rule = await tx.query.clubMeetingRecurrence.findFirst({
					where: eq(clubMeetingRecurrence.clubId, clubId),
				});
				// `toCreate` is empty without an enabled rule, so it is here.
				if (!rule) throw new RangeStale();
				const defs = await tx
					.select()
					.from(roleDefinitions)
					.where(eq(roleDefinitions.clubId, clubId))
					.orderBy(asc(roleDefinitions.sortOrder));
				const defaults = newMeetingDefaults(rule, club);
				const { location } = await venueWriteValues(tx, defaults);
				for (const row of plan.toCreate) {
					const id = await insertMeetingWithSlots(
						tx,
						{
							clubId,
							scheduledAt: new Date(row.scheduledAt),
							lengthMinutes: defaults.lengthMinutes,
							location,
							venueId: defaults.venueId,
							room: defaults.room,
							joinUrl: defaults.joinUrl,
							timezone: club.timezone,
							status: "cancelled",
						},
						defs,
					);
					// ON CONFLICT: a concurrent top-up or person took the instant.
					if (!id) throw new RangeStale();
					created += 1;
					await logActivity(tx, {
						clubId,
						actorMemberId: input.actorMemberId,
						action: "meeting_edit",
						targetType: "meeting",
						targetId: id,
						detail: { change: "cancel", via: "range" },
					});
				}
			}

			// Meeting locks in ascending id order (`lockMeetingForSlotEdit`).
			const byId = [...plan.toCancel].sort((a, b) =>
				a.meetingId < b.meetingId ? -1 : a.meetingId > b.meetingId ? 1 : 0,
			);
			for (const m of byId) {
				try {
					await cancelMeetingIn(tx, {
						meetingId: m.meetingId,
						actorMemberId: input.actorMemberId,
						via: "range",
						withinLocalDates: { start: startDate, end: endDate },
						// A meeting moved to another date INSIDE the range between the
						// re-plan and its lock would pass the range check and get a notice
						// built from the planned instant: stale instead, so the officer
						// re-reads the list. One clock for the whole apply.
						expectedScheduledAt: new Date(m.scheduledAt),
						now,
					});
				} catch (err) {
					if (err instanceof Error && STALE_REFUSALS.has(err.message)) {
						throw new RangeStale();
					}
					throw err;
				}
			}

			// A meeting made on a range date at another instant (no ON CONFLICT),
			// or a rule created when there was no row to lock, shows up here.
			const after = await planRangeCancel(tx, input, now);
			if (after.toCreate.length > 0 || after.toCancel.length > 0) {
				throw new RangeStale();
			}

			// Built from the slots as they are after the cancel: a claim that
			// committed first is in the notice.
			const notices: RangeCancelNotice[] = [];
			for (const m of plan.toCancel) {
				const slots = await loadMeetingSlots(m.meetingId, tx);
				const holders = holdersFromSlots(slots);
				if (holders.length === 0) continue;
				const notice = buildCancellationNotice({
					clubName: club.name,
					scheduledAt: m.scheduledAt,
					timezone: club.timezone,
					holders,
				});
				notices.push({
					meetingId: m.meetingId,
					date: m.date,
					text: notice.text,
				});
			}
			return {
				ok: true,
				created,
				cancelled: plan.toCancel.length,
				notices,
			};
		});
	} catch (err) {
		if (!(err instanceof RangeStale)) throw err;
		// Rolled back: plan again, so the answer is what is stored now.
		const fresh = await planRangeCancel(db, input, now);
		return {
			ok: false,
			stale: true,
			plan: fresh,
			planHash: rangePlanHash(clubId, input.userId, fresh),
		};
	}
}
