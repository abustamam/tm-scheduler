/**
 * `confirm_my_role` — "yes, I'll be the Evaluator" through the member's own
 * agent (#1673). Reverses #1283's decision that confirming a held role is a
 * session-only ruling: the token is bound to one user, and confirming a role
 * YOU hold is actor === subject === holder, the shape `set_my_attendance` and
 * `release_my_role` already trust.
 *
 * `audience: "member"`. Own roles only: the tool takes no member id, and the
 * slots it confirms are the ones the token owner's own membership holds. The
 * write is the app's own holder arm, `confirmSlotCore` with
 * `proof: "connector"`, which re-checks the holder against the slot row it
 * flips, so a reassignment between the preview and the apply cannot confirm
 * someone else's role. It also records the member's own `coming`, and may
 * supersede their own `not_coming` (#763), as a session holder may.
 *
 * Preview, then apply with the `planHash`. `confirmSlotCore` runs on the
 * global `db` (its own transactions), so this apply holds only the club's
 * advisory lock and takes no slot row lock of its own: a row lock held on this
 * connection would block the core's UPDATE on another one.
 */
import { z } from "zod";
import { db } from "#/db";
import { planHash } from "#/lib/mcp-plan";
import { lockClubForWrite } from "#/server/club-write-lock";
import {
	confirmSlotCore,
	HOLDER_CONFIRM_PLAN_FLOOR,
	NOT_THE_SLOT_HOLDER_MESSAGE,
	ONLY_CLAIMED_CONFIRMABLE_MESSAGE,
	SLOT_NO_LONGER_CLAIMED_MESSAGE,
	SLOT_NOT_FOUND_MESSAGE,
} from "#/server/slots-logic";
import { authorizeTokenForMeeting } from "../authz-logic";
import { McpError } from "../errors";
import {
	type DbOrTx,
	type LabelledSlot,
	loadLabelledSlots,
	loadMeetingFacts,
	type MemberBlockingItem,
	meetingPlanHeader,
	meetingStateBlocking,
	PLAN_STALE_MESSAGE,
	throwIfLocked,
} from "../member-meeting";
import type { McpToolDefinition } from "../tool";

const TOOL = "confirm_my_role";

/** `confirmSlotCore`'s "the slot moved under you" refusals: a lost race, not a gate. */
const LOST_RACE: ReadonlySet<string> = new Set([
	SLOT_NOT_FOUND_MESSAGE,
	ONLY_CLAIMED_CONFIRMABLE_MESSAGE,
	SLOT_NO_LONGER_CLAIMED_MESSAGE,
	NOT_THE_SLOT_HOLDER_MESSAGE,
]);

const inputSchema = {
	meetingId: z.string().uuid().describe("From get_my_schedule."),
	role: z
		.string()
		.trim()
		.min(1)
		.max(80)
		.optional()
		.describe(
			'Only to confirm ONE of your roles, e.g. "Timer" or "Speaker 2". Omit to confirm every role you hold at the meeting that is claimed and not yet confirmed.',
		),
	planHash: z
		.string()
		.optional()
		.describe(
			"Omit to preview. Pass the planHash a preview returned, with the same input, to apply it.",
		),
};

const argsSchema = z.object(inputSchema);

type Who = { clubId: string; userId: string; memberId: string };

interface Computed {
	plan: {
		meeting: ReturnType<typeof meetingPlanHeader>;
		confirm: { slotId: string; label: string }[];
	};
	planHash: string;
	blocking: MemberBlockingItem[];
}

async function compute(
	conn: DbOrTx,
	args: { meetingId: string; role?: string },
	who: Who,
): Promise<Computed> {
	const facts = await loadMeetingFacts(conn, args.meetingId);
	const slots = await loadLabelledSlots(conn, args.meetingId);
	const wanted = args.role?.trim().toLowerCase();
	const mine: LabelledSlot[] = slots.filter(
		(s) =>
			s.holderMemberId === who.memberId &&
			(wanted === undefined ||
				s.label.toLowerCase() === wanted ||
				s.roleName.toLowerCase() === wanted),
	);
	const claimed = mine.filter((s) => s.status === "claimed");

	const blocking = meetingStateBlocking(facts);
	if (mine.length === 0) {
		blocking.push({
			code: "NOT_YOURS",
			message: args.role
				? `You don't hold "${args.role}" at that meeting.`
				: "You don't hold a role at that meeting.",
		});
	} else if (claimed.length === 0) {
		blocking.push({
			code: "NOTHING_TO_CONFIRM",
			message: `Nothing to confirm: ${mine
				.map((s) => `${s.label} is ${s.status}`)
				.join(", ")}.`,
		});
	}

	const confirm = claimed.map((s) => ({ slotId: s.slotId, label: s.label }));
	const plan = { meeting: meetingPlanHeader(facts), confirm };
	return {
		plan,
		planHash: planHash({
			tool: TOOL,
			clubId: who.clubId,
			userId: who.userId,
			plan: {
				...plan,
				state: {
					held: mine
						.map((s) => ({ slotId: s.slotId, status: s.status }))
						.sort((a, b) => a.slotId.localeCompare(b.slotId)),
				},
			},
		}),
		blocking,
	};
}

export const confirmMyRoleTool: McpToolDefinition = {
	name: TOOL,
	audience: "member",
	// Flips a claimed role to confirmed and records the caller as coming (over
	// their own earlier not_coming too). A repeat finds nothing left to confirm.
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: false,
	},
	config: {
		title: "Confirm my role",
		description:
			"Confirm a role the CALLER already holds at one meeting (\"yes, I'll be the " +
			'Evaluator"): it also records them as coming, over an earlier not-coming. ' +
			"Only the caller's own roles; it takes no member id, and an officer relaying " +
			"someone else's yes uses confirm_roles. Call get_my_schedule first to find " +
			"the meetingId. Call once WITHOUT planHash to preview (it names each role it " +
			"will confirm), show it to the user, and only after they agree call again " +
			"with the same input plus the planHash. Pass role to confirm just one.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		const args = argsSchema.parse(input);
		const { club, user } = await authorizeTokenForMeeting(ctx, args.meetingId);
		const who: Who = {
			clubId: club.clubId,
			userId: user.id,
			memberId: club.membershipId,
		};

		if (!args.planHash) {
			const c = await compute(db, args, who);
			return { plan: c.plan, planHash: c.planHash, blocking: c.blocking };
		}
		const hash = args.planHash;
		const stale = (c: Computed) =>
			new McpError("PLAN_STALE", PLAN_STALE_MESSAGE, {
				plan: c.plan,
				planHash: c.planHash,
				blocking: c.blocking,
			});

		// The club lock serialises MCP applies; the cores below run on their own
		// connections and take none of it.
		return db.transaction(async (tx) => {
			await lockClubForWrite(tx, who.clubId);
			const facts = await loadMeetingFacts(tx, args.meetingId);
			throwIfLocked(facts);
			const c = await compute(tx, args, who);
			if (c.planHash !== hash) throw stale(c);
			const first = c.blocking[0];
			if (first) {
				throw new McpError("BLOCKED", first.message, {
					blocking: c.blocking,
				});
			}
			const confirmed: string[] = [];
			for (const s of c.plan.confirm) {
				try {
					await confirmSlotCore({
						slotId: s.slotId,
						sessionUserId: null,
						selfMemberId: who.memberId,
						proof: "connector",
						planFloor: HOLDER_CONFIRM_PLAN_FLOOR,
					});
					confirmed.push(s.label);
				} catch (e) {
					if (e instanceof Error && LOST_RACE.has(e.message)) {
						throw stale(await compute(db, args, who));
					}
					throw e;
				}
			}
			return { confirmed };
		});
	},
};
