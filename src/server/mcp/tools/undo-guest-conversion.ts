/**
 * `undo_guest_conversion` — an officer undoes a guest's conversion to a member
 * (#1736): the connector's twin of the VP Membership board's "Undo conversion",
 * writing through THE SAME WRITER (`applyUndoGuestConversion` in
 * `guest-pipeline-logic.ts`). This file never reimplements it.
 *
 * Input: the club and the `guestId` from `find_people`. Nothing else.
 *
 * Preview-then-apply, as `unlink_guest`: no `planHash` writes nothing and returns
 * the plan; the same input plus the hash applies. The plan comes from
 * `previewUndoGuestConversion`, which RUNS the writer's own body in a rolled-back
 * savepoint, so the outcome and every refusal it names are what the apply would
 * decide: there is no second copy of the undo's rules here to drift. The hash
 * covers the plan as shown, so an outcome that changed since the preview (the
 * member edited, a listed role reassigned) is `PLAN_STALE` with a fresh plan. The
 * comparison is repeated INSIDE the writer's locked transaction (`beforeWrite`).
 *
 * Refusals (not converted, membership merged, a guest in another club, and every
 * refusal the undo makes) are `blocking` items in the plan; an apply against one
 * writes nothing (`BLOCKED`).
 *
 * Authorization: `audience: "officer"` through `authorizeToken`; the guest is
 * looked up inside the token's club.
 */
import { z } from "zod";
import { planHash } from "#/lib/mcp-plan";
import { localDateKey } from "#/lib/meeting-url";
import {
	applyUndoGuestConversion,
	previewUndoGuestConversion,
	type UndoOutcome,
	type UndoPreviewSlot,
	UndoRefusal,
	undoRefusalCode,
} from "#/server/guest-pipeline-logic";
import { RECORD_CHANGED_MESSAGE } from "#/server/guests-logic";
import { authorizeToken } from "../authz-logic";
import { McpError } from "../errors";
import type { McpToolDefinition } from "../tool";

const TOOL = "undo_guest_conversion";

const inputSchema = {
	clubId: z.string().uuid(),
	guestId: z.string().uuid().describe("The guest, from find_people."),
	planHash: z
		.string()
		.optional()
		.describe(
			"Omit to preview. Pass the planHash a preview returned, with the same input, to apply it.",
		),
};

export const PLAN_STALE_MESSAGE =
	"The guest, its membership or the roles involved changed since you previewed this. Review the fresh plan and ask the user again.";

interface SlotLine {
	slotId: string;
	meetingId: string;
	meetingDate: string;
	roleName: string;
}

const slotLine = (s: UndoPreviewSlot): SlotLine => ({
	slotId: s.slotId,
	meetingId: s.meetingId,
	meetingDate: s.scheduledAt.toISOString(),
	roleName: s.roleName,
});

/** "Speaker on 2026-12-16": the meeting's day in the CLUB's timezone, so an
 *  evening meeting is not read as the next day in UTC. */
const roleList = (slots: UndoPreviewSlot[], timezone: string) =>
	slots
		.map((s) => `${s.roleName} on ${localDateKey(s.scheduledAt, timezone)}`)
		.join("; ");

/** Thrown from the writer's `beforeWrite`: the plan under the lock is not the approved one. */
class StalePlan extends Error {
	constructor(readonly plan: Plan) {
		super("PLAN_STALE");
	}
}

interface Plan {
	guest: { id: string; name: string } | null;
	/** The membership the conversion made or reused. */
	member: { id: string; name: string } | null;
	outcome: UndoOutcome | null;
	/** Roles that go back to the guest. */
	slotsReturned: SlotLine[];
	/** Roles that stay with the member (changed since the conversion). */
	slotsLeftWithMember: SlotLine[];
	/** Upcoming roles a restore to inactive/former empties. */
	slotsReleased: SlotLine[];
	/** Attendance-plan answers a restore to `former` deletes. */
	planRowsDeleted: number;
	/** Which speeches go back; the hash covers the ids, not just the count. */
	speechIds: string[];
	statusLeftAs: string | null;
	willSay: string[];
	blocking: { code: string; message: string }[];
}

export const undoGuestConversionTool: McpToolDefinition = {
	name: TOOL,
	audience: "officer",
	// It can delete a membership and moves role slots, and a second call has
	// nothing left to reverse.
	annotations: {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: false,
	},
	config: {
		title: "Undo a guest's conversion to a member",
		description:
			"Undo convert_guest for a guest who was turned into a member. Id from " +
			"find_people. The guest returns to Following up. What happens to the " +
			"membership depends, and the preview says which: (1) the conversion " +
			"created it and nobody has changed it: it is removed and the roles it " +
			"held go back to the guest, listed; (2) the conversion created it but an " +
			"admin has since changed its status or club role: only the guest card " +
			"returns, and the member is left as they are; (3) the conversion used an " +
			"existing member: the membership stays and the guest is detached. " +
			"Refused, with the reason, for a guest that is not converted, whose " +
			"membership has been merged, or whose membership holds history a removal " +
			"would destroy. To reverse a mere link, use unlink_guest. Call once " +
			"WITHOUT planHash to preview: it writes nothing and returns a planHash. " +
			"Show the plan to the user in full; after they agree, call again with " +
			"the same input plus the planHash. GavelUp messages no one.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		const args = z.object(inputSchema).parse(input);
		const { club, user } = await authorizeToken(ctx, args.clubId);
		const guestId = args.guestId.toLowerCase();
		const tz = club.timezone;

		const buildPlan = async (
			tx?: Parameters<typeof previewUndoGuestConversion>[1],
		): Promise<Plan> => {
			const pv = await previewUndoGuestConversion(
				{ clubId: club.clubId, guestId },
				tx,
			);
			if (!pv.ok) {
				return {
					guest: null,
					member: null,
					outcome: null,
					slotsReturned: [],
					slotsLeftWithMember: [],
					slotsReleased: [],
					planRowsDeleted: 0,
					speechIds: [],
					statusLeftAs: null,
					willSay: [],
					blocking: [{ code: pv.code, message: pv.message }],
				};
			}
			const who = pv.member.name;
			const willSay = [
				`${pv.guestName} returns to Following up and is no longer marked joined.`,
			];
			if (pv.outcome === "membership_removed") {
				willSay.push(
					`${who}'s membership, which the conversion created and nobody has changed, is removed.`,
				);
			} else if (pv.outcome === "membership_kept_edited") {
				willSay.push(
					`${who}'s membership is NOT removed: an admin has changed it since the conversion, and it stays as it is` +
						`${pv.statusLeftAs ? ` (status: ${pv.statusLeftAs})` : ""}, with the roles it holds.`,
				);
			} else {
				const restores = pv.statusRestoredTo || pv.clubRoleRestoredTo;
				willSay.push(
					pv.statusRestoredTo
						? `${who}'s membership is not removed, but it goes back to ${pv.statusRestoredTo}: the conversion woke them, and the undo puts the lapse back.`
						: `${who}'s membership stays: the conversion used an existing membership, so it is not removed; only the guest is detached.`,
				);
				if (restores) {
					willSay.push(
						`The conversion changed ${who}'s ${[
							pv.statusRestoredTo
								? `status (back to ${pv.statusRestoredTo})`
								: "",
							pv.clubRoleRestoredTo
								? `club role (back to ${pv.clubRoleRestoredTo})`
								: "",
						]
							.filter(Boolean)
							.join(" and ")}; the undo puts that back.`,
					);
				} else if (pv.leftBecause) {
					willSay.push(
						`The conversion changed ${who}'s status or club role, and the undo leaves them as they are now (${pv.statusLeftAs ?? "unchanged"}): ${
							pv.leftBecause === "not_active"
								? "they are no longer active"
								: pv.leftBecause === "other_guest"
									? "another guest has since been attached to them"
									: "an admin has changed their status, role or end date since, or another membership was merged into theirs"
						}.`,
					);
				}
				if (pv.carriedVotes > 0 || pv.carriedDisqualifications > 0) {
					willSay.push(
						`Award-ballot rows for the roles that go back, open or already decided, go with the guest: ${pv.carriedVotes} vote${pv.carriedVotes === 1 ? "" : "s"} and ${pv.carriedDisqualifications} candidate disqualification${pv.carriedDisqualifications === 1 ? "" : "s"}.`,
					);
				}
			}
			willSay.push(
				pv.slotsReturned.length === 0
					? "No role goes back to the guest."
					: `${pv.slotsReturned.length} role${pv.slotsReturned.length === 1 ? "" : "s"} go${pv.slotsReturned.length === 1 ? "es" : ""} back to the guest: ${roleList(pv.slotsReturned, tz)}.`,
			);
			if (pv.slotsLeftWithMember.length > 0) {
				willSay.push(
					`${pv.slotsLeftWithMember.length} role${pv.slotsLeftWithMember.length === 1 ? "" : "s"} the conversion moved ${pv.slotsLeftWithMember.length === 1 ? "was" : "were"} changed since and stay${pv.slotsLeftWithMember.length === 1 ? "s" : ""} with ${who}: ${roleList(pv.slotsLeftWithMember, tz)}.`,
				);
			}
			if (pv.slotsReleased.length > 0) {
				willSay.push(
					`Putting ${who} back to ${pv.statusRestoredTo ?? "their prior status"} also EMPTIES the ${pv.slotsReleased.length} upcoming role${pv.slotsReleased.length === 1 ? "" : "s"} they hold now (each role opens and any speech linked to it is unlinked): ${roleList(pv.slotsReleased, tz)}.`,
				);
			}
			if (pv.planRowsDeleted > 0) {
				willSay.push(
					`Going back to former also deletes ${pv.planRowsDeleted} of ${who}'s attendance-plan answer${pv.planRowsDeleted === 1 ? "" : "s"}.`,
				);
			}
			if (pv.speechIds.length > 0) {
				willSay.push(
					`${pv.speechIds.length} speech${pv.speechIds.length === 1 ? "" : "es"} the conversion re-owned go${pv.speechIds.length === 1 ? "es" : ""} back to the guest.`,
				);
			}
			return {
				guest: { id: guestId, name: pv.guestName },
				member: pv.member,
				outcome: pv.outcome,
				slotsReturned: pv.slotsReturned.map(slotLine),
				slotsLeftWithMember: pv.slotsLeftWithMember.map(slotLine),
				slotsReleased: pv.slotsReleased.map(slotLine),
				planRowsDeleted: pv.planRowsDeleted,
				speechIds: pv.speechIds,
				statusLeftAs: pv.statusLeftAs ?? null,
				willSay,
				blocking: [],
			};
		};

		const plan = await buildPlan();
		const hashOf = (p: Plan) =>
			planHash({
				tool: TOOL,
				clubId: club.clubId,
				userId: user.id,
				plan: p,
			});
		const withClub = (p: Plan) => ({ clubId: club.clubId, ...p });

		if (!args.planHash) {
			return { applied: false, plan: withClub(plan), planHash: hashOf(plan) };
		}
		if (hashOf(plan) !== args.planHash) {
			throw new McpError("PLAN_STALE", PLAN_STALE_MESSAGE, {
				plan: withClub(plan),
				planHash: hashOf(plan),
			});
		}
		if (plan.blocking.length > 0) {
			throw new McpError(
				"BLOCKED",
				`Nothing was changed — ${plan.blocking.length} problem${plan.blocking.length === 1 ? "" : "s"} to fix first.`,
				{ blocking: plan.blocking },
			);
		}

		try {
			let moved = 0;
			const r = await applyUndoGuestConversion(
				{
					clubId: club.clubId,
					guestId,
					actorMemberId: club.membershipId,
					// Under the writer's locks: the plan as it is NOW must be the plan
					// the officer approved.
					beforeWrite: async (tx) => {
						const fresh = await buildPlan(tx);
						if (hashOf(fresh) !== args.planHash) throw new StalePlan(fresh);
					},
				},
				// What the UPDATE actually moved, not every recorded slot.
				{ report: (run) => (moved = run.movedSlotIds.length) },
			);
			return {
				applied: true,
				clubId: club.clubId,
				outcome: plan.outcome,
				membershipDeleted: r.membershipDeleted,
				movedSlotCount: moved,
				plan: withClub(plan),
				note: "GavelUp tells no one.",
			};
		} catch (e) {
			if (e instanceof StalePlan) {
				throw new McpError("PLAN_STALE", PLAN_STALE_MESSAGE, {
					plan: withClub(e.plan),
					planHash: hashOf(e.plan),
				});
			}
			if (e instanceof UndoRefusal) {
				if (e.message === RECORD_CHANGED_MESSAGE) {
					// The guest's pointer moved between the writer's peek and its
					// lock: plan again, outside the aborted transaction.
					const fresh = await buildPlan();
					throw new McpError("PLAN_STALE", PLAN_STALE_MESSAGE, {
						plan: withClub(fresh),
						planHash: hashOf(fresh),
					});
				}
				// Lost a race to a refusal the writer makes before `beforeWrite`
				// (converted away, merged, guest gone): nothing was written.
				throw new McpError("BLOCKED", e.message, {
					blocking: [{ code: undoRefusalCode(e.message), message: e.message }],
				});
			}
			throw e;
		}
	},
};
