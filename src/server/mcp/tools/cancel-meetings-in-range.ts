/**
 * `cancel_meetings_in_range`: cancel every meeting in a club-local date range,
 * including the dates the standing schedule has not generated yet (#1855).
 *
 * Preview, then apply (the `update_meeting_schedule` shape), NOT immediate:
 * the write can touch dozens of meetings and creates placeholders, so a person
 * sees the plan first. A call WITHOUT `planHash` writes nothing and returns the
 * plan and a hash; the SAME call with that hash re-plans under a lock and
 * applies. A changed schedule is `PLAN_STALE` carrying the fresh plan.
 *
 * Dates the rule would generate get a meeting created already cancelled; the
 * top-up treats a cancelled meeting's date as taken, so it never regenerates
 * it. Meetings already in the range get the normal cancel, keeping every role
 * slot, so `restore_meeting` undoes each one. Nothing is sent: the result
 * carries a drafted notice per meeting that had a role holder (ADR-0028).
 *
 * The hash is `rangePlanHash`, the SAME one the app's server functions use, so
 * the app and the connector share one staleness rule. The range rules are
 * `planRangeCancel`'s; each refusal is an exported constant compared by identity.
 */
import { z } from "zod";
import { db } from "#/db";
import {
	RANGE_CANCEL_TOOL,
	RANGE_NO_RULE_MESSAGE,
	RANGE_REFUSAL_MESSAGES,
	RANGE_STALE_MESSAGE,
} from "#/lib/meeting-range-cancel";
import {
	applyRangeCancel,
	planRangeCancel,
	rangePlanHash,
} from "#/server/meeting-range-cancel-logic";
import { authorizeToken } from "../authz-logic";
import { McpError } from "../errors";
import type { McpToolDefinition } from "../tool";

const inputSchema = {
	clubId: z.string().uuid(),
	startDate: z
		.string()
		.describe("First day of the range, club-local, YYYY-MM-DD, inclusive."),
	endDate: z
		.string()
		.describe("Last day of the range, club-local, YYYY-MM-DD, inclusive."),
	planHash: z
		.string()
		.min(1)
		.max(200)
		.optional()
		.describe(
			"Omit to preview. Pass the planHash a preview returned to apply that plan.",
		),
};

/** A range refusal as a `VALIDATION` McpError, or the throw unchanged. */
function asMcpRefusal(err: unknown): unknown {
	if (err instanceof Error && RANGE_REFUSAL_MESSAGES.includes(err.message)) {
		return new McpError("VALIDATION", err.message);
	}
	return err;
}

export const cancelMeetingsInRangeTool: McpToolDefinition = {
	name: RANGE_CANCEL_TOOL,
	audience: "officer",
	// Takes a stretch of meetings off the calendar (each restorable); a re-run writes nothing.
	annotations: {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: true,
	},
	config: {
		title: "Cancel meetings in a date range",
		description:
			"Cancel every meeting between two club-local dates, inclusive, for a " +
			"break such as Ramadan or the winter holidays. Dates the standing " +
			"schedule would generate later are added already cancelled, so the " +
			"schedule never fills them in. Call it WITHOUT planHash to preview: " +
			"nothing is written, and the plan lists the dates to add as cancelled, " +
			"the meetings to cancel (with who holds a role) and the ones left alone " +
			"(completed, started or already cancelled). Show it to the user, then " +
			"call again with the planHash to apply. A range may span 366 days and " +
			"hold 52 schedule dates; start today or later. Each meeting can be " +
			"restored one at a time with restore_meeting. Nothing is sent: the " +
			"result carries a drafted notice per meeting that had role holders.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		// Authorize FIRST on the club id alone, so a plain member sending a bad
		// date gets FORBIDDEN and not a message about the range.
		const clubIdParsed = inputSchema.clubId.safeParse(
			(input as { clubId?: unknown }).clubId,
		);
		if (!clubIdParsed.success) {
			throw new McpError("VALIDATION", "clubId: must be a club id.");
		}
		const { club, user } = await authorizeToken(ctx, clubIdParsed.data);
		const clubId = club.clubId;

		const parsed = z.object(inputSchema).safeParse(input);
		if (!parsed.success) {
			throw new McpError(
				"VALIDATION",
				parsed.error.issues
					.map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
					.join("; "),
			);
		}
		const range = {
			clubId,
			startDate: parsed.data.startDate,
			endDate: parsed.data.endDate,
		};
		const now = new Date();

		if (parsed.data.planHash === undefined) {
			let plan: Awaited<ReturnType<typeof planRangeCancel>>;
			try {
				plan = await planRangeCancel(db, range, now);
			} catch (err) {
				throw asMcpRefusal(err);
			}
			return {
				applied: false,
				clubId,
				plan,
				planHash: rangePlanHash(clubId, user.id, plan),
				// Beside the plan, not in it: the hash is over `plan` alone.
				...(plan.noRule ? { noRuleMessage: RANGE_NO_RULE_MESSAGE } : {}),
			};
		}

		let result: Awaited<ReturnType<typeof applyRangeCancel>>;
		try {
			result = await applyRangeCancel(
				{
					...range,
					planHash: parsed.data.planHash,
					userId: user.id,
					actorMemberId: club.membershipId,
				},
				now,
			);
		} catch (err) {
			throw asMcpRefusal(err);
		}
		if (!result.ok) {
			throw new McpError("PLAN_STALE", RANGE_STALE_MESSAGE, {
				plan: result.plan,
				planHash: result.planHash,
			});
		}
		return {
			applied: true,
			clubId,
			created: result.created,
			cancelled: result.cancelled,
			notices: result.notices,
		};
	},
};
