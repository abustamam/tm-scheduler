/**
 * DB-backed tests for #1323: undoing a guest conversion deletes the membership,
 * and `meeting_votes.candidate_member_id` / `voter_member_id` are ON DELETE SET
 * NULL, so a ballot still being counted would lose the member's votes (the
 * tally drops a candidate-less row). Decided 2026-10-26 (option A): the undo
 * refuses while the member is a candidate or voter in a ballot whose award is
 * not yet recorded, and says why.
 *
 * Beside `guest-pipeline.integration.test.ts` to keep the issue to one cited
 * source file. `#/db` is mocked to the TEST_DATABASE_URL client; the suite
 * skips when unset.
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	guests,
	meetingAwards,
	meetingCandidateDisqualifications,
	meetings,
	meetingVoteSessions,
	meetingVotes,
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
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const {
	applyConvertGuestToMember,
	applyUndoGuestConversion,
	UNDO_OPEN_BALLOT_MESSAGE,
} = await import("#/server/guest-pipeline-logic");
const { loadTally } = await import("#/server/voting-logic");

describe.skipIf(!hasTestDb)(
	"undo guest conversion: ballot votes (#1323)",
	() => {
		let seed: SeededClub;
		let strayPeople: string[] = [];

		beforeEach(async () => {
			seed = await seedClub();
			strayPeople = [];
		});

		afterEach(async () => {
			await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
			if (strayPeople.length > 0) {
				await testDb.delete(people).where(inArray(people.id, strayPeople));
			}
		});

		async function converted(name: string) {
			const [g] = await testDb
				.insert(guests)
				.values(await withGuestPerson({ clubId: seed.clubId, name }, testDb))
				.returning({ id: guests.id });
			if (!g) throw new Error("Failed to seed guest");
			const res = await applyConvertGuestToMember({
				clubId: seed.clubId,
				guestId: g.id,
				actorMemberId: seed.adminMemberId,
			});
			strayPeople.push(res.personId);
			return { guestId: g.id, ...res };
		}

		function undo(guestId: string) {
			return applyUndoGuestConversion({
				clubId: seed.clubId,
				guestId,
				actorMemberId: seed.adminMemberId,
			});
		}

		async function session(category: "best_speaker" | "best_table_topics") {
			const [s] = await testDb
				.insert(meetingVoteSessions)
				.values({ meetingId: seed.meetingId, category })
				.returning({ id: meetingVoteSessions.id });
			if (!s) throw new Error("Failed to seed session");
			return s.id;
		}

		async function award(
			category: "best_speaker" | "best_table_topics",
			meetingId: string = seed.meetingId,
		) {
			await testDb.insert(meetingAwards).values({
				meetingId,
				category,
				memberId: seed.memberId,
			});
		}

		async function expectMembershipSurvives(membershipId: string) {
			const [m] = await testDb
				.select({ id: members.id })
				.from(members)
				.where(eq(members.id, membershipId));
			expect(m?.id).toBe(membershipId);
		}

		it("refuses while the member is a candidate on an open ballot, and keeps the vote", async () => {
			const { guestId, membershipId } = await converted("Candidate Cara");
			const sessionId = await session("best_speaker");
			await testDb.insert(meetingVotes).values({
				sessionId,
				voterMemberId: seed.memberId,
				candidateMemberId: membershipId,
			});
			await expect(undo(guestId)).rejects.toThrow(UNDO_OPEN_BALLOT_MESSAGE);
			await expectMembershipSurvives(membershipId);
			const [vote] = await testDb
				.select({ c: meetingVotes.candidateMemberId })
				.from(meetingVotes)
				.where(eq(meetingVotes.sessionId, sessionId));
			expect(vote?.c).toBe(membershipId);
		});

		it("refuses while the member is a voter on an open ballot", async () => {
			const { guestId, membershipId } = await converted("Voter Vic");
			const sessionId = await session("best_table_topics");
			await testDb.insert(meetingVotes).values({
				sessionId,
				voterMemberId: membershipId,
				candidateMemberId: seed.memberId,
			});
			await expect(undo(guestId)).rejects.toThrow(UNDO_OPEN_BALLOT_MESSAGE);
			await expectMembershipSurvives(membershipId);
			const [vote] = await testDb
				.select({ v: meetingVotes.voterMemberId })
				.from(meetingVotes)
				.where(eq(meetingVotes.sessionId, sessionId));
			expect(vote?.v).toBe(membershipId);
		});

		it("still refuses when a DIFFERENT category's award is recorded", async () => {
			const { guestId, membershipId } = await converted("Other Category");
			const sessionId = await session("best_speaker");
			await award("best_table_topics");
			await testDb.insert(meetingVotes).values({
				sessionId,
				voterMemberId: seed.memberId,
				candidateMemberId: membershipId,
			});
			await expect(undo(guestId)).rejects.toThrow(UNDO_OPEN_BALLOT_MESSAGE);
		});

		it("does not refuse once that ballot's award is recorded", async () => {
			const { guestId, membershipId } = await converted("Award Recorded");
			const sessionId = await session("best_speaker");
			await award("best_speaker");
			// The converted member is a VOTER; the award names someone else.
			await testDb.insert(meetingVotes).values({
				sessionId,
				voterMemberId: membershipId,
				candidateMemberId: seed.memberId,
			});
			const res = await undo(guestId);
			expect(res.membershipDeleted).toBe(true);
		});

		it("still refuses when the award is recorded at a DIFFERENT meeting", async () => {
			const { guestId, membershipId } = await converted("Other Meeting");
			const sessionId = await session("best_speaker");
			const [other] = await testDb
				.insert(meetings)
				.values({
					clubId: seed.clubId,
					scheduledAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
					status: "scheduled",
				})
				.returning({ id: meetings.id });
			if (!other) throw new Error("Failed to seed meeting");
			await award("best_speaker", other.id);
			await testDb.insert(meetingVotes).values({
				sessionId,
				voterMemberId: membershipId,
				candidateMemberId: seed.memberId,
			});
			await expect(undo(guestId)).rejects.toThrow(UNDO_OPEN_BALLOT_MESSAGE);
			await expectMembershipSurvives(membershipId);
		});

		it("does not refuse for a vote that names other people", async () => {
			const { guestId } = await converted("Bystander");
			const sessionId = await session("best_speaker");
			await testDb.insert(meetingVotes).values({
				sessionId,
				voterMemberId: seed.adminMemberId,
				candidateMemberId: seed.memberId,
			});
			const res = await undo(guestId);
			expect(res.membershipDeleted).toBe(true);
		});
	},
);

/**
 * #1735: undoing a conversion that REUSED a membership hands the slots back to
 * the guest and leaves the member. Award candidates come from slot holders, so
 * votes and rulings naming the member for a moved slot's candidacy have to move
 * to the guest, or the tally credits nobody.
 */
describe.skipIf(!hasTestDb)(
	"undo guest conversion: reuse path carries ballot rows (#1735)",
	() => {
		let seed: SeededClub;
		let strayPeople: string[] = [];

		beforeEach(async () => {
			seed = await seedClub();
			strayPeople = [];
		});

		afterEach(async () => {
			await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
			if (strayPeople.length > 0) {
				await testDb.delete(people).where(inArray(people.id, strayPeople));
			}
		});

		async function roleDef(category: "speaker" | "evaluator") {
			const [r] = await testDb
				.insert(roleDefinitions)
				.values({
					clubId: seed.clubId,
					name: category,
					category,
					isSpeakerRole: category === "speaker",
				})
				.returning({ id: roleDefinitions.id });
			if (!r) throw new Error("Failed to seed role definition");
			return r.id;
		}

		async function slot(
			meetingId: string,
			roleDefinitionId: string,
			holder: { guestId?: string; memberId?: string },
			slotIndex = 0,
		) {
			const [s] = await testDb
				.insert(roleSlots)
				.values({
					meetingId,
					roleDefinitionId,
					slotIndex,
					assignedGuestId: holder.guestId ?? null,
					assignedMemberId: holder.memberId ?? null,
					status: "claimed",
				})
				.returning({ id: roleSlots.id });
			if (!s) throw new Error("Failed to seed slot");
			return s.id;
		}

		async function otherMeeting() {
			const [m] = await testDb
				.insert(meetings)
				.values({
					clubId: seed.clubId,
					scheduledAt: new Date(Date.now() + 21 * 24 * 60 * 60 * 1000),
					status: "scheduled",
				})
				.returning({ id: meetings.id });
			if (!m) throw new Error("Failed to seed meeting");
			return m.id;
		}

		/** A guest holding `speaker` and `evaluator` slots on the seeded meeting,
		 *  converted onto an EXISTING membership (the reuse path). */
		async function reusedConversion(
			opts: { memberStatus?: "active" | "inactive" } = {},
		) {
			const email = `carry-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
			const [person] = await testDb
				.insert(people)
				.values({ name: "Carry Cora", email })
				.returning({ id: people.id });
			if (!person) throw new Error("Failed to seed person");
			strayPeople.push(person.id);
			const [existing] = await testDb
				.insert(members)
				.values({
					clubId: seed.clubId,
					personId: person.id,
					name: "Carry Cora",
					status: opts.memberStatus ?? "active",
				})
				.returning({ id: members.id });
			if (!existing) throw new Error("Failed to seed membership");
			const [g] = await testDb
				.insert(guests)
				.values(
					await withGuestPerson(
						{ clubId: seed.clubId, name: "Carry Cora" },
						testDb,
					),
				)
				.returning({ id: guests.id, personId: guests.personId });
			if (!g) throw new Error("Failed to seed guest");
			await testDb
				.update(people)
				.set({ email })
				.where(eq(people.id, g.personId));
			const speaker = await roleDef("speaker");
			const evaluator = await roleDef("evaluator");
			await slot(seed.meetingId, speaker, { guestId: g.id });
			await slot(seed.meetingId, evaluator, { guestId: g.id });
			const res = await applyConvertGuestToMember({
				clubId: seed.clubId,
				guestId: g.id,
				actorMemberId: seed.adminMemberId,
			});
			expect(res.membershipId).toBe(existing.id);
			return { guestId: g.id, membershipId: existing.id, speaker, evaluator };
		}

		function undo(guestId: string) {
			return applyUndoGuestConversion({
				clubId: seed.clubId,
				guestId,
				actorMemberId: seed.adminMemberId,
			});
		}

		async function voteFor(
			meetingId: string,
			category: "best_speaker" | "best_evaluator" | "best_table_topics",
			candidateMemberId: string,
			voterMemberId: string = seed.memberId,
		) {
			const [existing] = await testDb
				.select({ id: meetingVoteSessions.id })
				.from(meetingVoteSessions)
				.where(
					and(
						eq(meetingVoteSessions.meetingId, meetingId),
						eq(meetingVoteSessions.category, category),
					),
				);
			let sessionId = existing?.id;
			if (!sessionId) {
				const [s] = await testDb
					.insert(meetingVoteSessions)
					.values({ meetingId, category })
					.returning({ id: meetingVoteSessions.id });
				sessionId = s?.id;
			}
			if (!sessionId) throw new Error("Failed to seed session");
			const [v] = await testDb
				.insert(meetingVotes)
				.values({ sessionId, voterMemberId, candidateMemberId })
				.returning({ id: meetingVotes.id });
			if (!v) throw new Error("Failed to seed vote");
			return v.id;
		}

		async function disqualify(
			meetingId: string,
			category: "best_speaker" | "best_evaluator",
			who: { memberId?: string; guestId?: string },
		) {
			await testDb.insert(meetingCandidateDisqualifications).values({
				meetingId,
				category,
				candidateMemberId: who.memberId ?? null,
				candidateGuestId: who.guestId ?? null,
				reason: "ruled out",
			});
		}

		/** The undo's own `member_remove` record, picked by its target membership. */
		async function undoDetail(membershipId: string) {
			const rows = await testDb
				.select({ detail: activityLog.detail })
				.from(activityLog)
				.where(
					and(
						eq(activityLog.clubId, seed.clubId),
						eq(activityLog.action, "member_remove"),
						eq(activityLog.targetId, membershipId),
					),
				);
			expect(rows).toHaveLength(1);
			return (rows[0]?.detail ?? {}) as {
				carriedVotes?: { id: string }[];
				carriedDisqualifications?: { id: string }[];
				strandedDisqualifications?: { id: string }[];
			};
		}

		async function dqRows() {
			return testDb
				.select({
					id: meetingCandidateDisqualifications.id,
					m: meetingCandidateDisqualifications.candidateMemberId,
					g: meetingCandidateDisqualifications.candidateGuestId,
				})
				.from(meetingCandidateDisqualifications)
				.where(eq(meetingCandidateDisqualifications.meetingId, seed.meetingId));
		}

		async function voteRow(id: string) {
			const [v] = await testDb
				.select({
					m: meetingVotes.candidateMemberId,
					g: meetingVotes.candidateGuestId,
					voter: meetingVotes.voterMemberId,
				})
				.from(meetingVotes)
				.where(eq(meetingVotes.id, id));
			return v;
		}

		it("credits the guest with votes that named the member as Best Speaker, on an undecided ballot", async () => {
			const { guestId, membershipId } = await reusedConversion();
			await voteFor(seed.meetingId, "best_speaker", membershipId);
			await voteFor(
				seed.meetingId,
				"best_speaker",
				membershipId,
				seed.adminMemberId,
			);
			const res = await undo(guestId);
			expect(res.membershipDeleted).toBe(false);
			const tally = await loadTally(seed.meetingId);
			const row = tally.best_speaker.results.find((r) => r.id === guestId);
			expect(row?.kind).toBe("guest");
			expect(row?.count).toBe(2);
			expect(
				tally.best_speaker.results.find((r) => r.id === membershipId),
			).toBeUndefined();
			expect((await undoDetail(membershipId)).carriedVotes).toHaveLength(2);
		});

		it("carries Best Evaluator votes too, and leaves votes the member CAST alone", async () => {
			const { guestId, membershipId } = await reusedConversion();
			const forMember = await voteFor(
				seed.meetingId,
				"best_evaluator",
				membershipId,
			);
			const cast = await voteFor(
				seed.meetingId,
				"best_evaluator",
				seed.memberId,
				membershipId,
			);
			await undo(guestId);
			expect(await voteRow(forMember)).toMatchObject({ m: null, g: guestId });
			expect(await voteRow(cast)).toMatchObject({
				m: seed.memberId,
				g: null,
				voter: membershipId,
			});
		});

		it("moves the member's disqualification to the guest", async () => {
			const { guestId, membershipId } = await reusedConversion();
			await disqualify(seed.meetingId, "best_speaker", {
				memberId: membershipId,
			});
			const [before] = await dqRows();
			await undo(guestId);
			const tally = await loadTally(seed.meetingId);
			expect(
				tally.best_speaker.disqualified.find((r) => r.id === guestId),
			).toBeDefined();
			const detail = await undoDetail(membershipId);
			expect(detail.carriedDisqualifications?.map((d) => d.id)).toEqual([
				before?.id,
			]);
			expect(detail.strandedDisqualifications).toBeUndefined();
		});

		it("leaves votes and ruling with the member when an unmoved speaker slot keeps them a candidate", async () => {
			const { guestId, membershipId, speaker } = await reusedConversion();
			await slot(seed.meetingId, speaker, { memberId: membershipId }, 1);
			const v = await voteFor(seed.meetingId, "best_speaker", membershipId);
			await disqualify(seed.meetingId, "best_speaker", {
				memberId: membershipId,
			});
			const before = await loadTally(seed.meetingId);
			await undo(guestId);
			expect(await voteRow(v)).toMatchObject({ m: membershipId, g: null });
			const [dq] = await testDb
				.select({ m: meetingCandidateDisqualifications.candidateMemberId })
				.from(meetingCandidateDisqualifications)
				.where(eq(meetingCandidateDisqualifications.meetingId, seed.meetingId));
			expect(dq?.m).toBe(membershipId);
			const after = await loadTally(seed.meetingId);
			expect(
				after.best_speaker.disqualified.find((r) => r.id === membershipId)
					?.count,
			).toBe(
				before.best_speaker.disqualified.find((r) => r.id === membershipId)
					?.count,
			);
		});

		it("never re-points Best Table Topics votes", async () => {
			const { guestId, membershipId } = await reusedConversion();
			const v = await voteFor(
				seed.meetingId,
				"best_table_topics",
				membershipId,
			);
			await undo(guestId);
			expect(await voteRow(v)).toMatchObject({ m: membershipId, g: null });
		});

		it("leaves votes on a meeting none of whose slots moved", async () => {
			const { guestId, membershipId } = await reusedConversion();
			const other = await otherMeeting();
			const v = await voteFor(other, "best_speaker", membershipId);
			await undo(guestId);
			expect(await voteRow(v)).toMatchObject({ m: membershipId, g: null });
		});

		it("when the guest already has its own ruling, the guest's ruling wins; the member's is left in place, logged as stranded, and the undo succeeds", async () => {
			const { guestId, membershipId } = await reusedConversion();
			await disqualify(seed.meetingId, "best_speaker", {
				memberId: membershipId,
			});
			await disqualify(seed.meetingId, "best_speaker", { guestId });
			const [memberDq] = (await dqRows()).filter((r) => r.m === membershipId);
			const res = await undo(guestId);
			expect(res.ok).toBe(true);
			const rows = await dqRows();
			expect(rows).toHaveLength(2);
			expect(rows.filter((r) => r.m === membershipId)).toHaveLength(1);
			expect(rows.filter((r) => r.g === guestId)).toHaveLength(1);
			const detail = await undoDetail(membershipId);
			expect(detail.strandedDisqualifications?.map((d) => d.id)).toEqual([
				memberDq?.id,
			]);
			expect(detail.carriedDisqualifications).toBeUndefined();
		});

		it("moves only the category whose slot moved: a member's Best Evaluator vote stays when the guest has no evaluator slot back", async () => {
			const { guestId, membershipId, evaluator } = await reusedConversion();
			// The evaluator slot the conversion moved has since gone to someone else,
			// so undo hands back only the speaker slot. Neither the member nor the
			// guest is then an evaluator candidate on this meeting.
			await testDb
				.update(roleSlots)
				.set({ assignedMemberId: seed.adminMemberId })
				.where(
					and(
						eq(roleSlots.meetingId, seed.meetingId),
						eq(roleSlots.roleDefinitionId, evaluator),
					),
				);
			const evalVote = await voteFor(
				seed.meetingId,
				"best_evaluator",
				membershipId,
			);
			const speakVote = await voteFor(
				seed.meetingId,
				"best_speaker",
				membershipId,
			);
			await undo(guestId);
			expect(await voteRow(speakVote)).toMatchObject({ m: null, g: guestId });
			expect(await voteRow(evalVote)).toMatchObject({
				m: membershipId,
				g: null,
			});
		});

		it("judges candidacy after the undo releases a reactivated member's upcoming slots", async () => {
			// The member was inactive; convert woke them. They also hold a second
			// speaker slot on the same (upcoming) meeting. Undo restores `inactive`
			// and releases that slot, so the guest ends up the only candidate.
			const { guestId, membershipId, speaker } = await reusedConversion({
				memberStatus: "inactive",
			});
			await slot(seed.meetingId, speaker, { memberId: membershipId }, 1);
			const v = await voteFor(seed.meetingId, "best_speaker", membershipId);
			await disqualify(seed.meetingId, "best_speaker", {
				memberId: membershipId,
			});
			await undo(guestId);
			const [m] = await testDb
				.select({ status: members.status })
				.from(members)
				.where(eq(members.id, membershipId));
			expect(m?.status).toBe("inactive");
			expect(await voteRow(v)).toMatchObject({ m: null, g: guestId });
			const rows = await dqRows();
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({ m: null, g: guestId });
		});

		it("created-membership path: nothing is re-pointed to the guest", async () => {
			const g = await testDb
				.insert(guests)
				.values(
					await withGuestPerson(
						{ clubId: seed.clubId, name: "Created Cleo" },
						testDb,
					),
				)
				.returning({ id: guests.id });
			const guestId = g[0]?.id;
			if (!guestId) throw new Error("Failed to seed guest");
			const speaker = await roleDef("speaker");
			await slot(seed.meetingId, speaker, { guestId });
			const res = await applyConvertGuestToMember({
				clubId: seed.clubId,
				guestId,
				actorMemberId: seed.adminMemberId,
			});
			strayPeople.push(res.personId);
			// Award recorded, so the open-ballot refusal does not stop the undo.
			await testDb.insert(meetingAwards).values({
				meetingId: seed.meetingId,
				category: "best_speaker",
				memberId: seed.memberId,
			});
			const v = await voteFor(seed.meetingId, "best_speaker", res.membershipId);
			const out = await undo(guestId);
			expect(out.membershipDeleted).toBe(true);
			expect((await voteRow(v))?.g).toBeNull();
			expect(await dqRows()).toHaveLength(0);
		});
	},
);
