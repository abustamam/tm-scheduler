/**
 * DB-backed tests for the branch of the guest-conversion undo that leaves the
 * membership STANDING (#1698): the conversion created it, an admin edited its
 * status or role since, so the undo detaches the guest and deletes nothing.
 *
 * What the delete-path refusals guard does not apply here, and what this branch
 * must refuse instead: the undo still moves the recorded role slots back to the
 * guest, and an award candidate is derived from the slot's holder. A ballot not
 * yet decided, or a ruling on a candidate, that names the member would then name
 * nobody.
 *
 * `#/db` is mocked to the TEST_DATABASE_URL client; the suite skips when unset.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	duesPeriods,
	guests,
	meetingAttendancePlan,
	meetingAwards,
	meetingCandidateDisqualifications,
	meetingVoteSessions,
	meetingVotes,
	memberDues,
	members,
	officerTerms,
	pathEnrollments,
	pathLevelProgress,
	pathwaysPaths,
	people,
	roleSlots,
	speeches,
	speechRequests,
} from "#/db/schema";
import { formatActivity } from "#/lib/activity-format";
import {
	CONVERT_NAME_CLASH_MESSAGE,
	UNDO_MEMBER_HAS_ACCOUNT_MESSAGE,
	UNDO_MEMBER_HAS_HISTORY_MESSAGE,
	UNDO_OTHER_GUEST_LINKED_MESSAGE,
} from "#/lib/guest-convert";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	setGuestContact,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const {
	applyConvertGuestToMember,
	applyLinkGuestToMember,
	applyUndoGuestConversion,
	UNDO_OPEN_BALLOT_MESSAGE,
} = await import("#/server/guest-pipeline-logic");
const { applySetMemberRole, applySetMemberStatus } = await import(
	"#/server/members-logic"
);

type Category = "best_speaker" | "best_table_topics";

describe.skipIf(!hasTestDb)(
	"undo guest conversion: the left-standing branch (#1698)",
	() => {
		let seed: SeededClub;
		let strayPeople: string[] = [];
		let strayPaths: string[] = [];

		beforeEach(async () => {
			seed = await seedClub();
			strayPeople = [];
			strayPaths = [];
		});

		afterEach(async () => {
			await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
			if (strayPeople.length > 0) {
				await testDb.delete(people).where(inArray(people.id, strayPeople));
			}
			if (strayPaths.length > 0) {
				await testDb
					.delete(pathwaysPaths)
					.where(inArray(pathwaysPaths.id, strayPaths));
			}
		});

		async function seedGuest(
			name: string,
			contact: { email?: string; phone?: string } = {},
		) {
			const [g] = await testDb
				.insert(guests)
				.values(
					await withGuestPerson(
						{ clubId: seed.clubId, name, ...contact },
						testDb,
					),
				)
				.returning({ id: guests.id });
			if (!g) throw new Error("Failed to seed guest");
			return g.id;
		}

		/** A guest holding a slot at the seeded meeting, converted through the real convert. */
		async function converted(
			name: string,
			opts: {
				withSlot?: boolean;
				contact?: { email?: string; phone?: string };
			} = {},
		) {
			const guestId = await seedGuest(name, opts.contact);
			let slotId: string | null = null;
			if (opts.withSlot) {
				const [slot] = await testDb
					.insert(roleSlots)
					.values({
						meetingId: seed.meetingId,
						roleDefinitionId: seed.roleDefinitionId,
						assignedGuestId: guestId,
						status: "claimed",
					})
					.returning({ id: roleSlots.id });
				if (!slot) throw new Error("no slot");
				slotId = slot.id;
			}
			const res = await applyConvertGuestToMember({
				clubId: seed.clubId,
				guestId,
				actorMemberId: seed.adminMemberId,
			});
			strayPeople.push(res.personId);
			return { guestId, slotId, ...res };
		}

		/** A role edit, not a status one: going inactive releases upcoming slots. */
		function promote(membershipId: string) {
			return applySetMemberRole({
				clubId: seed.clubId,
				memberId: membershipId,
				clubRole: "admin",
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

		async function refusalOf(guestId: string): Promise<string> {
			return undo(guestId).then(
				() => "",
				(e: Error) => e.message,
			);
		}

		async function slotRow(slotId: string) {
			const [s] = await testDb
				.select({
					assignedMemberId: roleSlots.assignedMemberId,
					assignedGuestId: roleSlots.assignedGuestId,
					speechId: roleSlots.speechId,
				})
				.from(roleSlots)
				.where(eq(roleSlots.id, slotId));
			return s;
		}

		async function guestRow(guestId: string) {
			const [g] = await testDb
				.select({
					stage: guests.stage,
					personId: guests.personId,
					convertedMembershipId: guests.convertedMembershipId,
				})
				.from(guests)
				.where(eq(guests.id, guestId));
			return g;
		}

		async function memberExists(membershipId: string) {
			const [m] = await testDb
				.select({ id: members.id })
				.from(members)
				.where(eq(members.id, membershipId));
			return m?.id === membershipId;
		}

		/** The undo's own rows: none exist when it refused. */
		async function undoRows(membershipId: string) {
			const rows = await testDb
				.select({ id: activityLog.id, action: activityLog.action })
				.from(activityLog)
				.where(
					and(
						eq(activityLog.clubId, seed.clubId),
						eq(activityLog.targetId, membershipId),
						inArray(activityLog.action, ["member_remove", "member_edit"]),
					),
				);
			return rows;
		}

		/** An undo that refused wrote nothing: the guest still points at the member. */
		async function expectNothingWritten(
			guestId: string,
			membershipId: string,
			editRows: number,
		) {
			expect(await memberExists(membershipId)).toBe(true);
			expect((await guestRow(guestId))?.convertedMembershipId).toBe(
				membershipId,
			);
			// Only the admin's own edit row, none from the undo.
			expect(await undoRows(membershipId)).toHaveLength(editRows);
		}

		async function session(category: Category) {
			const [s] = await testDb
				.insert(meetingVoteSessions)
				.values({ meetingId: seed.meetingId, category })
				.returning({ id: meetingVoteSessions.id });
			if (!s) throw new Error("Failed to seed session");
			return s.id;
		}

		async function award(category: Category) {
			await testDb.insert(meetingAwards).values({
				meetingId: seed.meetingId,
				category,
				memberId: seed.memberId,
			});
		}

		async function disqualify(membershipId: string, category: Category) {
			const [dq] = await testDb
				.insert(meetingCandidateDisqualifications)
				.values({
					meetingId: seed.meetingId,
					category,
					candidateMemberId: membershipId,
					reason: "Was not in the room.",
				})
				.returning({ id: meetingCandidateDisqualifications.id });
			if (!dq) throw new Error("Failed to seed disqualification");
			return dq.id;
		}

		// ------------------------------------------------------------------
		// An undecided ballot or ruling that names the member (findings 1, 2)
		// ------------------------------------------------------------------

		describe("a ballot not yet decided", () => {
			// protects=an undo that would move the member's slot back to the guest
			// refuses while a vote names the member as CANDIDATE with no award recorded:
			// the candidates are derived from the slot's holder, so the votes would name
			// nobody; nothing is written;
			// fails_when=the left-standing branch skips the open-ballot check (the slot
			// moved and the votes were stranded);
			// no_claim=a vote that only names the member as a voter (below)
			it("refuses while the member is a candidate, and writes nothing", async () => {
				const { guestId, membershipId, slotId } = await converted(
					"Ballot Candidate",
					{ withSlot: true },
				);
				await promote(membershipId);
				const sessionId = await session("best_speaker");
				await testDb.insert(meetingVotes).values({
					sessionId,
					voterMemberId: seed.memberId,
					candidateMemberId: membershipId,
				});

				expect(await refusalOf(guestId)).toBe(UNDO_OPEN_BALLOT_MESSAGE);

				await expectNothingWritten(guestId, membershipId, 1);
				expect((await slotRow(slotId as string))?.assignedMemberId).toBe(
					membershipId,
				);
				const [vote] = await testDb
					.select({ c: meetingVotes.candidateMemberId })
					.from(meetingVotes)
					.where(eq(meetingVotes.sessionId, sessionId));
				expect(vote?.c).toBe(membershipId);
			});

			// protects=once the award is recorded the same undo succeeds: the guard is
			// not a dead end;
			// fails_when=the award is not read (it refuses forever);
			// no_claim=which member the award names
			it("succeeds once the award is recorded", async () => {
				const { guestId, membershipId, slotId } = await converted(
					"Ballot Decided",
					{ withSlot: true },
				);
				await promote(membershipId);
				const sessionId = await session("best_speaker");
				await testDb.insert(meetingVotes).values({
					sessionId,
					voterMemberId: seed.memberId,
					candidateMemberId: membershipId,
				});
				await award("best_speaker");

				const res = await undo(guestId);

				expect(res.membershipDeleted).toBe(false);
				expect(res.slotIds).toEqual([slotId]);
				expect((await slotRow(slotId as string))?.assignedGuestId).toBe(
					guestId,
				);
			});

			// protects=a vote naming the member only as VOTER does not refuse here: the
			// member row stays, so the vote is intact;
			// fails_when=the check names the voter column too (a permanent refusal for
			// anybody who voted);
			// no_claim=the delete path, which does refuse on a voter (guest-undo-votes)
			it("does not refuse for a member who only voted, and the vote is intact", async () => {
				const { guestId, membershipId } = await converted("Ballot Voter", {
					withSlot: true,
				});
				await promote(membershipId);
				const sessionId = await session("best_table_topics");
				await testDb.insert(meetingVotes).values({
					sessionId,
					voterMemberId: membershipId,
					candidateMemberId: seed.memberId,
				});

				const res = await undo(guestId);

				expect(res.membershipDeleted).toBe(false);
				const [vote] = await testDb
					.select({ v: meetingVotes.voterMemberId })
					.from(meetingVotes)
					.where(eq(meetingVotes.sessionId, sessionId));
				expect(vote?.v).toBe(membershipId);
			});

			// protects=the harm is the slot move: with no slot to give back the
			// candidate's votes are untouched, so the undo is not refused;
			// fails_when=the check runs without asking whether any slot moves;
			// no_claim=votes on a meeting other than the moved slot's
			it("does not refuse when the undo moves no slot", async () => {
				const { guestId, membershipId } = await converted("Ballot No Slot");
				await promote(membershipId);
				const sessionId = await session("best_speaker");
				await testDb.insert(meetingVotes).values({
					sessionId,
					voterMemberId: seed.memberId,
					candidateMemberId: membershipId,
				});

				const res = await undo(guestId);

				expect(res.membershipDeleted).toBe(false);
				expect(res.slotIds).toEqual([]);
			});

			// protects=the reuse path moves slots while the membership stands too, so
			// it has the same refusal;
			// fails_when=the guard is keyed on the created-membership branch only;
			// no_claim=the reuse path's status restore (guest-undo-after-change)
			it("refuses on the reuse path too", async () => {
				const email = `reuse-${randomUUID()}@example.com`;
				const [person] = await testDb
					.insert(people)
					.values({ name: "Reuse Candidate", email })
					.returning({ id: people.id });
				if (!person) throw new Error("Failed to seed person");
				strayPeople.push(person.id);
				const [existing] = await testDb
					.insert(members)
					.values({
						clubId: seed.clubId,
						personId: person.id,
						name: "Reuse Candidate",
					})
					.returning({ id: members.id });
				if (!existing) throw new Error("Failed to seed membership");
				const guestId = await seedGuest("Reuse Candidate");
				await setGuestContact(guestId, { email });
				const [slot] = await testDb
					.insert(roleSlots)
					.values({
						meetingId: seed.meetingId,
						roleDefinitionId: seed.roleDefinitionId,
						assignedGuestId: guestId,
						status: "claimed",
					})
					.returning({ id: roleSlots.id });
				if (!slot) throw new Error("no slot");
				const conv = await applyConvertGuestToMember({
					clubId: seed.clubId,
					guestId,
					actorMemberId: seed.adminMemberId,
				});
				expect(conv.membershipId).toBe(existing.id);
				const sessionId = await session("best_speaker");
				await testDb.insert(meetingVotes).values({
					sessionId,
					voterMemberId: seed.memberId,
					candidateMemberId: existing.id,
				});

				expect(await refusalOf(guestId)).toBe(UNDO_OPEN_BALLOT_MESSAGE);

				expect((await slotRow(slot.id))?.assignedMemberId).toBe(existing.id);
				expect((await guestRow(guestId))?.convertedMembershipId).toBe(
					existing.id,
				);
			});
		});

		describe("a candidate disqualification", () => {
			// protects=a ruling naming the member, on a ballot with no award, refuses
			// the undo that would move their slot: after it the ruling matches nobody;
			// nothing is written and the ruling is still there;
			// fails_when=the left-standing branch skips the disqualification check;
			// no_claim=a ruling on a decided ballot (next test)
			it("refuses while the ballot is undecided, and keeps the ruling", async () => {
				const { guestId, membershipId, slotId } = await converted("Ruled Out", {
					withSlot: true,
				});
				await promote(membershipId);
				const dqId = await disqualify(membershipId, "best_speaker");

				expect(await refusalOf(guestId)).toBe(UNDO_OPEN_BALLOT_MESSAGE);

				await expectNothingWritten(guestId, membershipId, 1);
				expect((await slotRow(slotId as string))?.assignedMemberId).toBe(
					membershipId,
				);
				const [dq] = await testDb
					.select({ id: meetingCandidateDisqualifications.id })
					.from(meetingCandidateDisqualifications)
					.where(eq(meetingCandidateDisqualifications.id, dqId));
				expect(dq?.id).toBe(dqId);
			});

			// protects=a ruling on a ballot whose award IS recorded does not refuse: a
			// permanent refusal would be the dead end #1698 removes;
			// fails_when=the award check is dropped from the disqualification query;
			// no_claim=that the ruling is kept (it is a row on the member, untouched)
			it("does not refuse once the award for its category is recorded", async () => {
				const { guestId, membershipId } = await converted("Ruled Decided", {
					withSlot: true,
				});
				await promote(membershipId);
				await disqualify(membershipId, "best_speaker");
				await award("best_speaker");

				const res = await undo(guestId);

				expect(res.membershipDeleted).toBe(false);
			});
		});

		// ------------------------------------------------------------------
		// A speech attached to a moved slot after the convert (finding 3)
		// ------------------------------------------------------------------

		describe("a speech attached to a moved slot after the convert", () => {
			// protects=a slot that now carries a speech the conversion did not re-own
			// stays with the member (handing it to the guest would put a member's
			// speech on a guest's slot), and neither the result nor the activity record
			// lists it;
			// fails_when=the slot move ignores the slot's speech (the slot went to the
			// guest while the speech stayed the member Person's);
			// no_claim=the delete path, which refuses on a post-convert speech
			it("keeps that slot with the member and lists no slot as returned", async () => {
				const { guestId, membershipId, slotId, personId } = await converted(
					"Spoke After",
					{ withSlot: true },
				);
				const [speech] = await testDb
					.insert(speeches)
					.values({ personId, title: "After the convert" })
					.returning({ id: speeches.id });
				if (!speech) throw new Error("no speech");
				await testDb
					.update(roleSlots)
					.set({ speechId: speech.id })
					.where(eq(roleSlots.id, slotId as string));
				await promote(membershipId);

				const res = await undo(guestId);

				expect(res.membershipDeleted).toBe(false);
				expect(res.slotIds).toEqual([]);
				expect((await slotRow(slotId as string))?.assignedMemberId).toBe(
					membershipId,
				);
				const [after] = await testDb
					.select({ personId: speeches.personId, guestId: speeches.guestId })
					.from(speeches)
					.where(eq(speeches.id, speech.id));
				expect(after).toEqual({ personId, guestId: null });
				const [edit] = await testDb
					.select({ detail: activityLog.detail })
					.from(activityLog)
					.where(
						and(
							eq(activityLog.action, "member_edit"),
							eq(activityLog.targetId, membershipId),
						),
					)
					.orderBy(desc(activityLog.createdAt), desc(activityLog.id))
					.limit(1);
				expect((edit?.detail as { slotIds: string[] }).slotIds).toEqual([]);
			});
		});

		// ------------------------------------------------------------------
		// Each refusal the delete needed, skipped here (finding 4)
		// ------------------------------------------------------------------

		describe("what only the delete would destroy does not refuse", () => {
			// protects=a slot the conversion did not move stays on the member and does
			// not refuse the undo (nothing is deleted);
			// fails_when=the held-slots check is keyed on the created membership again
			// (the undo refused, the dead end);
			// no_claim=that the slot is the member's by right
			it("a role slot the conversion did not move", async () => {
				const { guestId, membershipId } = await converted("Extra Slot");
				const [extra] = await testDb
					.insert(roleSlots)
					.values({
						meetingId: seed.meetingId,
						roleDefinitionId: seed.roleDefinitionId,
						assignedMemberId: membershipId,
						status: "claimed",
					})
					.returning({ id: roleSlots.id });
				if (!extra) throw new Error("no slot");
				await promote(membershipId);

				const res = await undo(guestId);

				expect(res.membershipDeleted).toBe(false);
				expect((await slotRow(extra.id))?.assignedMemberId).toBe(membershipId);
			});

			// protects=a row the delete would cascade (an RSVP) does not refuse, and is
			// intact;
			// fails_when=the `created` scope checks run on the left-standing branch;
			// no_claim=the other cascade rows (one class, one switch)
			it("an RSVP row", async () => {
				const { guestId, membershipId } = await converted("Has RSVP");
				const [rsvp] = await testDb
					.insert(meetingAttendancePlan)
					.values({
						memberId: membershipId,
						meetingId: seed.meetingId,
						status: "coming",
					})
					.returning({ id: meetingAttendancePlan.id });
				if (!rsvp) throw new Error("no rsvp");
				await promote(membershipId);

				const res = await undo(guestId);

				expect(res.membershipDeleted).toBe(false);
				const [still] = await testDb
					.select({ id: meetingAttendancePlan.id })
					.from(meetingAttendancePlan)
					.where(eq(meetingAttendancePlan.id, rsvp.id));
				expect(still?.id).toBe(rsvp.id);
			});

			// protects=a speech made after the convert, on no moved slot, does not
			// refuse and is intact;
			// fails_when=the post-convert speech check runs on the left-standing branch;
			// no_claim=the delete path, which refuses (guest-pipeline)
			it("a speech made after the convert", async () => {
				const { guestId, membershipId, personId } = await converted("Spoke");
				const [speech] = await testDb
					.insert(speeches)
					.values({ personId, title: "Later" })
					.returning({ id: speeches.id });
				if (!speech) throw new Error("no speech");
				await promote(membershipId);

				const res = await undo(guestId);

				expect(res.membershipDeleted).toBe(false);
				const [still] = await testDb
					.select({ personId: speeches.personId })
					.from(speeches)
					.where(eq(speeches.id, speech.id));
				expect(still?.personId).toBe(personId);
			});

			// protects=a Pathways enrolment credited to this club does not refuse and is
			// intact;
			// fails_when=the enrolment check runs on the left-standing branch;
			// no_claim=an enrolment credited to another club
			it("a Pathways enrolment credited to this club", async () => {
				const { guestId, membershipId, personId } = await converted("Enrolled");
				const [path] = await testDb
					.insert(pathwaysPaths)
					.values({
						courseCode: `1698-${randomUUID().slice(0, 8)}`,
						name: "Path",
					})
					.returning({ id: pathwaysPaths.id });
				if (!path) throw new Error("no path");
				strayPaths.push(path.id);
				const [enrolment] = await testDb
					.insert(pathEnrollments)
					.values({ personId, pathId: path.id })
					.returning({ id: pathEnrollments.id });
				if (!enrolment) throw new Error("no enrolment");
				await testDb.insert(pathLevelProgress).values({
					enrollmentId: enrolment.id,
					level: 1,
					completed: 1,
					total: 1,
					approved: true,
					creditedClubId: seed.clubId,
				});
				await promote(membershipId);

				const res = await undo(guestId);

				expect(res.membershipDeleted).toBe(false);
				const [still] = await testDb
					.select({ id: pathEnrollments.id })
					.from(pathEnrollments)
					.where(eq(pathEnrollments.id, enrolment.id));
				expect(still?.id).toBe(enrolment.id);
			});
		});

		// ------------------------------------------------------------------
		// The refusals this branch keeps (finding 5)
		// ------------------------------------------------------------------

		describe("what still refuses", () => {
			// protects=each refusal below still holds once the member was edited, and
			// the undo writes nothing: these guard rows the undo would orphan or a
			// decision the undo must not take;
			// fails_when=the branch drops the refusal (the guest is detached from a
			// member who has dues, a term, a request, a linked guest or an account);
			// no_claim=their messages beyond equality with the shared constants
			it("dues", async () => {
				const { guestId, membershipId } = await converted("Dues");
				const [period] = await testDb
					.insert(duesPeriods)
					.values({
						clubId: seed.clubId,
						label: `Period ${randomUUID()}`,
						dueDate: new Date(),
					})
					.returning({ id: duesPeriods.id });
				if (!period) throw new Error("no period");
				await testDb.insert(memberDues).values({
					membershipId,
					duesPeriodId: period.id,
					status: "paid",
				});
				await promote(membershipId);

				expect(await refusalOf(guestId)).toBe(
					UNDO_MEMBER_HAS_HISTORY_MESSAGE("dues records"),
				);

				await expectNothingWritten(guestId, membershipId, 1);
			});

			it("an officer term", async () => {
				const { guestId, membershipId } = await converted("Officer");
				await testDb
					.insert(officerTerms)
					.values({ membershipId, position: "president", termEnd: null });
				await promote(membershipId);

				expect(await refusalOf(guestId)).toBe(
					UNDO_MEMBER_HAS_HISTORY_MESSAGE("an officer term"),
				);

				await expectNothingWritten(guestId, membershipId, 1);
			});

			it("a speech request", async () => {
				const { guestId, membershipId } = await converted("Requester");
				await testDb.insert(speechRequests).values({
					clubId: seed.clubId,
					membershipId,
					title: "An Ice Breaker",
					status: "open",
				});
				await promote(membershipId);

				expect(await refusalOf(guestId)).toBe(
					UNDO_MEMBER_HAS_HISTORY_MESSAGE("speech requests"),
				);

				await expectNothingWritten(guestId, membershipId, 1);
			});

			it("another guest linked to the membership", async () => {
				const { guestId, membershipId } = await converted("Converted First");
				const other = await seedGuest("Linked Second");
				await applyLinkGuestToMember({
					clubId: seed.clubId,
					guestId: other,
					memberId: membershipId,
					actorMemberId: seed.adminMemberId,
				});
				await promote(membershipId);

				expect(await refusalOf(guestId)).toBe(
					UNDO_OTHER_GUEST_LINKED_MESSAGE(["Linked Second"]),
				);

				// The link, the member_edit of the promotion and the link's own
				// `member_merge` row: nothing from the undo.
				await expectNothingWritten(guestId, membershipId, 1);
				expect((await guestRow(other))?.convertedMembershipId).toBe(
					membershipId,
				);
			});

			it("a signed-in account", async () => {
				const { guestId, membershipId, personId } =
					await converted("Has Account");
				await testDb
					.update(people)
					.set({ userId: seed.memberUserId })
					.where(eq(people.id, personId));
				await promote(membershipId);

				expect(await refusalOf(guestId)).toBe(UNDO_MEMBER_HAS_ACCOUNT_MESSAGE);

				await expectNothingWritten(guestId, membershipId, 1);
			});
		});

		// ------------------------------------------------------------------
		// The audit row's wording (finding 6)
		// ------------------------------------------------------------------

		describe("the audit record", () => {
			// protects=the undo's row carries its own `change`, so the feed can word it
			// as an undone conversion (it said "updated a member's details", false), and
			// none of the keys `membershipStatusEditedSince` counts as an admin edit;
			// fails_when=`change` or the guest name is dropped, or `after`/`endedAt`
			// appears on the row;
			// no_claim=the feed's SQL mapping (activity-format.test.ts words it)
			it("is a member_edit with its own change and no admin-edit keys", async () => {
				const { guestId, membershipId } = await converted("Audit Guest");
				await promote(membershipId);

				await undo(guestId);

				const rows = await testDb
					.select({ detail: activityLog.detail })
					.from(activityLog)
					.where(
						and(
							eq(activityLog.action, "member_edit"),
							eq(activityLog.targetId, membershipId),
						),
					)
					.orderBy(desc(activityLog.createdAt), desc(activityLog.id));
				const detail = rows[0]?.detail as Record<string, unknown>;
				expect(detail.change).toBe("guest_conversion_undone");
				expect(detail.name).toBe("Audit Guest");
				expect(detail).not.toHaveProperty("after");
				expect(detail).not.toHaveProperty("endedAt");
				const summary = formatActivity({
					id: "x",
					action: "member_edit",
					createdAt: new Date(),
					actorName: "Officer",
					targetType: "member",
					roleName: null,
					meetingId: null,
					meetingScheduledAt: null,
					subjectName: detail.name as string,
					fromName: null,
					change: detail.change as string,
					status: null,
					guestName: null,
					guestLink: false,
					unlinked: false,
				}).summary;
				expect(summary).not.toMatch(/updated/i);
			});

			// protects=a second undo, after the standing membership was re-converted
			// onto, is not mistaken for an admin edit by the first undo's row: the
			// lapse the wake-up recorded is put back;
			// fails_when=the row gains `after.status`/`endedAt` AND sorts at or after
			// the re-convert record (the second undo then leaves the member alone as
			// `changed_since`);
			// no_claim=the timestamps alone would also exclude it: the structural pin
			// above is the part that bites on the row's keys
			it("is not read as an admin edit by a second undo after a re-convert", async () => {
				const email = `second-${randomUUID()}@example.com`;
				const guestId = await seedGuest("Second Undo", { email });
				const first = await applyConvertGuestToMember({
					clubId: seed.clubId,
					guestId,
					actorMemberId: seed.adminMemberId,
				});
				strayPeople.push(first.personId);
				await applySetMemberStatus({
					clubId: seed.clubId,
					memberId: first.membershipId,
					status: "former",
					actorMemberId: seed.adminMemberId,
				});
				const one = await undo(guestId);
				expect(one.membershipDeleted).toBe(false);
				expect(one.statusLeftAs).toBe("former");

				const again = await applyConvertGuestToMember({
					clubId: seed.clubId,
					guestId,
					actorMemberId: seed.adminMemberId,
					confirmedEmail: email,
				});
				expect(again.membershipId).toBe(first.membershipId);
				const two = await undo(guestId);

				expect(two.statusLeftAs).toBeUndefined();
				const [m] = await testDb
					.select({ status: members.status })
					.from(members)
					.where(eq(members.id, first.membershipId));
				expect(m?.status).toBe("former");
			});
		});

		// ------------------------------------------------------------------
		// The re-convert the board really sends (finding 7)
		// ------------------------------------------------------------------

		describe("a re-convert the way the board sends it", () => {
			async function membershipsOf(personIds: string[]) {
				return testDb
					.select({ id: members.id, personId: members.personId })
					.from(members)
					.where(
						and(
							eq(members.clubId, seed.clubId),
							inArray(members.personId, personIds),
						),
					);
			}

			async function reconvert(
				guestId: string,
			): Promise<{ outcome: string; membershipId?: string }> {
				return applyConvertGuestToMember({
					clubId: seed.clubId,
					guestId,
					actorMemberId: seed.adminMemberId,
				}).then(
					(r) => {
						strayPeople.push(r.personId);
						return { outcome: "converted", membershipId: r.membershipId };
					},
					(e: Error) => ({ outcome: e.message }),
				);
			}

			// protects=PINS what a re-convert with NO confirmedEmail does for a
			// phone-only guest after a left-standing undo (the board sends no email for
			// one); see the assertion for the observed outcome;
			// fails_when=the outcome changes (it is the maintainer's decision, not
			// this test's);
			// no_claim=that the outcome is desirable
			it("phone-only guest", async () => {
				const guestId = await seedGuest("Phone Only", {
					phone: "+15555550111",
				});
				const first = await applyConvertGuestToMember({
					clubId: seed.clubId,
					guestId,
					actorMemberId: seed.adminMemberId,
				});
				strayPeople.push(first.personId);
				await promote(first.membershipId);
				await undo(guestId);

				const result = await reconvert(guestId);

				expect(result.outcome).toBe(PHONE_ONLY_OUTCOME);
				expect(
					(await membershipsOf([first.personId])).map((m) => m.id),
				).toEqual([first.membershipId]);
			});

			// protects=PINS the same for a guest whose Person carries a vouched email;
			// fails_when=the outcome changes;
			// no_claim=that the outcome is desirable
			it("guest whose Person has a vouched email", async () => {
				const email = `vouched-${randomUUID()}@example.com`;
				const guestId = await seedGuest("Vouched Email", { email });
				const first = await applyConvertGuestToMember({
					clubId: seed.clubId,
					guestId,
					actorMemberId: seed.adminMemberId,
				});
				strayPeople.push(first.personId);
				await promote(first.membershipId);
				await undo(guestId);

				const result = await reconvert(guestId);

				expect(result.outcome).toBe(VOUCHED_OUTCOME);
				expect(
					(await membershipsOf([first.personId])).map((m) => m.id),
				).toEqual([first.membershipId]);
			});
		});
	},
);

// Filled in from what the code does (see the PR body).
const PHONE_ONLY_OUTCOME = CONVERT_NAME_CLASH_MESSAGE;
const VOUCHED_OUTCOME = CONVERT_NAME_CLASH_MESSAGE;
