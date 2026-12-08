import { createServerFn } from "@tanstack/react-start";
import { and, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { meetings, members, roleDefinitions, roleSlots } from "#/db/schema";
import { CLUB_ARCHIVED_MESSAGE } from "#/lib/club-archive";
import { assertMeetingAccepts } from "#/lib/meeting-lifecycle";
import {
	ROLE_OP_OTHER_USER_MESSAGE,
	roleOpOwnerMismatch,
} from "#/lib/role-op-owner";
import {
	MEMBER_NOT_ELIGIBLE_MESSAGE,
	type WriteProof,
} from "#/lib/write-proof";
import { logActivity } from "./activity";
import { withDeadlockRetry } from "./deadlock-retry";
import {
	assertClubNotArchived,
	getSessionUser,
	requireClubRole,
	requireMeetingAgendaEditor,
	requireMemberInClub,
	requireUser,
} from "./guards";
import { PLAN_ACCEPTING_CANCELLED } from "./meeting-write-options";
import { PermanentRefusal, toPermanentRefusal } from "./permanent-refusal";
import { type ExpectedHolderResult, SLOT_GONE } from "./slot-write-answers";
import {
	applyAddRoleSlot,
	applyAddSpeakerSlot,
	applyMoveEvaluatorSlot,
	applyMoveSpeakerSlot,
	applyRemoveRoleSlot,
	applyRemoveSpeakerSlot,
	applyRoleOpExpectingHolder,
	claimSlotCore,
	confirmSlotCore,
	linkSavedSpeechToHeldSlot,
	reassignSlotCore,
	releaseSlotCore,
	saveSpeakerDetailsCore,
	speakerDetailsOwnerOrThrow,
} from "./slots-logic";
import {
	speakerDetailsSchema,
	speakerDetailsUpdateSchema,
} from "./speaker-details-schema";
import { listUnscheduledSpeeches } from "./speeches-logic";
import {
	requestWriteActorWithProof,
	requireSessionActor,
} from "./write-actor-logic";

/** The holder the officer SAW when a queued change was made (#1638):
 *  `"m:<memberId>"`, `"g:<guestId>"`, or null for an open slot. ABSENT is not
 *  null: absent keeps today's behaviour for every online caller, null means
 *  "expected open" and switches the write to the compare-and-act path. */
const expectedHolderSchema = z
	.string()
	.regex(/^[mg]:[0-9a-f-]{36}$/i)
	.nullable()
	.optional();

/** Who queued the op (#1638), read only when `expectedHolder` is present: the
 *  member and the user signed in on the device when the change was made. The
 *  server checks them against the session that carries the drain. A user id is
 *  not a uuid (Better Auth's), so it is a bounded string. */
const queuedByShape = {
	queuedBy: z.string().uuid().nullable().optional(),
	queuedByUserId: z.string().min(1).max(128).nullable().optional(),
};

/** What the three role writes answer. `proof` / `reason` are optional on the
 *  arm that lacks them so a caller destructuring `{ proof }` still types. */
type SlotWriteResult<T extends object> =
	| ({ ok: true } & T)
	| (Extract<ExpectedHolderResult, { ok: false }> & {
			[K in keyof T]?: undefined;
	  });

/** The answer for a refusal that is permanent for a queued write (#1638). */
function refusedAnswer(
	message: string,
): Extract<ExpectedHolderResult, { ok: false }> {
	return { ok: false, reason: "refused", message, currentHolderName: null };
}

/** A queued write replays only for the member who queued it (#1638). Runs on
 *  the expected-holder path after the session is established and before any
 *  answer that reveals state; throws, so the op stays queued. `memberId` is
 *  undefined when the refusal came before a member could be resolved. */
async function assertQueuedByCaller(
	data: { queuedBy?: string | null; queuedByUserId?: string | null },
	memberId: string | null | undefined,
): Promise<void> {
	const user = await getSessionUser();
	if (roleOpOwnerMismatch(data, { memberId, userId: user?.id ?? null })) {
		throw new Error(ROLE_OP_OTHER_USER_MESSAGE);
	}
}

/** A queued write's refusal raised in the handler before the transaction
 *  (#1638): only `permanent` messages become a `refused` answer, after the
 *  ownership check; everything else (sign-in, no membership, actor refusals,
 *  driver errors) rethrows. */
async function permanentOrThrow(
	error: unknown,
	permanent: ReadonlySet<string>,
	data: { queuedBy?: string | null; queuedByUserId?: string | null },
	memberId: string | null | undefined,
) {
	try {
		toPermanentRefusal(error, permanent);
	} catch (translated) {
		if (!(translated instanceof PermanentRefusal)) throw translated;
		await assertQueuedByCaller(data, memberId);
		return refusedAnswer(translated.message);
	}
}

const INELIGIBLE_MEMBER: ReadonlySet<string> = new Set([
	MEMBER_NOT_ELIGIBLE_MESSAGE,
]);
const ARCHIVED_CLUB: ReadonlySet<string> = new Set([CLUB_ARCHIVED_MESSAGE]);

const claimSchema = z.object({
	slotId: z.string().uuid(),
	memberId: z.string().uuid(),
	actorMemberId: z.string().uuid(),
	speakerDetails: speakerDetailsSchema.optional(),
	expectedHolder: expectedHolderSchema,
	...queuedByShape,
});

/** Claim an open slot for the given member. Speaker details are optional; a
 *  blank/missing speech title defaults to "TBA".
 *  FILL-BLANK (#763, ADR-0026) — no session required to claim an OPEN role for
 *  yourself. Without one the claim may not be for someone else (bar the
 *  meeting's TMOD, Phase 2) or over the member's own `not_coming`; with one it
 *  is the sheet rule, any member for any member.
 *
 *  The write, the archive gate, the lock check and that fill-blank gate all
 *  live in `claimSlotCore` (#825), where vitest can execute them. Returns the
 *  proof so the season grid offers "Undo" (a session-gated release) only to a
 *  caller who can use it. */
export const claimSlot = createServerFn({ method: "POST" })
	.validator((input: unknown) => claimSchema.parse(input))
	.handler(
		async ({ data }): Promise<SlotWriteResult<{ proof: WriteProof }>> => {
			// Cheap pre-read solely to resolve clubId for the trust guard; the
			// authoritative read-and-write happens in `claimSlotCore`.
			const [slot] = await db
				.select({ clubId: meetings.clubId })
				.from(roleSlots)
				.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
				.where(eq(roleSlots.id, data.slotId))
				.limit(1);

			if (!slot) {
				// A queued write answers instead of throwing (#1638).
				if (data.expectedHolder !== undefined) return SLOT_GONE;
				throw new Error("Role not found.");
			}
			// Trust guard: memberId must be a roster member of this club.
			let ineligible: unknown = null;
			try {
				await requireMemberInClub(data.memberId, slot.clubId);
			} catch (error) {
				// A queued write defers the refusal until the actor is known (#1638).
				if (data.expectedHolder === undefined) throw error;
				ineligible = error;
			}
			// Actor provenance (#396): a signed-in caller is credited as themselves; an
			// anonymous one keeps the name-pick, club-scoped to THIS slot's club. The
			// proof says which (#763) and is what `claimSlotCore` gates on.
			//
			// Null only for an impersonating superadmin (the asserted id is required
			// and club-scoped, so "nobody to credit" cannot arise here), and a null
			// carries no proof — which the core would read as ungated. So that caller
			// goes through the session gate instead: `read_write` is admitted and
			// credited as themselves, `read_only` is refused (ADR-0020: write-blind).
			const actor = (await requestWriteActorWithProof({
				clubId: slot.clubId,
				claimedActorMemberId: data.actorMemberId,
			})) ?? {
				memberId: (await requireSessionActor({ clubId: slot.clubId })).memberId,
				proof: "session" as const,
			};

			// A queued write (#1638): compare the holder under the lock, then act.
			if (data.expectedHolder !== undefined) {
				const expectedHolder = data.expectedHolder;
				// The op's owner first, then a permanent refusal of the target.
				await assertQueuedByCaller(data, actor.memberId);
				if (ineligible) {
					return permanentOrThrow(
						ineligible,
						INELIGIBLE_MEMBER,
						data,
						actor.memberId,
					);
				}
				const result = await withDeadlockRetry(() =>
					db.transaction((tx) =>
						applyRoleOpExpectingHolder(tx, {
							kind: "claim",
							slotId: data.slotId,
							memberId: data.memberId,
							actorMemberId: actor.memberId,
							speakerDetails: data.speakerDetails,
							proof: actor.proof,
							expectedHolder,
						}),
					),
				);
				return result.ok ? { ok: true as const, proof: actor.proof } : result;
			}

			// One retry on a deadlock with a member edit (#1388), on a new transaction.
			await withDeadlockRetry(() =>
				db.transaction((tx) =>
					claimSlotCore(tx, {
						slotId: data.slotId,
						memberId: data.memberId,
						actorMemberId: actor.memberId,
						speakerDetails: data.speakerDetails,
						proof: actor.proof,
					}),
				),
			);

			return { ok: true as const, proof: actor.proof };
		},
	);

// No `actorMemberId` on the wire (#763): the actor is the caller's session.
// An older client still sends one; zod drops it.
const releaseSchema = z.object({
	slotId: z.string().uuid(),
	expectedHolder: expectedHolderSchema,
	...queuedByShape,
});

/** Release a slot back to open. Any SIGNED-IN member of the club may release any
 *  slot (the sheet rule); the activity log records who did.
 *  AUTHED (#763, ADR-0026) — releasing takes a role away from someone, so an
 *  unverified name-pick may not do it.
 *
 *  The write, the archive gate and the lock check all live in
 *  `releaseSlotCore` since #809, so vitest can execute them; what stays here is
 *  the one thing that cannot move, `requireSessionActor`. It is a REQUEST-scoped
 *  read, and `assign_roles` calls the same core with an actor it resolved from a
 *  bearer token instead.
 *
 *  The gate refuses, in order of what the caller can fix: no session
 *  (`SIGN_IN_REQUIRED_MESSAGE`), a session with no active membership here, and
 *  an archived club — before any transaction. The core re-asserts the archive
 *  under its row lock. */
export const releaseSlot = createServerFn({ method: "POST" })
	.validator((input: unknown) => releaseSchema.parse(input))
	.handler(async ({ data }): Promise<SlotWriteResult<object>> => {
		// Cheap pre-read solely to resolve clubId for the actor guard; the
		// authoritative read-and-write happens under a row lock in
		// `releaseSlotCore`. Same shape as `reassignSlot` below.
		const [slot] = await db
			.select({ clubId: meetings.clubId })
			.from(roleSlots)
			.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
			.where(eq(roleSlots.id, data.slotId))
			.limit(1);

		if (!slot) {
			// A queued write answers instead of throwing (#1638).
			if (data.expectedHolder !== undefined) return SLOT_GONE;
			throw new Error("Role not found.");
		}

		// The session gate (#763), against THIS slot's club. Sheet-parity model —
		// any signed-in club member may release/clear any slot; the activity log
		// records who did it (mirrors reassignSlot). Null only for a `read_write`
		// impersonating superadmin, whom `logActivity` records as themselves.
		let actorMemberId: string | null;
		try {
			actorMemberId = (await requireSessionActor({ clubId: slot.clubId }))
				.memberId;
		} catch (error) {
			if (data.expectedHolder === undefined) throw error;
			// A queued write: only an archived club is permanent (#1638); the
			// sign-in and membership refusals rethrow and the op stays queued.
			return permanentOrThrow(error, ARCHIVED_CLUB, data, undefined);
		}

		// A queued write (#1638): compare the holder under the lock, then act.
		if (data.expectedHolder !== undefined) {
			const expectedHolder = data.expectedHolder;
			await assertQueuedByCaller(data, actorMemberId);
			// One retry on a deadlock (#1388): this path takes the merge and member
			// locks first, like the claim's.
			return withDeadlockRetry(() =>
				db.transaction((tx) =>
					applyRoleOpExpectingHolder(tx, {
						kind: "release",
						slotId: data.slotId,
						actorMemberId,
						proof: "session",
						expectedHolder,
					}),
				),
			);
		}

		await db.transaction((tx) =>
			releaseSlotCore(tx, {
				slotId: data.slotId,
				actorMemberId,
				proof: "session",
			}),
		);

		return { ok: true as const };
	});

const confirmSchema = z.object({
	slotId: z.string().uuid(),
	/** The holder confirming for THEMSELVES (#661) — the public arm, verified
	 *  against `role_slots.assigned_member_id`. Omitted by the officer surface,
	 *  which vouches for someone else and stays session-gated. Its presence is
	 *  what selects the arm; see `confirmSlotCore`. */
	memberId: z.string().uuid().optional(),
});

/** Confirm a claimed slot — either the slot's own holder saying yes, or a club
 *  admin/VPE vouching for them (#661).
 *  MIXED: the officer arm requires a VPE/admin session; the holder arm is
 *  FILL-BLANK (#763, ADR-0026) — session-less, unless the holder's answer is
 *  `not_coming`, which only the holder's own session may contradict. The whole
 *  gate — that one and the archive check included — lives in `confirmSlotCore`
 *  where a test can reach it, and where `setPlannedAttendance`'s confirm meets
 *  it too. */
export const confirmSlot = createServerFn({ method: "POST" })
	.validator((input: unknown) => confirmSchema.parse(input))
	.handler(async ({ data }) => {
		// `getSessionUser`, not `requireUser`: an anonymous holder is a first-class
		// caller here, for a blank (#763: not over their own `not_coming`). The
		// officer arm still refuses a null session itself, and the holder arm
		// derives its proof from this same session inside `confirmSlotCore`.
		const currentUser = await getSessionUser();
		return confirmSlotCore({
			slotId: data.slotId,
			sessionUserId: currentUser?.id ?? null,
			selfMemberId: data.memberId ?? null,
		});
	});

const unconfirmSchema = z.object({
	slotId: z.string().uuid(),
});

/** Un-confirm a slot back to claimed. Only club admins/VPEs may do this.
 *  AUTHED — requires VPE/admin session. */
export const unconfirmSlot = createServerFn({ method: "POST" })
	.validator((input: unknown) => unconfirmSchema.parse(input))
	.handler(async ({ data }) => {
		const currentUser = await requireUser();

		const [slot] = await db
			.select({
				id: roleSlots.id,
				status: roleSlots.status,
				assignedMemberId: roleSlots.assignedMemberId,
				clubId: meetings.clubId,
				meetingStatus: meetings.status,
			})
			.from(roleSlots)
			.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
			.where(eq(roleSlots.id, data.slotId))
			.limit(1);

		if (!slot) {
			throw new Error("Role not found.");
		}
		// By write class (#1135), in two steps that keep the order each status has
		// always had. The lock refuses HERE, before the role gate, so any caller of
		// a completed meeting hears that it is locked; this call accepts `cancelled`
		// (`PLAN_ACCEPTING_CANCELLED`) for the reason the second one runs later.
		assertMeetingAccepts(slot.meetingStatus, "plan", PLAN_ACCEPTING_CANCELLED);

		// The actor is the resolved admin membership — never the client (#396).
		const membership = await requireClubRole(currentUser.id, slot.clubId, [
			"admin",
		]);
		// #1085. The page hides this on a cancelled meeting, and a stale tab or a
		// direct call should not be able to edit a meeting nobody can see. AFTER
		// the role gate, unlike the lock above (which predates it): a cancelled
		// meeting is hidden from members, so a caller outside the club must be
		// refused for who they are, not told the meeting is cancelled. The plain
		// class call: it refuses a completed meeting too, which the call above has
		// already done.
		assertMeetingAccepts(slot.meetingStatus, "plan");

		return db.transaction(async (tx) => {
			// Conditional UPDATE: only flips 'confirmed' → 'claimed'.
			const updated = await tx
				.update(roleSlots)
				.set({ status: "claimed" })
				.where(
					and(eq(roleSlots.id, data.slotId), eq(roleSlots.status, "confirmed")),
				)
				.returning({ id: roleSlots.id });

			if (updated.length === 0) {
				throw new Error("Slot was not confirmed.");
			}

			await logActivity(tx, {
				clubId: slot.clubId,
				actorMemberId: membership.id,
				action: "release",
				targetType: "slot",
				targetId: data.slotId,
				detail: { unconfirmed: true },
			});

			return { ok: true as const };
		});
	});

// No `actorMemberId` on the wire (#763): the actor is the caller's session.
const reassignSchema = z.object({
	slotId: z.string().uuid(),
	memberId: z.string().uuid(),
	expectedHolder: expectedHolderSchema,
	...queuedByShape,
});

/** Reassign a claimed slot to a different member. Any SIGNED-IN member of the
 *  club may (the sheet rule); the target must be on this club's roster.
 *  AUTHED (#763, ADR-0026) — reassigning takes a role away from its holder.
 *  The archive gate lives in `reassignSlotCore` (#825); `requireSessionActor`
 *  also refuses an archived club before any transaction. */
export const reassignSlot = createServerFn({ method: "POST" })
	.validator((input: unknown) => reassignSchema.parse(input))
	.handler(async ({ data }): Promise<SlotWriteResult<object>> => {
		// Cheap pre-read solely to resolve clubId for the trust guards; the
		// authoritative read-and-write happens under a row lock in
		// reassignSlotCore (ADR-0005 atomicity — this row may change before the tx).
		const [slot] = await db
			.select({ clubId: meetings.clubId })
			.from(roleSlots)
			.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
			.where(eq(roleSlots.id, data.slotId))
			.limit(1);

		if (!slot) {
			// A queued write answers instead of throwing (#1638).
			if (data.expectedHolder !== undefined) return SLOT_GONE;
			throw new Error("Role not found.");
		}

		// The session gate (#763), then the target: a member id off the wire, so
		// it is checked against THIS club's roster.
		let actorMemberId: string | null;
		try {
			actorMemberId = (await requireSessionActor({ clubId: slot.clubId }))
				.memberId;
		} catch (error) {
			if (data.expectedHolder === undefined) throw error;
			return permanentOrThrow(error, ARCHIVED_CLUB, data, undefined);
		}
		try {
			await requireMemberInClub(data.memberId, slot.clubId);
		} catch (error) {
			if (data.expectedHolder === undefined) throw error;
			return permanentOrThrow(error, INELIGIBLE_MEMBER, data, actorMemberId);
		}

		// A queued write (#1638): compare the holder under the lock, then act.
		if (data.expectedHolder !== undefined) {
			const expectedHolder = data.expectedHolder;
			await assertQueuedByCaller(data, actorMemberId);
			// One retry on a deadlock (#1388), as the claim above.
			return withDeadlockRetry(() =>
				db.transaction((tx) =>
					applyRoleOpExpectingHolder(tx, {
						kind: "reassign",
						slotId: data.slotId,
						memberId: data.memberId,
						actorMemberId,
						proof: "session",
						expectedHolder,
					}),
				),
			);
		}

		await db.transaction((tx) =>
			reassignSlotCore(tx, {
				slotId: data.slotId,
				memberId: data.memberId,
				actorMemberId,
				proof: "session",
			}),
		);

		return { ok: true as const };
	});

// No `actorMemberId` on the wire (#763): the actor is the caller's session.
const updateSpeakerDetailsSchema = z.object({
	slotId: z.string().uuid(),
	// The TRUNCATING variant, not the rejecting one `claimSlot` uses. The edit
	// sheet prefills and resubmits every field, so a value stored before #522's
	// caps must not block edits to the others — see `#/lib/speaker-limits`.
	speakerDetails: speakerDetailsUpdateSchema,
});

/** Edit a speaker slot's speech details. Blank title → "TBA". Any SIGNED-IN
 *  member of the club may (the sheet rule), and it is logged as a
 *  `meeting_edit` with the before and after title and project.
 *  AUTHED (#763, ADR-0026) — it rewrites somebody's speech, and until #763 did
 *  so with no session and no trace. */
export const updateSpeakerDetails = createServerFn({ method: "POST" })
	.validator((input: unknown) => updateSpeakerDetailsSchema.parse(input))
	.handler(async ({ data }) => {
		const [slot] = await db
			.select({
				id: roleSlots.id,
				isSpeakerRole: roleDefinitions.isSpeakerRole,
				clubId: meetings.clubId,
				meetingId: roleSlots.meetingId,
				meetingStatus: meetings.status,
				speechId: roleSlots.speechId,
				assignedMemberId: roleSlots.assignedMemberId,
				assignedGuestId: roleSlots.assignedGuestId,
				personId: members.personId,
			})
			.from(roleSlots)
			.innerJoin(
				roleDefinitions,
				eq(roleDefinitions.id, roleSlots.roleDefinitionId),
			)
			.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
			.leftJoin(members, eq(members.id, roleSlots.assignedMemberId))
			.where(eq(roleSlots.id, data.slotId))
			.limit(1);

		if (!slot) {
			throw new Error("Role not found.");
		}
		// The session gate first (#763), before the slot's own checks (speaker
		// role, lock, assignee), so an anonymous caller hears "sign in" rather
		// than what is wrong with the slot. It also refuses an archived club.
		const { memberId: actorMemberId } = await requireSessionActor({
			clubId: slot.clubId,
		});
		// #555. Redundant with the gate above for every arm it admits, and kept
		// deliberately: it is the call `public-readers-archive-gate`'s WRITE_GATES
		// row pins in this file, and it outlives a change to that gate.
		await assertClubNotArchived(slot.clubId);
		// Early errors only: nothing written depends on this unlocked read. The
		// transaction asks every one of them again against the locked rows (#1529).
		// By write class (#1135): completed says locked, cancelled says cancelled.
		// #1057. A cancelled meeting keeps every assignment until restored, and a
		// blank input here UNLINKS the speech (`editSlotSpeech`), which a restore
		// cannot bring back — on a page that is read-only, so the holder could not
		// put it right either.
		assertMeetingAccepts(slot.meetingStatus, "plan");
		speakerDetailsOwnerOrThrow(slot);
		await db.transaction((tx) =>
			saveSpeakerDetailsCore(tx, {
				meetingId: slot.meetingId,
				slotId: data.slotId,
				details: data.speakerDetails,
				actorMemberId,
				proof: "session",
			}),
		);

		return { ok: true as const };
	});

const savedSpeechesForSlotSchema = z.object({ slotId: z.string().uuid() });

/** How many saved speeches the Edit speech sheet lists. */
const SAVED_SPEECHES_LIMIT = 20;

/** A slot's holder's saved speeches, as the Edit speech sheet lists them. */
export type SavedSpeechOption = {
	id: string;
	title: string;
	pathwayPath: string | null;
	projectName: string | null;
	projectLevel: string | null;
	updatedAt: Date;
};

/**
 * The speeches the Edit speech sheet may offer for a slot (#1712): the holder's
 * unscheduled, unarchived speeches, and only when the slot is a speaker slot
 * held by a MEMBER with no speech yet. No introduction is returned. A speech a
 * slot in ANOTHER club still references is left out, since linking it refuses.
 * AUTHED: it reads a member's speech titles.
 */
export const getSavedSpeechesForSlot = createServerFn({ method: "GET" })
	.validator((input: unknown) => savedSpeechesForSlotSchema.parse(input))
	.handler(async ({ data }): Promise<SavedSpeechOption[]> => {
		const [slot] = await db
			.select({
				isSpeakerRole: roleDefinitions.isSpeakerRole,
				clubId: meetings.clubId,
				speechId: roleSlots.speechId,
				assignedGuestId: roleSlots.assignedGuestId,
				personId: members.personId,
			})
			.from(roleSlots)
			.innerJoin(
				roleDefinitions,
				eq(roleDefinitions.id, roleSlots.roleDefinitionId),
			)
			.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
			.leftJoin(members, eq(members.id, roleSlots.assignedMemberId))
			.where(eq(roleSlots.id, data.slotId))
			.limit(1);
		if (!slot) throw new Error("Role not found.");
		await requireSessionActor({ clubId: slot.clubId });
		await assertClubNotArchived(slot.clubId);
		if (
			!slot.isSpeakerRole ||
			slot.assignedGuestId ||
			!slot.personId ||
			slot.speechId
		) {
			return [];
		}
		const listed = await listUnscheduledSpeeches(db, {
			personId: slot.personId,
		});
		const elsewhere = await db
			.select({ speechId: roleSlots.speechId })
			.from(roleSlots)
			.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
			.where(
				and(
					inArray(
						roleSlots.speechId,
						listed.map((speech) => speech.id),
					),
					ne(meetings.clubId, slot.clubId),
				),
			);
		const blocked = new Set(elsewhere.map((row) => row.speechId));
		return listed
			.filter((speech) => !blocked.has(speech.id))
			.slice(0, SAVED_SPEECHES_LIMIT)
			.map((speech) => ({
				id: speech.id,
				title: speech.title,
				pathwayPath: speech.pathwayPath,
				projectName: speech.projectName,
				projectLevel: speech.projectLevel,
				updatedAt: speech.updatedAt,
			}));
	});

const linkSavedSpeechSchema = z.object({
	slotId: z.string().uuid(),
	speechId: z.string().uuid(),
});

/** Link one of the slot holder's saved speeches to the slot (#1712). Any
 *  SIGNED-IN member of the club may, as with `updateSpeakerDetails` (the sheet
 *  rule); the locked write is `linkSavedSpeechToHeldSlot`. */
export const linkSavedSpeech = createServerFn({ method: "POST" })
	.validator((input: unknown) => linkSavedSpeechSchema.parse(input))
	.handler(async ({ data }) => {
		const [slot] = await db
			.select({ clubId: meetings.clubId })
			.from(roleSlots)
			.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
			.where(eq(roleSlots.id, data.slotId))
			.limit(1);
		if (!slot) throw new Error("Role not found.");
		// The session gate first, as in `updateSpeakerDetails`; it also refuses an
		// archived club.
		const { memberId: actorMemberId } = await requireSessionActor({
			clubId: slot.clubId,
		});
		await assertClubNotArchived(slot.clubId);
		const { title } = await db.transaction((tx) =>
			linkSavedSpeechToHeldSlot(tx, {
				slotId: data.slotId,
				speechId: data.speechId,
				actorMemberId,
				proof: "session",
			}),
		);
		return { ok: true as const, title };
	});

// No `actorMemberId` on the wire (#396): the agenda-editor guard already knows
// who the caller is — the session's admin membership, or the self-asserted TMOD
// it verified against the meeting's TMOD slot — and that is what gets credited.
const speakerSlotSchema = z.object({
	meetingId: z.string().uuid(),
	/** Self-asserted TMOD member id (public page). Null for authed admin. */
	selfMemberId: z.string().uuid().nullable().optional(),
});

/** Admin/VPE OR the meeting's self-asserted TMOD: add a speaker slot
 *  (+ paired evaluator). AUTHED or self-assert (ADR-0010). */
export const addSpeakerSlot = createServerFn({ method: "POST" })
	.validator((input: unknown) => speakerSlotSchema.parse(input))
	.handler(async ({ data }) => {
		const authz = await requireMeetingAgendaEditor({
			meetingId: data.meetingId,
			selfMemberId: data.selfMemberId ?? null,
		});
		return applyAddSpeakerSlot({
			meetingId: data.meetingId,
			actorMemberId: authz.actorMemberId,
		});
	});

/** Admin/VPE OR the meeting's self-asserted TMOD: remove an unclaimed speaker
 *  slot (+ unclaimed evaluator). AUTHED or self-assert (ADR-0010). */
export const removeSpeakerSlot = createServerFn({ method: "POST" })
	.validator((input: unknown) => speakerSlotSchema.parse(input))
	.handler(async ({ data }) => {
		const authz = await requireMeetingAgendaEditor({
			meetingId: data.meetingId,
			selfMemberId: data.selfMemberId ?? null,
		});
		return applyRemoveSpeakerSlot({
			meetingId: data.meetingId,
			actorMemberId: authz.actorMemberId,
		});
	});

const moveSpeakerSchema = z.object({
	slotId: z.string().uuid(),
	direction: z.enum(["up", "down"]),
	/** Self-asserted TMOD member id (public page). Null for authed admin. */
	selfMemberId: z.string().uuid().nullable().optional(),
});

/** Admin/VPE OR the meeting's self-asserted TMOD: reorder a speaker slot up/down
 *  (swaps slotIndex, then re-points evaluator links positionally). AUTHED or
 *  self-assert (ADR-0010). */
export const moveSpeakerSlot = createServerFn({ method: "POST" })
	.validator((input: unknown) => moveSpeakerSchema.parse(input))
	.handler(async ({ data }) => {
		const [row] = await db
			.select({ meetingId: roleSlots.meetingId })
			.from(roleSlots)
			.where(eq(roleSlots.id, data.slotId))
			.limit(1);
		if (!row) throw new Error("Speaker slot not found.");
		const authz = await requireMeetingAgendaEditor({
			meetingId: row.meetingId,
			selfMemberId: data.selfMemberId ?? null,
		});
		return applyMoveSpeakerSlot({
			slotId: data.slotId,
			direction: data.direction,
			actorMemberId: authz.actorMemberId,
		});
	});

/** Admin/VPE OR the meeting's self-asserted TMOD: reorder a paired-evaluator
 *  slot up/down (swaps slotIndex, then re-points the links so Evaluator N
 *  evaluates Speaker N). AUTHED or self-assert (ADR-0010). */
export const moveEvaluatorSlot = createServerFn({ method: "POST" })
	.validator((input: unknown) => moveSpeakerSchema.parse(input))
	.handler(async ({ data }) => {
		const [row] = await db
			.select({ meetingId: roleSlots.meetingId })
			.from(roleSlots)
			.where(eq(roleSlots.id, data.slotId))
			.limit(1);
		if (!row) throw new Error("Evaluator slot not found.");
		const authz = await requireMeetingAgendaEditor({
			meetingId: row.meetingId,
			selfMemberId: data.selfMemberId ?? null,
		});
		return applyMoveEvaluatorSlot({
			slotId: data.slotId,
			direction: data.direction,
			actorMemberId: authz.actorMemberId,
		});
	});

const addRoleSlotSchema = z.object({
	meetingId: z.string().uuid(),
	roleDefinitionId: z.string().uuid(),
});

/** Admin/VPE: add one arbitrary non-paired role slot to a meeting. AUTHED. */
export const addRoleSlot = createServerFn({ method: "POST" })
	.validator((input: unknown) => addRoleSlotSchema.parse(input))
	.handler(async ({ data }) => {
		const currentUser = await requireUser();
		const [row] = await db
			.select({ clubId: meetings.clubId })
			.from(meetings)
			.where(eq(meetings.id, data.meetingId))
			.limit(1);
		if (!row) throw new Error("Meeting not found.");
		const membership = await requireClubRole(currentUser.id, row.clubId, [
			"admin",
		]);
		return applyAddRoleSlot({
			meetingId: data.meetingId,
			roleDefinitionId: data.roleDefinitionId,
			actorMemberId: membership.id,
		});
	});

const removeRoleSlotSchema = z.object({
	slotId: z.string().uuid(),
});

/** Admin/VPE: remove one unclaimed non-paired role slot. AUTHED. */
export const removeRoleSlot = createServerFn({ method: "POST" })
	.validator((input: unknown) => removeRoleSlotSchema.parse(input))
	.handler(async ({ data }) => {
		const currentUser = await requireUser();
		const [row] = await db
			.select({ clubId: meetings.clubId })
			.from(roleSlots)
			.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
			.where(eq(roleSlots.id, data.slotId))
			.limit(1);
		if (!row) throw new Error("Role not found.");
		const membership = await requireClubRole(currentUser.id, row.clubId, [
			"admin",
		]);
		return applyRemoveRoleSlot({
			slotId: data.slotId,
			actorMemberId: membership.id,
		});
	});
