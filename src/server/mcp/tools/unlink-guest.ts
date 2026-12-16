/**
 * `unlink_guest` — an officer reverses a guest-to-member link (#1741): the
 * connector's twin of the guest board's "Unlink" action, writing through THE
 * SAME WRITER (`applyUnlinkGuestFromMember` in `guest-pipeline-logic.ts`). This
 * file never reimplements it.
 *
 * Input: the club and the `guestId` from `find_people`. Nothing else.
 *
 * Preview-then-apply, as `convert_guest`: no `planHash` writes nothing and
 * returns the plan; the same input plus the hash applies. The plan comes from
 * `previewUnlinkGuestFromMember`, which reads the very link record the unlink
 * replays and follows its rules (a recorded slot returns only while the member
 * still holds it, #1747), so the two cannot disagree. The hash covers the plan
 * as shown, so a listed slot that changed hands since the preview is
 * `PLAN_STALE` with a fresh plan. The comparison is repeated INSIDE the writer's
 * locked transaction (`beforeWrite`, the `confirm_roles` pattern): the plan is
 * recomputed on the locked transaction and its hash compared with the approved
 * one, so an unlink + re-link to another member between the first check and the
 * lock is stale, not applied.
 *
 * Refusals (not linked, converted for real, a guest in another club) are
 * `blocking` items in the plan; an apply against one writes nothing (`BLOCKED`).
 *
 * Authorization: `audience: "officer"` through `authorizeToken`; the guest is
 * looked up inside the token's club.
 */
import { z } from "zod";
import { UNLINK_NOT_LINKED_MESSAGE } from "#/lib/guest-convert";
import { planHash } from "#/lib/mcp-plan";
import {
	applyUnlinkGuestFromMember,
	previewUnlinkGuestFromMember,
	type UnlinkSlotLine,
} from "#/server/guest-pipeline-logic";
import { RECORD_CHANGED_MESSAGE } from "#/server/guests-logic";
import { authorizeToken } from "../authz-logic";
import { McpError } from "../errors";
import type { McpToolDefinition } from "../tool";

const TOOL = "unlink_guest";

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
	"The guest's link or its slots changed since you previewed this. Review the fresh plan and ask the user again.";

interface SlotLine {
	slotId: string;
	meetingId: string;
	meetingDate: string;
	roleName: string;
}

const slotLine = (s: UnlinkSlotLine): SlotLine => ({
	slotId: s.slotId,
	meetingId: s.meetingId,
	meetingDate: s.scheduledAt.toISOString(),
	roleName: s.roleName,
});

/** Thrown from the writer's `beforeWrite`: the plan under the lock is not the approved one. */
class StalePlan extends Error {
	constructor(readonly plan: Plan) {
		super("PLAN_STALE");
	}
}

interface Plan {
	guest: { id: string; name: string } | null;
	/** The member the guest detaches from. */
	member: { id: string; name: string } | null;
	/** Role slots that go back to the guest. */
	slotsReturned: SlotLine[];
	/** Recorded slots the member no longer holds: left where they are. */
	slotsLeftAlone: SlotLine[];
	speechesReturned: number;
	/** Which speeches go back; the hash covers the ids, not just the count. */
	speechIds: string[];
	willSay: string[];
	blocking: { code: string; message: string }[];
}

export const unlinkGuestTool: McpToolDefinition = {
	name: TOOL,
	audience: "officer",
	// It moves role slots and speeches off a member and changes who a guest is,
	// and a second call has nothing left to reverse.
	annotations: {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: false,
	},
	config: {
		title: "Unlink a guest from a member",
		description:
			"Reverse a link made by convert_guest with a memberId: detach the guest " +
			"from the member it was linked to and give back the role slots and " +
			"speeches the link moved. Id from find_people. The guest returns to " +
			"Following up; the member stays a member and keeps everything not " +
			"listed; an email the guest had before the link comes back as an " +
			"unconfirmed note on the guest, not a sign-in address. Refused for a " +
			"guest that is not linked, or that was converted to a member rather " +
			"than linked (undo the conversion instead). Call once WITHOUT planHash " +
			"to preview: it writes nothing, lists what goes back and what stays, " +
			"and returns a planHash. Show the plan to the user in full; after they " +
			"agree, call again with the same input plus the planHash. GavelUp " +
			"messages no one.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		const args = z.object(inputSchema).parse(input);
		const { club, user } = await authorizeToken(ctx, args.clubId);
		const guestId = args.guestId.toLowerCase();

		const buildPlan = async (
			tx?: Parameters<typeof previewUnlinkGuestFromMember>[1],
		): Promise<Plan> => {
			const pv = await previewUnlinkGuestFromMember(
				{ clubId: club.clubId, guestId },
				tx,
			);
			if (!pv.ok) {
				return {
					guest: null,
					member: null,
					slotsReturned: [],
					slotsLeftAlone: [],
					speechesReturned: 0,
					speechIds: [],
					willSay: [],
					blocking: [{ code: pv.code, message: pv.message }],
				};
			}
			const willSay = [
				`${pv.guestName} returns to Following up and is no longer marked joined.`,
				`${pv.member.name} stays a member and keeps everything not listed here.`,
				pv.slotsReturned.length === 0 && pv.speechIds.length === 0
					? "Nothing moves: no role slot or speech goes back to the guest."
					: `${pv.slotsReturned.length} role slot${pv.slotsReturned.length === 1 ? "" : "s"} and ${pv.speechIds.length} speech${pv.speechIds.length === 1 ? "" : "es"} go back to the guest.`,
			];
			if (pv.slotsLeftAlone.length > 0) {
				willSay.push(
					`${pv.slotsLeftAlone.length} slot${pv.slotsLeftAlone.length === 1 ? " the link moved is" : "s the link moved are"} no longer ${pv.member.name}'s from the link, or made ${pv.member.name}'s own since, and ${pv.slotsLeftAlone.length === 1 ? "stays" : "stay"} where ${pv.slotsLeftAlone.length === 1 ? "it is" : "they are"}.`,
				);
			}
			if (pv.restoresEmailNote) {
				willSay.push(
					"An email the guest had before the link comes back as an unconfirmed note on the guest, not as a sign-in address.",
				);
			}
			return {
				guest: { id: guestId, name: pv.guestName },
				member: pv.member,
				slotsReturned: pv.slotsReturned.map(slotLine),
				slotsLeftAlone: pv.slotsLeftAlone.map(slotLine),
				speechesReturned: pv.speechIds.length,
				speechIds: pv.speechIds,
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
			const r = await applyUnlinkGuestFromMember({
				clubId: club.clubId,
				guestId,
				actorMemberId: club.membershipId,
				// Under the writer's locks: the plan as it is NOW must be the plan
				// the officer approved.
				beforeWrite: async (tx) => {
					const fresh = await buildPlan(tx);
					if (hashOf(fresh) !== args.planHash) throw new StalePlan(fresh);
				},
			});
			return {
				applied: true,
				clubId: club.clubId,
				movedSlotCount: r.slotIds.length,
				plan: withClub(plan),
				note: "GavelUp tells no one.",
			};
		} catch (e) {
			if (e instanceof Error) {
				if (e.message === UNLINK_NOT_LINKED_MESSAGE) {
					throw new McpError("BLOCKED", e.message, {
						blocking: [{ code: "NOT_LINKED", message: e.message }],
					});
				}
				if (e instanceof StalePlan) {
					throw new McpError("PLAN_STALE", PLAN_STALE_MESSAGE, {
						plan: withClub(e.plan),
						planHash: hashOf(e.plan),
					});
				}
				if (e.message === RECORD_CHANGED_MESSAGE) {
					// The guest's pointer moved between the writer's peek and its
					// lock: plan again, outside the aborted transaction.
					const fresh = await buildPlan();
					throw new McpError("PLAN_STALE", PLAN_STALE_MESSAGE, {
						plan: withClub(fresh),
						planHash: hashOf(fresh),
					});
				}
			}
			throw e;
		}
	},
};
