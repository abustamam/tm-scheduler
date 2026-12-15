/**
 * DB-backed tests for the branch of the guest-conversion undo that leaves the
 * membership STANDING (#1698): the conversion created it, an admin edited its
 * status, role or end date since, so the undo is a PURE DETACH. The guest goes
 * back to Following up; nothing on the member is written, moved or deleted, and
 * so no member-side refusal applies. The merge refusal is the one that still
 * does.
 *
 * Fixtures use the app's own writers where one exists (`applyConvertGuestToMember`,
 * `applySetMemberRole` / `applySetMemberStatus`, `openVote` + `castVote`,
 * `disqualifyCandidate`, `applyLinkGuestToMember`), and a REAL speaker role for
 * a slot a vote or a speech hangs off: a Timer slot with a vote on it is a state
 * production refuses.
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
	meetingCandidateDisqualifications,
	meetingVotes,
	memberDues,
	members,
	officerTerms,
	pathEnrollments,
	pathLevelProgress,
	pathwaysPaths,
	people,
	roleDefinitions,
	roleSlots,
	speeches,
	speechRequests,
	user,
} from "#/db/schema";
import { formatActivity } from "#/lib/activity-format";
import {
	CONVERT_NAME_CLASH_MESSAGE,
	UNDO_MEMBER_HAS_ACCOUNT_RESTORE_MESSAGE,
	UNDO_MEMBER_HAS_HISTORY_MESSAGE,
	UNDO_MEMBERSHIP_MERGED_MESSAGE,
} from "#/lib/guest-convert";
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
	applyLinkGuestToMember,
	applyUndoGuestConversion,
} = await import("#/server/guest-pipeline-logic");
const { applyMemberMerge, applySetMemberRole, applySetMemberStatus } =
	await import("#/server/members-logic");
const { castVote, disqualifyCandidate, openVote } = await import(
	"#/server/voting-logic"
);

describe.skipIf(!hasTestDb)(
	"undo guest conversion: the left-standing branch (#1698)",
	() => {
		let seed: SeededClub;
		let speakerRoleId: string;
		let strayPeople: string[] = [];
		let strayPaths: string[] = [];

		beforeEach(async () => {
			seed = await seedClub();
			strayPeople = [];
			strayPaths = [];
			// A real speaker role: a speech or a candidate vote can only hang off one.
			const [def] = await testDb
				.insert(roleDefinitions)
				.values({
					clubId: seed.clubId,
					name: "Speaker",
					category: "speaker",
					isSpeakerRole: true,
					sortOrder: 99,
				})
				.returning({ id: roleDefinitions.id });
			if (!def) throw new Error("Failed to seed speaker role");
			speakerRoleId = def.id;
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

		/**
		 * A guest converted through the real convert. With `withSpeaker` the guest
		 * first holds a speaker slot carrying a speech of their own, so the
		 * conversion moves the slot to the membership and re-owns the speech.
		 */
		async function converted(
			name: string,
			opts: {
				withSpeaker?: boolean;
				contact?: { email?: string; phone?: string };
			} = {},
		) {
			const guestId = await seedGuest(name, opts.contact);
			let slotId: string | null = null;
			let speechId: string | null = null;
			let loneSpeechId: string | null = null;
			if (opts.withSpeaker) {
				const [speech] = await testDb
					.insert(speeches)
					.values({ guestId, title: "Guest Ice Breaker" })
					.returning({ id: speeches.id });
				if (!speech) throw new Error("no speech");
				speechId = speech.id;
				const [slot] = await testDb
					.insert(roleSlots)
					.values({
						meetingId: seed.meetingId,
						roleDefinitionId: speakerRoleId,
						slotIndex: 0,
						assignedGuestId: guestId,
						speechId: speech.id,
						status: "claimed",
					})
					.returning({ id: roleSlots.id });
				if (!slot) throw new Error("no slot");
				slotId = slot.id;
				// A speech on no slot (a visiting speaker's imported history): the
				// conversion re-owns it too, and the speech-restore of a detach would
				// hand it back, since no slot pins it to the member.
				const [lone] = await testDb
					.insert(speeches)
					.values({ guestId, title: "Guest Imported Speech" })
					.returning({ id: speeches.id });
				if (!lone) throw new Error("no lone speech");
				loneSpeechId = lone.id;
			}
			const res = await applyConvertGuestToMember({
				clubId: seed.clubId,
				guestId,
				actorMemberId: seed.adminMemberId,
			});
			strayPeople.push(res.personId);
			return { guestId, slotId, speechId, loneSpeechId, ...res };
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

		async function refusalOf(guestId: string): Promise<string> {
			return undo(guestId).then(
				() => "",
				(e: Error) => e.message,
			);
		}

		async function memberRow(membershipId: string) {
			const [m] = await testDb
				.select()
				.from(members)
				.where(eq(members.id, membershipId));
			return m;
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

		async function speechOwner(speechId: string) {
			const [s] = await testDb
				.select({ personId: speeches.personId, guestId: speeches.guestId })
				.from(speeches)
				.where(eq(speeches.id, speechId));
			return s;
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

		/** Every activity row that targets the membership, newest first. */
		async function rowsAbout(membershipId: string) {
			return testDb
				.select({
					id: activityLog.id,
					action: activityLog.action,
					detail: activityLog.detail,
				})
				.from(activityLog)
				.where(
					and(
						eq(activityLog.clubId, seed.clubId),
						eq(activityLog.targetId, membershipId),
						inArray(activityLog.action, ["member_remove", "member_edit"]),
					),
				)
				.orderBy(desc(activityLog.createdAt), desc(activityLog.id));
		}

		// ------------------------------------------------------------------
		// a. each kind of edit: a pure detach, the member row untouched
		// ------------------------------------------------------------------

		describe("what an admin edit leaves behind", () => {
			// protects=an undo after the admin set the member former / inactive, or
			// changed the role leaving the member active, succeeds and is a PURE
			// DETACH: the member row is deep-equal before and after, the guest is
			// Following up with no pointer, the result says nothing was deleted and
			// moved no slot, and the one activity row is a `member_edit` with exactly
			// the keys below (no `after`, `endedAt`, `personId`, and no `member_remove`);
			// fails_when=the branch refuses again (the guest stuck at `joined`), writes
			// a member column, deletes the row, writes a `member_remove`, or drops or
			// adds a key on the record;
			// no_claim=the rows the member holds (the tests below)
			it.each([
				["set former", (id: string) => setStatus(id, "former"), "former"],
				["set inactive", (id: string) => setStatus(id, "inactive"), "inactive"],
				[
					"given a new role, still active",
					(id: string) => promote(id),
					"active",
				],
			])("%s", async (label, edit, expectedStatus) => {
				const { guestId, membershipId } = await converted(`Edited ${label}`);
				await edit(membershipId);
				const before = await memberRow(membershipId);
				const rowsBefore = await rowsAbout(membershipId);

				const res = await undo(guestId);

				expect(res).toEqual({
					ok: true,
					slotIds: [],
					membershipDeleted: false,
					statusLeftAs: expectedStatus,
				});
				expect(await memberRow(membershipId)).toEqual(before);
				expect(await guestRow(guestId)).toEqual({
					stage: "following_up",
					convertedMembershipId: null,
				});
				const rowsAfter = await rowsAbout(membershipId);
				expect(rowsAfter.filter((r) => r.action === "member_remove")).toEqual(
					[],
				);
				expect(rowsAfter).toHaveLength(rowsBefore.length + 1);
				const written = rowsAfter[0];
				expect(written?.action).toBe("member_edit");
				const detail = written?.detail as Record<string, unknown>;
				expect(Object.keys(detail).sort()).toEqual(
					[
						"change",
						"leftBecause",
						"membershipDeleted",
						"name",
						"slotIds",
						"statusLeftAs",
						"undoneGuestId",
					].sort(),
				);
				expect(detail).toEqual({
					change: "guest_conversion_undone",
					name: `Edited ${label}`,
					undoneGuestId: guestId,
					membershipDeleted: false,
					statusLeftAs: expectedStatus,
					leftBecause: "changed_since",
					slotIds: [],
				});
			});

			// protects=the row's `change` is what the feed words, so it reads as an
			// undone conversion and not as "updated a member's details" (false: nothing
			// on the member changed);
			// fails_when=`change` or the guest name is dropped from the record;
			// no_claim=the feed's SQL mapping from detail (activity-format.test.ts)
			it("is worded as an undone conversion in the feed", async () => {
				const { guestId, membershipId } = await converted("Feed Guest");
				await promote(membershipId);
				await undo(guestId);

				const detail = (await rowsAbout(membershipId))[0]?.detail as Record<
					string,
					unknown
				>;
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
				expect(summary).toContain("Feed Guest");
				expect(summary).not.toMatch(/updated/i);
			});
		});

		// ------------------------------------------------------------------
		// b. what the conversion moved stays with the member
		// ------------------------------------------------------------------

		describe("what the conversion moved to the member", () => {
			// protects=a speaker slot the conversion moved to the member is still the
			// member's after the undo (not the guest's, not Open), and the speech it
			// re-owned still belongs to the member's Person, still on that slot;
			// fails_when=the branch moves the slot or restores the speech back to the
			// guest again (what two review rounds traced seven findings to);
			// no_claim=the status edit path: going inactive releases slots by itself,
			// so a role edit is used here
			it("stays assigned to the member, and the speech stays theirs", async () => {
				const {
					guestId,
					membershipId,
					slotId,
					speechId,
					loneSpeechId,
					personId,
				} = await converted("Keeps Roles", { withSpeaker: true });
				await promote(membershipId);
				expect(await speechOwner(loneSpeechId as string)).toEqual({
					personId,
					guestId: null,
				});
				expect(await slotRow(slotId as string)).toEqual({
					assignedMemberId: membershipId,
					assignedGuestId: null,
					speechId,
				});
				expect(await speechOwner(speechId as string)).toEqual({
					personId,
					guestId: null,
				});

				const res = await undo(guestId);

				expect(res.slotIds).toEqual([]);
				expect(await slotRow(slotId as string)).toEqual({
					assignedMemberId: membershipId,
					assignedGuestId: null,
					speechId,
				});
				expect(await speechOwner(speechId as string)).toEqual({
					personId,
					guestId: null,
				});
				expect(await speechOwner(loneSpeechId as string)).toEqual({
					personId,
					guestId: null,
				});
				expect(await guestRow(guestId)).toEqual({
					stage: "following_up",
					convertedMembershipId: null,
				});
			});
		});

		// ------------------------------------------------------------------
		// c. nothing on the member refuses, and every row is intact
		// ------------------------------------------------------------------

		describe("a member who holds something does not stop the detach", () => {
			interface Case {
				label: string;
				/** Arranged after the conversion and the admin's edit. Returns the
				 *  assertion that the row is intact after the undo. */
				arrange: (c: {
					guestId: string;
					membershipId: string;
					personId: string;
					slotId: string | null;
				}) => Promise<() => Promise<void>>;
			}

			async function putOnBallot(membershipId: string) {
				await openVote({
					meetingId: seed.meetingId,
					category: "best_speaker",
					actorMemberId: seed.adminMemberId,
					clubId: seed.clubId,
				});
				return {
					cast: () =>
						castVote({
							meetingId: seed.meetingId,
							category: "best_speaker",
							voter: { kind: "member", id: seed.memberId },
							candidate: { kind: "member", id: membershipId },
						}),
				};
			}

			const cases: Case[] = [
				{
					label: "a signed-in account",
					arrange: async ({ personId }) => {
						await testDb
							.update(people)
							.set({ userId: seed.memberUserId })
							.where(eq(people.id, personId));
						return async () => {
							const [p] = await testDb
								.select({ userId: people.userId })
								.from(people)
								.where(eq(people.id, personId));
							expect(p?.userId).toBe(seed.memberUserId);
						};
					},
				},
				{
					label: "dues",
					arrange: async ({ membershipId }) => {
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
						return async () => {
							const rows = await testDb
								.select({ s: memberDues.status })
								.from(memberDues)
								.where(eq(memberDues.membershipId, membershipId));
							expect(rows).toEqual([{ s: "paid" }]);
						};
					},
				},
				{
					label: "an officer term",
					arrange: async ({ membershipId }) => {
						await testDb.insert(officerTerms).values({
							membershipId,
							position: "president",
							termEnd: null,
						});
						return async () => {
							const rows = await testDb
								.select({ p: officerTerms.position })
								.from(officerTerms)
								.where(eq(officerTerms.membershipId, membershipId));
							expect(rows).toEqual([{ p: "president" }]);
						};
					},
				},
				{
					label: "a speech request",
					arrange: async ({ membershipId }) => {
						await testDb.insert(speechRequests).values({
							clubId: seed.clubId,
							membershipId,
							title: "An Ice Breaker",
							status: "open",
						});
						return async () => {
							const rows = await testDb
								.select({ t: speechRequests.title })
								.from(speechRequests)
								.where(eq(speechRequests.membershipId, membershipId));
							expect(rows).toEqual([{ t: "An Ice Breaker" }]);
						};
					},
				},
				{
					label: "an extra role slot the conversion did not move",
					arrange: async ({ membershipId }) => {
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
						return async () => {
							expect((await slotRow(extra.id))?.assignedMemberId).toBe(
								membershipId,
							);
						};
					},
				},
				{
					label: "a row the delete would cascade (an RSVP)",
					arrange: async ({ membershipId }) => {
						const [rsvp] = await testDb
							.insert(meetingAttendancePlan)
							.values({
								memberId: membershipId,
								meetingId: seed.meetingId,
								status: "coming",
							})
							.returning({ id: meetingAttendancePlan.id });
						if (!rsvp) throw new Error("no rsvp");
						return async () => {
							const rows = await testDb
								.select({ id: meetingAttendancePlan.id })
								.from(meetingAttendancePlan)
								.where(eq(meetingAttendancePlan.id, rsvp.id));
							expect(rows).toEqual([{ id: rsvp.id }]);
						};
					},
				},
				{
					label: "a candidate vote on a ballot with no recorded award",
					arrange: async ({ membershipId, slotId }) => {
						const ballot = await putOnBallot(membershipId);
						await ballot.cast();
						const [before] = await testDb
							.select({ c: meetingVotes.candidateMemberId })
							.from(meetingVotes)
							.where(eq(meetingVotes.voterMemberId, seed.memberId));
						expect(before?.c).toBe(membershipId);
						return async () => {
							const rows = await testDb
								.select({ c: meetingVotes.candidateMemberId })
								.from(meetingVotes)
								.where(eq(meetingVotes.voterMemberId, seed.memberId));
							// The vote still names the member, and the member still holds
							// the slot that makes them a candidate.
							expect(rows).toEqual([{ c: membershipId }]);
							expect((await slotRow(slotId as string))?.assignedMemberId).toBe(
								membershipId,
							);
						};
					},
				},
				{
					label: "a candidate disqualification on an undecided ballot",
					arrange: async ({ membershipId }) => {
						await disqualifyCandidate({
							meetingId: seed.meetingId,
							clubId: seed.clubId,
							category: "best_speaker",
							candidate: { kind: "member", id: membershipId },
							reason: "Was not in the room.",
							actorMemberId: seed.adminMemberId,
						});
						return async () => {
							const rows = await testDb
								.select({
									c: meetingCandidateDisqualifications.candidateMemberId,
								})
								.from(meetingCandidateDisqualifications)
								.where(
									eq(
										meetingCandidateDisqualifications.candidateMemberId,
										membershipId,
									),
								);
							expect(rows).toEqual([{ c: membershipId }]);
						};
					},
				},
				{
					label: "a speech made after the convert, on a speaker slot",
					arrange: async ({ membershipId, personId }) => {
						const [speech] = await testDb
							.insert(speeches)
							.values({ personId, title: "After the convert" })
							.returning({ id: speeches.id });
						if (!speech) throw new Error("no speech");
						const [slot] = await testDb
							.insert(roleSlots)
							.values({
								meetingId: seed.meetingId,
								roleDefinitionId: speakerRoleId,
								slotIndex: 1,
								assignedMemberId: membershipId,
								speechId: speech.id,
								status: "claimed",
							})
							.returning({ id: roleSlots.id });
						if (!slot) throw new Error("no slot");
						return async () => {
							expect(await speechOwner(speech.id)).toEqual({
								personId,
								guestId: null,
							});
							expect(await slotRow(slot.id)).toEqual({
								assignedMemberId: membershipId,
								assignedGuestId: null,
								speechId: speech.id,
							});
						};
					},
				},
				{
					label: "a Pathways enrolment credited to this club",
					arrange: async ({ personId }) => {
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
						return async () => {
							const rows = await testDb
								.select({ id: pathEnrollments.id })
								.from(pathEnrollments)
								.where(eq(pathEnrollments.id, enrolment.id));
							expect(rows).toEqual([{ id: enrolment.id }]);
						};
					},
				},
				{
					label: "another guest linked to the membership",
					arrange: async ({ membershipId }) => {
						const other = await seedGuest("Linked Second");
						await applyLinkGuestToMember({
							clubId: seed.clubId,
							guestId: other,
							memberId: membershipId,
							actorMemberId: seed.adminMemberId,
						});
						return async () => {
							expect((await guestRow(other))?.convertedMembershipId).toBe(
								membershipId,
							);
						};
					},
				},
			];

			// protects=each member-side refusal the delete path makes is NOT made when
			// the undo only detaches: the undo succeeds, the member row is deep-equal
			// before and after, the member still holds the slot the conversion moved,
			// and the case's own row is intact (a ballot vote still names the member);
			// fails_when=any one refusal (account, dues, officer term, speech request,
			// extra slot, a cascade check, the ballot check, a post-convert speech, an
			// enrolment, another linked guest) runs on the left-standing branch, or the
			// branch writes anything of the member;
			// no_claim=that the delete path still refuses these (guest-pipeline,
			// guest-undo-cascade, guest-undo-votes)
			it.each(cases)("$label", async ({ arrange }) => {
				const { guestId, membershipId, personId, slotId } = await converted(
					"Holds Things",
					{ withSpeaker: true },
				);
				await promote(membershipId);
				const intact = await arrange({
					guestId,
					membershipId,
					personId,
					slotId,
				});
				const before = await memberRow(membershipId);

				const res = await undo(guestId);

				expect(res.membershipDeleted).toBe(false);
				expect(res.slotIds).toEqual([]);
				expect(await memberRow(membershipId)).toEqual(before);
				expect((await guestRow(guestId))?.convertedMembershipId).toBeNull();
				expect((await slotRow(slotId as string))?.assignedMemberId).toBe(
					membershipId,
				);
				await intact();
			});
		});

		// ------------------------------------------------------------------
		// d. a merge still refuses, edited or not
		// ------------------------------------------------------------------

		describe("a merged membership that was also edited", () => {
			// protects=the merge refusal still runs first on the created path: a
			// membership an older member was merged into, and an admin then edited,
			// refuses with the merged message and writes nothing (it did not fall into
			// the detach and leave the merged member standing under a Following-up guest);
			// fails_when=the edited-since read (and its return) comes before the merge
			// check;
			// no_claim=the other merge direction (guest-undo-after-change)
			it("refuses with the merged message and writes nothing", async () => {
				const { guestId, membershipId } = await converted("Merged And Edited");
				const [p] = await testDb
					.insert(people)
					.values({ name: "Older Member" })
					.returning({ id: people.id });
				if (!p) throw new Error("Failed to seed person");
				strayPeople.push(p.id);
				const [older] = await testDb
					.insert(members)
					.values({
						clubId: seed.clubId,
						personId: p.id,
						name: "Older Member",
						joinedAt: new Date("2019-03-01T00:00:00Z"),
					})
					.returning({ id: members.id });
				if (!older) throw new Error("Failed to seed older member");
				await applyMemberMerge({
					clubId: seed.clubId,
					keeperId: membershipId,
					absorbedId: older.id,
					actorMemberId: seed.adminMemberId,
				});
				await promote(membershipId);
				const before = await memberRow(membershipId);
				const rowsBefore = await rowsAbout(membershipId);

				expect(await refusalOf(guestId)).toBe(UNDO_MEMBERSHIP_MERGED_MESSAGE);

				expect(await memberRow(membershipId)).toEqual(before);
				expect((await guestRow(guestId))?.convertedMembershipId).toBe(
					membershipId,
				);
				expect(await rowsAbout(membershipId)).toEqual(rowsBefore);
			});
		});

		// ------------------------------------------------------------------
		// f. the left-standing row is not an admin edit; a re-convert
		// ------------------------------------------------------------------

		describe("after a left-standing undo", () => {
			// protects=a second undo, after the standing membership was re-converted
			// onto, is not mistaken for an admin edit by the first undo's row: the
			// lapse the wake-up recorded is put back;
			// fails_when=the row gains `after.status`/`endedAt` AND sorts at or after
			// the re-convert record (the second undo then leaves the member alone as
			// `changed_since`);
			// no_claim=the timestamps alone would also exclude it: the row's keys,
			// pinned above, are the part that bites
			it("a second undo is not read as an admin edit because of the first undo's row", async () => {
				const email = `second-${randomUUID()}@example.com`;
				const guestId = await seedGuest("Second Undo", { email });
				const first = await applyConvertGuestToMember({
					clubId: seed.clubId,
					guestId,
					actorMemberId: seed.adminMemberId,
				});
				strayPeople.push(first.personId);
				await setStatus(first.membershipId, "former");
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
			// one): refused with the name-clash message, and no second membership for
			// the Person;
			// fails_when=the outcome changes (the maintainer's decision, not this
			// test's);
			// no_claim=that the outcome is desirable
			it("PINS: a phone-only guest re-converted from the board is refused, one membership", async () => {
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

				expect(result.outcome).toBe(CONVERT_NAME_CLASH_MESSAGE);
				expect(
					(await membershipsOf([first.personId])).map((m) => m.id),
				).toEqual([first.membershipId]);
			});

			// protects=PINS the same for a guest whose Person carries a vouched email;
			// fails_when=the outcome changes;
			// no_claim=that the outcome is desirable
			it("PINS: a guest whose Person has a vouched email is refused too, one membership", async () => {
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

				expect(result.outcome).toBe(CONVERT_NAME_CLASH_MESSAGE);
				expect(
					(await membershipsOf([first.personId])).map((m) => m.id),
				).toEqual([first.membershipId]);
			});
		});
	},
);

/**
 * The same idea for a REUSED membership (#1841). The history refusals (dues, an
 * officer term, speech requests, changed recorded slots) guard writes the undo
 * makes to the membership. On the leave-alone branches (`not_active`,
 * `changed_since`, `other_guest`) the undo writes none, so none of them applies;
 * where the restore runs they still do. The #1753 guard (a speech request
 * scheduled into a slot the conversion moved) stays on every path that moves
 * slots back.
 */
describe.skipIf(!hasTestDb)(
	"undo of a woken reuse: refusals only where the undo writes the membership (#1841)",
	() => {
		let seed: SeededClub;
		let speakerRoleId: string;
		let strayPeople: string[] = [];

		beforeEach(async () => {
			seed = await seedClub();
			strayPeople = [];
			const [def] = await testDb
				.insert(roleDefinitions)
				.values({
					clubId: seed.clubId,
					name: "Speaker",
					category: "speaker",
					isSpeakerRole: true,
					sortOrder: 99,
				})
				.returning({ id: roleDefinitions.id });
			if (!def) throw new Error("Failed to seed speaker role");
			speakerRoleId = def.id;
		});

		afterEach(async () => {
			await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
			if (strayPeople.length > 0) {
				await testDb.delete(people).where(inArray(people.id, strayPeople));
			}
		});

		type Branch = "not_active" | "changed_since" | "other_guest" | "restore";

		/** An inactive member, woken by a real convert, whose guest held two slots. */
		async function woken() {
			const email = `wake-${randomUUID()}@example.com`;
			const [p] = await testDb
				.insert(people)
				.values({ name: "Woken Reuse", email })
				.returning({ id: people.id });
			if (!p) throw new Error("person");
			strayPeople.push(p.id);
			const [m] = await testDb
				.insert(members)
				.values({
					clubId: seed.clubId,
					personId: p.id,
					name: "Woken Reuse",
					status: "inactive",
				})
				.returning({ id: members.id });
			if (!m) throw new Error("member");
			const [g] = await testDb
				.insert(guests)
				.values(
					await withGuestPerson(
						{ clubId: seed.clubId, name: "Woken Reuse", email },
						testDb,
					),
				)
				.returning({ id: guests.id });
			if (!g) throw new Error("guest");
			const slotIds: string[] = [];
			for (const slotIndex of [0, 1]) {
				const [sl] = await testDb
					.insert(roleSlots)
					.values({
						meetingId: seed.meetingId,
						roleDefinitionId: speakerRoleId,
						slotIndex,
						assignedGuestId: g.id,
						status: "claimed",
					})
					.returning({ id: roleSlots.id });
				if (!sl) throw new Error("slot");
				slotIds.push(sl.id);
			}
			await applyConvertGuestToMember({
				clubId: seed.clubId,
				guestId: g.id,
				actorMemberId: seed.adminMemberId,
				confirmedEmail: email,
			});
			return {
				membershipId: m.id,
				personId: p.id,
				guestId: g.id,
				slotA: slotIds[0] as string,
				slotB: slotIds[1] as string,
			};
		}

		/** Put the woken membership on one of the branches. */
		async function arrange(
			branch: Branch,
			c: { membershipId: string; personId: string },
		) {
			const set = (status: "active" | "inactive" | "former") =>
				applySetMemberStatus({
					clubId: seed.clubId,
					memberId: c.membershipId,
					status,
					actorMemberId: seed.adminMemberId,
				});
			if (branch === "not_active") await set("former");
			if (branch === "changed_since") {
				await set("former");
				await set("active");
			}
			if (branch === "other_guest") {
				await testDb.insert(guests).values(
					await withGuestPerson(
						{
							clubId: seed.clubId,
							name: "Other Guest",
							email: `other-${randomUUID()}@example.com`,
							stage: "joined",
							convertedMembershipId: c.membershipId,
						},
						testDb,
					),
				);
			}
		}

		const undo = (guestId: string) =>
			applyUndoGuestConversion({
				clubId: seed.clubId,
				guestId,
				actorMemberId: seed.adminMemberId,
			});

		async function memberRow(id: string) {
			const [m] = await testDb.select().from(members).where(eq(members.id, id));
			return m;
		}
		async function guestRow(id: string) {
			const [g] = await testDb
				.select({
					stage: guests.stage,
					convertedMembershipId: guests.convertedMembershipId,
				})
				.from(guests)
				.where(eq(guests.id, id));
			return g;
		}
		async function slotRow(id: string) {
			const [s] = await testDb
				.select({
					assignedMemberId: roleSlots.assignedMemberId,
					assignedGuestId: roleSlots.assignedGuestId,
				})
				.from(roleSlots)
				.where(eq(roleSlots.id, id));
			return s;
		}

		const history: {
			label: string;
			message: string;
			add: (membershipId: string) => Promise<void>;
		}[] = [
			{
				label: "a dues row",
				message: UNDO_MEMBER_HAS_HISTORY_MESSAGE("dues records"),
				add: async (membershipId) => {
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
				},
			},
			{
				label: "a closed officer term",
				message: UNDO_MEMBER_HAS_HISTORY_MESSAGE("an officer term"),
				add: async (membershipId) => {
					await testDb.insert(officerTerms).values({
						membershipId,
						position: "president",
						termStart: new Date("2020-01-01"),
						termEnd: new Date("2020-12-31"),
					});
				},
			},
			{
				label: "a speech request in no moved slot",
				message: UNDO_MEMBER_HAS_HISTORY_MESSAGE("speech requests"),
				add: async (membershipId) => {
					await testDb.insert(speechRequests).values({
						clubId: seed.clubId,
						membershipId,
						title: "An Ice Breaker",
						status: "open",
					});
				},
			},
		];

		const leaveAlone = ["not_active", "changed_since", "other_guest"] as const;

		describe.each(leaveAlone)("on %s", (branch) => {
			it.each(
				history,
			)("detaches with $label, the membership untouched", async ({ add }) => {
				const c = await woken();
				await arrange(branch, c);
				await add(c.membershipId);
				const before = await memberRow(c.membershipId);

				// Awaited bare: a regression throws the refusal into the report.
				const res = await undo(c.guestId);

				expect(res.membershipDeleted).toBe(false);
				expect(await memberRow(c.membershipId)).toEqual(before);
				const g = await guestRow(c.guestId);
				expect(g?.stage).toBe("following_up");
				expect(g?.convertedMembershipId).toBeNull();
			});

			it("keeps a recorded slot the member made their own, and returns the rest", async () => {
				const c = await woken();
				await arrange(branch, c);
				// A slot the member holds that is no longer as convert left it: a
				// speech of theirs on it. (Ending the membership released the slots,
				// so put the member back on this one directly.)
				const [sp] = await testDb
					.insert(speeches)
					.values({ personId: c.personId, title: "Member's Own" })
					.returning({ id: speeches.id });
				if (!sp) throw new Error("speech");
				await testDb
					.update(roleSlots)
					.set({
						assignedMemberId: c.membershipId,
						assignedGuestId: null,
						speechId: sp.id,
						status: "claimed",
					})
					.where(eq(roleSlots.id, c.slotB));
				const before = await memberRow(c.membershipId);

				const res = await undo(c.guestId);

				expect(res.membershipDeleted).toBe(false);
				expect(await memberRow(c.membershipId)).toEqual(before);
				expect((await slotRow(c.slotB))?.assignedMemberId).toBe(c.membershipId);
				expect((await slotRow(c.slotB))?.assignedGuestId).toBeNull();
				// Slot A went back to the guest only where nothing released it first.
				expect((await slotRow(c.slotA))?.assignedMemberId).toBeNull();
				expect((await slotRow(c.slotA))?.assignedGuestId).toBe(
					branch === "other_guest" ? c.guestId : null,
				);
				expect((await guestRow(c.guestId))?.stage).toBe("following_up");
			});

			it("still refuses a speech request scheduled into a slot the conversion moved (#1753)", async () => {
				const c = await woken();
				await arrange(branch, c);
				await testDb.insert(speechRequests).values({
					clubId: seed.clubId,
					membershipId: c.membershipId,
					title: "Scheduled Speech",
					status: "scheduled",
					scheduledSlotId: c.slotA,
				});
				const before = await memberRow(c.membershipId);
				const guestBefore = await guestRow(c.guestId);

				await expect(undo(c.guestId)).rejects.toThrow(
					UNDO_MEMBER_HAS_HISTORY_MESSAGE("speech requests"),
				);

				// Nothing written: the guest keeps whatever stage the branch left it at.
				expect(await memberRow(c.membershipId)).toEqual(before);
				expect(await guestRow(c.guestId)).toEqual(guestBefore);
				expect((await guestRow(c.guestId))?.convertedMembershipId).toBe(
					c.membershipId,
				);
			});
		});

		describe("where the restore runs", () => {
			it.each(history)("still refuses with $label", async ({
				add,
				message,
			}) => {
				const c = await woken();
				await arrange("restore", c);
				await add(c.membershipId);
				const before = await memberRow(c.membershipId);

				await expect(undo(c.guestId)).rejects.toThrow(message);

				expect(await memberRow(c.membershipId)).toEqual(before);
				expect((await guestRow(c.guestId))?.convertedMembershipId).toBe(
					c.membershipId,
				);
			});

			it("still refuses a recorded slot changed since the convert", async () => {
				const c = await woken();
				const [sp] = await testDb
					.insert(speeches)
					.values({ personId: c.personId, title: "Member's Own" })
					.returning({ id: speeches.id });
				if (!sp) throw new Error("speech");
				await testDb
					.update(roleSlots)
					.set({ speechId: sp.id })
					.where(eq(roleSlots.id, c.slotB));

				await expect(undo(c.guestId)).rejects.toThrow(
					UNDO_MEMBER_HAS_HISTORY_MESSAGE("roles"),
				);
			});
		});

		it("still refuses a signed-in member on other_guest with the account message", async () => {
			const c = await woken();
			const userId = randomUUID();
			await testDb.insert(user).values({
				id: userId,
				name: "Woken Reuse",
				email: `acct-${userId}@test.example`,
				emailVerified: true,
			});
			await testDb
				.update(people)
				.set({ userId })
				.where(eq(people.id, c.personId));
			await arrange("other_guest", c);

			try {
				await expect(undo(c.guestId)).rejects.toThrow(
					UNDO_MEMBER_HAS_ACCOUNT_RESTORE_MESSAGE,
				);
			} finally {
				await testDb
					.update(people)
					.set({ userId: null })
					.where(eq(people.id, c.personId));
				await testDb.delete(user).where(eq(user.id, userId));
			}
		});
	},
);
