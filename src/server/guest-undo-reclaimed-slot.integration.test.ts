/**
 * Undo of a guest conversion gives back only the recorded slots that stayed
 * with the membership, as convert left them (#1754). A slot the member released
 * and claimed again, one an admin reassigned away and back, and one the member
 * attached a speech to since all stay with the member, and the result names
 * them. A record written before the snapshot existed behaves as it always did.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	guests,
	members,
	people,
	roleSlots,
	speeches,
} from "#/db/schema";
import { UNDO_MEMBER_HAS_HISTORY_MESSAGE } from "#/lib/guest-convert";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { applyConvertGuestToMember, applyUndoGuestConversion } = await import(
	"#/server/guest-pipeline-logic"
);
const { claimSlotCore, confirmSlotCore, reassignSlotCore, releaseSlotCore } =
	await import("#/server/slots-logic");

type Ctx = {
	seed: SeededClub;
	personId: string | null;
	membershipId: string;
	guestId: string;
	/** A second slot the guest held, when `setup` was asked for one. */
	otherSlotId: string | null;
	/** The guest's speech, linked to the seeded slot before convert, when asked. */
	speechId: string | null;
};

/**
 * A guest holding the seeded slot, converted. `existingMember` true: an active
 * member with the guest's email exists, so convert REUSES it; false: convert
 * creates the membership.
 */
async function setup(
	existingMember: boolean,
	withSecondSlot = false,
	opts: { status?: "active" | "inactive"; withSpeech?: boolean } = {},
): Promise<Ctx> {
	const seed = await seedClub();
	const email = `reclaim-${randomUUID()}@test.example`;
	let personId: string | null = null;
	let existingId: string | null = null;
	if (existingMember) {
		const [p] = await testDb
			.insert(people)
			.values({ name: "Reclaim Member", email })
			.returning({ id: people.id });
		if (!p) throw new Error("person");
		personId = p.id;
		const [m] = await testDb
			.insert(members)
			.values({
				clubId: seed.clubId,
				personId: p.id,
				name: "Reclaim Member",
				status: opts.status ?? "active",
			})
			.returning({ id: members.id });
		if (!m) throw new Error("member");
		existingId = m.id;
	}
	const [g] = await testDb
		.insert(guests)
		.values(
			await withGuestPerson(
				{
					clubId: seed.clubId,
					name: "Reclaim Member",
					email,
					stage: "prospect",
				},
				testDb,
			),
		)
		.returning({ id: guests.id });
	if (!g) throw new Error("guest");
	await testDb
		.update(roleSlots)
		.set({ assignedGuestId: g.id, assignedMemberId: null, status: "claimed" })
		.where(eq(roleSlots.id, seed.slotId));
	let speechId: string | null = null;
	if (opts.withSpeech) {
		const [sp] = await testDb
			.insert(speeches)
			.values({ guestId: g.id, title: "Guest speech" })
			.returning({ id: speeches.id });
		if (!sp) throw new Error("speech");
		speechId = sp.id;
		await testDb
			.update(roleSlots)
			.set({ speechId })
			.where(eq(roleSlots.id, seed.slotId));
	}
	let otherSlotId: string | null = null;
	if (withSecondSlot) {
		const [extra] = await testDb
			.insert(roleSlots)
			.values({
				meetingId: seed.meetingId,
				roleDefinitionId: seed.roleDefinitionId,
				slotIndex: 7,
				assignedGuestId: g.id,
				status: "claimed",
			})
			.returning({ id: roleSlots.id });
		if (!extra) throw new Error("second slot");
		otherSlotId = extra.id;
	}
	const res = await applyConvertGuestToMember({
		clubId: seed.clubId,
		guestId: g.id,
		actorMemberId: seed.adminMemberId,
	});
	if (existingId) expect(res.membershipId).toBe(existingId);
	return {
		seed,
		personId,
		membershipId: res.membershipId,
		guestId: g.id,
		otherSlotId,
		speechId,
	};
}

async function teardown(c: Ctx) {
	await cleanup(c.seed.clubId, [c.seed.adminUserId, c.seed.memberUserId]);
	if (c.personId) await testDb.delete(people).where(eq(people.id, c.personId));
}

function runUndo(c: Ctx) {
	return applyUndoGuestConversion({
		clubId: c.seed.clubId,
		guestId: c.guestId,
		actorMemberId: c.seed.adminMemberId,
	});
}

async function slotRow(c: Ctx) {
	const [row] = await testDb
		.select()
		.from(roleSlots)
		.where(eq(roleSlots.id, c.seed.slotId));
	if (!row) throw new Error("slot");
	return row;
}

/** Rewrite the conversion record's `slotStates` (what a hand-edited or damaged record holds). */
async function setSlotStates(c: Ctx, slotStates: unknown) {
	const [row] = await testDb
		.select({ id: activityLog.id, detail: activityLog.detail })
		.from(activityLog)
		.where(
			and(
				eq(activityLog.clubId, c.seed.clubId),
				eq(activityLog.action, "member_add"),
			),
		);
	if (!row) throw new Error("conversion record");
	await testDb
		.update(activityLog)
		.set({ detail: { ...(row.detail as object), slotStates } })
		.where(eq(activityLog.id, row.id));
}

async function memberRemoveDetail(c: Ctx) {
	const [log] = await testDb
		.select({ detail: activityLog.detail })
		.from(activityLog)
		.where(
			and(
				eq(activityLog.clubId, c.seed.clubId),
				eq(activityLog.action, "member_remove"),
			),
		);
	return (log?.detail ?? {}) as {
		leftWithMemberSlotIds?: string[];
	};
}

/** The member releases the recorded slot, then claims it again. */
async function releaseAndReclaim(c: Ctx) {
	await releaseSlotCore(testDb, {
		slotId: c.seed.slotId,
		actorMemberId: c.seed.adminMemberId,
	});
	await testDb.transaction((tx) =>
		claimSlotCore(tx, {
			slotId: c.seed.slotId,
			memberId: c.membershipId,
			actorMemberId: c.seed.adminMemberId,
		}),
	);
}

describe.skipIf(!hasTestDb)(
	"undo gives back only unchanged slots (#1754)",
	() => {
		let c: Ctx;
		beforeEach(async () => {
			c = await setup(true);
		});
		afterEach(async () => {
			await teardown(c);
		});

		it("leaves a slot the member released and claimed again, and names it", async () => {
			await releaseAndReclaim(c);
			expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);

			const res = await runUndo(c);

			const slot = await slotRow(c);
			expect(slot.assignedMemberId).toBe(c.membershipId);
			expect(slot.assignedGuestId).toBeNull();
			expect(res.slotIds).toEqual([]);
			expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([c.seed.slotId]);
			expect(res.leftWithMember?.[0]?.meetingId).toBe(c.seed.meetingId);
			const [log] = await testDb
				.select({ detail: activityLog.detail })
				.from(activityLog)
				.where(
					and(
						eq(activityLog.clubId, c.seed.clubId),
						eq(activityLog.action, "member_remove"),
					),
				);
			expect(
				(log?.detail as { leftWithMemberSlotIds?: string[] })
					.leftWithMemberSlotIds,
			).toEqual([c.seed.slotId]);
		});

		it("leaves a slot an admin reassigned away and back", async () => {
			const before = await slotRow(c);
			await testDb.transaction((tx) =>
				reassignSlotCore(tx, {
					slotId: c.seed.slotId,
					memberId: c.seed.memberId,
					actorMemberId: c.seed.adminMemberId,
				}),
			);
			await testDb.transaction((tx) =>
				reassignSlotCore(tx, {
					slotId: c.seed.slotId,
					memberId: c.membershipId,
					actorMemberId: c.seed.adminMemberId,
				}),
			);
			// The premise: reassign keeps `claimed_at`, so the snapshot alone is blind.
			const after = await slotRow(c);
			expect(after.assignedMemberId).toBe(c.membershipId);
			expect(after.claimedAt?.getTime() ?? null).toBe(
				before.claimedAt?.getTime() ?? null,
			);

			const res = await runUndo(c);

			expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);
			expect(res.slotIds).toEqual([]);
			expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([c.seed.slotId]);
		});

		it("leaves a slot, and the speech on it, when the member attached one since", async () => {
			const [speech] = await testDb
				.insert(speeches)
				.values({ personId: c.personId, title: "Added after convert" })
				.returning({ id: speeches.id });
			if (!speech) throw new Error("speech");
			await testDb
				.update(roleSlots)
				.set({ speechId: speech.id })
				.where(eq(roleSlots.id, c.seed.slotId));

			const res = await runUndo(c);

			const slot = await slotRow(c);
			expect(slot.assignedMemberId).toBe(c.membershipId);
			expect(slot.speechId).toBe(speech.id);
			expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([c.seed.slotId]);
			const [after] = await testDb
				.select({ personId: speeches.personId, guestId: speeches.guestId })
				.from(speeches)
				.where(eq(speeches.id, speech.id));
			expect(after).toEqual({ personId: c.personId, guestId: null });
		});

		it("leaves a slot whose claimed_at moved without a log row", async () => {
			await testDb
				.update(roleSlots)
				.set({ claimedAt: new Date(Date.now() + 60_000) })
				.where(eq(roleSlots.id, c.seed.slotId));

			const res = await runUndo(c);

			expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);
			expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([c.seed.slotId]);
		});

		it("returns the untouched slot and leaves the re-claimed one", async () => {
			const other = await setup(true, true);
			try {
				await releaseAndReclaim(other);
				const res = await runUndo(other);
				expect(res.slotIds).toEqual([other.otherSlotId]);
				expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([
					other.seed.slotId,
				]);
				const [back] = await testDb
					.select({ g: roleSlots.assignedGuestId })
					.from(roleSlots)
					.where(eq(roleSlots.id, other.otherSlotId ?? ""));
				expect(back?.g).toBe(other.guestId);
				expect((await slotRow(other)).assignedMemberId).toBe(
					other.membershipId,
				);
			} finally {
				await teardown(other);
			}
		});

		it("returns every slot and recorded speech to the guest when nothing was touched", async () => {
			const withSpeech = await setup(true, false, { withSpeech: true });
			try {
				const res = await runUndo(withSpeech);

				const slot = await slotRow(withSpeech);
				expect(slot.assignedGuestId).toBe(withSpeech.guestId);
				expect(slot.assignedMemberId).toBeNull();
				expect(slot.speechId).toBe(withSpeech.speechId);
				expect(res.slotIds).toEqual([withSpeech.seed.slotId]);
				expect(res.leftWithMember).toEqual([]);
				const [sp] = await testDb
					.select({ personId: speeches.personId, guestId: speeches.guestId })
					.from(speeches)
					.where(eq(speeches.id, withSpeech.speechId ?? ""));
				expect(sp).toEqual({ personId: null, guestId: withSpeech.guestId });
			} finally {
				await teardown(withSpeech);
			}
		});

		it("hands the slot back when its speech link was only cleared since convert", async () => {
			const withSpeech = await setup(true, false, { withSpeech: true });
			try {
				await testDb
					.update(roleSlots)
					.set({ speechId: null })
					.where(eq(roleSlots.id, withSpeech.seed.slotId));

				const res = await runUndo(withSpeech);

				expect((await slotRow(withSpeech)).assignedGuestId).toBe(
					withSpeech.guestId,
				);
				expect(res.slotIds).toEqual([withSpeech.seed.slotId]);
				expect(res.leftWithMember).toEqual([]);
			} finally {
				await teardown(withSpeech);
			}
		});

		it("does not list a recorded slot that someone else holds now", async () => {
			await testDb.transaction((tx) =>
				reassignSlotCore(tx, {
					slotId: c.seed.slotId,
					memberId: c.seed.memberId,
					actorMemberId: c.seed.adminMemberId,
				}),
			);

			const res = await runUndo(c);

			expect((await slotRow(c)).assignedMemberId).toBe(c.seed.memberId);
			expect(res.leftWithMember).toEqual([]);
			expect(
				(await memberRemoveDetail(c)).leftWithMemberSlotIds,
			).toBeUndefined();
		});

		it("leaves a recorded slot that has no row in the snapshot", async () => {
			await setSlotStates(c, []);

			const res = await runUndo(c);

			expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);
			expect(res.slotIds).toEqual([]);
			expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([c.seed.slotId]);
		});

		it("drops malformed snapshot entries, so the slot they cannot vouch for stays", async () => {
			await setSlotStates(c, [
				null,
				"x",
				7,
				{ id: 5 },
				{ claimedAt: "2020-01-01" },
			]);

			const res = await runUndo(c);

			expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);
			expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([c.seed.slotId]);
		});

		it("reads a non-string claimedAt and speechId as null, which no longer matches", async () => {
			const withSpeech = await setup(true, false, { withSpeech: true });
			try {
				await setSlotStates(withSpeech, [
					{ id: withSpeech.seed.slotId, claimedAt: 12, speechId: 3 },
				]);

				const res = await runUndo(withSpeech);

				expect((await slotRow(withSpeech)).assignedMemberId).toBe(
					withSpeech.membershipId,
				);
				expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([
					withSpeech.seed.slotId,
				]);
			} finally {
				await teardown(withSpeech);
			}
		});

		it("waits for a slot write in flight, then sees it (the recorded slots are locked)", async () => {
			let wrote: () => void = () => {};
			const written = new Promise<void>((r) => {
				wrote = r;
			});
			let commit: () => void = () => {};
			const gate = new Promise<void>((r) => {
				commit = r;
			});
			// The member attaches a speech to the slot, uncommitted until the gate
			// opens. A bare UPDATE, as `saveSpeakerDetailsCore` writes it: no club
			// or membership lock, only the slot's own row lock.
			const [speech] = await testDb
				.insert(speeches)
				.values({ personId: c.personId, title: "In flight" })
				.returning({ id: speeches.id });
			if (!speech) throw new Error("speech");
			const writer = testDb.transaction(async (tx) => {
				await tx
					.update(roleSlots)
					.set({ speechId: speech.id })
					.where(eq(roleSlots.id, c.seed.slotId));
				wrote();
				await gate;
			});
			await written;
			const undo = runUndo(c);
			// Long enough for the undo to reach its slot read; it must be waiting.
			await new Promise((r) => setTimeout(r, 400));
			commit();
			await writer;
			const res = await undo;

			expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);
			expect(res.slotIds).toEqual([]);
			expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([c.seed.slotId]);
		});

		it("treats a record without the snapshot as before: the slot goes back", async () => {
			const [row] = await testDb
				.select({ id: activityLog.id, detail: activityLog.detail })
				.from(activityLog)
				.where(
					and(
						eq(activityLog.clubId, c.seed.clubId),
						eq(activityLog.action, "member_add"),
					),
				);
			if (!row) throw new Error("conversion record");
			const { slotStates, ...legacy } = row.detail as Record<string, unknown>;
			expect(Array.isArray(slotStates)).toBe(true);
			await testDb
				.update(activityLog)
				.set({ detail: legacy })
				.where(eq(activityLog.id, row.id));
			await releaseAndReclaim(c);

			const res = await runUndo(c);

			expect((await slotRow(c)).assignedGuestId).toBe(c.guestId);
			expect(res.slotIds).toEqual([c.seed.slotId]);
			expect(res.leftWithMember).toEqual([]);
		});
	},
);

describe.skipIf(!hasTestDb)(
	"undo that restores a woken member's lapsed status (#1754)",
	() => {
		it("refuses, writing nothing, when a recorded slot changed since the convert", async () => {
			const c = await setup(true, false, { status: "inactive" });
			try {
				await releaseAndReclaim(c);
				const [before] = await testDb
					.select({ status: members.status })
					.from(members)
					.where(eq(members.id, c.membershipId));
				expect(before?.status).toBe("active");

				await expect(runUndo(c)).rejects.toThrow(
					UNDO_MEMBER_HAS_HISTORY_MESSAGE("roles"),
				);

				const slot = await slotRow(c);
				expect(slot.assignedMemberId).toBe(c.membershipId);
				const [after] = await testDb
					.select({ status: members.status })
					.from(members)
					.where(eq(members.id, c.membershipId));
				expect(after?.status).toBe("active");
				const [guest] = await testDb
					.select({ stage: guests.stage })
					.from(guests)
					.where(eq(guests.id, c.guestId));
				expect(guest?.stage).toBe("joined");
				expect(await memberRemoveDetail(c)).toEqual({});
			} finally {
				await teardown(c);
			}
		});

		it("undoes normally when the woken member's recorded slots are untouched", async () => {
			const c = await setup(true, false, { status: "inactive" });
			try {
				const res = await runUndo(c);

				const slot = await slotRow(c);
				expect(slot.assignedGuestId).toBe(c.guestId);
				expect(res.slotIds).toEqual([c.seed.slotId]);
				expect(res.leftWithMember).toEqual([]);
				const [after] = await testDb
					.select({ status: members.status })
					.from(members)
					.where(eq(members.id, c.membershipId));
				expect(after?.status).toBe("inactive");
			} finally {
				await teardown(c);
			}
		});
	},
);

describe.skipIf(!hasTestDb)(
	"undo that would delete the membership (#1754)",
	() => {
		let c: Ctx;
		beforeEach(async () => {
			c = await setup(false);
		});
		afterEach(async () => {
			await teardown(c);
		});

		it("refuses rather than blank a re-claimed slot to open", async () => {
			await releaseAndReclaim(c);

			await expect(runUndo(c)).rejects.toThrow(
				UNDO_MEMBER_HAS_HISTORY_MESSAGE("roles"),
			);

			expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);
		});
	},
);

/** An officer confirms the recorded slot (logged as a `claim` with `confirmed: true`). */
async function officerConfirms(c: Ctx) {
	await confirmSlotCore({
		slotId: c.seed.slotId,
		sessionUserId: c.seed.adminUserId,
		selfMemberId: null,
	});
	expect((await slotRow(c)).status).toBe("confirmed");
}

/** The member confirms their own role (also writes the member's `coming` RSVP). */
async function memberConfirms(c: Ctx) {
	await confirmSlotCore({
		slotId: c.seed.slotId,
		sessionUserId: null,
		selfMemberId: c.membershipId,
	});
	expect((await slotRow(c)).status).toBe("confirmed");
}

describe.skipIf(!hasTestDb)(
	"undo ignores a role confirmation after the convert (#1858)",
	() => {
		const cases = [
			{ name: "a reused active member", existing: true, opts: {} },
			{ name: "a created member", existing: false, opts: {} },
			{
				name: "a reactivated lapsed member",
				existing: true,
				opts: { status: "inactive" as const },
			},
		];
		for (const k of cases) {
			it(`returns the slot to the guest when an officer confirmed it: ${k.name}`, async () => {
				// protects=a confirm-roles pass after convert does not read as the member making the slot their own
				// fails_when=recordedSlotsChangedSince counts a claim row with confirmed: true
				const c = await setup(k.existing, false, k.opts);
				try {
					await officerConfirms(c);

					const res = await runUndo(c);

					const slot = await slotRow(c);
					expect(slot.assignedGuestId).toBe(c.guestId);
					expect(slot.assignedMemberId).toBeNull();
					expect(res.slotIds).toEqual([c.seed.slotId]);
					expect(res.leftWithMember).toEqual([]);
				} finally {
					await teardown(c);
				}
			});
		}

		it("returns the slot to the guest when a reused member confirmed their own role", async () => {
			// protects=who confirmed does not matter, as for the unlink
			// fails_when=recordedSlotsChangedSince counts a claim row with confirmed: true
			const c = await setup(true);
			try {
				await memberConfirms(c);

				const res = await runUndo(c);

				expect((await slotRow(c)).assignedGuestId).toBe(c.guestId);
				expect(res.slotIds).toEqual([c.seed.slotId]);
				expect(res.leftWithMember).toEqual([]);
			} finally {
				await teardown(c);
			}
		});

		it("still refuses a created member who confirmed their own role: the RSVP it wrote would be destroyed", async () => {
			// protects=the delete guard on the RSVP the self-confirm wrote stays
			// fails_when=the undo deletes a membership that holds a plan row
			const c = await setup(false);
			try {
				await memberConfirms(c);

				await expect(runUndo(c)).rejects.toThrow(
					UNDO_MEMBER_HAS_HISTORY_MESSAGE("RSVPs or outreach"),
				);

				expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);
			} finally {
				await teardown(c);
			}
		});

		it("a claim row with no confirmed key still keeps the slot with the member", async () => {
			// protects=the confirmation exclusion does not swallow a real claim (null or foreign detail)
			// fails_when=a missing confirmed key is treated as a confirmation
			for (const detail of [null, { memberId: "x" }]) {
				const c = await setup(true);
				try {
					await testDb.insert(activityLog).values({
						clubId: c.seed.clubId,
						actorMemberId: c.seed.adminMemberId,
						action: "claim",
						targetType: "slot",
						targetId: c.seed.slotId,
						detail,
						createdAt: new Date(Date.now() + 5000),
					});

					const res = await runUndo(c);

					expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);
					expect(res.slotIds).toEqual([]);
					expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([
						c.seed.slotId,
					]);
				} finally {
					await teardown(c);
				}
			}
		});

		it("a slot confirmed and then reassigned away and back stays with the member", async () => {
			// protects=a confirmation does not mask a later holder change
			// fails_when=the activity witness drops reassign rows
			const c = await setup(true);
			try {
				await officerConfirms(c);
				for (const memberId of [c.seed.memberId, c.membershipId]) {
					await testDb.transaction((tx) =>
						reassignSlotCore(tx, {
							slotId: c.seed.slotId,
							memberId,
							actorMemberId: c.seed.adminMemberId,
						}),
					);
				}

				const res = await runUndo(c);

				expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);
				expect(res.slotIds).toEqual([]);
				expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([
					c.seed.slotId,
				]);
			} finally {
				await teardown(c);
			}
		});
	},
);
