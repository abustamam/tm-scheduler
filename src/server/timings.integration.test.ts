/**
 * DB-backed tests for recording the Timer's measured times (#730).
 *
 * The write is a session-less path that mints a row and decides who may
 * overwrite another person's record, so most of what is here is the LADDER and
 * the FLOOR rather than the happy path. Three things are only observable
 * against a real Postgres and are asserted for that reason: the upsert actually
 * updating rather than erroring on the unique index, the non-negative check
 * constraint, and both cascades.
 *
 * `recordMeetingTiming` is a plain seam rather than the `createServerFn`,
 * which is what makes any of this reachable at all — a handler cannot be
 * invoked from vitest (CODING_STANDARDS, "WRITES are closed too"). What the
 * handler contributes on top is pinned by `timings-authz.guard.test.ts`.
 *
 * Run with:
 *   TEST_DATABASE_URL=postgresql://dev:dev@localhost:5432/tm_test \
 *     bunx vitest run src/server/timings.integration.test.ts
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	clubs,
	guests,
	meetingAttendance,
	meetingAttendancePlan,
	meetings,
	meetingTimings,
	members,
	roleDefinitions,
	roleSlots,
	speeches,
	tableTopicsSpeakers,
	user,
} from "#/db/schema";
import { CLUB_ARCHIVED_MESSAGE } from "#/lib/club-archive";
import { timingVerdict } from "#/lib/timing-verdict";
import {
	cleanup,
	hasTestDb,
	openBlockingTx,
	type SeededClub,
	seedClub,
	seedPerson,
	testDb,
	waitForLockWait,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

/**
 * The officer arm reads the SESSION off the current request, which vitest has
 * none of — `getSessionUser` catches the missing context and returns null, so
 * without these two mocks every case here would silently be an anonymous one
 * and the officer tests would prove nothing. Mocked at the LIBRARY boundary, so
 * `requireClubRole` / `requireMembership` stay real and run against real rows;
 * what is faked is only the cookie → session lookup a test process cannot have.
 */
let sessionUserId: string | null = null;
/** One stable object, because the impersonation marker is keyed on identity. */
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

const { collapseMemberships } = await import("./membership-collapse-logic");
const {
	addTableTopicsSpeakerAsTimer,
	listTableTopicsSpeakersForTimer,
	MEETING_CANCELLED_MESSAGE,
	moveTableTopicsSpeakerAsTimer,
	recordMeetingTiming,
	removeTableTopicsSpeakerAsTimer,
	SPEAKER_NOT_ON_MEETING_MESSAGE,
	SPEAKER_PAST_END_MESSAGE,
	TIMING_NOT_PERMITTED_MESSAGE,
	TIMING_OVERWRITE_MESSAGE,
} = await import("./timings-logic");
const { MAX_TABLE_TOPICS_SPEAKERS, TABLE_TOPICS_CAP_MESSAGE } = await import(
	"#/lib/table-topics-timer-speakers"
);
const { createGuestRecord } = await import("./guests-logic");
const { loadMinutes } = await import("./minutes-logic");
const { loadActivity } = await import("./activity-feed-logic");
const { formatActivity } = await import("#/lib/activity-format");

const MARKS = { green: 5, yellow: 6, red: 7 };

/** Add a role definition + one slot to the seeded meeting, and return the slot
 *  id. Every argument has a case behind it: the KEY separates a renamed
 *  standard role from a club-invented look-alike, and the two columns are what
 *  `isTimeableRole` reads. */
async function addSlot(
	club: SeededClub,
	spec: {
		name: string;
		key?: string | null;
		category: "leadership" | "speaker" | "evaluator" | "functionary";
		isSpeakerRole?: boolean;
		assignedMemberId?: string | null;
		assignedGuestId?: string | null;
		sortOrder?: number;
	},
): Promise<string> {
	const [def] = await testDb
		.insert(roleDefinitions)
		.values({
			clubId: club.clubId,
			name: spec.name,
			key: spec.key ?? null,
			category: spec.category,
			isSpeakerRole: spec.isSpeakerRole ?? false,
			sortOrder: spec.sortOrder ?? 100,
		})
		.returning({ id: roleDefinitions.id });
	const [slot] = await testDb
		.insert(roleSlots)
		.values({
			meetingId: club.meetingId,
			roleDefinitionId: def.id,
			status:
				spec.assignedMemberId || spec.assignedGuestId ? "claimed" : "open",
			assignedMemberId: spec.assignedMemberId ?? null,
			assignedGuestId: spec.assignedGuestId ?? null,
		})
		.returning({ id: roleSlots.id });
	return slot.id;
}

/** An extra active roster member. Every membership needs a Person (ADR-0008). */
async function addMember(clubId: string, name: string): Promise<string> {
	const personId = await seedPerson({ name });
	const [m] = await testDb
		.insert(members)
		.values({ clubId, personId, name })
		.returning({ id: members.id });
	return m.id;
}

const rowFor = async (slotId: string) =>
	(
		await testDb
			.select()
			.from(meetingTimings)
			.where(eq(meetingTimings.slotId, slotId))
	)[0];

describe.skipIf(!hasTestDb)("recording a measured time", () => {
	let club: SeededClub;
	/** The member holding this meeting's Timer slot. */
	let timerMemberId: string;
	let tmodMemberId: string;
	let strangerMemberId: string;
	let speakerSlotId: string;
	const extraUsers: string[] = [];

	beforeEach(async () => {
		sessionUserId = null;
		club = await seedClub();
		timerMemberId = await addMember(club.clubId, "Tarek the Timer");
		tmodMemberId = await addMember(club.clubId, "Tomas the Toastmaster");
		strangerMemberId = await addMember(club.clubId, "Sam Somebody");
		// `seedClub` already made a "Timer" role definition and one OPEN slot for
		// it; give the Timer their own KEYED slot so the resolver's key pass is
		// what admits them rather than the seed's name-only row.
		await addSlot(club, {
			name: "Timer",
			key: "timer",
			category: "functionary",
			assignedMemberId: timerMemberId,
			sortOrder: 60,
		});
		await addSlot(club, {
			name: "Toastmaster of the Day",
			key: "toastmaster_of_the_day",
			category: "leadership",
			assignedMemberId: tmodMemberId,
			sortOrder: 10,
		});
		speakerSlotId = await addSlot(club, {
			name: "Speaker",
			key: "speaker",
			category: "speaker",
			isSpeakerRole: true,
			sortOrder: 30,
		});
	});

	afterEach(async () => {
		await cleanup(club.clubId, [club.adminUserId, club.memberUserId]);
		for (const id of extraUsers.splice(0)) {
			await testDb.delete(user).where(eq(user.id, id));
		}
	});

	// -----------------------------------------------------------------------
	// The write itself
	// -----------------------------------------------------------------------

	it("the minutes load carries the stored yellow mark on a slot row (#1771)", async () => {
		// protects=loadMinutes selects markYellow for a slot row, so the minutes page and PDF can name the card; fails_when=the slot arm drops markYellow from its select; no_claim=the pill colours (timing-band.test.ts)
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			marks: MARKS,
			claimedActorMemberId: timerMemberId,
		});
		const minutes = await loadMinutes(club.meetingId);
		const row = minutes.timings?.find((t) => t.slotId === speakerSlotId);
		expect(row?.markGreen).toBe(5);
		expect(row?.markYellow).toBe(6);
		expect(row?.markRed).toBe(7);
	});

	it("records whole seconds and a COPY of the marks in force", async () => {
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			marks: MARKS,
			claimedActorMemberId: timerMemberId,
		});
		const row = await rowFor(speakerSlotId);
		expect(row.elapsedSeconds).toBe(371);
		expect(row.markGreen).toBe(5);
		expect(row.markYellow).toBe(6);
		expect(row.markRed).toBe(7);
		expect(row.meetingId).toBe(club.meetingId);
		expect(row.recordedByMemberId).toBe(timerMemberId);
	});

	it("a second recording UPDATES the row rather than inserting a second", async () => {
		// The unique index alone only proves the second insert FAILS. What makes
		// the Timer able to correct their own mis-stop is the upsert naming
		// `slot_id` as its conflict target — stated explicitly in the write.
		for (const seconds of [371, 400]) {
			await recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: seconds,
				marks: MARKS,
				claimedActorMemberId: timerMemberId,
			});
		}
		const rows = await testDb
			.select()
			.from(meetingTimings)
			.where(eq(meetingTimings.slotId, speakerSlotId));
		expect(rows).toHaveLength(1);
		expect(rows[0].elapsedSeconds).toBe(400);
	});

	it("a correction with no marks leaves the stored window untouched", async () => {
		// The officer's minutes-screen correction fixes the NUMBER. Rewriting the
		// window here would let a typo fix silently re-decide whether the speech
		// qualified.
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			marks: MARKS,
			claimedActorMemberId: timerMemberId,
		});
		sessionUserId = club.adminUserId;
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 400,
		});
		const row = await rowFor(speakerSlotId);
		expect(row.elapsedSeconds).toBe(400);
		expect(row.markGreen).toBe(5);
		expect(row.markRed).toBe(7);
	});

	it("rejects a negative duration at the database", async () => {
		// The validator bounds it at the edge; this is the floor underneath, and
		// it matters because the write takes a number off a public request.
		//
		// The CONSTRAINT NAME is asserted, not merely "it threw": drizzle's
		// wrapper message names the failed query and nothing else, so a plain
		// `rejects.toThrow()` here would also pass for a not-null violation, a
		// bad FK, or a typo'd column — every reason except the one this test is
		// about. The pg error hangs off `cause`.
		const err = await testDb
			.insert(meetingTimings)
			.values({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: -1,
				grantedVia: "self",
			})
			.then(
				() => null,
				(e: unknown) => e,
			);
		expect(err, "a negative duration must not insert").not.toBeNull();
		const cause = (err as { cause?: { constraint?: string } }).cause;
		expect(cause?.constraint).toBe("meeting_timings_elapsed_nonneg");
	});

	it("granted_via only ever holds one of the three arms", async () => {
		await expect(
			testDb.execute(
				`insert into meeting_timings (meeting_id, slot_id, elapsed_seconds, granted_via)
				 values ('${club.meetingId}', '${speakerSlotId}', 10, 'chairman')`,
			),
		).rejects.toThrow();
	});

	// -----------------------------------------------------------------------
	// WHAT may be recorded against
	// -----------------------------------------------------------------------

	it("refuses the Table Topics segment with a NAMED error, not an authz failure", async () => {
		// The trap. That row IS slot-backed — the Table Topics MASTER's — so a
		// naive write type-checks, inserts cleanly, and stores one number for a
		// segment with four to eight speakers, attributed to whoever asked the
		// questions. The refusal has to name the role, because "you're not
		// allowed" would send the Timer looking for a permissions problem.
		const ttm = await addSlot(club, {
			name: "Table Topics Master",
			key: "table_topics_master",
			category: "leadership",
			sortOrder: 20,
		});
		await expect(
			recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: ttm,
				elapsedSeconds: 120,
				marks: MARKS,
				claimedActorMemberId: timerMemberId,
			}),
		).rejects.toThrow(/Table Topics Master/);
		expect(await rowFor(ttm)).toBeUndefined();
	});

	it("accepts a CONTEST speech, which a hand-written key list would have refused", async () => {
		// `contestant_prepared` is the contest template's only `isSpeakerRole`
		// def, its beat carries hardcoded marks AND a stated qualifying window,
		// and it fans out one row per slot — so it reaches this write with a real
		// `slotId`, on the one meeting shape where the window is the
		// disqualification rule rather than a courtesy.
		const contestant = await addSlot(club, {
			name: "Contestant",
			key: "contestant_prepared",
			category: "speaker",
			isSpeakerRole: true,
			sortOrder: 70,
		});
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: contestant,
			elapsedSeconds: 400,
			marks: { green: 5, yellow: 6, red: 7 },
			claimedActorMemberId: timerMemberId,
		});
		expect((await rowFor(contestant)).elapsedSeconds).toBe(400);
	});

	it("accepts an EVALUATOR, whose role is not isSpeakerRole", async () => {
		// The second arm of `isTimeableRole`, and not decoration: the standard
		// Evaluator is `isSpeakerRole: false`, so the flag alone would refuse
		// every evaluation in the club.
		const evaluator = await addSlot(club, {
			name: "Evaluator",
			key: "evaluator",
			category: "evaluator",
			sortOrder: 40,
		});
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: evaluator,
			elapsedSeconds: 150,
			marks: { green: 2, yellow: 2.5, red: 3 },
			claimedActorMemberId: timerMemberId,
		});
		expect((await rowFor(evaluator)).elapsedSeconds).toBe(150);
	});

	it("refuses a slot belonging to a DIFFERENT meeting", async () => {
		// A hand-made request naming another meeting's slot would otherwise write
		// a row whose `meeting_id` and `slot_id` disagree, which nothing
		// downstream could interpret.
		const [other] = await testDb
			.insert(meetings)
			.values({
				clubId: club.clubId,
				scheduledAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
				status: "scheduled",
			})
			.returning({ id: meetings.id });
		// The club's EXISTING speaker definition — `role_definitions` is unique on
		// (club_id, key), so a second one would fail before the assertion ran.
		const [speakerDef] = await testDb
			.select({ id: roleDefinitions.id })
			.from(roleDefinitions)
			.where(
				and(
					eq(roleDefinitions.clubId, club.clubId),
					eq(roleDefinitions.key, "speaker"),
				),
			);
		const [otherSlot] = await testDb
			.insert(roleSlots)
			.values({ meetingId: other.id, roleDefinitionId: speakerDef.id })
			.returning({ id: roleSlots.id });
		await expect(
			recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: otherSlot.id,
				elapsedSeconds: 100,
				claimedActorMemberId: timerMemberId,
			}),
		).rejects.toThrow(/isn't part of this meeting/);
	});

	// -----------------------------------------------------------------------
	// WHO may record — the ladder
	// -----------------------------------------------------------------------

	it("the meeting's Timer may record, with no session at all", async () => {
		const written = await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			marks: MARKS,
			claimedActorMemberId: timerMemberId,
		});
		expect(written.grantedVia).toBe("self");
	});

	it("the meeting's TMOD may record, with no session at all", async () => {
		const written = await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			marks: MARKS,
			claimedActorMemberId: tmodMemberId,
		});
		expect(written.grantedVia).toBe("tmod");
	});

	it("a club admin may record, and is credited as the officer they are", async () => {
		sessionUserId = club.adminUserId;
		const written = await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			marks: MARKS,
		});
		expect(written.grantedVia).toBe("officer");
		expect((await rowFor(speakerSlotId)).recordedByMemberId).toBe(
			club.adminMemberId,
		);
	});

	it("the officer arm wins when one person is BOTH admin and Timer", async () => {
		// Arm order is load-bearing: only the manager arms may overwrite, so an
		// admin who also holds the Timer slot must be credited as the officer.
		await testDb
			.update(roleSlots)
			.set({ assignedMemberId: club.adminMemberId })
			.where(
				and(
					eq(roleSlots.meetingId, club.meetingId),
					eq(roleSlots.assignedMemberId, timerMemberId),
				),
			);
		sessionUserId = club.adminUserId;
		const written = await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			claimedActorMemberId: club.adminMemberId,
		});
		expect(written.grantedVia).toBe("officer");
	});

	it("a club member holding no relevant role is refused", async () => {
		await expect(
			recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: 371,
				claimedActorMemberId: strangerMemberId,
			}),
		).rejects.toThrow(TIMING_NOT_PERMITTED_MESSAGE);
	});

	it("a caller asserting nobody is refused", async () => {
		// Unlike the attendance ladder, whose self arm defaults the caller to the
		// SUBJECT, a timing has no subject to fall back to — so an anonymous
		// caller who names nobody gains nothing.
		await expect(
			recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: 371,
			}),
		).rejects.toThrow(TIMING_NOT_PERMITTED_MESSAGE);
	});

	it("a member of a DIFFERENT club is refused", async () => {
		const other = await seedClub();
		try {
			await expect(
				recordMeetingTiming({
					meetingId: club.meetingId,
					slotId: speakerSlotId,
					elapsedSeconds: 371,
					claimedActorMemberId: other.memberId,
				}),
			).rejects.toThrow();
			expect(await rowFor(speakerSlotId)).toBeUndefined();
		} finally {
			await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
		}
	});

	it("resolves the capability by KEY, so a look-alike display name gains nothing", async () => {
		// #464 in the shape that caused it: every club-invented role carries a
		// NULL key, so a role merely NAMED like the Timer must not be admitted.
		const impostorId = await addMember(club.clubId, "Ivy Impostor");
		await addSlot(club, {
			name: "Timekeeper",
			key: null,
			category: "functionary",
			assignedMemberId: impostorId,
			sortOrder: 61,
		});
		await expect(
			recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: 371,
				claimedActorMemberId: impostorId,
			}),
		).rejects.toThrow(TIMING_NOT_PERMITTED_MESSAGE);
	});

	it("a RENAMED Timer keeps the capability through its key", async () => {
		// The other direction of the same rule, and the reason the name fallback
		// is not simply deleted: renaming the role must not take the Timer's
		// surface away. `applyRoleDefinitionUpdate` never touches `key`, so this
		// is what a real rename looks like.
		//
		// It also pins the resolver's ORDER rather than array order: the seeded
		// club already has a key-less definition literally NAMED "Timer" with an
		// open slot, so after this rename the only row the name pass could match
		// is the wrong one.
		await testDb
			.update(roleDefinitions)
			.set({ name: "Chief Timekeeper" })
			.where(
				and(
					eq(roleDefinitions.clubId, club.clubId),
					eq(roleDefinitions.key, "timer"),
				),
			);
		const written = await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			claimedActorMemberId: timerMemberId,
		});
		expect(written.grantedVia).toBe("self");
	});

	// -----------------------------------------------------------------------
	// The overwrite floor
	// -----------------------------------------------------------------------

	it("the Timer may correct their OWN recording", async () => {
		for (const seconds of [371, 380]) {
			await recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: seconds,
				claimedActorMemberId: timerMemberId,
			});
		}
		expect((await rowFor(speakerSlotId)).elapsedSeconds).toBe(380);
	});

	it("the Timer may NOT overwrite a recording another actor made", async () => {
		sessionUserId = club.adminUserId;
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			marks: MARKS,
		});
		sessionUserId = null;
		await expect(
			recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: 999,
				claimedActorMemberId: timerMemberId,
			}),
		).rejects.toThrow(TIMING_OVERWRITE_MESSAGE);
		expect((await rowFor(speakerSlotId)).elapsedSeconds).toBe(371);
	});

	it("the Timer may NOT overwrite a row whose recorder is unknown", async () => {
		// `recorded_by_member_id` is `set null` on member delete, so after a
		// member is deleted a row cannot prove whose it was. NULL fails CLOSED:
		// the worst outcome is that the Timer has to ask an officer, rather than
		// that anyone may quietly overwrite an orphaned record.
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			claimedActorMemberId: timerMemberId,
		});
		await testDb
			.update(meetingTimings)
			.set({ recordedByMemberId: null })
			.where(eq(meetingTimings.slotId, speakerSlotId));
		await expect(
			recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: 999,
				claimedActorMemberId: timerMemberId,
			}),
		).rejects.toThrow(TIMING_OVERWRITE_MESSAGE);
	});

	it("holds the floor against a RACE, not just against a serial retry", async () => {
		// A serial test cannot tell a correct floor from a missing one: the read
		// always sees the row, so check-then-write looks right when nothing else
		// is running. This drives the interleaving the read alone cannot survive
		// — the Timer reads an EMPTY slot, the TMOD's row lands underneath them,
		// and the Timer's insert then hits the unique index. Only the `setWhere`
		// predicate, which Postgres evaluates against the live row, refuses it.
		const writer = await openBlockingTx(async (tx) => {
			await tx.insert(meetingTimings).values({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: 371,
				recordedByMemberId: tmodMemberId,
				grantedVia: "tmod",
			});
		});
		const subject = recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 999,
			claimedActorMemberId: timerMemberId,
		}).then(
			() => null,
			(e: unknown) => e,
		);
		// Wait until the subject is provably parked behind THIS writer, not
		// merely until "something is waiting" — ~50 DB-backed suites run in
		// parallel against one Postgres. Get this wrong and the writer commits
		// before the subject blocks, the test exercises the uncontended path, and
		// it passes with the floor deleted.
		await waitForLockWait('insert into "meeting_timings"', writer.pid);
		await writer.commit();

		expect(await subject).toBeInstanceOf(Error);
		expect(String(await subject)).toContain(TIMING_OVERWRITE_MESSAGE);
		// And the TMOD's number is the one that survived.
		expect((await rowFor(speakerSlotId)).elapsedSeconds).toBe(371);
	});

	it("an officer and the TMOD may both correct somebody else's recording", async () => {
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			claimedActorMemberId: timerMemberId,
		});
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 380,
			claimedActorMemberId: tmodMemberId,
		});
		expect((await rowFor(speakerSlotId)).elapsedSeconds).toBe(380);
		sessionUserId = club.adminUserId;
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 390,
		});
		expect((await rowFor(speakerSlotId)).elapsedSeconds).toBe(390);
	});

	// -----------------------------------------------------------------------
	// The meeting window and the archive gate
	// -----------------------------------------------------------------------

	it("a COMPLETED meeting still accepts a timing", async () => {
		// Minutes are written after the meeting by definition, so borrowing the
		// agenda lock here would make this record unwritable at exactly the moment
		// it is meant to be written.
		await testDb
			.update(meetings)
			.set({ status: "completed" })
			.where(eq(meetings.id, club.meetingId));
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			claimedActorMemberId: timerMemberId,
		});
		expect((await rowFor(speakerSlotId)).elapsedSeconds).toBe(371);
	});

	it("a CANCELLED meeting refuses one", async () => {
		await testDb
			.update(meetings)
			.set({ status: "cancelled" })
			.where(eq(meetings.id, club.meetingId));
		await expect(
			recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: 371,
				claimedActorMemberId: timerMemberId,
			}),
		).rejects.toThrow(MEETING_CANCELLED_MESSAGE);
	});

	it("an ARCHIVED club THROWS rather than collapsing to not-found (#555)", async () => {
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, club.clubId));
		await expect(
			recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: 371,
				claimedActorMemberId: timerMemberId,
			}),
		).rejects.toThrow(CLUB_ARCHIVED_MESSAGE);
	});

	it("the archive gate outranks the meeting window", async () => {
		// Takedown outranks every other reason to refuse. With the window checked
		// first, an archived club's cancelled meeting answers differently from its
		// scheduled one, which is itself a disclosure.
		await testDb
			.update(meetings)
			.set({ status: "cancelled" })
			.where(eq(meetings.id, club.meetingId));
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, club.clubId));
		await expect(
			recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: 371,
				claimedActorMemberId: timerMemberId,
			}),
		).rejects.toThrow(CLUB_ARCHIVED_MESSAGE);
	});

	it("a missing meeting is not found", async () => {
		await expect(
			recordMeetingTiming({
				meetingId: randomUUID(),
				slotId: speakerSlotId,
				elapsedSeconds: 371,
				claimedActorMemberId: timerMemberId,
			}),
		).rejects.toThrow("Meeting not found.");
	});

	// -----------------------------------------------------------------------
	// The audit trail
	// -----------------------------------------------------------------------

	it("persists the arm on the row AND in the activity log, for every arm", async () => {
		// A grant defended as "auditable afterwards" is not auditable while an
		// honour-system claim and a session-authenticated officer's write look
		// identical in the feed. Each arm is checked, because a single arm proves
		// only that the column is written at all.
		const cases: { actor?: string; session: string | null; via: string }[] = [
			{ actor: timerMemberId, session: null, via: "self" },
			{ actor: tmodMemberId, session: null, via: "tmod" },
			{ session: club.adminUserId, via: "officer" },
		];
		for (const c of cases) {
			sessionUserId = c.session;
			await recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: 371,
				claimedActorMemberId: c.actor,
			});
			expect((await rowFor(speakerSlotId)).grantedVia, c.via).toBe(c.via);
		}
		const log = await testDb
			.select()
			.from(activityLog)
			.where(
				and(
					eq(activityLog.clubId, club.clubId),
					eq(activityLog.action, "timing_record"),
				),
			);
		expect(log).toHaveLength(3);
		expect(
			log.map((r) => (r.detail as { grantedVia: string }).grantedVia).sort(),
		).toEqual(["officer", "self", "tmod"]);
		// The subject is the SLOT, so a reader of the feed can see which segment
		// was re-timed rather than only that something was.
		expect(new Set(log.map((r) => r.targetType))).toEqual(new Set(["slot"]));
		expect(new Set(log.map((r) => r.targetId))).toEqual(
			new Set([speakerSlotId]),
		);
	});

	it("logs nothing when the write is refused", async () => {
		await expect(
			recordMeetingTiming({
				meetingId: club.meetingId,
				slotId: speakerSlotId,
				elapsedSeconds: 371,
				claimedActorMemberId: strangerMemberId,
			}),
		).rejects.toThrow();
		const log = await testDb
			.select()
			.from(activityLog)
			.where(
				and(
					eq(activityLog.clubId, club.clubId),
					eq(activityLog.action, "timing_record"),
				),
			);
		expect(log).toHaveLength(0);
	});

	// -----------------------------------------------------------------------
	// What survives an agenda edit, and what does not survive a delete
	// -----------------------------------------------------------------------

	it("an agenda edit AFTER recording leaves the stored marks and the verdict alone", async () => {
		// The whole reason the marks are copied onto the row. An officer widening
		// the min/max next month must not silently re-decide whether a past speech
		// qualified.
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 460, // 7:40 — over a 4:30–7:30 window
			marks: MARKS,
			claimedActorMemberId: timerMemberId,
		});
		const before = await rowFor(speakerSlotId);
		expect(timingVerdict(before.elapsedSeconds, before, "speech")).toBe("over");

		// A slot's min/max live on its SPEECH (`speeches.min_minutes` /
		// `max_minutes`), which is what the run sheet derives the marks from —
		// so widening the assignment means widening that row.
		const [speech] = await testDb
			.insert(speeches)
			.values({
				personId: club.personId,
				title: "A Widening Window",
				minMinutes: 5,
				maxMinutes: 7,
			})
			.returning({ id: speeches.id });
		await testDb
			.update(roleSlots)
			.set({ speechId: speech.id })
			.where(eq(roleSlots.id, speakerSlotId));
		await testDb
			.update(speeches)
			.set({ minMinutes: 5, maxMinutes: 9 })
			.where(eq(speeches.id, speech.id));

		const after = await rowFor(speakerSlotId);
		expect(after.markGreen).toBe(5);
		expect(after.markRed).toBe(7);
		expect(timingVerdict(after.elapsedSeconds, after, "speech")).toBe("over");
	});

	it("cascades from the meeting", async () => {
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			claimedActorMemberId: timerMemberId,
		});
		await testDb.delete(meetings).where(eq(meetings.id, club.meetingId));
		expect(await rowFor(speakerSlotId)).toBeUndefined();
	});

	it("cascades from the role slot", async () => {
		// A timing outliving its slot would name a subject nothing can resolve.
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			claimedActorMemberId: timerMemberId,
		});
		await testDb.delete(roleSlots).where(eq(roleSlots.id, speakerSlotId));
		expect(await rowFor(speakerSlotId)).toBeUndefined();
	});

	it("follows the recorder through a membership MERGE", async () => {
		// `membership-collapse-logic.ts`'s FK drift-guard is what forces this
		// column to be handled at all; this is the behavioural half, which is the
		// pair that file's own comments prescribe. It matters beyond tidiness:
		// the overwrite floor treats an unknown recorder as NOT the caller's own,
		// so a merge that dropped this would leave the merged member unable to
		// correct their own measurement.
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			claimedActorMemberId: timerMemberId,
		});
		await testDb.transaction((tx) =>
			collapseMemberships(tx, club.clubId, strangerMemberId, timerMemberId),
		);
		const row = await rowFor(speakerSlotId);
		expect(row.elapsedSeconds).toBe(371);
		expect(row.recordedByMemberId).toBe(strangerMemberId);
	});

	it("keeps the row when the RECORDER is deleted, with the recorder nulled", async () => {
		// The record is the club's, not the recorder's: deleting a member must not
		// erase what the meeting measured. What is lost is only whose write it
		// was, which is what the overwrite floor's NULL arm exists to handle.
		await recordMeetingTiming({
			meetingId: club.meetingId,
			slotId: speakerSlotId,
			elapsedSeconds: 371,
			claimedActorMemberId: timerMemberId,
		});
		await testDb.delete(members).where(eq(members.id, timerMemberId));
		const row = await rowFor(speakerSlotId);
		expect(row.elapsedSeconds).toBe(371);
		expect(row.recordedByMemberId).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Table Topics speakers on the Timer (#1696)
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestDb)("Table Topics speakers on the Timer", () => {
	let club: SeededClub;
	let timerMemberId: string;
	let strangerMemberId: string;
	const otherClubs: SeededClub[] = [];

	/** A speaker row inserted directly, the way the minutes' own writer does. */
	const speakerRow = async (
		meetingId: string,
		memberId: string | null,
		sortOrder = 0,
	): Promise<string> => {
		const [row] = await testDb
			.insert(tableTopicsSpeakers)
			.values({ meetingId, memberId, sortOrder })
			.returning({ id: tableTopicsSpeakers.id });
		return row.id;
	};
	const ttTimings = () =>
		testDb
			.select()
			.from(meetingTimings)
			.where(eq(meetingTimings.meetingId, club.meetingId));
	const speakers = () =>
		testDb
			.select()
			.from(tableTopicsSpeakers)
			.where(eq(tableTopicsSpeakers.meetingId, club.meetingId));
	const asTimer = <T extends object>(extra: T) => ({
		meetingId: club.meetingId,
		claimedActorMemberId: timerMemberId,
		...extra,
	});

	beforeEach(async () => {
		sessionUserId = null;
		club = await seedClub();
		timerMemberId = await addMember(club.clubId, "Tarek the Timer");
		strangerMemberId = await addMember(club.clubId, "Sam Somebody");
		await addSlot(club, {
			name: "Timer",
			key: "timer",
			category: "functionary",
			assignedMemberId: timerMemberId,
			sortOrder: 60,
		});
		await testDb
			.update(clubs)
			.set({ tableTopicsMinSeconds: 60, tableTopicsMaxSeconds: 120 })
			.where(eq(clubs.id, club.clubId));
	});

	afterEach(async () => {
		await cleanup(club.clubId, [club.adminUserId, club.memberUserId]);
		for (const other of otherClubs.splice(0)) {
			await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
		}
	});

	it("the Timer adds four speakers and records each, as the self arm, with the club window copied", async () => {
		// protects=4 individually timed TT speakers land as 4 rows with the self arm and the window in force; fails_when=the subject, the arm or the window copy is lost; no_claim=the verdict wording (timing-verdict.test.ts)
		const names = ["Ann", "Bo", "Cy", "Di"];
		for (const [i, name] of names.entries()) {
			const memberId = await addMember(club.clubId, name);
			const id = randomUUID();
			await addTableTopicsSpeakerAsTimer(asTimer({ id, memberId }));
			const written = await recordMeetingTiming(
				asTimer({
					tableTopicsSpeakerId: id,
					elapsedSeconds: 50 + i * 30,
					marks: { green: 1, yellow: 1.5, red: 2 },
				}),
			);
			expect(written.slotId).toBeNull();
			expect(written.tableTopicsSpeakerId).toBe(id);
		}
		const rows = await ttTimings();
		expect(rows).toHaveLength(4);
		for (const r of rows) {
			expect(r.grantedVia).toBe("self");
			expect(r.slotId).toBeNull();
			expect(r.tableTopicsSpeakerId).not.toBeNull();
			expect(r.windowMinSeconds).toBe(60);
			expect(r.windowMaxSeconds).toBe(120);
			expect(r.recordedByMemberId).toBe(timerMemberId);
		}
		expect(rows.map((r) => r.elapsedSeconds).sort((a, b) => a - b)).toEqual([
			50, 80, 110, 140,
		]);
	});

	it("a club that stated no window copies the default 1:00-2:00 onto the row", async () => {
		// protects=an unstated window is judged against the standard 1:00-2:00, not stored null; fails_when=the fallback to resolveTableTopicsLimits is dropped; no_claim=the verdict wording
		await testDb
			.update(clubs)
			.set({ tableTopicsMinSeconds: null, tableTopicsMaxSeconds: null })
			.where(eq(clubs.id, club.clubId));
		const memberId = await addMember(club.clubId, "Unstated Una");
		const id = randomUUID();
		await addTableTopicsSpeakerAsTimer(asTimer({ id, memberId }));
		await recordMeetingTiming(
			asTimer({
				tableTopicsSpeakerId: id,
				elapsedSeconds: 70,
				marks: { green: 1, yellow: 1.5, red: 2 },
			}),
		);
		const [row] = await ttTimings();
		expect(row.windowMinSeconds).toBe(60);
		expect(row.windowMaxSeconds).toBe(120);
	});

	it("refuses a speaker of ANOTHER meeting before it asks who is calling", async () => {
		// protects=a Timer of meeting A cannot write a time onto meeting B's speaker; fails_when=the meeting-scope check is dropped or moved after the actor ladder; no_claim=the ladder itself
		const other = await seedClub();
		otherClubs.push(other);
		const foreign = await speakerRow(other.meetingId, other.memberId);
		// The STRANGER is not permitted anywhere, so the message proves which
		// gate fired: the subject one, first.
		const attempt = recordMeetingTiming({
			meetingId: club.meetingId,
			tableTopicsSpeakerId: foreign,
			elapsedSeconds: 90,
			claimedActorMemberId: strangerMemberId,
		});
		await expect(attempt).rejects.toThrow(/isn't part of this meeting/);
		await expect(attempt).rejects.not.toThrow(TIMING_NOT_PERMITTED_MESSAGE);
		expect(
			await testDb
				.select()
				.from(meetingTimings)
				.where(eq(meetingTimings.tableTopicsSpeakerId, foreign)),
		).toHaveLength(0);
	});

	describe.each([
		[
			"record",
			(
				asStranger: { meetingId: string; claimedActorMemberId: string },
				id: string,
			) =>
				recordMeetingTiming({
					...asStranger,
					tableTopicsSpeakerId: id,
					elapsedSeconds: 90,
				}),
		],
		[
			"add",
			(asStranger: { meetingId: string; claimedActorMemberId: string }) =>
				addTableTopicsSpeakerAsTimer({
					...asStranger,
					id: randomUUID(),
					newGuest: { name: "Mallory" },
					newGuestId: randomUUID(),
				}),
		],
		[
			"list",
			(asStranger: { meetingId: string; claimedActorMemberId: string }) =>
				listTableTopicsSpeakersForTimer(asStranger),
		],
	])("a stranger on %s", (_name, call) => {
		it("is refused and writes nothing", async () => {
			// protects=only officer/TMOD/Timer reach each Table Topics fn; fails_when=this fn skips the actor ladder; no_claim=the Timer arm resolving by key
			const id = await speakerRow(club.meetingId, club.memberId);
			await expect(
				call(
					{
						meetingId: club.meetingId,
						claimedActorMemberId: strangerMemberId,
					},
					id,
				),
			).rejects.toThrow(TIMING_NOT_PERMITTED_MESSAGE);
			expect(await ttTimings()).toHaveLength(0);
			expect(await speakers()).toHaveLength(1);
			expect(
				await testDb
					.select()
					.from(guests)
					.where(eq(guests.clubId, club.clubId)),
			).toHaveLength(0);
		});
	});

	it("the Timer cannot overwrite a time an officer recorded", async () => {
		// protects=the self-arm overwrite floor holds on a speaker row; fails_when=setWhere is not applied to the Table Topics target; no_claim=the floor on slot rows (covered above)
		const id = await speakerRow(club.meetingId, club.memberId);
		sessionUserId = club.adminUserId;
		await recordMeetingTiming({
			meetingId: club.meetingId,
			tableTopicsSpeakerId: id,
			elapsedSeconds: 100,
		});
		sessionUserId = null;
		await expect(
			recordMeetingTiming(
				asTimer({ tableTopicsSpeakerId: id, elapsedSeconds: 30 }),
			),
		).rejects.toThrow(TIMING_OVERWRITE_MESSAGE);
		const [row] = await ttTimings();
		expect(row.elapsedSeconds).toBe(100);
		expect(row.grantedVia).toBe("officer");
	});

	it("a second recording updates the speaker's row, and a correction leaves the window alone", async () => {
		// protects=one row per speaker, and a no-marks correction keeps the stored window; fails_when=the upsert targets the wrong index or the window is rewritten by a correction; no_claim=who may correct
		const id = await speakerRow(club.meetingId, club.memberId);
		await recordMeetingTiming(
			asTimer({
				tableTopicsSpeakerId: id,
				elapsedSeconds: 40,
				marks: { green: 1, yellow: 1.5, red: 2 },
			}),
		);
		await testDb
			.update(clubs)
			.set({ tableTopicsMinSeconds: 30, tableTopicsMaxSeconds: 90 })
			.where(eq(clubs.id, club.clubId));
		sessionUserId = club.adminUserId;
		await recordMeetingTiming({
			meetingId: club.meetingId,
			tableTopicsSpeakerId: id,
			elapsedSeconds: 75,
		});
		const rows = await ttTimings();
		expect(rows).toHaveLength(1);
		expect(rows[0].elapsedSeconds).toBe(75);
		expect(rows[0].windowMinSeconds).toBe(60);
		expect(rows[0].windowMaxSeconds).toBe(120);
	});

	it("the database rejects a row with both subjects or with neither", async () => {
		// protects=exactly one subject per timing at the table; fails_when=meeting_timings_one_subject is dropped or loosened; no_claim=the validators in front of it
		const slot = await addSlot(club, {
			name: "Speaker",
			key: "speaker",
			category: "speaker",
			isSpeakerRole: true,
		});
		const id = await speakerRow(club.meetingId, club.memberId);
		for (const subject of [
			{ slotId: slot, tableTopicsSpeakerId: id },
			{ slotId: null, tableTopicsSpeakerId: null },
		]) {
			const err = await testDb
				.insert(meetingTimings)
				.values({
					meetingId: club.meetingId,
					...subject,
					elapsedSeconds: 10,
					grantedVia: "self",
				})
				.then(
					() => null,
					(e: unknown) => e,
				);
			expect(err).not.toBeNull();
			expect(
				(err as { cause?: { constraint?: string } }).cause?.constraint,
			).toBe("meeting_timings_one_subject");
		}
	});

	it("refuses neither and both subjects in the writer itself", async () => {
		// protects=the writer enforces one subject for a caller that skips the server fn; fails_when=the exactly-one check is removed; no_claim=the zod edge
		await expect(
			recordMeetingTiming(asTimer({ elapsedSeconds: 10 })),
		).rejects.toThrow(/segment or a speaker/);
		await expect(
			recordMeetingTiming(
				asTimer({
					elapsedSeconds: 10,
					slotId: randomUUID(),
					tableTopicsSpeakerId: randomUUID(),
				}),
			),
		).rejects.toThrow(/segment or a speaker/);
	});

	it("adds a club member, a guest already on the list, and a new guest by name only", async () => {
		// protects=the three sources all land in table_topics_speakers, and a new guest carries no contact detail; fails_when=a source is refused, or an email/phone is stored; no_claim=the picker UI
		const memberId = await addMember(club.clubId, "Mia Member");
		const { id: listedGuest } = await createGuestRecord(testDb, {
			clubId: club.clubId,
			name: "Gus Listed",
			email: null,
			phone: null,
		});
		await testDb.insert(meetingAttendance).values({
			meetingId: club.meetingId,
			guestId: listedGuest,
			status: "present",
		});
		const newGuestId = randomUUID();
		await addTableTopicsSpeakerAsTimer(asTimer({ id: randomUUID(), memberId }));
		await addTableTopicsSpeakerAsTimer(
			asTimer({ id: randomUUID(), guestId: listedGuest }),
		);
		const newSpeaker = randomUUID();
		await addTableTopicsSpeakerAsTimer(
			asTimer({
				id: newSpeaker,
				newGuest: { name: "  Nia New  " },
				newGuestId,
			}),
		);
		expect(await speakers()).toHaveLength(3);
		const [created] = await testDb
			.select()
			.from(guests)
			.where(eq(guests.id, newGuestId));
		expect(created.name).toBe("Nia New");
		const withContact = await testDb.execute(
			`select p.email, p.phone from guests g join people p on p.id = g.person_id where g.id = '${newGuestId}'`,
		);
		expect(withContact.rows[0]).toEqual({ email: null, phone: null });
	});

	it("refuses a guest who is not on this meeting's list", async () => {
		// protects=a guest id from the club's wider list (or another meeting) cannot be added from the Timer; fails_when=the meeting_attendance check is removed; no_claim=guests of other clubs (resolveGuestId's own rule)
		const { id: stranger } = await createGuestRecord(testDb, {
			clubId: club.clubId,
			name: "Off List",
			email: null,
			phone: null,
		});
		await expect(
			addTableTopicsSpeakerAsTimer(
				asTimer({ id: randomUUID(), guestId: stranger }),
			),
		).rejects.toThrow(/guest list/);
		expect(await speakers()).toHaveLength(0);
	});

	it("refuses an add on a cancelled meeting", async () => {
		// protects=nothing is added to a meeting that did not happen; fails_when=the window gate is skipped by the add fn; no_claim=archive handling
		await testDb
			.update(meetings)
			.set({ status: "cancelled" })
			.where(eq(meetings.id, club.meetingId));
		await expect(
			addTableTopicsSpeakerAsTimer(
				asTimer({ id: randomUUID(), memberId: club.memberId }),
			),
		).rejects.toThrow(MEETING_CANCELLED_MESSAGE);
		expect(await speakers()).toHaveLength(0);
	});

	it("a replay of the same id and newGuestId adds no second speaker and no second guest", async () => {
		// protects=a lost-ack retry through the Timer's add returns the same speaker and leaves exactly one speaker row and one guest row; fails_when=the replay check is dropped (a second speaker row appears, or the second call throws on the duplicate id); no_claim=at capacity (the 21st-speaker test) and an id from another meeting (the next test)
		const input = asTimer({
			id: randomUUID(),
			newGuest: { name: "Rae Replay" },
			newGuestId: randomUUID(),
		});
		const first = await addTableTopicsSpeakerAsTimer(input);
		const again = await addTableTopicsSpeakerAsTimer(input);
		expect(again.id).toBe(first.id);
		expect(await speakers()).toHaveLength(1);
		expect(
			await testDb.select().from(guests).where(eq(guests.clubId, club.clubId)),
		).toHaveLength(1);
	});

	it("refuses the 21st speaker and writes nothing, but a replay at 20 succeeds", async () => {
		// protects=a claimed identity cannot mint unbounded guests; fails_when=the cap is removed, or the replay is refused at capacity; no_claim=concurrency (next test)
		const ids: string[] = [];
		for (let i = 0; i < MAX_TABLE_TOPICS_SPEAKERS; i++) {
			ids.push(await speakerRow(club.meetingId, null, i));
		}
		const guestsBefore = await testDb
			.select()
			.from(guests)
			.where(eq(guests.clubId, club.clubId));
		await expect(
			addTableTopicsSpeakerAsTimer(
				asTimer({
					id: randomUUID(),
					newGuest: { name: "Number Twenty-One" },
					newGuestId: randomUUID(),
				}),
			),
		).rejects.toThrow(TABLE_TOPICS_CAP_MESSAGE);
		expect(await speakers()).toHaveLength(MAX_TABLE_TOPICS_SPEAKERS);
		expect(
			await testDb.select().from(guests).where(eq(guests.clubId, club.clubId)),
		).toHaveLength(guestsBefore.length);
		const replay = await addTableTopicsSpeakerAsTimer(
			asTimer({ id: ids[3], memberId: club.memberId }),
		);
		expect(replay.id).toBe(ids[3]);
	});

	it("two concurrent adds at 19 speakers leave exactly 20", async () => {
		// protects=the meeting row lock serialises adds so the cap holds under a race; fails_when=the FOR UPDATE is removed (both pass the count at 19); no_claim=more than two writers
		for (let i = 0; i < MAX_TABLE_TOPICS_SPEAKERS - 1; i++) {
			await speakerRow(club.meetingId, null, i);
		}
		const results = await Promise.allSettled(
			[0, 1].map((n) =>
				addTableTopicsSpeakerAsTimer(
					asTimer({
						id: randomUUID(),
						newGuest: { name: `Racer ${n}` },
						newGuestId: randomUUID(),
					}),
				),
			),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(await speakers()).toHaveLength(MAX_TABLE_TOPICS_SPEAKERS);
	});

	it("an add parked behind a concurrent writer re-counts after it commits", async () => {
		// protects=the meeting row lock makes an add wait for a concurrent adder and then SEE its row, so the cap holds; fails_when=the FOR UPDATE is removed (the add counts 19 before the other commit and writes a 21st); no_claim=the lock-wait proof depends on pg_stat_activity of this database
		for (let i = 0; i < MAX_TABLE_TOPICS_SPEAKERS - 1; i++) {
			await speakerRow(club.meetingId, null, i);
		}
		const writer = await openBlockingTx(async (tx) => {
			await tx
				.select({ id: meetings.id })
				.from(meetings)
				.where(eq(meetings.id, club.meetingId))
				.for("update");
			await tx
				.insert(tableTopicsSpeakers)
				.values({ meetingId: club.meetingId, sortOrder: 99 });
		});
		const subject = addTableTopicsSpeakerAsTimer(
			asTimer({
				id: randomUUID(),
				newGuest: { name: "Late Lenny" },
				newGuestId: randomUUID(),
			}),
		).then(
			() => null,
			(e: unknown) => e,
		);
		await waitForLockWait('from "meetings"', writer.pid);
		await writer.commit();
		expect(String(await subject)).toContain(TABLE_TOPICS_CAP_MESSAGE);
		expect(await speakers()).toHaveLength(MAX_TABLE_TOPICS_SPEAKERS);
	});

	it("an id that is a speaker on ANOTHER meeting is refused before a guest is minted", async () => {
		// protects=a client id already used on another meeting cannot be paired with a fresh newGuestId to mint guests past the cap; fails_when=the id check is scoped to this meeting again (the guest row is created, then the speaker insert conflicts silently); no_claim=a replay on this meeting (the test above)
		const other = await seedClub();
		otherClubs.push(other);
		const foreignId = await speakerRow(other.meetingId, null);
		const countGuests = async () => {
			const { rows } = await testDb.execute(
				sql`select (select count(*) from guests where club_id = ${club.clubId})::int as g, (select count(*) from people where name = 'Mallory Minted')::int as p`,
			);
			return `${rows[0]?.g}/${rows[0]?.p}`;
		};
		const before = await countGuests();
		await expect(
			addTableTopicsSpeakerAsTimer(
				asTimer({
					id: foreignId,
					newGuest: { name: "Mallory Minted" },
					newGuestId: randomUUID(),
				}),
			),
		).rejects.toThrow(/already in use/);
		expect(await countGuests()).toBe(before);
		expect(await speakers()).toHaveLength(0);
	});

	it("a member marked Absent on the roll with no Not-coming plan is offered and can be added by the Timer", async () => {
		// protects=the session-less Timer does not reveal the roll: an Absent mark neither hides a candidate nor refuses an add (#1257); fails_when=the Timer path goes back to the roll-aware check (listUnavailableWithNames / isMemberUnavailable); no_claim=the officer path (next test)
		const absent = await addMember(club.clubId, "Abe Absent");
		await testDb.insert(meetingAttendance).values({
			meetingId: club.meetingId,
			memberId: absent,
			status: "absent",
		});
		const listed = await listTableTopicsSpeakersForTimer({
			meetingId: club.meetingId,
			claimedActorMemberId: timerMemberId,
		});
		expect(listed.candidates.members.map((m) => m.name)).toContain(
			"Abe Absent",
		);
		const id = randomUUID();
		await expect(
			addTableTopicsSpeakerAsTimer(asTimer({ id, memberId: absent })),
		).resolves.toEqual({ id });
	});

	it("the Timer refuses a member with a Not-coming plan, and the officer path still refuses the Absent member", async () => {
		// protects=the plan-only check still refuses a Not-coming member on the Timer path, while the roll-aware core keeps refusing an Absent member for the officer-gated callers; fails_when=the Timer's refuseUnavailableBy is dropped, or the core's default stops being roll-aware; no_claim=the officer fn's own gate (minutes.integration.test.ts)
		const notComing = await addMember(club.clubId, "Nina NotComing");
		await testDb.insert(meetingAttendancePlan).values({
			memberId: notComing,
			meetingId: club.meetingId,
			status: "not_coming",
		});
		await expect(
			addTableTopicsSpeakerAsTimer(
				asTimer({ id: randomUUID(), memberId: notComing }),
			),
		).rejects.toThrow(/not available for this meeting/);

		const absent = await addMember(club.clubId, "Olga Absent");
		await testDb.insert(meetingAttendance).values({
			meetingId: club.meetingId,
			memberId: absent,
			status: "absent",
		});
		const { addTableTopicsSpeaker } = await import("./minutes-logic");
		await expect(
			addTableTopicsSpeaker({
				meetingId: club.meetingId,
				id: randomUUID(),
				memberId: absent,
			}),
		).rejects.toThrow(/not available for this meeting/);
		expect(await speakers()).toHaveLength(0);
	});

	it("a status change committed after the pre-check but before the lock writes nothing", async () => {
		// protects=the meeting status is re-read under the FOR UPDATE, so a cancel that lands between the pre-check and the lock stops the add and mints no guest; fails_when=the status gate under the lock is removed; no_claim=the archive re-check
		const writer = await openBlockingTx(async (tx) => {
			await tx
				.update(meetings)
				.set({ status: "cancelled" })
				.where(eq(meetings.id, club.meetingId));
		});
		const subject = addTableTopicsSpeakerAsTimer(
			asTimer({
				id: randomUUID(),
				newGuest: { name: "Late Larry" },
				newGuestId: randomUUID(),
			}),
		).then(
			() => null,
			(e: unknown) => e,
		);
		await waitForLockWait('from "meetings"', writer.pid);
		await writer.commit();
		expect(String(await subject)).toContain(MEETING_CANCELLED_MESSAGE);
		expect(await speakers()).toHaveLength(0);
		expect(
			await testDb.select().from(guests).where(eq(guests.clubId, club.clubId)),
		).toHaveLength(0);
	});

	it("the list carries names and times only, and offers who can be added", async () => {
		// protects=the Timer's list shows speakers with times and candidates without contact fields, and leaves out a member with a Not-coming plan; fails_when=a contact field is added to the payload or the Not-coming member is offered; no_claim=the roll (next tests) and the route gating
		const notComing = await addMember(club.clubId, "Nora NotComing");
		await testDb.insert(meetingAttendancePlan).values({
			memberId: notComing,
			meetingId: club.meetingId,
			status: "not_coming",
		});
		const id = await speakerRow(club.meetingId, club.memberId);
		await recordMeetingTiming(
			asTimer({ tableTopicsSpeakerId: id, elapsedSeconds: 88 }),
		);
		const listed = await listTableTopicsSpeakersForTimer({
			meetingId: club.meetingId,
			claimedActorMemberId: timerMemberId,
		});
		expect(listed.speakers).toEqual([
			{
				id,
				name: "Member User",
				memberId: club.memberId,
				guestId: null,
				timing: {
					elapsedSeconds: 88,
					windowMinSeconds: 60,
					windowMaxSeconds: 120,
				},
			},
		]);
		const everything = JSON.stringify(listed);
		expect(everything).not.toMatch(/@|email|phone/i);
		const candidates = listed.candidates.members.map((m) => m.name);
		expect(candidates).toContain("Sam Somebody");
		expect(candidates).not.toContain("Nora NotComing");
	});

	it("lists TTM out, roleTonight in, and the row ids on speakers (#1898)", async () => {
		// protects=a member holding the Table Topics Master slot is not a candidate, a member's first role (by slot order) is roleTonight, and a speaker carries memberId/guestId; fails_when=the role-key condition is dropped, roleTonight is null/another role, or the ids are missing; no_claim=the roll (the Absent test) and the not-coming filter (the test above)
		const tomas = await addMember(club.clubId, "Tomas Master");
		const vera = await addMember(club.clubId, "Vera Double");
		await addSlot(club, {
			name: "Table Topics Master",
			key: "table_topics_master",
			category: "leadership",
			assignedMemberId: tomas,
			sortOrder: 20,
		});
		// Inserted against slot order, so only the ORDER BY puts Grammarian first.
		await addSlot(club, {
			name: "Ah-Counter",
			key: "ah_counter",
			category: "functionary",
			assignedMemberId: vera,
			sortOrder: 55,
		});
		await addSlot(club, {
			name: "Grammarian",
			key: "grammarian",
			category: "functionary",
			assignedMemberId: vera,
			sortOrder: 50,
		});
		const listed = await listTableTopicsSpeakersForTimer({
			meetingId: club.meetingId,
			claimedActorMemberId: timerMemberId,
		});
		const byName = new Map(
			listed.candidates.members.map((m) => [m.name, m.roleTonight]),
		);
		expect(byName.has("Tomas Master")).toBe(false);
		expect(byName.get("Vera Double")).toBe("Grammarian");
		expect(byName.get("Tarek the Timer")).toBe("Timer");
		expect(byName.get("Sam Somebody")).toBeNull();
	});

	/** A guest on this meeting's list, as the Timer's candidates read one. */
	const guestHere = async (name: string): Promise<string> => {
		const [g] = await testDb
			.insert(guests)
			.values(
				await withGuestPerson(
					{ clubId: club.clubId, name, stage: "prospect" },
					testDb,
				),
			)
			.returning({ id: guests.id });
		const guestId = g?.id as string;
		await testDb
			.insert(meetingAttendance)
			.values({ meetingId: club.meetingId, guestId, status: "present" });
		return guestId;
	};

	it("does not offer a guest who holds the Table Topics Master slot (#1898)", async () => {
		// protects=a guest assigned as Table Topics Master is not a guest candidate, while another guest on the list still is; fails_when=only member holders are excluded; no_claim=member holders (the TTM member test)
		const master = await guestHere("Gus Master");
		await guestHere("Gia Guest");
		await addSlot(club, {
			name: "Table Topics Master",
			key: "table_topics_master",
			category: "leadership",
			assignedGuestId: master,
		});
		const listed = await listTableTopicsSpeakersForTimer({
			meetingId: club.meetingId,
			claimedActorMemberId: timerMemberId,
		});
		expect(listed.candidates.guests.map((g) => g.name)).toEqual(["Gia Guest"]);
	});

	it("a guest speaker carries guestId, stays a candidate, and its timing has only the documented keys (#1898)", async () => {
		// protects=a guest speaker row names its guest (so the client can drop that chip) and exposes no extra key on the row or its timing; fails_when=guestId is null or missing, or a field is added to a timed speaker; no_claim=member speakers (the key-set test)
		const guestId = await guestHere("Gia Guest");
		const [row] = await testDb
			.insert(tableTopicsSpeakers)
			.values({ meetingId: club.meetingId, guestId, sortOrder: 0 })
			.returning({ id: tableTopicsSpeakers.id });
		await recordMeetingTiming(
			asTimer({
				tableTopicsSpeakerId: row?.id as string,
				elapsedSeconds: 75,
			}),
		);
		const listed = await listTableTopicsSpeakersForTimer({
			meetingId: club.meetingId,
			claimedActorMemberId: timerMemberId,
		});
		expect(listed.speakers[0]).toMatchObject({
			name: "Gia Guest",
			memberId: null,
			guestId,
		});
		expect(Object.keys(listed.speakers[0]).sort()).toEqual([
			"guestId",
			"id",
			"memberId",
			"name",
			"timing",
		]);
		expect(Object.keys(listed.speakers[0].timing ?? {}).sort()).toEqual([
			"elapsedSeconds",
			"windowMaxSeconds",
			"windowMinSeconds",
		]);
		expect(listed.candidates.guests.map((g) => g.id)).toContain(guestId);
	});

	it("the list's key sets are exactly the documented ones, with no contact field (#1898)", async () => {
		// protects=every object in the response has exactly the documented keys; fails_when=a field (email, phone, anything) is added at any level; no_claim=the values (other tests)
		await guestHere("Gia Guest");
		await speakerRow(club.meetingId, club.memberId);
		const listed = await listTableTopicsSpeakersForTimer({
			meetingId: club.meetingId,
			claimedActorMemberId: timerMemberId,
		});
		expect(Object.keys(listed).sort()).toEqual(["candidates", "speakers"]);
		expect(Object.keys(listed.candidates).sort()).toEqual([
			"guests",
			"members",
		]);
		expect(Object.keys(listed.speakers[0]).sort()).toEqual([
			"guestId",
			"id",
			"memberId",
			"name",
			"timing",
		]);
		expect(Object.keys(listed.candidates.members[0]).sort()).toEqual([
			"id",
			"name",
			"roleTonight",
		]);
		expect(listed.candidates.guests.length).toBeGreaterThan(0);
		expect(Object.keys(listed.candidates.guests[0]).sort()).toEqual([
			"id",
			"name",
		]);
	});

	it("the Timer's speaker list carries the window STORED on the row, not the club's current limits (#1771)", async () => {
		// protects=listTableTopicsSpeakersForTimer returns windowMin/MaxSeconds from the meeting_timings row, so a time measured on 1:00-2:00 is coloured by 1:00-2:00 after the club widens to 0:30-1:30; fails_when=the select drops the two columns or reads clubs.tableTopics*; no_claim=authorization or names-only (earlier tests)
		const timed = await speakerRow(club.meetingId, club.memberId);
		const untimed = await speakerRow(
			club.meetingId,
			await addMember(club.clubId, "Una Timed"),
			1,
		);
		await recordMeetingTiming(
			asTimer({
				tableTopicsSpeakerId: timed,
				elapsedSeconds: 135,
				marks: { green: 1, yellow: 1.5, red: 2 },
			}),
		);
		await testDb
			.update(clubs)
			.set({ tableTopicsMinSeconds: 30, tableTopicsMaxSeconds: 90 })
			.where(eq(clubs.id, club.clubId));
		const listed = await listTableTopicsSpeakersForTimer({
			meetingId: club.meetingId,
			claimedActorMemberId: timerMemberId,
		});
		expect(listed.speakers.find((sp) => sp.id === timed)?.timing).toEqual({
			elapsedSeconds: 135,
			windowMinSeconds: 60,
			windowMaxSeconds: 120,
		});
		expect(listed.speakers.find((sp) => sp.id === untimed)?.timing).toBeNull();
	});

	it("the minutes load returns the speaker's time with the name, and the cascade removes it", async () => {
		// protects=a Timer-added speaker's time reaches the minutes and goes with the speaker; fails_when=loadMinutes drops Table Topics rows or the FK stops cascading; no_claim=PDF layout
		const id = await speakerRow(club.meetingId, club.memberId);
		await recordMeetingTiming(
			asTimer({
				tableTopicsSpeakerId: id,
				elapsedSeconds: 121,
				marks: { green: 1, yellow: 1.5, red: 2 },
			}),
		);
		const minutes = await loadMinutes(club.meetingId);
		const row = minutes.timings?.find((t) => t.tableTopicsSpeakerId === id);
		expect(row).toMatchObject({
			slotId: null,
			roleName: "Table Topics",
			assigneeName: "Member User",
			elapsedSeconds: 121,
			windowMinSeconds: 60,
			windowMaxSeconds: 120,
		});
		await testDb
			.delete(tableTopicsSpeakers)
			.where(eq(tableTopicsSpeakers.id, id));
		expect(await ttTimings()).toHaveLength(0);
	});
});

describe.skipIf(!hasTestDb)("the Timer removes and moves speakers", () => {
	let club: SeededClub;
	let timerMemberId: string;
	let tmodMemberId: string;
	let strangerMemberId: string;
	/** Four speakers in order: Ann, Bo, Cy, Di. */
	let ids: string[];
	const otherClubs: SeededClub[] = [];

	const addSpeaker = async (meetingId: string, name: string, order: number) => {
		const memberId = await addMember(club.clubId, name);
		const [row] = await testDb
			.insert(tableTopicsSpeakers)
			.values({ meetingId, memberId, sortOrder: order })
			.returning({ id: tableTopicsSpeakers.id });
		return row.id;
	};
	const speakers = async () =>
		testDb
			.select()
			.from(tableTopicsSpeakers)
			.where(eq(tableTopicsSpeakers.meetingId, club.meetingId))
			.orderBy(tableTopicsSpeakers.sortOrder, tableTopicsSpeakers.id);
	const order = async () => (await speakers()).map((r) => r.id);
	const timings = () =>
		testDb
			.select()
			.from(meetingTimings)
			.where(eq(meetingTimings.meetingId, club.meetingId));
	const audit = async () =>
		(
			await testDb
				.select()
				.from(activityLog)
				.where(eq(activityLog.clubId, club.clubId))
		).filter((r) => r.action.startsWith("tt_speaker_"));
	const feed = async () =>
		(await loadActivity({ clubId: club.clubId }))
			.filter((e) => e.action.startsWith("tt_speaker_"))
			.map((e) => formatActivity(e).summary);
	const by = (claimedActorMemberId: string | null, id: string) => ({
		meetingId: club.meetingId,
		claimedActorMemberId,
		id,
	});
	const remove = (id: string) =>
		removeTableTopicsSpeakerAsTimer(by(timerMemberId, id));
	const move = (id: string, toIndex: number) =>
		moveTableTopicsSpeakerAsTimer({ ...by(timerMemberId, id), toIndex });
	const time = (tableTopicsSpeakerId: string, elapsedSeconds: number) =>
		recordMeetingTiming({
			meetingId: club.meetingId,
			claimedActorMemberId: timerMemberId,
			tableTopicsSpeakerId,
			elapsedSeconds,
		});

	beforeEach(async () => {
		sessionUserId = null;
		club = await seedClub();
		timerMemberId = await addMember(club.clubId, "Tarek the Timer");
		tmodMemberId = await addMember(club.clubId, "Tomas the Toastmaster");
		strangerMemberId = await addMember(club.clubId, "Sam Somebody");
		await addSlot(club, {
			name: "Timer",
			key: "timer",
			category: "functionary",
			assignedMemberId: timerMemberId,
			sortOrder: 60,
		});
		await addSlot(club, {
			name: "Toastmaster of the Day",
			key: "toastmaster_of_the_day",
			category: "leadership",
			assignedMemberId: tmodMemberId,
			sortOrder: 10,
		});
		ids = [];
		for (const [i, name] of ["Ann", "Bo", "Cy", "Di"].entries()) {
			ids.push(await addSpeaker(club.meetingId, name, i));
		}
	});

	afterEach(async () => {
		await cleanup(club.clubId, [club.adminUserId, club.memberUserId]);
		for (const other of otherClubs.splice(0)) {
			await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
		}
	});

	it.each([
		["a claimed Timer", "self"],
		["a claimed Toastmaster", "tmod"],
		["an officer's session", "officer"],
	] as const)("%s can remove and move", async (_name, via) => {
		// protects=each of the three arms can reorder and delete, and the audit row names the arm; fails_when=an arm is refused or credited as another; no_claim=the server fn wrapper
		if (via === "officer") sessionUserId = club.adminUserId;
		const claim = { self: timerMemberId, tmod: tmodMemberId, officer: null }[
			via
		];
		await expect(
			moveTableTopicsSpeakerAsTimer({ ...by(claim, ids[1]), toIndex: 0 }),
		).resolves.toEqual({ ok: true });
		await expect(
			removeTableTopicsSpeakerAsTimer(by(claim, ids[3])),
		).resolves.toEqual({ ok: true });
		expect(await order()).toEqual([ids[1], ids[0], ids[2]]);
		const rows = await audit();
		expect(rows).toHaveLength(2);
		for (const r of rows) {
			expect((r.detail as { grantedVia: string }).grantedVia).toBe(via);
			expect(r.targetType).toBe("meeting");
			expect(r.targetId).toBe(club.meetingId);
		}
	});

	it.each([
		["a member holding none of the roles", true],
		["no claim and no session", false],
	])("refuses %s, writing nothing", async (_name, claimed) => {
		// protects=a person with no capability cannot delete or reorder; fails_when=either fn writes for them; no_claim=a claim of somebody else's id (the honour system, #317)
		const claim = claimed ? strangerMemberId : null;
		await expect(
			removeTableTopicsSpeakerAsTimer(by(claim, ids[0])),
		).rejects.toThrow(TIMING_NOT_PERMITTED_MESSAGE);
		await expect(
			moveTableTopicsSpeakerAsTimer({ ...by(claim, ids[0]), toIndex: 2 }),
		).rejects.toThrow(TIMING_NOT_PERMITTED_MESSAGE);
		expect(await order()).toEqual(ids);
		expect(await audit()).toHaveLength(0);
	});

	it("refuses another meeting's speaker, leaving both tables unchanged", async () => {
		// protects=this meeting's Timer cannot touch another meeting's speaker or time; fails_when=the lookup is scoped so the id reads as already gone, or the row is written; no_claim=a speaker of the same club's other meeting (same code path)
		const other = await seedClub();
		otherClubs.push(other);
		const [foreign] = await testDb
			.insert(tableTopicsSpeakers)
			.values({ meetingId: other.meetingId, sortOrder: 0 })
			.returning({ id: tableTopicsSpeakers.id });
		await testDb.insert(meetingTimings).values({
			meetingId: other.meetingId,
			tableTopicsSpeakerId: foreign.id,
			elapsedSeconds: 70,
			grantedVia: "officer",
		});
		const snapshot = async () => ({
			speakers: await testDb
				.select()
				.from(tableTopicsSpeakers)
				.where(eq(tableTopicsSpeakers.meetingId, other.meetingId)),
			timings: await testDb
				.select()
				.from(meetingTimings)
				.where(eq(meetingTimings.meetingId, other.meetingId)),
		});
		const before = await snapshot();
		await expect(remove(foreign.id)).rejects.toThrow(
			SPEAKER_NOT_ON_MEETING_MESSAGE,
		);
		await expect(move(foreign.id, 0)).rejects.toThrow(
			SPEAKER_NOT_ON_MEETING_MESSAGE,
		);
		expect(await snapshot()).toEqual(before);
		expect(await audit()).toHaveLength(0);
	});

	it.each([
		"cancelled",
		"archived",
	] as const)("refuses both on a %s meeting or club, writing nothing", async (state) => {
		// protects=a cancelled meeting or a taken-down club takes no delete or reorder; fails_when=either fn skips the archive or window gate; no_claim=a status change that lands mid-request (next test)
		if (state === "cancelled") {
			await testDb
				.update(meetings)
				.set({ status: "cancelled" })
				.where(eq(meetings.id, club.meetingId));
		} else {
			await testDb
				.update(clubs)
				.set({ archivedAt: new Date() })
				.where(eq(clubs.id, club.clubId));
		}
		const message =
			state === "cancelled" ? MEETING_CANCELLED_MESSAGE : CLUB_ARCHIVED_MESSAGE;
		await expect(remove(ids[0])).rejects.toThrow(message);
		await expect(move(ids[0], 2)).rejects.toThrow(message);
		expect(await order()).toEqual(ids);
		expect(await audit()).toHaveLength(0);
	});

	it.each([
		"remove",
		"move",
	] as const)("a cancel committed before the lock stops the %s", async (kind) => {
		// protects=the status is re-read under FOR UPDATE; fails_when=the gate under the lock is removed; no_claim=the archive re-check
		const writer = await openBlockingTx(async (tx) => {
			await tx
				.update(meetings)
				.set({ status: "cancelled" })
				.where(eq(meetings.id, club.meetingId));
		});
		const subject = (kind === "remove" ? remove(ids[0]) : move(ids[0], 2)).then(
			() => null,
			(e: unknown) => e,
		);
		await waitForLockWait('from "meetings"', writer.pid);
		await writer.commit();
		expect(String(await subject)).toContain(MEETING_CANCELLED_MESSAGE);
		expect(await order()).toEqual(ids);
	});

	it.each([
		"remove",
		"move",
	] as const)("an archive committed before the lock stops the %s", async (kind) => {
		// protects=the archive is re-read after the FOR UPDATE, so a takedown that lands between the pre-check and the lock stops the delete or reorder; fails_when=the archive gate under the lock is removed or runs ahead of the lock; no_claim=an archive committed while this request already holds the lock (the club row is not locked)
		const writer = await openBlockingTx(async (tx) => {
			await tx
				.select({ id: meetings.id })
				.from(meetings)
				.where(eq(meetings.id, club.meetingId))
				.for("update");
			await tx
				.update(clubs)
				.set({ archivedAt: new Date() })
				.where(eq(clubs.id, club.clubId));
		});
		const subject = (kind === "remove" ? remove(ids[0]) : move(ids[0], 2)).then(
			() => null,
			(e: unknown) => e,
		);
		await waitForLockWait('from "meetings"', writer.pid);
		await writer.commit();
		expect(String(await subject)).toContain(CLUB_ARCHIVED_MESSAGE);
		expect(await order()).toEqual(ids);
		expect(await audit()).toHaveLength(0);
	});

	it("accepts both on a completed meeting", async () => {
		// protects=the Timer fixes the list after the meeting ends; fails_when=either fn borrows the plan or agenda lock; no_claim=the cancelled refusal (above)
		await testDb
			.update(meetings)
			.set({ status: "completed" })
			.where(eq(meetings.id, club.meetingId));
		await move(ids[0], 1);
		await remove(ids[3]);
		expect(await order()).toEqual([ids[1], ids[0], ids[2]]);
	});

	it.each([
		"another member",
		"nobody",
	] as const)("removing a speaker timed by %s deletes the time and logs whose it was", async (recorder) => {
		// protects=the cascade removes the timing and the audit row keeps the deleted seconds and the NAME of who recorded them (the Timer may delete another's; a merge would orphan an id), and the feed words them; fails_when=the time survives, is read after the delete, the recorder is dropped or read as the remover, or the sentence loses the time; no_claim=a time saved concurrently by a second device
		const recordedByMemberId = recorder === "nobody" ? null : tmodMemberId;
		let recorderName: string | null = null;
		if (recordedByMemberId) {
			const [member] = await testDb
				.select({ name: members.name })
				.from(members)
				.where(eq(members.id, recordedByMemberId));
			recorderName = member.name;
		}
		await time(ids[1], 65);
		await testDb
			.update(meetingTimings)
			.set({ recordedByMemberId })
			.where(eq(meetingTimings.tableTopicsSpeakerId, ids[1]));
		await remove(ids[1]);
		expect(await timings()).toHaveLength(0);
		const rows = await audit();
		expect(rows).toHaveLength(1);
		expect(rows[0].action).toBe("tt_speaker_remove");
		expect(rows[0].actorMemberId).toBe(timerMemberId);
		expect(rows[0].detail).toMatchObject({
			tableTopicsSpeakerId: ids[1],
			name: "Bo",
			elapsedSeconds: 65,
			timeRecordedByName: recorderName,
		});
		expect(await feed()).toEqual(["removed Bo from Table Topics (timed 1:05)"]);
	});

	it("removing twice succeeds twice and logs once", async () => {
		// protects=a replayed remove is a success that writes nothing; fails_when=the second call throws or logs again; no_claim=two concurrent removes
		await expect(remove(ids[0])).resolves.toEqual({ ok: true });
		await expect(remove(ids[0])).resolves.toEqual({ ok: true });
		const rows = await audit();
		expect(rows).toHaveLength(1);
		expect(rows[0].detail).not.toHaveProperty("elapsedSeconds");
		expect(rows[0].detail).not.toHaveProperty("timeRecordedByName");
		expect(await feed()).toEqual(["removed Ann from Table Topics"]);
	});

	it("moves the 3rd of 4 to index 1, and a replay changes nothing", async () => {
		// protects=an absolute move renumbers densely and a replay neither moves again nor logs; fails_when=the move is relative, sortOrder has gaps or ties, or the replay logs; no_claim=the minutes path's own moves
		await move(ids[2], 1);
		const after = await speakers();
		expect(after.map((r) => r.id)).toEqual([ids[0], ids[2], ids[1], ids[3]]);
		expect(after.map((r) => r.sortOrder)).toEqual([0, 1, 2, 3]);
		await move(ids[2], 1);
		expect(await order()).toEqual([ids[0], ids[2], ids[1], ids[3]]);
		const rows = await audit();
		expect(rows).toHaveLength(1);
		expect(rows[0].action).toBe("tt_speaker_move");
		expect(rows[0].detail).toMatchObject({
			name: "Cy",
			fromIndex: 2,
			toIndex: 1,
		});
		expect(await feed()).toEqual(["moved Cy up in Table Topics"]);
		await move(ids[2], 3);
		expect(await order()).toEqual([ids[0], ids[1], ids[3], ids[2]]);
		expect(await feed()).toContain("moved Cy down in Table Topics");
	});

	it("refuses a move past the end, and writes nothing for the current index", async () => {
		// protects=a stale client's out-of-range target is an error, not a silent success; fails_when=the past-end check is dropped (the helper returns quietly and a row is logged) or a same-index move logs; no_claim=negative indexes (the server fn's zod schema)
		await expect(move(ids[0], 4)).rejects.toThrow(SPEAKER_PAST_END_MESSAGE);
		await expect(move(ids[2], 2)).resolves.toEqual({ ok: true });
		expect(await order()).toEqual(ids);
		expect(await audit()).toHaveLength(0);
	});

	it("a move of a speaker that is gone is refused", async () => {
		// protects=move, unlike remove, cannot succeed on a missing row; fails_when=it answers ok; no_claim=the remove replay (above)
		await expect(move(randomUUID(), 0)).rejects.toThrow(
			SPEAKER_NOT_ON_MEETING_MESSAGE,
		);
	});
});
