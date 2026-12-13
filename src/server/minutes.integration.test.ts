/**
 * DB-backed integration tests for meeting minutes (ADR-0014 / #152).
 *
 * Exercises the REAL minutes logic against a live Postgres identified by
 * TEST_DATABASE_URL: the unmarked attendance default (#218 — no saved record
 * means `status: null`, never inferred from role slots), guest add/reuse,
 * the member-XOR-guest DB check constraints, Table Topics ordering, award
 * upsert/clear, and the loaded minutes shape. `#/db` is mocked to the test
 * client so the logic modules import cleanly without a production DATABASE_URL.
 *
 * When TEST_DATABASE_URL is unset the whole suite is skipped.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	guests,
	meetingAttendance,
	meetingAttendancePlan,
	meetingAwards,
	meetings,
	members,
	people,
	roleDefinitions,
	roleSlots,
	tableTopicsSpeakers,
} from "#/db/schema";
import { ATTENDANCE_BEFORE_MEETING_MESSAGE } from "#/lib/meeting-lifecycle";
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
	addGuestPresent,
	addTableTopicsSpeaker,
	assertAttendanceRecordable,
	clearAward,
	loadMinutes,
	moveTableTopicsSpeaker,
	removeGuestPresent,
	removeTableTopicsSpeaker,
	setAward,
	setMemberPresence,
} = await import("#/server/minutes-logic");
const { addSpeakerSchema } = await import("#/server/minutes-schemas");
const { buildAttendanceSection, renderMinutesPdf } = await import(
	"#/server/minutes-pdf-logic"
);

describe.skipIf(!hasTestDb)("meeting minutes (#152)", () => {
	let seed: SeededClub;

	beforeEach(async () => {
		seed = await seedClub();
	});

	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	async function newGuest(name: string): Promise<string> {
		const [g] = await testDb
			.insert(guests)
			.values(await withGuestPerson({ clubId: seed.clubId, name }, testDb))
			.returning({ id: guests.id });
		return g!.id;
	}

	async function assignSlotToMember(memberId: string) {
		await testDb
			.update(roleSlots)
			.set({ assignedMemberId: memberId, status: "claimed" })
			.where(eq(roleSlots.id, seed.slotId));
	}

	/** Create a role definition + a role slot on the seeded meeting, optionally assigned. */
	async function addRoleSlot(opts: {
		name: string;
		category: "leadership" | "speaker" | "evaluator" | "functionary";
		memberId?: string;
		guestId?: string;
	}) {
		const [rd] = await testDb
			.insert(roleDefinitions)
			.values({
				clubId: seed.clubId,
				name: opts.name,
				category: opts.category,
				isSpeakerRole: opts.category === "speaker",
			})
			.returning({ id: roleDefinitions.id });
		await testDb.insert(roleSlots).values({
			meetingId: seed.meetingId,
			roleDefinitionId: rd!.id,
			assignedMemberId: opts.memberId ?? null,
			assignedGuestId: opts.guestId ?? null,
			status: opts.memberId || opts.guestId ? "claimed" : "open",
		});
	}

	it("defaults every member without a saved record to unmarked (#218)", async () => {
		const m = await loadMinutes(seed.meetingId);
		expect(m.members).toHaveLength(2);
		expect(m.members.every((x) => x.status === null)).toBe(true);
		expect(m.counts).toEqual({
			present: 0,
			absent: 0,
			excused: 0,
			unmarked: 2,
			guests: 0,
		});
	});

	it("does NOT infer attendance from a role slot — holders stay unmarked (#218)", async () => {
		await assignSlotToMember(seed.memberId);

		const m = await loadMinutes(seed.meetingId);
		const withRole = m.members.find((x) => x.memberId === seed.memberId);
		const without = m.members.find((x) => x.memberId === seed.adminMemberId);
		expect(withRole).toMatchObject({ status: null, hasRole: true });
		expect(without).toMatchObject({ status: null, hasRole: false });
		expect(m.counts.present).toBe(0);
		expect(m.counts.absent).toBe(0);
		expect(m.counts.unmarked).toBe(2);
	});

	it("setMemberPresence saves, round-trips, and upserts idempotently", async () => {
		await assignSlotToMember(seed.memberId);

		await setMemberPresence({
			meetingId: seed.meetingId,
			memberId: seed.memberId,
			status: "excused",
		});
		let m = await loadMinutes(seed.meetingId);
		expect(m.members.find((x) => x.memberId === seed.memberId)?.status).toBe(
			"excused",
		);
		// The other member is still unmarked — recording one member never
		// implicitly marks the rest.
		expect(
			m.members.find((x) => x.memberId === seed.adminMemberId)?.status,
		).toBeNull();
		expect(m.counts.excused).toBe(1);
		expect(m.counts.unmarked).toBe(1);
		expect(m.counts.absent).toBe(0);

		// Second write updates the same row (no duplicate — the unique index).
		await setMemberPresence({
			meetingId: seed.meetingId,
			memberId: seed.memberId,
			status: "absent",
		});
		m = await loadMinutes(seed.meetingId);
		expect(m.members.find((x) => x.memberId === seed.memberId)?.status).toBe(
			"absent",
		);
		// Only the explicitly saved record counts as absent.
		expect(m.counts.absent).toBe(1);
		expect(m.counts.unmarked).toBe(1);
		const rows = await testDb
			.select({ id: meetingAttendance.id })
			.from(meetingAttendance)
			.where(eq(meetingAttendance.meetingId, seed.meetingId));
		expect(rows).toHaveLength(1);
	});

	it("renders the minutes PDF with unmarked members separate from absent (#218)", async () => {
		// One explicit absentee, one unmarked member.
		await setMemberPresence({
			meetingId: seed.meetingId,
			memberId: seed.memberId,
			status: "absent",
		});
		const minutes = await loadMinutes(seed.meetingId);
		const section = buildAttendanceSection(minutes);
		expect(section.countsLine).toContain("Absent: 1");
		expect(section.countsLine).toContain("Unmarked: 1");
		const absentRow = section.rows.find((r) => r.label === "Absent");
		const unmarkedRow = section.rows.find((r) => r.label === "Unmarked");
		expect(absentRow?.names).toBe("Member User");
		expect(unmarkedRow?.names).toBe("Admin User");

		// The full renderer consumes that section model and produces a real PDF.
		const pdf = await renderMinutesPdf(seed.meetingId);
		expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe("%PDF-");
	});

	it("adds a NEW present guest and reuses an existing one without duplicating", async () => {
		const { guestId } = await addGuestPresent({
			meetingId: seed.meetingId,
			newGuest: { name: "Ben Carter", email: "ben@example.com" },
		});
		let m = await loadMinutes(seed.meetingId);
		expect(m.guests).toEqual([
			{ guestId, name: "Ben Carter", fromRole: false },
		]);
		expect(m.counts.guests).toBe(1);

		// Re-adding the same guest is a no-op (unique per meeting+guest).
		await addGuestPresent({ meetingId: seed.meetingId, guestId });
		m = await loadMinutes(seed.meetingId);
		expect(m.guests).toHaveLength(1);

		await removeGuestPresent({ meetingId: seed.meetingId, guestId });
		m = await loadMinutes(seed.meetingId);
		expect(m.guests).toHaveLength(0);
	});

	// ---------------------------------------------------------------------
	// #773 CRITICAL regression. `resolveGuestId` used to insert with
	// `onConflictDoNothing({ target: guests.id })` — an id conflict only, never
	// an email or phone match — so an officer adding a RETURNING visitor to a
	// past meeting minted a second `guests` row every time. Nothing errored and
	// nothing looked wrong on the page: the minutes listed the right name, while
	// the club's guest list grew a duplicate and the visitor's history split
	// across two rows, each showing "1 visit". That is the whole failure mode —
	// silent, cumulative, and invisible to the surface that caused it — so these
	// two tests are the only defence and were written to fail first.
	//
	// The dedup rule they pin is `matchGuest`'s, which is the SAME rule the
	// public guest book has always used (#488): email first, then a phone whose
	// name also agrees.
	// ---------------------------------------------------------------------

	it("does NOT create a second guest row when a returning guest's EMAIL matches (#773)", async () => {
		const first = await addGuestPresent({
			meetingId: seed.meetingId,
			newGuest: { name: "Rita Vance", email: "rita@example.com" },
		});

		// A second meeting — the officer is transcribing a later week.
		const [later] = await testDb
			.insert(meetings)
			.values({
				clubId: seed.clubId,
				scheduledAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
				status: "scheduled",
			})
			.returning({ id: meetings.id });

		// Same person, typed slightly differently, same email.
		const second = await addGuestPresent({
			// biome-ignore lint/style/noNonNullAssertion: insert above returns a row
			meetingId: later!.id,
			newGuest: { name: "Rita Vance", email: "RITA@example.com" },
		});

		expect(second.guestId).toBe(first.guestId);
		const rows = await testDb
			.select({ id: guests.id })
			.from(guests)
			.where(eq(guests.clubId, seed.clubId));
		expect(rows).toHaveLength(1);
	});

	it("does NOT create a second guest row when a returning guest's PHONE matches and the names agree (#773)", async () => {
		const first = await addGuestPresent({
			meetingId: seed.meetingId,
			newGuest: { name: "Samir Patel", phone: "(555) 123-4567" },
		});

		const [later] = await testDb
			.insert(meetings)
			.values({
				clubId: seed.clubId,
				scheduledAt: new Date(Date.now() + 21 * 24 * 60 * 60 * 1000),
				status: "scheduled",
			})
			.returning({ id: meetings.id });

		const second = await addGuestPresent({
			// biome-ignore lint/style/noNonNullAssertion: insert above returns a row
			meetingId: later!.id,
			newGuest: { name: "Samir Patel", phone: "+1 555 123 4567" },
		});

		expect(second.guestId).toBe(first.guestId);
		const rows = await testDb
			.select({ id: guests.id })
			.from(guests)
			.where(eq(guests.clubId, seed.clubId));
		expect(rows).toHaveLength(1);
	});

	// The other half of #488, and the reason the fix above is a MATCH and not a
	// name compare: a shared number under a name that does not agree is two
	// different prospects, and merging them would understate the funnel.
	it("DOES create a second guest when the phone matches but the names disagree (#773 / #488)", async () => {
		await addGuestPresent({
			meetingId: seed.meetingId,
			newGuest: { name: "Samir Patel", phone: "(555) 987-6543" },
		});
		const second = await addGuestPresent({
			meetingId: seed.meetingId,
			newGuest: { name: "Priya Raman", phone: "(555) 987-6543" },
		});

		const rows = await testDb
			.select({ id: guests.id })
			.from(guests)
			.where(eq(guests.clubId, seed.clubId));
		expect(rows).toHaveLength(2);
		expect(rows.map((r) => r.id)).toContain(second.guestId);
	});

	// A guest who gives only a name is always a NEW guest. A name is not a dedup
	// key — two different Sam Rays must not collapse into one prospect.
	it("DOES create a second guest for a name-only entry, even when the name agrees (#773)", async () => {
		const first = await addGuestPresent({
			meetingId: seed.meetingId,
			newGuest: { name: "Sam Ray" },
		});
		const second = await addGuestPresent({
			meetingId: seed.meetingId,
			newGuest: { name: "Sam Ray" },
		});

		expect(second.guestId).not.toBe(first.guestId);
		const rows = await testDb
			.select({ id: guests.id })
			.from(guests)
			.where(eq(guests.clubId, seed.clubId));
		expect(rows).toHaveLength(2);
	});

	it("pre-lists a guest holding a role slot as present (fromRole)", async () => {
		const guestId = await newGuest("Nadia Visitor");
		await testDb
			.update(roleSlots)
			.set({ assignedGuestId: guestId, status: "claimed" })
			.where(eq(roleSlots.id, seed.slotId));

		const m = await loadMinutes(seed.meetingId);
		expect(m.guests).toEqual([
			{ guestId, name: "Nadia Visitor", fromRole: true },
		]);
	});

	it("pre-lists a guest who only spoke at Table Topics as present (fromRole, #374)", async () => {
		const guestId = await newGuest("Topics Only");
		await addTableTopicsSpeaker({ meetingId: seed.meetingId, guestId });

		const m = await loadMinutes(seed.meetingId);
		expect(m.guests).toEqual([
			{ guestId, name: "Topics Only", fromRole: true },
		]);
		expect(m.counts.guests).toBe(1);
		// Still derived — taking part never writes an attendance row (#218).
		const rows = await testDb
			.select({ id: meetingAttendance.id })
			.from(meetingAttendance)
			.where(eq(meetingAttendance.guestId, guestId));
		expect(rows).toHaveLength(0);
	});

	it("lists a Table Topics guest ONCE, as explicitly present when they also have an attendance row", async () => {
		const { guestId } = await addGuestPresent({
			meetingId: seed.meetingId,
			newGuest: { name: "Both Ways" },
		});
		await addTableTopicsSpeaker({ meetingId: seed.meetingId, guestId });

		const m = await loadMinutes(seed.meetingId);
		expect(m.guests).toEqual([{ guestId, name: "Both Ways", fromRole: false }]);
	});

	it("rejects an attendance row holding BOTH a member and a guest (DB check)", async () => {
		const guestId = await newGuest("Both");
		await expect(
			testDb.insert(meetingAttendance).values({
				meetingId: seed.meetingId,
				memberId: seed.memberId,
				guestId,
				status: "present",
			}),
		).rejects.toThrow();
	});

	it("rejects a Table Topics / award row holding BOTH assignees (DB check)", async () => {
		const guestId = await newGuest("Both2");
		await expect(
			testDb.insert(tableTopicsSpeakers).values({
				meetingId: seed.meetingId,
				memberId: seed.memberId,
				guestId,
			}),
		).rejects.toThrow();
		await expect(
			testDb.insert(meetingAwards).values({
				meetingId: seed.meetingId,
				category: "best_speaker",
				memberId: seed.memberId,
				guestId,
			}),
		).rejects.toThrow();
	});

	// protects=a stale tab or queued offline op that still sends `topic` succeeds
	// and stores no topic; fails_when=the validator rejects the stray key, or it
	// survives the parse and reaches the INSERT; no_claim=the server-fn wrapper
	// (auth gate, HTTP transport) is not run, only its real input validator and
	// the real logic against the test database.
	it("strips a stray topic key through the real addTableTopics validator", async () => {
		const parsed = addSpeakerSchema.parse({
			meetingId: seed.meetingId,
			memberId: seed.memberId,
			topic: "x",
		});
		expect(Object.keys(parsed)).not.toContain("topic");

		const created = await addTableTopicsSpeaker(parsed);
		const [row] = await testDb
			.select()
			.from(tableTopicsSpeakers)
			.where(eq(tableTopicsSpeakers.id, created.id));
		expect(row).toBeDefined();
		expect(Object.keys(row ?? {})).not.toContain("topic");
	});

	it("adds, orders, reorders, and removes Table Topics speakers", async () => {
		const first = await addTableTopicsSpeaker({
			meetingId: seed.meetingId,
			memberId: seed.memberId,
		});
		const second = await addTableTopicsSpeaker({
			meetingId: seed.meetingId,
			newGuest: { name: "Guesty" },
		});

		let m = await loadMinutes(seed.meetingId);
		expect(m.tableTopicsSpeakers.map((s) => s.id)).toEqual([
			first.id,
			second.id,
		]);
		expect(m.tableTopicsSpeakers[0]).toMatchObject({
			memberId: seed.memberId,
			isGuest: false,
		});
		expect(m.tableTopicsSpeakers[1]).toMatchObject({
			isGuest: true,
			name: "Guesty",
		});

		// Move the guest up — order flips.
		await moveTableTopicsSpeaker({
			meetingId: seed.meetingId,
			id: second.id,
			direction: "up",
		});
		m = await loadMinutes(seed.meetingId);
		expect(m.tableTopicsSpeakers.map((s) => s.id)).toEqual([
			second.id,
			first.id,
		]);

		await removeTableTopicsSpeaker({ meetingId: seed.meetingId, id: first.id });
		m = await loadMinutes(seed.meetingId);
		expect(m.tableTopicsSpeakers.map((s) => s.id)).toEqual([second.id]);
	});

	it("sets a single-valued award per category (upsert), then clears it", async () => {
		await setAward({
			meetingId: seed.meetingId,
			category: "best_speaker",
			memberId: seed.memberId,
		});
		// Re-set the same category to a guest — replaces, does not add a 2nd row.
		await setAward({
			meetingId: seed.meetingId,
			category: "best_speaker",
			newGuest: { name: "Award Guest" },
		});

		let m = await loadMinutes(seed.meetingId);
		const bestSpeaker = m.awards.find((a) => a.category === "best_speaker");
		expect(bestSpeaker).toMatchObject({
			name: "Award Guest",
			isGuest: true,
			memberId: null,
		});
		const awardRows = await testDb
			.select({ id: meetingAwards.id })
			.from(meetingAwards)
			.where(eq(meetingAwards.meetingId, seed.meetingId));
		expect(awardRows).toHaveLength(1);

		await clearAward({ meetingId: seed.meetingId, category: "best_speaker" });
		m = await loadMinutes(seed.meetingId);
		expect(
			m.awards.find((a) => a.category === "best_speaker")?.name,
		).toBeNull();
	});

	it("awardEligible scopes each award to that meeting's participants (#170)", async () => {
		const guestSpeakerId = await newGuest("Guest Speaker");
		// Speaker slots: one member, one guest. Evaluator slot: the admin member.
		await addRoleSlot({
			name: "Speaker",
			category: "speaker",
			memberId: seed.memberId,
		});
		await addRoleSlot({
			name: "Speaker",
			category: "speaker",
			guestId: guestSpeakerId,
		});
		await addRoleSlot({
			name: "Evaluator",
			category: "evaluator",
			memberId: seed.adminMemberId,
		});
		// A functionary role holder must NOT be eligible for any award, even though
		// the same member also holds a speaker slot above.
		await addRoleSlot({
			name: "Ah-Counter",
			category: "functionary",
			memberId: seed.memberId,
		});

		// Table Topics: the admin member + a guest.
		const ttGuestId = await newGuest("TT Guest");
		await addTableTopicsSpeaker({
			meetingId: seed.meetingId,
			memberId: seed.adminMemberId,
		});
		await addTableTopicsSpeaker({
			meetingId: seed.meetingId,
			guestId: ttGuestId,
		});

		const m = await loadMinutes(seed.meetingId);

		expect(m.awardEligible.best_speaker.memberIds).toEqual([seed.memberId]);
		expect(m.awardEligible.best_speaker.guestIds).toEqual([guestSpeakerId]);
		expect(m.awardEligible.best_evaluator.memberIds).toEqual([
			seed.adminMemberId,
		]);
		expect(m.awardEligible.best_evaluator.guestIds).toEqual([]);
		expect(m.awardEligible.best_table_topics.memberIds).toEqual([
			seed.adminMemberId,
		]);
		expect(m.awardEligible.best_table_topics.guestIds).toEqual([ttGuestId]);
	});

	it("always returns all three award categories, unset ones as null", async () => {
		const m = await loadMinutes(seed.meetingId);
		expect(m.awards.map((a) => a.category)).toEqual([
			"best_speaker",
			"best_evaluator",
			"best_table_topics",
		]);
		expect(m.awards.every((a) => a.name === null)).toBe(true);
	});

	describe("attendance cannot be recorded before the meeting day", () => {
		// `meeting_attendance` is the RECORD of who was in the room, and it is not
		// inert: it feeds the minutes PDF, the minutes email and the reporting
		// derivations. `gateAdmin` answers WHO may write and said nothing about
		// WHEN, so an officer could mark a member present on a meeting weeks away
		// and the false row propagated. The guest path already held this rule; the
		// officer path did not.
		//
		// `seedClub` schedules its meeting +7 days, so the default fixture IS the
		// rejection case and the allow cases move the date.
		async function moveMeetingTo(daysFromNow: number): Promise<void> {
			await testDb
				.update(meetings)
				.set({
					scheduledAt: new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000),
				})
				.where(eq(meetings.id, seed.meetingId));
		}

		it("rejects a future meeting, and writes nothing", async () => {
			await expect(assertAttendanceRecordable(seed.meetingId)).rejects.toThrow(
				ATTENDANCE_BEFORE_MEETING_MESSAGE,
			);

			// The observable that matters. A gate asserted only by its throw would
			// still pass if a caller ran it and then wrote anyway, so check the
			// table: nothing landed.
			const rows = await testDb
				.select()
				.from(meetingAttendance)
				.where(eq(meetingAttendance.meetingId, seed.meetingId));
			expect(rows).toEqual([]);
		});

		it("allows the meeting DAY itself — roll call is taken at the meeting", async () => {
			// The case `isMeetingOver` would get wrong: it is false all through
			// meeting day, so gating on it would hide roll call exactly when it is
			// taken. This test fails if the predicate is swapped for that one.
			await moveMeetingTo(0);
			await expect(
				assertAttendanceRecordable(seed.meetingId),
			).resolves.toBeUndefined();
		});

		it("allows a past meeting — minutes are usually filled in afterwards", async () => {
			await moveMeetingTo(-3);
			await expect(
				assertAttendanceRecordable(seed.meetingId),
			).resolves.toBeUndefined();
		});

		it("rejects a meeting that does not exist", async () => {
			await expect(assertAttendanceRecordable(randomUUID())).rejects.toThrow(
				"Meeting not found.",
			);
		});
	});

	describe("Table Topics refuses an unavailable member (#1319)", () => {
		async function speakerRows() {
			return testDb
				.select({ id: tableTopicsSpeakers.id })
				.from(tableTopicsSpeakers)
				.where(eq(tableTopicsSpeakers.meetingId, seed.meetingId));
		}
		const markRoll = (status: "present" | "absent") =>
			testDb.insert(meetingAttendance).values({
				meetingId: seed.meetingId,
				memberId: seed.memberId,
				status,
			});
		const markNotComing = () =>
			testDb.insert(meetingAttendancePlan).values({
				meetingId: seed.meetingId,
				memberId: seed.memberId,
				status: "not_coming",
			});

		it("refuses a member recorded Absent and inserts no row", async () => {
			// protects: the server rule behind the hidden picker entry (a stale tab
			//   or a queued offline add cannot add an Absent member).
			// fails_when: addTableTopicsSpeaker stops checking isMemberUnavailable,
			//   or checks it after the insert.
			// no_claim: says nothing about the picker UI or about guests.
			await markRoll("absent");
			await expect(
				addTableTopicsSpeaker({
					meetingId: seed.meetingId,
					memberId: seed.memberId,
				}),
			).rejects.toThrow(/is not available for this meeting/);
			expect(await speakerRows()).toHaveLength(0);
		});

		it("refuses a Not-coming member with no roll record", async () => {
			// protects: the plan arm of the rule when the roll is silent.
			// fails_when: the check reads only the roll, not the plan.
			// no_claim: nothing about a member with a roll record.
			await markNotComing();
			await expect(
				addTableTopicsSpeaker({
					meetingId: seed.meetingId,
					memberId: seed.memberId,
				}),
			).rejects.toThrow(/is not available for this meeting/);
			expect(await speakerRows()).toHaveLength(0);
		});

		it("accepts a Not-coming member recorded Present", async () => {
			// protects: the roll record wins over the plan (#1257).
			// fails_when: the check reads the plan without the roll.
			// no_claim: nothing about Absent members.
			await markNotComing();
			await markRoll("present");
			const { id } = await addTableTopicsSpeaker({
				meetingId: seed.meetingId,
				memberId: seed.memberId,
			});
			expect((await speakerRows()).map((r) => r.id)).toEqual([id]);
		});

		it("replays an existing speaker id after the member is marked Absent", async () => {
			// protects: idempotency comes before the refusal, so a lost-ack replay
			//   of an add made before the Absent mark is not turned into an error.
			// fails_when: the unavailability check runs before the id lookup.
			// no_claim: a NEW id for an Absent member still refuses (above).
			const id = randomUUID();
			await addTableTopicsSpeaker({
				meetingId: seed.meetingId,
				memberId: seed.memberId,
				id,
			});
			await markRoll("absent");
			await expect(
				addTableTopicsSpeaker({
					meetingId: seed.meetingId,
					memberId: seed.memberId,
					id,
				}),
			).resolves.toEqual({ id });
			expect(await speakerRows()).toHaveLength(1);
		});

		it("does not replay an id that belongs to another meeting", async () => {
			// protects: the replay lookup is scoped to this meeting, so an id reused
			//   from another meeting does not skip the availability check.
			// fails_when: the lookup matches on id alone.
			// no_claim: a same-meeting replay (above) still returns the row.
			const [other] = await testDb
				.insert(meetings)
				.values({
					clubId: seed.clubId,
					scheduledAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
					status: "scheduled",
				})
				.returning({ id: meetings.id });
			const id = randomUUID();
			await addTableTopicsSpeaker({
				// biome-ignore lint/style/noNonNullAssertion: insert above returns a row
				meetingId: other!.id,
				memberId: seed.memberId,
				id,
			});
			await markRoll("absent");
			await expect(
				addTableTopicsSpeaker({
					meetingId: seed.meetingId,
					memberId: seed.memberId,
					id,
				}),
			).rejects.toThrow(/is not available for this meeting/);
			expect(await speakerRows()).toHaveLength(0);
		});
	});
	describe("preferredName on members (#1332)", () => {
		async function personOf(memberId: string): Promise<string> {
			const [m] = await testDb
				.select({ personId: members.personId })
				.from(members)
				.where(eq(members.id, memberId));
			return m!.personId;
		}
		const preferredOf = async (memberId: string) =>
			(await loadMinutes(seed.meetingId)).members.find(
				(x) => x.memberId === memberId,
			)?.preferredName;

		it("returns the member's own preferred name over the person's", async () => {
			// protects: the club-authoritative alias wins (AC8), as memberGoesBy does.
			// fails_when: the person's value is selected, or coalesce args are swapped.
			// no_claim: nothing about the saved-attendance-only query path.
			await testDb
				.update(members)
				.set({ preferredName: "Memby" })
				.where(eq(members.id, seed.memberId));
			await testDb
				.update(people)
				.set({ preferredName: "Persony" })
				.where(eq(people.id, await personOf(seed.memberId)));
			expect(await preferredOf(seed.memberId)).toBe("Memby");
		});

		it("falls back to the person's preferred name", async () => {
			// protects: a member with no own alias still carries the person's (AC8).
			// fails_when: only members.preferredName is selected, or the join is dropped.
			// no_claim: nothing about which club's alias a second club sees.
			await testDb
				.update(people)
				.set({ preferredName: "Persony" })
				.where(eq(people.id, await personOf(seed.adminMemberId)));
			expect(await preferredOf(seed.adminMemberId)).toBe("Persony");
		});

		it("is null when neither has one, in the active roster and the saved-only rows", async () => {
			// protects: absence is null, never undefined or an empty string (AC8).
			// fails_when: the coalesce returns "" or the field is omitted.
			// no_claim: nothing about trimming whitespace-only values.
			expect(await preferredOf(seed.memberId)).toBeNull();
			await testDb
				.update(members)
				.set({ status: "inactive" })
				.where(eq(members.id, seed.memberId));
			await testDb.insert(meetingAttendance).values({
				meetingId: seed.meetingId,
				memberId: seed.memberId,
				status: "present",
			});
			expect(await preferredOf(seed.memberId)).toBeNull();
		});
	});
});
