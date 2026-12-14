/**
 * Undo of a conversion that woke or demoted an existing SIGNED-IN member (#1752).
 *
 * The account refusal applies only where the undo would write to the
 * membership. Where it leaves the membership alone (`not_active`,
 * `changed_since`) nothing is written, so the guest card must be able to come
 * back from Joined. Where the restore would run, a signed-in member is still
 * refused whole (the privilege suite pins that for the demoted admin; the
 * control below pins it for a plain wake-up).
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, guests, members, people, user } from "#/db/schema";
import { UNDO_MEMBER_HAS_ACCOUNT_MESSAGE } from "#/lib/guest-convert";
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
const { applySetMemberStatus } = await import("#/server/members-logic");

describe.skipIf(!hasTestDb)("undo of a woken signed-in member (#1752)", () => {
	let seed: SeededClub;
	let userId: string;
	let personId: string;
	let email: string;

	beforeEach(async () => {
		seed = await seedClub();
		userId = randomUUID();
		email = `noop-${userId}@test.example`;
		await testDb.insert(user).values({
			id: userId,
			name: "Woken Member",
			email,
			emailVerified: true,
		});
		const [p] = await testDb
			.insert(people)
			.values({ name: "Woken Member", email, userId })
			.returning({ id: people.id });
		if (!p) throw new Error("person");
		personId = p.id;
	});

	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId, userId]);
		await testDb.delete(people).where(eq(people.id, personId));
	});

	/** A lapsed membership for the signed-in person, woken by a convert. */
	async function woken(clubRole: "admin" | "member" = "member") {
		const [m] = await testDb
			.insert(members)
			.values({
				clubId: seed.clubId,
				personId,
				name: "Woken Member",
				status: "inactive",
				clubRole,
			})
			.returning({ id: members.id });
		if (!m) throw new Error("member");
		const [g] = await testDb
			.insert(guests)
			.values(
				await withGuestPerson(
					{
						clubId: seed.clubId,
						name: "Woken Member",
						email,
						stage: "prospect",
					},
					testDb,
				),
			)
			.returning({ id: guests.id });
		if (!g) throw new Error("guest");
		await applyConvertGuestToMember({
			clubId: seed.clubId,
			guestId: g.id,
			actorMemberId: seed.adminMemberId,
		});
		return { membershipId: m.id, guestId: g.id };
	}

	function setStatus(
		membershipId: string,
		status: "active" | "inactive" | "former",
	) {
		return applySetMemberStatus({
			clubId: seed.clubId,
			memberId: membershipId,
			status,
			actorMemberId: seed.adminMemberId,
		});
	}

	function undo(guestId: string) {
		return applyUndoGuestConversion({
			clubId: seed.clubId,
			guestId,
			actorMemberId: seed.adminMemberId,
		});
	}

	async function memberRow(membershipId: string) {
		const [m] = await testDb
			.select({
				status: members.status,
				clubRole: members.clubRole,
				personId: members.personId,
			})
			.from(members)
			.where(eq(members.id, membershipId));
		return m;
	}

	async function guestRow(guestId: string) {
		const [g] = await testDb
			.select({
				stage: guests.stage,
				convertedMembershipId: guests.convertedMembershipId,
			})
			.from(guests)
			.where(eq(guests.id, guestId));
		return g;
	}

	async function leftBecause(membershipId: string) {
		const rows = await testDb
			.select({ detail: activityLog.detail })
			.from(activityLog)
			.where(eq(activityLog.targetId, membershipId));
		return rows
			.map((r) => (r.detail as Record<string, unknown> | null)?.leftBecause)
			.find((v) => v !== undefined);
	}

	it("detaches the guest when an admin ended the woken membership (not_active)", async () => {
		const { membershipId, guestId } = await woken();
		expect((await memberRow(membershipId))?.status).toBe("active");
		await setStatus(membershipId, "former");

		// Awaited bare: a regression throws the refusal message into the report.
		const res = await undo(guestId);

		expect(res.membershipDeleted).toBe(false);
		expect((await memberRow(membershipId))?.status).toBe("former");
		const g = await guestRow(guestId);
		expect(g?.stage).toBe("following_up");
		expect(g?.convertedMembershipId).toBeNull();
		expect(await leftBecause(membershipId)).toBe("not_active");
		// The account is untouched.
		const [acct] = await testDb
			.select({ userId: people.userId })
			.from(people)
			.where(eq(people.id, personId));
		expect(acct?.userId).toBe(userId);
	});

	it("detaches the guest when an admin ended then re-activated the member (changed_since)", async () => {
		const { membershipId, guestId } = await woken("admin");
		await setStatus(membershipId, "former");
		await setStatus(membershipId, "active");
		const before = await memberRow(membershipId);
		expect(before?.status).toBe("active");

		const res = await undo(guestId);

		expect(res.membershipDeleted).toBe(false);
		// Written nothing: status and the role convert wrote down both stand.
		expect(await memberRow(membershipId)).toEqual(before);
		const g = await guestRow(guestId);
		expect(g?.stage).toBe("following_up");
		expect(g?.convertedMembershipId).toBeNull();
		expect(await leftBecause(membershipId)).toBe("changed_since");
	});

	it("still refuses a signed-in member whose wake-up the undo would restore", async () => {
		const { membershipId, guestId } = await woken();
		expect((await memberRow(membershipId))?.status).toBe("active");

		await expect(undo(guestId)).rejects.toThrow(
			UNDO_MEMBER_HAS_ACCOUNT_MESSAGE,
		);

		// Refused whole: still active, still linked, still Joined.
		expect((await memberRow(membershipId))?.status).toBe("active");
		const g = await guestRow(guestId);
		expect(g?.stage).toBe("joined");
		expect(g?.convertedMembershipId).toBe(membershipId);
	});

	it("still refuses a signed-in demoted admin whose role the undo would restore", async () => {
		const { membershipId, guestId } = await woken("admin");
		expect((await memberRow(membershipId))?.clubRole).toBe("member");

		await expect(undo(guestId)).rejects.toThrow(
			UNDO_MEMBER_HAS_ACCOUNT_MESSAGE,
		);

		expect((await memberRow(membershipId))?.clubRole).toBe("member");
		expect((await guestRow(guestId))?.convertedMembershipId).toBe(membershipId);
	});
});
