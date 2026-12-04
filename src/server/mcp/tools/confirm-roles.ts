/**
 * `confirm_roles` — an officer relays "yes, I'll do it" for another member's
 * claimed role (#1673). The app already lets an officer confirm anyone's role
 * (`confirmSlotCore`'s officer arm); this is that arm for an officer-audience
 * token.
 *
 * Like the app's officer arm it writes NO plan row (nobody answered; the rail
 * keeps inferring "assumed") and records `grantedVia: "officer"`, here with
 * `proof: "connector"` and `via: "connector"`, credited to the officer's own
 * membership. The core re-verifies, in the SLOT's club, that the officer is an
 * active effective admin, so an officer of another club is refused whatever the
 * input names.
 *
 * Each item is `{ slotId }` or `{ memberId, role }` (a member id from
 * find_people; never a name, so nothing is guessed). A slot that is not
 * `claimed` (open, already confirmed) is a blocking item. A member holding two
 * slots of the role is `AMBIGUOUS_SLOT`: the caller names the slotId.
 *
 * Preview, then apply with the `planHash`. The apply re-reads the officer's
 * standing AFTER the club lock (a demotion since the preview writes nothing).
 * `confirmSlotCore` runs on the global `db`, so no slot row lock is held here.
 */
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { members, officerTerms, people } from "#/db/schema";
import { planHash } from "#/lib/mcp-plan";
import { connectorOfficerActor } from "#/server/availability-logic";
import { lockClubForWrite } from "#/server/club-write-lock";
import {
	confirmSlotCore,
	NOT_THE_SLOT_HOLDER_MESSAGE,
	ONLY_CLAIMED_CONFIRMABLE_MESSAGE,
	SLOT_NO_LONGER_CLAIMED_MESSAGE,
	SLOT_NOT_FOUND_MESSAGE,
} from "#/server/slots-logic";
import {
	authorizeTokenForMeeting,
	NOT_OFFICER_MESSAGE,
	type TokenClub,
} from "../authz-logic";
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
	type Tx,
	throwIfLocked,
} from "../member-meeting";
import type { McpToolDefinition } from "../tool";

const TOOL = "confirm_roles";

const LOST_RACE: ReadonlySet<string> = new Set([
	SLOT_NOT_FOUND_MESSAGE,
	ONLY_CLAIMED_CONFIRMABLE_MESSAGE,
	SLOT_NO_LONGER_CLAIMED_MESSAGE,
	NOT_THE_SLOT_HOLDER_MESSAGE,
]);

const itemSchema = z
	.object({
		slotId: z.string().uuid().optional(),
		memberId: z.string().uuid().optional(),
		role: z.string().trim().min(1).max(80).optional(),
	})
	.strict()
	.refine(
		(i) =>
			(i.slotId !== undefined && i.memberId === undefined && !i.role) ||
			(i.slotId === undefined && i.memberId !== undefined && !!i.role),
		{ message: "Each item is either { slotId } or { memberId, role }." },
	);

const inputSchema = {
	meetingId: z.string().uuid().describe("From list_meetings."),
	items: z
		.array(itemSchema)
		.min(1)
		.max(30)
		.describe(
			"The roles to confirm: { slotId } from get_agenda, or { memberId, role } (member id from find_people, the role name as on the agenda).",
		),
	planHash: z
		.string()
		.optional()
		.describe(
			"Omit to preview. Pass the planHash a preview returned, with the same input, to apply it.",
		),
};

const argsSchema = z.object(inputSchema);

type Who = { clubId: string; userId: string; actorMemberId: string };
type Item = z.infer<typeof itemSchema>;

interface Computed {
	plan: {
		meeting: ReturnType<typeof meetingPlanHeader>;
		confirm: {
			slotId: string;
			label: string;
			holder: { memberId: string; name: string };
		}[];
	};
	planHash: string;
	blocking: MemberBlockingItem[];
}

async function compute(
	conn: DbOrTx,
	args: { meetingId: string; items: Item[] },
	who: Who,
): Promise<Computed> {
	const facts = await loadMeetingFacts(conn, args.meetingId);
	const slots = await loadLabelledSlots(conn, args.meetingId);
	const blocking = meetingStateBlocking(facts);
	const names = new Map<string, string>();
	const nameOf = async (memberId: string): Promise<string | null> => {
		if (names.has(memberId)) return names.get(memberId) ?? null;
		const [row] = await conn
			.select({ name: members.name })
			.from(members)
			.where(and(eq(members.id, memberId), eq(members.clubId, who.clubId)))
			.limit(1);
		if (row) names.set(memberId, row.name);
		return row?.name ?? null;
	};

	const chosen: LabelledSlot[] = [];
	const seen = new Set<string>();
	for (const [i, item] of args.items.entries()) {
		const at = `Item ${i + 1}`;
		let slot: LabelledSlot | undefined;
		if (item.slotId) {
			slot = slots.find((s) => s.slotId === item.slotId?.toLowerCase());
			if (!slot) {
				blocking.push({
					code: "NO_SUCH_SLOT",
					message: `${at}: that slot is not at this meeting.`,
				});
				continue;
			}
		} else {
			const wanted = (item.role ?? "").toLowerCase();
			const held = slots.filter(
				(s) =>
					s.holderMemberId === item.memberId?.toLowerCase() &&
					(s.label.toLowerCase() === wanted ||
						s.roleName.toLowerCase() === wanted),
			);
			if (held.length === 0) {
				blocking.push({
					code: "NOT_HELD",
					message: `${at}: that member does not hold "${item.role}" at this meeting.`,
				});
				continue;
			}
			if (held.length > 1) {
				blocking.push({
					code: "AMBIGUOUS_SLOT",
					message: `${at}: that member holds more than one "${item.role}": ${held
						.map((s) => `${s.label} (${s.slotId})`)
						.join(", ")}. Ask which, then pass its slotId.`,
				});
				continue;
			}
			slot = held[0];
		}
		if (!slot) continue;
		if (seen.has(slot.slotId)) {
			blocking.push({
				code: "DUPLICATE_ITEM",
				message: `${at}: ${slot.label} is listed twice.`,
			});
			continue;
		}
		seen.add(slot.slotId);
		if (slot.status !== "claimed" || slot.holderMemberId === null) {
			blocking.push({
				code: "NOT_CLAIMED",
				message: `${at}: ${slot.label} is ${slot.status}; only a claimed role can be confirmed.`,
			});
			continue;
		}
		chosen.push(slot);
	}

	const confirm: Computed["plan"]["confirm"] = [];
	for (const s of chosen) {
		const holder = s.holderMemberId as string;
		confirm.push({
			slotId: s.slotId,
			label: s.label,
			holder: { memberId: holder, name: (await nameOf(holder)) ?? "Unknown" },
		});
	}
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
					slots: chosen
						.map((s) => ({
							slotId: s.slotId,
							status: s.status,
							holder: s.holderMemberId,
						}))
						.sort((a, b) => a.slotId.localeCompare(b.slotId)),
				},
			},
		}),
		blocking,
	};
}

/**
 * The officer's standing in this club RIGHT NOW, read through the apply's own
 * transaction after the club write lock (the same rule `memberClubsForUser`
 * gives the token). A demotion between the preview and the apply is not honoured.
 */
async function standingNow(tx: Tx, who: Who): Promise<TokenClub["via"] | null> {
	const rows = await tx
		.select({ clubRole: members.clubRole, officerTermId: officerTerms.id })
		.from(members)
		.innerJoin(people, eq(people.id, members.personId))
		.leftJoin(
			officerTerms,
			and(
				eq(officerTerms.membershipId, members.id),
				isNull(officerTerms.termEnd),
			),
		)
		.where(
			and(
				eq(members.id, who.actorMemberId),
				eq(members.clubId, who.clubId),
				eq(members.status, "active"),
				eq(people.userId, who.userId),
			),
		);
	if (rows.length === 0) return null;
	if (rows.some((r) => r.clubRole === "admin")) return "admin";
	return rows.some((r) => r.officerTermId !== null) ? "officer" : "member";
}

export const confirmRolesTool: McpToolDefinition = {
	name: TOOL,
	audience: "officer",
	// Confirms roles members already hold; confirmed is a flag an officer can
	// clear in the app. A repeat finds the roles already confirmed (blocking).
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: false,
	},
	config: {
		title: "Confirm members' roles (officer relay)",
		description:
			"Confirm roles that OTHER members hold at one meeting, as an officer would " +
			'in the app, usually because the member told the officer "yes, I\'ll do it". ' +
			"Each item is { slotId } or { memberId, role } (find the member with " +
			"find_people; never guess between two people). It records that an officer " +
			"relayed it and does NOT record the member as coming. A member confirming " +
			"their own role uses confirm_my_role. Call once WITHOUT planHash to preview " +
			"(it names each person and role; a role that is open or already confirmed is " +
			"blocking), show it to the user, and only after they agree call again with the " +
			"same input plus the planHash. GavelUp tells no one.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		const args = argsSchema.parse(input);
		const { club, user } = await authorizeTokenForMeeting(ctx, args.meetingId);
		const who: Who = {
			clubId: club.clubId,
			userId: user.id,
			actorMemberId: club.membershipId,
		};
		// A non-officer is refused before anything is read.
		if (club.via === "member") {
			throw new McpError("FORBIDDEN", NOT_OFFICER_MESSAGE);
		}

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

		return db.transaction(async (tx) => {
			await lockClubForWrite(tx, who.clubId);
			// The standing the apply rests on, read again after the lock. The core
			// repeats it against the slot's club.
			const standing = await standingNow(tx, who);
			if (!standing || standing === "member") {
				throw new McpError("FORBIDDEN", NOT_OFFICER_MESSAGE);
			}
			const officer = connectorOfficerActor(standing, who.actorMemberId);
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
						selfMemberId: null,
						proof: "connector",
						connectorOfficer: officer,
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
