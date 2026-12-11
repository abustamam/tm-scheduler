/**
 * DB-backed tests for the first-time Toastmaster note (#1481): the detection
 * query and the officer-only payload field.
 *
 *   bunx vitest run src/server/first-time-toastmaster-logic.integration.test.ts
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { user } from "#/db/auth-schema";
import {
	clubs,
	guests,
	meetings,
	members,
	people,
	roleDefinitions,
	roleSlots,
} from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	setMemberPhone,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

vi.mock("@tanstack/react-start", () => ({
	createServerFn: () => ({
		validator: (parse: (input: unknown) => unknown) => ({
			handler:
				(handle: (input: { data: unknown }) => unknown) =>
				({ data }: { data: unknown }) =>
					handle({ data: parse(data) }),
		}),
		handler:
			(handle: (input: { data: unknown }) => unknown) =>
			({ data }: { data: unknown }) =>
				handle({ data }),
	}),
}));

let sessionUserId: string | null = null;
const request = { headers: new Headers() };
vi.mock("@tanstack/react-start/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-start/server")>()),
	getRequest: () => request,
}));
vi.mock("#/lib/auth", () => ({
	auth: {
		api: {
			getSession: async () =>
				sessionUserId ? { user: { id: sessionUserId } } : null,
		},
	},
}));

const { firstTimeRoleHolders } = await import("./first-time-toastmaster-logic");
const { getMeeting, getPublicMeetingByKey } = await import("#/server/meetings");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

/** The Toastmaster's entry, or null: the #1481 assertions below read this. */
async function firstTimeToastmaster(meetingId: string) {
	return (
		(await firstTimeRoleHolders(meetingId)).find((h) => h.isToastmaster) ?? null
	);
}

describe.skipIf(!hasTestDb)("first-time role holders (#1481, #1679)", () => {
	let seeded: SeededClub;
	let otherClubId: string | null = null;
	/** The Toastmaster role at the seeded club, and at the other club. */
	let tmDef: string;

	async function addDef(clubId: string): Promise<string> {
		const [d] = await testDb
			.insert(roleDefinitions)
			.values({
				clubId,
				name: "Toastmaster of the Day",
				key: "toastmaster_of_the_day",
				category: "leadership",
				sortOrder: -10,
			})
			.returning({ id: roleDefinitions.id });
		return d.id;
	}

	async function addMeeting(
		offsetDays: number,
		over: Partial<typeof meetings.$inferInsert> = {},
	): Promise<string> {
		const [m] = await testDb
			.insert(meetings)
			.values({
				clubId: seeded.clubId,
				scheduledAt: new Date(NOW + offsetDays * DAY),
				status: "scheduled",
				...over,
			})
			.returning({ id: meetings.id });
		return m.id;
	}

	async function holdTm(
		meetingId: string,
		holder: { memberId?: string; guestId?: string },
		def = tmDef,
		status: "claimed" | "confirmed" = "claimed",
		slotIndex = 0,
	) {
		await testDb.insert(roleSlots).values({
			meetingId,
			roleDefinitionId: def,
			slotIndex,
			status,
			assignedMemberId: holder.memberId ?? null,
			assignedGuestId: holder.guestId ?? null,
		});
	}

	beforeEach(async () => {
		seeded = await seedClub();
		tmDef = await addDef(seeded.clubId);
		// The club's history: 4 earlier meetings with no slots, so the threshold
		// is met and the tests below see the predicates, not the cold start.
		for (const d of [-100, -101, -102, -103]) await addMeeting(d);
	});

	afterEach(async () => {
		sessionUserId = null;
		await cleanup(seeded.clubId, [seeded.adminUserId, seeded.memberUserId]);
		if (otherClubId)
			await testDb.delete(clubs).where(eq(clubs.id, otherClubId));
		otherClubId = null;
	});

	describe("firstTimeToastmaster", () => {
		// protects=a member with no earlier Toastmaster slot is reported, with their name; fails_when=the query reports nobody, or a different member; no_claim=who may see it (the payload tests)
		it("reports a member with no earlier Toastmaster slot at this club", async () => {
			await holdTm(seeded.meetingId, { memberId: seeded.memberId });
			const got = await firstTimeToastmaster(seeded.meetingId);
			expect(got).toMatchObject({
				memberId: seeded.memberId,
				name: "Member User",
				preferredName: "Member",
				phone: null,
			});
		});

		// protects=an earlier, non-cancelled Toastmaster slot (claimed or confirmed) makes them not a first-timer; fails_when=the `scheduled_at <` condition or the role-key condition is dropped, or the earlier slot is ignored; no_claim=cancelled meetings (next test)
		it.each([
			"claimed",
			"confirmed",
		] as const)("is null when they held it earlier (%s)", async (status) => {
			await holdTm(
				await addMeeting(-14),
				{ memberId: seeded.memberId },
				tmDef,
				status,
			);
			await holdTm(seeded.meetingId, { memberId: seeded.memberId });
			expect(await firstTimeToastmaster(seeded.meetingId)).toBeNull();
		});

		// protects=only the Toastmaster role counts as "held it before"; fails_when=the role-key condition is dropped (any earlier role disqualifies); no_claim=what that other role is
		it("still a first-timer when their earlier slot was a different role", async () => {
			const [timer] = await testDb
				.insert(roleDefinitions)
				.values({
					clubId: seeded.clubId,
					name: "Timer",
					key: "timer",
					category: "functionary",
				})
				.returning({ id: roleDefinitions.id });
			await holdTm(
				await addMeeting(-14),
				{ memberId: seeded.memberId },
				timer.id,
			);
			await holdTm(seeded.meetingId, { memberId: seeded.memberId });
			expect(await firstTimeToastmaster(seeded.meetingId)).not.toBeNull();
		});

		// protects=an earlier slot at a CANCELLED meeting does not count; fails_when=the `status <> 'cancelled'` condition is dropped; no_claim=a cancelled THIS meeting (payload tests)
		it("still a first-timer when the earlier slot is at a cancelled meeting", async () => {
			await holdTm(await addMeeting(-14, { status: "cancelled" }), {
				memberId: seeded.memberId,
			});
			await holdTm(seeded.meetingId, { memberId: seeded.memberId });
			expect(await firstTimeToastmaster(seeded.meetingId)).not.toBeNull();
		});

		// protects=history is per club; fails_when=the `meetings.club_id` condition is dropped (an earlier slot at ANOTHER club of the same person's membership disqualifies); no_claim=cross-club identity of the person
		it("still a first-timer when the earlier slot is at another club", async () => {
			otherClubId = randomUUID();
			await testDb.insert(clubs).values({
				id: otherClubId,
				name: "Other Club",
				slug: `other-${otherClubId}`,
			});
			const otherDef = await addDef(otherClubId);
			const [otherMember] = await testDb
				.insert(members)
				.values({
					clubId: otherClubId,
					personId: seeded.personId,
					name: "Member User",
					clubRole: "member",
					status: "active",
				})
				.returning({ id: members.id });
			const [theirMeeting] = await testDb
				.insert(meetings)
				.values({
					clubId: otherClubId,
					scheduledAt: new Date(NOW - 14 * DAY),
					status: "scheduled",
				})
				.returning({ id: meetings.id });
			await holdTm(theirMeeting.id, { memberId: otherMember.id }, otherDef);
			await holdTm(seeded.meetingId, { memberId: seeded.memberId });
			expect(await firstTimeToastmaster(seeded.meetingId)).not.toBeNull();
		});

		// protects=a LATER meeting's Toastmaster slot does not count; fails_when=the comparison is flipped or dropped so a future slot disqualifies; no_claim=a same-instant meeting
		it("a later meeting's Toastmaster slot does not count", async () => {
			await holdTm(await addMeeting(21), { memberId: seeded.memberId });
			await holdTm(seeded.meetingId, { memberId: seeded.memberId });
			expect(await firstTimeToastmaster(seeded.meetingId)).not.toBeNull();
		});

		// protects=a guest Toastmaster, or no one, is never reported; fails_when=a guest-held slot is treated as a member's; no_claim=a guest's own history
		it("is null for a guest Toastmaster and for no one assigned", async () => {
			const [g] = await testDb
				.insert(guests)
				.values(
					await withGuestPerson({
						clubId: seeded.clubId,
						name: "Visiting Guest",
					}),
				)
				.returning({ id: guests.id });
			const guestId = g.id;
			await holdTm(seeded.meetingId, { guestId });
			expect(await firstTimeToastmaster(seeded.meetingId)).toBeNull();

			const empty = await addMeeting(3);
			await testDb.insert(roleSlots).values({
				meetingId: empty,
				roleDefinitionId: tmDef,
				status: "open",
			});
			expect(await firstTimeToastmaster(empty)).toBeNull();
		});

		// protects=the lowest slot_index member is the one reported; fails_when=the ordering is dropped; no_claim=multi-Toastmaster meetings being common
		it("with two Toastmaster slots, reports the lowest slot_index holder", async () => {
			const [admin] = [seeded.adminMemberId];
			await holdTm(seeded.meetingId, { memberId: admin }, tmDef, "claimed", 1);
			await holdTm(
				seeded.meetingId,
				{ memberId: seeded.memberId },
				tmDef,
				"claimed",
				0,
			);
			expect((await firstTimeToastmaster(seeded.meetingId))?.memberId).toBe(
				seeded.memberId,
			);
		});

		// protects=a cancelled meeting reports nothing; fails_when=the status guard is dropped; no_claim=the earlier-meeting cancelled rule (above)
		it("is null for a cancelled meeting", async () => {
			await holdTm(seeded.meetingId, { memberId: seeded.memberId });
			await testDb
				.update(meetings)
				.set({ status: "cancelled" })
				.where(eq(meetings.id, seeded.meetingId));
			expect(await firstTimeToastmaster(seeded.meetingId)).toBeNull();
		});

		// protects=the phone comes back normalized from the person's record; fails_when=phone is dropped; no_claim=the draft (nudge.test.ts)
		it("carries the member's phone and preferred name", async () => {
			await testDb
				.update(people)
				.set({ phone: "+15555550122", preferredName: "Sammy" })
				.where(eq(people.id, seeded.personId));
			await holdTm(seeded.meetingId, { memberId: seeded.memberId });
			const got = await firstTimeToastmaster(seeded.meetingId);
			expect(got?.phone).toBe("+15555550122");
			expect(got?.preferredName).toBe("Sammy");
		});
	});

	describe("the meeting payload", () => {
		// protects=an officer's payload carries the first-timer; fails_when=the field is dropped from the payload or never gated open; no_claim=the panel
		it("an officer gets it", async () => {
			await holdTm(seeded.meetingId, { memberId: seeded.memberId });
			sessionUserId = seeded.adminUserId;
			const detail = await getMeeting({ data: seeded.meetingId });
			expect(detail.firstTimeRoleHolders?.map((h) => h.memberId)).toEqual([
				seeded.memberId,
			]);
		});

		// protects=a plain member (who holds no Toastmaster slot) and a signed-out reader get null; fails_when=the field is filled for anyone who is neither an officer nor the Toastmaster; no_claim=the Toastmaster branch (below)
		it("a plain member and a signed-out reader get null", async () => {
			// The member holds a NON-Toastmaster role; the admin is the Toastmaster.
			const timer = await testDb
				.insert(roleDefinitions)
				.values({
					clubId: seeded.clubId,
					name: "Timer",
					key: "timer",
					category: "functionary",
				})
				.returning({ id: roleDefinitions.id });
			await holdTm(
				seeded.meetingId,
				{ memberId: seeded.memberId },
				timer[0].id,
			);
			await holdTm(seeded.meetingId, { memberId: seeded.adminMemberId });
			sessionUserId = seeded.memberUserId;
			expect(
				(await getMeeting({ data: seeded.meetingId })).firstTimeRoleHolders,
			).toBeNull();
			sessionUserId = null;
			expect(
				(await getMeeting({ data: seeded.meetingId })).firstTimeRoleHolders,
			).toBeNull();
		});

		describe("this meeting's Toastmaster, not an officer (#1686)", () => {
			/** The admin holds a role (with a phone); the plain member is the Toastmaster. */
			async function seedTmodWithAFirstTimer() {
				const [spk] = await testDb
					.insert(roleDefinitions)
					.values({
						clubId: seeded.clubId,
						name: "Speaker",
						key: "speaker",
						category: "speaker",
						isSpeakerRole: true,
					})
					.returning({ id: roleDefinitions.id });
				await setMemberPhone(seeded.adminMemberId, "+15555550199");
				await holdTm(seeded.meetingId, { memberId: seeded.memberId });
				await holdTm(
					seeded.meetingId,
					{ memberId: seeded.adminMemberId },
					spk.id,
				);
			}

			// protects=a non-officer Toastmaster gets every entry except their own, with no phone anywhere in the serialized payload; fails_when=the self-filter or the phone strip is dropped, or the Toastmaster gate stays closed; no_claim=the rendering (panel test)
			it("gets every entry except their own, with no contact field", async () => {
				await seedTmodWithAFirstTimer();
				sessionUserId = seeded.memberUserId;
				const got = (await getMeeting({ data: seeded.meetingId }))
					.firstTimeRoleHolders;
				expect(got?.map((h) => h.memberId)).toEqual([seeded.adminMemberId]);
				expect(got?.every((h) => h.phone === null)).toBe(true);
				expect(JSON.stringify(got)).not.toContain("5555550199");
			});

			// protects=an officer who IS this meeting's Toastmaster gets the officer view from the server: phones kept, and the server does not drop their own entry (the client does, #1679); fails_when=the officer branch is replaced by the Toastmaster strip or the self-filter; no_claim=the client-side self-exclusion (panel test)
			it("an officer who is this meeting's Toastmaster keeps the phone", async () => {
				const [spk] = await testDb
					.insert(roleDefinitions)
					.values({
						clubId: seeded.clubId,
						name: "Speaker",
						key: "speaker",
						category: "speaker",
						isSpeakerRole: true,
					})
					.returning({ id: roleDefinitions.id });
				await setMemberPhone(seeded.memberId, "+15555550177");
				await setMemberPhone(seeded.adminMemberId, "+15555550199");
				// The signed-in officer is the Toastmaster; the member holds Speaker.
				await holdTm(seeded.meetingId, { memberId: seeded.adminMemberId });
				await holdTm(seeded.meetingId, { memberId: seeded.memberId }, spk.id);
				sessionUserId = seeded.adminUserId;
				const got = (await getMeeting({ data: seeded.meetingId }))
					.firstTimeRoleHolders;
				expect(got?.find((h) => h.memberId === seeded.memberId)?.phone).toBe(
					"+15555550177",
				);
				// Server-side the officer's own entry stays; the client drops it.
				expect(got?.map((h) => h.memberId).sort()).toEqual(
					[seeded.adminMemberId, seeded.memberId].sort(),
				);
			});

			// protects=a signed-in user with no membership in the club (a guest) gets null even though a first-timer exists; fails_when=the gate opens for a non-member; no_claim=signed-out readers (above)
			it("a signed-in non-member gets null", async () => {
				await seedTmodWithAFirstTimer();
				const strangerId = randomUUID();
				await testDb.insert(user).values({
					id: strangerId,
					name: "Stranger",
					email: `stranger-${strangerId}@example.test`,
					emailVerified: true,
				});
				try {
					sessionUserId = strangerId;
					expect(
						(await getMeeting({ data: seeded.meetingId })).firstTimeRoleHolders,
					).toBeNull();
				} finally {
					sessionUserId = null;
					await testDb.delete(user).where(eq(user.id, strangerId));
				}
			});

			// protects=a member who held the Toastmaster slot at an EARLIER meeting, not this one, gets null; fails_when=the gate reads any Toastmaster slot instead of this meeting's; no_claim=nothing else
			it("a Toastmaster of an earlier meeting only gets null", async () => {
				await seedTmodWithAFirstTimer();
				// Swap: this meeting's Toastmaster is the admin; the member held it before.
				await testDb
					.update(roleSlots)
					.set({ assignedMemberId: seeded.adminMemberId })
					.where(eq(roleSlots.meetingId, seeded.meetingId));
				const earlier = await addMeeting(-1);
				await holdTm(earlier, { memberId: seeded.memberId });
				sessionUserId = seeded.memberUserId;
				expect(
					(await getMeeting({ data: seeded.meetingId })).firstTimeRoleHolders,
				).toBeNull();
			});
		});

		// protects=the public loader (print, present and public reads call loadMeetingDetail(id, null)) carries no first-time data even for an eligible club, signed in as an officer or not; fails_when=the query runs for non-managers or the field is filled on the public path; no_claim=the officer path (above)
		it("the public loader carries no first-time data", async () => {
			await holdTm(seeded.meetingId, { memberId: seeded.memberId });
			// Eligible: the officer path sees the entry for the same meeting.
			sessionUserId = seeded.adminUserId;
			expect(
				(await getMeeting({ data: seeded.meetingId })).firstTimeRoleHolders,
			).toHaveLength(1);
			for (const user of [null, seeded.adminUserId, seeded.memberUserId]) {
				sessionUserId = user;
				const pub = await getPublicMeetingByKey({
					data: { clubId: seeded.clubId, key: seeded.meetingId },
				});
				expect(pub.firstTimeRoleHolders ?? null).toBeNull();
			}
		});

		// protects=a slot held by a member of ANOTHER club is dropped (no name at this club) rather than crashing or leaking; fails_when=the missing-name `continue` is removed and the entry is built with an undefined name; no_claim=how that slot got there
		it("skips a holder with no member row at this club", async () => {
			otherClubId = randomUUID();
			await testDb.insert(clubs).values({
				id: otherClubId,
				name: "Other Club",
				slug: `other-${otherClubId}`,
			});
			const [foreign] = await testDb
				.insert(members)
				.values({
					clubId: otherClubId,
					personId: seeded.personId,
					name: "Foreign Member",
					clubRole: "member",
					status: "active",
				})
				.returning({ id: members.id });
			await holdTm(seeded.meetingId, { memberId: foreign.id });
			expect(await firstTimeRoleHolders(seeded.meetingId)).toEqual([]);
		});

		// protects=a cancelled meeting's payload carries none, even for an officer; fails_when=the cancelled guard is dropped; no_claim=how the page renders a cancelled meeting
		it("a cancelled meeting gets null", async () => {
			await holdTm(seeded.meetingId, { memberId: seeded.memberId });
			await testDb
				.update(meetings)
				.set({ status: "cancelled" })
				.where(eq(meetings.id, seeded.meetingId));
			sessionUserId = seeded.adminUserId;
			expect(
				(await getMeeting({ data: seeded.meetingId })).firstTimeRoleHolders,
			).toEqual([]);
		});
	});

	describe("every role (#1679)", () => {
		async function addRole(
			name: string,
			key: string | null,
			isSpeakerRole = false,
		): Promise<string> {
			const [d] = await testDb
				.insert(roleDefinitions)
				.values({
					clubId: seeded.clubId,
					name,
					key,
					category: "functionary",
					isSpeakerRole,
				})
				.returning({ id: roleDefinitions.id });
			return d.id;
		}
		const hold = (meetingId: string, def: string, memberId: string, i = 0) =>
			holdTm(meetingId, { memberId }, def, "claimed", i);

		// protects=a non-Toastmaster role is flagged, with the role's name and the Speaker flag; fails_when=detection is still Toastmaster-only or isSpeaker is dropped; no_claim=wording (nudge tests)
		it("flags any role, and marks the speaker role", async () => {
			const evalDef = await addRole("General Evaluator", "general_evaluator");
			const spk = await addRole("Speaker", "speaker", true);
			await hold(seeded.meetingId, evalDef, seeded.memberId);
			await hold(seeded.meetingId, spk, seeded.adminMemberId);
			const got = await firstTimeRoleHolders(seeded.meetingId);
			expect(
				got.map((h) => [h.memberId, h.roleName, h.isSpeaker, h.isToastmaster]),
			).toEqual(
				expect.arrayContaining([
					[seeded.memberId, "General Evaluator", false, false],
					[seeded.adminMemberId, "Speaker", true, false],
				]),
			);
			expect(got).toHaveLength(2);
		});

		// protects=one earlier slot of role R removes only R's entry; fails_when=history is matched across roles or not at all; no_claim=other members
		it("a member first-time in two roles gets two entries, and an earlier slot of one removes one", async () => {
			const a = await addRole("Ah-Counter", "ah_counter");
			const b = await addRole("Grammarian", "grammarian");
			await hold(seeded.meetingId, a, seeded.memberId);
			await hold(seeded.meetingId, b, seeded.memberId);
			expect(await firstTimeRoleHolders(seeded.meetingId)).toHaveLength(2);
			await hold(await addMeeting(-14), a, seeded.memberId);
			const got = await firstTimeRoleHolders(seeded.meetingId);
			expect(got.map((h) => h.roleName)).toEqual(["Grammarian"]);
		});

		// protects=Evaluator 1 and 2 held by one member are one entry carrying both slots; fails_when=entries are per slot; no_claim=ordering
		it("several slots of one role give one entry", async () => {
			const ev = await addRole("Evaluator", "evaluator");
			await hold(seeded.meetingId, ev, seeded.memberId, 0);
			await hold(seeded.meetingId, ev, seeded.memberId, 1);
			const got = await firstTimeRoleHolders(seeded.meetingId);
			expect(got).toHaveLength(1);
			expect(got[0]?.slotIds).toHaveLength(2);
		});

		// protects=a club-made role (null key) compares by definition id: holding it before removes the flag, and a DIFFERENT null-key role does not; fails_when=null keys are all treated as one role, or never match; no_claim=names
		it("compares a club-made role by its definition id", async () => {
			const mine = await addRole("Greeter", null);
			const other = await addRole("Door Host", null);
			await hold(await addMeeting(-14), other, seeded.memberId);
			await hold(seeded.meetingId, mine, seeded.memberId);
			expect(await firstTimeRoleHolders(seeded.meetingId)).toHaveLength(1);
			await hold(await addMeeting(-21), mine, seeded.memberId);
			expect(await firstTimeRoleHolders(seeded.meetingId)).toHaveLength(0);
		});

		// protects=nothing shows until 4 earlier non-cancelled meetings, for any role including the Toastmaster; fails_when=the threshold is dropped, off by one, counts cancelled meetings, counts later or other-club meetings; no_claim=the history predicates (above)
		it("needs 4 earlier non-cancelled meetings of this club", async () => {
			const fresh = await seedClub();
			try {
				const def = await addDef(fresh.clubId);
				const add = async (offsetDays: number, status = "scheduled") => {
					const [m] = await testDb
						.insert(meetings)
						.values({
							clubId: fresh.clubId,
							scheduledAt: new Date(NOW + offsetDays * DAY),
							status: status as "scheduled",
						})
						.returning({ id: meetings.id });
					return m.id;
				};
				await testDb.insert(roleSlots).values({
					meetingId: fresh.meetingId,
					roleDefinitionId: def,
					status: "claimed",
					assignedMemberId: fresh.memberId,
				});
				const [thisMeeting] = await testDb
					.select({ at: meetings.scheduledAt })
					.from(meetings)
					.where(eq(meetings.id, fresh.meetingId));
				const base = Math.round((thisMeeting.at.getTime() - NOW) / DAY);
				for (const d of [-7, -14, -21]) await add(base + d);
				expect(await firstTimeRoleHolders(fresh.meetingId)).toEqual([]);
				await add(base - 28, "cancelled");
				await add(base + 7); // a LATER meeting
				expect(await firstTimeRoleHolders(fresh.meetingId)).toEqual([]);
				await add(base - 35, "completed");
				expect(await firstTimeRoleHolders(fresh.meetingId)).toHaveLength(1);
			} finally {
				await cleanup(fresh.clubId, [fresh.adminUserId, fresh.memberUserId]);
			}
		});

		// protects=an officer in preview as a member, a plain member and a signed-out reader get null from the gate; fails_when=the gate is dropped; no_claim=the self-exclusion (panel test)
		it("the payload gate runs the query only for a manager", async () => {
			const { firstTimeRoleHoldersFor } = await import(
				"./first-time-toastmaster-logic"
			);
			await holdTm(seeded.meetingId, { memberId: seeded.memberId });
			expect(
				await firstTimeRoleHoldersFor(seeded.meetingId, false, null, []),
			).toBeNull();
			expect(
				await firstTimeRoleHoldersFor(seeded.meetingId, true, null, []),
			).toHaveLength(1);
		});
	});
});
