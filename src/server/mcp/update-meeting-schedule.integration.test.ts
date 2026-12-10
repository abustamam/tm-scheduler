/**
 * DB-backed tests for `update_meeting_schedule` (#1514).
 *
 * Time is faked (Date only) to 2027-03-01, in the two weeks before the US
 * spring-forward on 2027-03-14, so a weekly Thursday rule in America/Chicago
 * straddles a DST boundary.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	apiTokens,
	clubMeetingRecurrence,
	clubs,
	guestInvites,
	guests,
	meetingGuestRsvps,
	meetings,
	officerTerms,
	roleSlots,
	venues,
} from "#/db/schema";
import { CLUB_ARCHIVED_MESSAGE } from "#/lib/club-archive";
import { utcToZonedWallTime } from "#/lib/datetime";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));
// Pass-through, so one test can make the top-up throw AFTER the club columns
// were written and see the transaction roll them back.
vi.mock("#/server/schedule-topup-logic", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("#/server/schedule-topup-logic")>();
	return {
		...actual,
		ensureScheduleToppedUp: vi.fn(actual.ensureScheduleToppedUp),
	};
});

vi.mock("#/server/recurrence-rule-logic", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("#/server/recurrence-rule-logic")>();
	return {
		...actual,
		selectOldPatternMeetings: vi.fn(actual.selectOldPatternMeetings),
	};
});

const { updateMeetingScheduleTool } = await import(
	"#/server/mcp/tools/update-meeting-schedule"
);
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { McpError } = await import("#/server/mcp/errors");
const { saveRecurrenceRule, getRecurrenceRule } = await import(
	"#/server/recurrence-rule-logic"
);
const { resolveVenueWrite } = await import("#/server/venue-logic");
const { ensureScheduleToppedUp } = await import(
	"#/server/schedule-topup-logic"
);
const recurrenceLogic = await import("#/server/recurrence-rule-logic");

const TZ = "America/Chicago";
const NOW = new Date("2027-03-01T12:00:00Z");

const weeklyThursday = {
	mode: "interval" as const,
	weekday: 4,
	intervalWeeks: 1,
	anchorDate: "2027-01-07",
	ordinals: null,
	timeOfDay: "18:45",
	location: "Main Hall",
	keepAhead: 4,
	enabled: true,
};

interface Result {
	applied: boolean;
	clubId: string;
	summary: string;
	plan: {
		changes: Record<string, { from: unknown; to: unknown }>;
		noop: boolean;
		recreated: {
			meetingId: string;
			date: string;
			time: string;
			newTime: string;
		}[];
		removedWithoutReplacement: {
			meetingId: string;
			date: string;
			time: string;
		}[];
		created: { date: string; time: string; location: string | null }[];
		lengthForNewMeetings: number;
		staying: { meetingId: string; date: string; time: string; note: string }[];
		warnings: string[];
		currentScheduleText: string | null;
		futureMeetingsKeepingLocation: number;
	};
	planHash?: string;
	created?: number;
}

describe.skipIf(!hasTestDb)("update_meeting_schedule (#1514)", () => {
	let seed: SeededClub;
	/** The columns a club default's text is stored as (#1702): the pair and the old text. */
	async function defaultVenueSet(clubId: string, text: string | null) {
		const v = await resolveVenueWrite(testDb, clubId, text, "officer");
		return {
			defaultLocation: v.location,
			defaultVenueId: v.venueId,
			defaultRoom: v.room,
		};
	}
	/** The columns a per-meeting location is stored as (#1702). */
	async function meetingVenueSet(clubId: string, text: string | null) {
		const v = await resolveVenueWrite(testDb, clubId, text, "officer");
		return { location: v.location, venueId: v.venueId, room: v.room };
	}
	let adminToken: string;
	let memberToken: string;

	async function mintToken(userId: string): Promise<string> {
		const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
		await testDb
			.insert(apiTokens)
			.values({ userId, tokenHash: hashApiToken(raw) });
		return raw;
	}

	function call(token: string, input: Record<string, unknown>) {
		return updateMeetingScheduleTool.handler(
			{ clubId: seed.clubId, ...input },
			{ rawToken: token },
		);
	}
	async function preview(input: Record<string, unknown>) {
		return (await call(adminToken, input)) as Result;
	}
	async function apply(input: Record<string, unknown>, hash: string) {
		return (await call(adminToken, { ...input, planHash: hash })) as Result;
	}

	async function future() {
		const rows = await testDb
			.select({
				id: meetings.id,
				scheduledAt: meetings.scheduledAt,
				lengthMinutes: meetings.lengthMinutes,
			})
			.from(meetings)
			.where(
				and(eq(meetings.clubId, seed.clubId), eq(meetings.status, "scheduled")),
			);
		return rows.sort(
			(a, b) => a.scheduledAt.getTime() - b.scheduledAt.getTime(),
		);
	}
	const localTime = (d: Date) => utcToZonedWallTime(d, TZ).slice(11, 16);

	async function snapshot() {
		const rule = await getRecurrenceRule(seed.clubId);
		const club = await testDb.query.clubs.findFirst({
			where: eq(clubs.id, seed.clubId),
		});
		return { rule, club, meetings: await future() };
	}

	async function expectMcpError(p: Promise<unknown>, code: string) {
		const err = await p.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(McpError);
		expect((err as InstanceType<typeof McpError>).code).toBe(code);
		return err as InstanceType<typeof McpError>;
	}

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
		seed = await seedClub();
		await testDb.delete(meetings).where(eq(meetings.clubId, seed.clubId));
		await testDb
			.update(clubs)
			.set({
				timezone: TZ,
				district: "District 99",
				mission: "Our mission",
				meetingSchedule: "Thursdays, 6:45 PM",
			})
			.where(eq(clubs.id, seed.clubId));
		await saveRecurrenceRule(seed.clubId, weeklyThursday, NOW);
		adminToken = await mintToken(seed.adminUserId);
		memberToken = await mintToken(seed.memberUserId);
	});

	afterEach(async () => {
		vi.useRealTimers();
		await testDb
			.delete(apiTokens)
			.where(inArray(apiTokens.userId, [seed.adminUserId, seed.memberUserId]));
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	it("a preview writes nothing: rule, club row and meetings are unchanged", async () => {
		const before = await snapshot();
		const r = await preview({
			timeOfDay: "19:30",
			scheduleText: "Thursdays, 7:30 PM",
			defaultMeetingMinutes: 60,
		});
		expect(r.applied).toBe(false);
		expect(r.planHash).toMatch(/^[0-9a-f]{64}$/);
		expect(r.plan.changes.timeOfDay).toEqual({ from: "18:45", to: "19:30" });
		expect(r.plan.changes.defaultMeetingMinutes).toEqual({ from: 90, to: 60 });
		expect(r.plan.recreated).toHaveLength(4);
		expect(await snapshot()).toEqual(before);
	});

	it("a time change recreates untouched future meetings at the new local time across DST", async () => {
		const before = await future();
		expect(before.map((m) => localTime(m.scheduledAt))).toEqual(
			Array(4).fill("18:45"),
		);
		const input = { timeOfDay: "19:30" };
		const p = await preview(input);
		const out = await apply(input, p.planHash as string);
		expect(out.applied).toBe(true);

		const after = await future();
		expect(after).toHaveLength(4);
		expect(after.map((m) => localTime(m.scheduledAt))).toEqual(
			Array(4).fill("19:30"),
		);
		// Same local dates; the UTC hour moved with the DST changeover.
		expect(
			after.map((m) => utcToZonedWallTime(m.scheduledAt, TZ).slice(0, 10)),
		).toEqual(
			before.map((m) => utcToZonedWallTime(m.scheduledAt, TZ).slice(0, 10)),
		);
		const utcHours = new Set(after.map((m) => m.scheduledAt.getUTCHours()));
		expect(utcHours.size).toBe(2);
		expect(before.some((m) => after.some((a) => a.id === m.id))).toBe(false);
		// Only timeOfDay moved in the rule.
		const rule = await getRecurrenceRule(seed.clubId);
		expect(rule).toMatchObject({ ...weeklyThursday, timeOfDay: "19:30" });
	});

	it("a touched meeting keeps its time and is listed as staying; the planned delete set is exactly what the save deleted", async () => {
		const before = await future();
		const touched = before[1];
		await testDb
			.update(roleSlots)
			.set({ assignedMemberId: seed.memberId, status: "claimed" })
			.where(eq(roleSlots.meetingId, touched.id));

		const input = { timeOfDay: "19:30" };
		const p = await preview(input);
		expect(p.plan.staying.map((m) => m.meetingId)).toEqual([touched.id]);
		expect(p.plan.staying[0].note).toContain("in the app");
		const planned = p.plan.recreated.map((m) => m.meetingId).sort();
		expect(planned).toEqual(
			before
				.filter((m) => m.id !== touched.id)
				.map((m) => m.id)
				.sort(),
		);

		await apply(input, p.planHash as string);
		const after = await future();
		const survivors = before.filter((m) => after.some((a) => a.id === m.id));
		const deleted = before.filter((m) => !after.some((a) => a.id === m.id));
		expect(survivors.map((m) => m.id)).toEqual([touched.id]);
		expect(deleted.map((m) => m.id).sort()).toEqual(planned);
		const kept = after.find((m) => m.id === touched.id);
		expect(localTime((kept as { scheduledAt: Date }).scheduledAt)).toBe(
			"18:45",
		);
	});

	it("a meeting touched between preview and apply is PLAN_STALE and nothing is deleted", async () => {
		const before = await future();
		const input = { timeOfDay: "19:30" };
		const p = await preview(input);
		await testDb
			.update(roleSlots)
			.set({ assignedMemberId: seed.memberId, status: "claimed" })
			.where(eq(roleSlots.meetingId, before[2].id));

		const err = await expectMcpError(
			apply(input, p.planHash as string),
			"PLAN_STALE",
		);
		const detail = err.detail as { plan: Result["plan"]; planHash: string };
		expect(detail.planHash).toMatch(/^[0-9a-f]{64}$/);
		expect(detail.planHash).not.toBe(p.planHash);
		// The fresh plan names the newly touched meeting as staying.
		expect(detail.plan.staying.map((m) => m.meetingId)).toEqual([before[2].id]);
		expect((await future()).map((m) => m.id)).toEqual(before.map((m) => m.id));
		expect((await getRecurrenceRule(seed.clubId))?.timeOfDay).toBe("18:45");
	});

	it("scheduleText alone leaves the rule, district and mission unchanged, and warns nothing", async () => {
		const before = await snapshot();
		const input = { scheduleText: "  Thursdays at 6:45 PM  " };
		const p = await preview(input);
		expect(p.plan.warnings).toEqual([]);
		await apply(input, p.planHash as string);
		const after = await snapshot();
		expect(after.club?.meetingSchedule).toBe("Thursdays at 6:45 PM");
		expect(after.club?.district).toBe("District 99");
		expect(after.club?.mission).toBe("Our mission");
		expect(after.rule).toEqual(before.rule);
		expect(after.meetings).toEqual(before.meetings);
	});

	it("scheduleText null clears the line", async () => {
		const input = { scheduleText: null };
		const p = await preview(input);
		await apply(input, p.planHash as string);
		expect((await snapshot()).club?.meetingSchedule).toBeNull();
	});

	it("a time change without scheduleText warns the line may be stale, and does not block", async () => {
		const p = await preview({ timeOfDay: "19:30" });
		expect(p.plan.currentScheduleText).toBe("Thursdays, 6:45 PM");
		expect(p.plan.warnings.join(" ")).toContain("Thursdays, 6:45 PM");
		const withText = await preview({
			timeOfDay: "19:30",
			scheduleText: "Thursdays, 7:30 PM",
		});
		expect(withText.plan.warnings).toEqual([]);
	});

	it("defaultMeetingMinutes alone changes what the next new meeting gets and leaves existing ones", async () => {
		const before = await future();
		const input = { defaultMeetingMinutes: 60 };
		const p = await preview(input);
		await apply(input, p.planHash as string);

		const mid = await future();
		expect(mid.map((m) => [m.id, m.lengthMinutes])).toEqual(
			before.map((m) => [m.id, m.lengthMinutes]),
		);
		await testDb.delete(meetings).where(eq(meetings.id, before[3].id));
		await ensureScheduleToppedUp(seed.clubId, NOW);
		const after = await future();
		expect(after).toHaveLength(4);
		const created = after.find((m) => !before.some((b) => b.id === m.id));
		expect(created?.lengthMinutes).toBe(60);
		expect(after.filter((m) => m.lengthMinutes === 90)).toHaveLength(3);
	});

	it("an input that changes nothing plans a no-op and the apply writes nothing", async () => {
		const before = await snapshot();
		const input = {
			timeOfDay: "18:45",
			scheduleText: "Thursdays, 6:45 PM",
			defaultMeetingMinutes: 90,
		};
		const p = await preview(input);
		expect(p.plan.noop).toBe(true);
		expect(p.summary).toMatch(/Nothing to change/);
		const out = await apply(input, p.planHash as string);
		expect(out.applied).toBe(true);
		expect(await snapshot()).toEqual(before);
	});

	it("refuses a plain member with FORBIDDEN", async () => {
		await expectMcpError(
			call(memberToken, { timeOfDay: "19:30" }),
			"FORBIDDEN",
		);
	});

	it("refuses an archived club with ARCHIVED", async () => {
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, seed.clubId));
		const err = await expectMcpError(
			call(adminToken, { timeOfDay: "19:30" }),
			"ARCHIVED",
		);
		expect(err.message).toBe(CLUB_ARCHIVED_MESSAGE);
	});

	it("refuses a time change on a club with no standing rule with VALIDATION", async () => {
		await testDb
			.delete(clubMeetingRecurrence)
			.where(eq(clubMeetingRecurrence.clubId, seed.clubId));
		const err = await expectMcpError(
			call(adminToken, { timeOfDay: "19:30" }),
			"VALIDATION",
		);
		expect(err.message).toContain("meeting schedule in the app first");
		// The other two fields still work without a rule.
		const p = await preview({ defaultMeetingMinutes: 45 });
		expect(p.plan.changes.defaultMeetingMinutes).toEqual({ from: 90, to: 45 });
	});

	it.each([
		["a bad time", { timeOfDay: "25:00" }],
		["a non-time", { timeOfDay: "6pm" }],
		["a zero length", { defaultMeetingMinutes: 0 }],
		["a fractional length", { defaultMeetingMinutes: 60.5 }],
		["an absurd length", { defaultMeetingMinutes: 100000 }],
		["no field at all", {}],
	])("refuses %s with VALIDATION", async (_label, input) => {
		await expectMcpError(call(adminToken, input), "VALIDATION");
	});

	it("refuses a time change while the schedule is switched off, and writes nothing", async () => {
		await testDb
			.update(clubMeetingRecurrence)
			.set({ enabled: false })
			.where(eq(clubMeetingRecurrence.clubId, seed.clubId));
		const before = await snapshot();
		const err = await expectMcpError(
			call(adminToken, { timeOfDay: "19:30" }),
			"VALIDATION",
		);
		expect(err.message).toBe(
			"This club's standing meeting schedule is switched off, so a new time would delete meetings and create none. Switch the schedule on in the app first, then change the time.",
		);
		expect(await snapshot()).toEqual(before);
		// The other fields do not need the schedule on.
		const p = await preview({ defaultMeetingMinutes: 45 });
		expect(p.plan.changes.defaultMeetingMinutes).toEqual({ from: 90, to: 45 });
	});

	it("a member sending invalid input gets FORBIDDEN, not the bounds", async () => {
		await expectMcpError(
			call(memberToken, { defaultMeetingMinutes: 100000 }),
			"FORBIDDEN",
		);
		await expectMcpError(call(memberToken, {}), "FORBIDDEN");
		await expectMcpError(
			call(memberToken, { scheduleText: "x".repeat(201) }),
			"FORBIDDEN",
		);
		// An officer still sees the bound.
		await expectMcpError(
			call(adminToken, { defaultMeetingMinutes: 1441 }),
			"VALIDATION",
		);
		// The edge itself is accepted.
		const ok = await preview({ defaultMeetingMinutes: 1440 });
		expect(ok.plan.changes.defaultMeetingMinutes).toEqual({
			from: 90,
			to: 1440,
		});
		const text = await preview({ scheduleText: "x".repeat(200) });
		expect(text.plan.changes.scheduleText?.to).toHaveLength(200);
		await expectMcpError(
			call(adminToken, { scheduleText: "x".repeat(201) }),
			"VALIDATION",
		);
	});

	it("a guest RSVP or invite keeps its meeting: listed as staying, not deleted", async () => {
		const before = await future();
		const [g] = await testDb
			.insert(guests)
			.values(
				await withGuestPerson({ clubId: seed.clubId, name: "Visiting Vi" }),
			)
			.returning({ id: guests.id });
		const guestId = (g as { id: string }).id;
		await testDb.insert(meetingGuestRsvps).values({
			clubId: seed.clubId,
			meetingId: before[0].id,
			guestId,
			clientKey: randomUUID(),
		});
		await testDb.insert(guestInvites).values({
			clubId: seed.clubId,
			meetingId: before[1].id,
			guestId,
		});

		const input = { timeOfDay: "19:30" };
		const p = await preview(input);
		expect(p.plan.staying.map((m) => m.meetingId).sort()).toEqual(
			[before[0].id, before[1].id].sort(),
		);
		expect(p.plan.recreated).toHaveLength(2);
		await apply(input, p.planHash as string);
		const after = (await future()).map((m) => m.id);
		expect(after).toContain(before[0].id);
		expect(after).toContain(before[1].id);
		expect(
			await testDb
				.select()
				.from(meetingGuestRsvps)
				.where(eq(meetingGuestRsvps.meetingId, before[0].id)),
		).toHaveLength(1);
		expect(
			await testDb
				.select()
				.from(guestInvites)
				.where(eq(guestInvites.meetingId, before[1].id)),
		).toHaveLength(1);
	});

	it.each([
		["location", { location: "Zoom room" }],
		["length", { lengthMinutes: 45 }],
		["join link", { joinUrl: "https://example.com/join" }],
		["meeting number", { meetingNumber: 77 }],
	])("a per-meeting %s override is listed as staying, not deleted", async (_l, patch) => {
		const before = await future();
		await testDb
			.update(meetings)
			.set({
				...patch,
				...("location" in patch
					? await meetingVenueSet(seed.clubId, patch.location)
					: {}),
			})
			.where(eq(meetings.id, before[2].id));
		const input = { timeOfDay: "19:30" };
		const p = await preview(input);
		expect(p.plan.staying.map((m) => m.meetingId)).toEqual([before[2].id]);
		expect(p.plan.recreated.map((m) => m.meetingId)).not.toContain(
			before[2].id,
		);
		await apply(input, p.planHash as string);
		expect((await future()).map((m) => m.id)).toContain(before[2].id);
	});

	it("after the club default length changes, a time change keeps those meetings with their own note", async () => {
		await apply(
			{ defaultMeetingMinutes: 60 },
			(await preview({ defaultMeetingMinutes: 60 })).planHash as string,
		);
		const before = await future();
		const p = await preview({ timeOfDay: "19:30" });
		expect(p.plan.recreated).toHaveLength(0);
		expect(p.plan.staying).toHaveLength(before.length);
		for (const m of p.plan.staying) {
			expect(m.note).toContain("default length, venue or video-call link");
			expect(m.note).toContain("stays at its old time");
			expect(m.note).not.toContain("Someone has touched");
		}
		await apply({ timeOfDay: "19:30" }, p.planHash as string);
		const after = await future();
		expect(after.map((m) => m.id)).toEqual(before.map((m) => m.id));
		expect(after.every((m) => localTime(m.scheduledAt) === "18:45")).toBe(true);
	});

	it("after the default length changes, a genuinely touched meeting still says touched", async () => {
		await apply(
			{ defaultMeetingMinutes: 60 },
			(await preview({ defaultMeetingMinutes: 60 })).planHash as string,
		);
		const before = await future();
		await testDb
			.update(meetings)
			.set({ theme: "Space" })
			.where(eq(meetings.id, before[0].id));
		const p = await preview({ timeOfDay: "19:30" });
		const line = p.plan.staying.find((m) => m.meetingId === before[0].id);
		expect(line?.note).toContain("Someone has touched");
	});

	it("a planned delete set that differs from what the save deletes rolls everything back and is PLAN_STALE with a fresh plan", async () => {
		const before = await snapshot();
		const input = { timeOfDay: "19:30", defaultMeetingMinutes: 60 };
		const selection = vi.mocked(recurrenceLogic.selectOldPatternMeetings);
		const real = selection.getMockImplementation() as NonNullable<
			ReturnType<typeof selection.getMockImplementation>
		>;
		// The plan (preview and the apply's re-plan, both through the tool's own
		// call) sees one meeting fewer than the save's internal selection does, so
		// the hash matches and only the DRIFT check can catch it.
		selection.mockImplementation(async (...args) => {
			const r = await real(...args);
			return { ...r, deleted: r.deleted.slice(1) };
		});
		try {
			const p = await preview(input);
			expect(p.plan.recreated).toHaveLength(3);
			const err = await expectMcpError(
				apply(input, p.planHash as string),
				"PLAN_STALE",
			);
			const detail = err.detail as {
				plan: Result["plan"];
				planHash: string;
			};
			expect(detail.plan.recreated).toHaveLength(3);
			expect(detail.planHash).toMatch(/^[0-9a-f]{64}$/);
		} finally {
			selection.mockImplementation(real);
		}
		// Rolled back: rule, club columns (length too) and every meeting.
		expect(await snapshot()).toEqual(before);
	});

	it.each([
		["a 1440-minute length", { defaultMeetingMinutes: 1440 }, true],
		["a 1441-minute length", { defaultMeetingMinutes: 1441 }, false],
		["a 200-character line", { scheduleText: "x".repeat(200) }, true],
		["a 201-character line", { scheduleText: "x".repeat(201) }, false],
	])("the tool schema takes %s: %s", async (_l, input, ok) => {
		if (ok) {
			expect((await preview(input)).applied).toBe(false);
		} else {
			await expectMcpError(call(adminToken, input), "VALIDATION");
		}
	});

	it("a failure after the club columns are written rolls everything back", async () => {
		const before = await snapshot();
		vi.mocked(ensureScheduleToppedUp).mockRejectedValueOnce(
			new Error("boom after the club write"),
		);
		const input = {
			timeOfDay: "19:30",
			scheduleText: "Thursdays, 7:30 PM",
			defaultMeetingMinutes: 60,
		};
		const p = await preview(input);
		await expect(apply(input, p.planHash as string)).rejects.toThrow(
			"boom after the club write",
		);
		const after = await snapshot();
		expect(after.club?.meetingSchedule).toBe("Thursdays, 6:45 PM");
		expect(after.club?.defaultMeetingMinutes).toBe(90);
		expect(after).toEqual(before);
	});

	it("today's meeting moved to a time that has passed by apply is PLAN_STALE, and nothing is deleted", async () => {
		// Thursday 2027-03-04, 17:55 Chicago (CST, UTC-6).
		vi.setSystemTime(new Date("2027-03-04T23:55:00Z"));
		const before = await future();
		const today = before.find(
			(m) =>
				utcToZonedWallTime(m.scheduledAt, TZ).slice(0, 10) === "2027-03-04",
		);
		expect(today).toBeDefined();
		const input = { timeOfDay: "18:00" };
		const p = await preview(input);
		expect(p.plan.recreated.map((m) => m.date)).toContain("2027-03-04");
		expect(p.plan.created.map((c) => c.date)).toContain("2027-03-04");

		// 18:05: the 18:00 slot has gone; today's old 18:45 meeting still exists.
		vi.setSystemTime(new Date("2027-03-05T00:05:00Z"));
		const err = await expectMcpError(
			apply(input, p.planHash as string),
			"PLAN_STALE",
		);
		const detail = err.detail as { plan: Result["plan"] };
		expect(detail.plan.created.map((c) => c.date)).not.toContain("2027-03-04");
		expect(detail.plan.removedWithoutReplacement.map((m) => m.date)).toEqual([
			"2027-03-04",
		]);
		expect((await future()).map((m) => m.id)).toEqual(before.map((m) => m.id));
		expect((await getRecurrenceRule(seed.clubId))?.timeOfDay).toBe("18:45");
	});

	it("a default length changed between preview and apply is PLAN_STALE, even for a time-only preview", async () => {
		const input = { timeOfDay: "19:30" };
		const p = await preview(input);
		expect(p.plan.lengthForNewMeetings).toBe(90);
		await testDb
			.update(clubs)
			.set({ defaultMeetingMinutes: 60 })
			.where(eq(clubs.id, seed.clubId));
		const err = await expectMcpError(
			apply(input, p.planHash as string),
			"PLAN_STALE",
		);
		const detail = err.detail as { plan: Result["plan"] };
		expect(detail.plan.lengthForNewMeetings).toBe(60);
	});

	it("a time change and a new default length together: recreated meetings get the new length", async () => {
		const input = { timeOfDay: "19:30", defaultMeetingMinutes: 60 };
		const p = await preview(input);
		expect(p.plan.lengthForNewMeetings).toBe(60);
		await apply(input, p.planHash as string);
		const after = await future();
		expect(after).toHaveLength(4);
		expect(after.map((m) => m.lengthMinutes)).toEqual([60, 60, 60, 60]);
		expect(after.map((m) => localTime(m.scheduledAt))).toEqual(
			Array(4).fill("19:30"),
		);
	});

	it("an apply returns the created count; the summary is singular for one meeting and plural for several", async () => {
		const plural = await preview({ timeOfDay: "19:30" });
		expect(plural.summary).toContain("4 meetings recreated");
		const out = await apply({ timeOfDay: "19:30" }, plural.planHash as string);
		expect(out.created).toBe(4);

		// Touch three of the four, so exactly one is recreated.
		const now = await future();
		for (const m of now.slice(0, 3)) {
			await testDb
				.update(roleSlots)
				.set({ assignedMemberId: seed.memberId, status: "claimed" })
				.where(eq(roleSlots.meetingId, m.id));
		}
		const one = await preview({ timeOfDay: "20:15" });
		expect(one.summary).toContain("1 meeting recreated");
		expect(one.summary).not.toContain("1 meetings");
		const out2 = await apply({ timeOfDay: "20:15" }, one.planHash as string);
		expect(out2.created).toBe(1);
	});

	it("warns that no schedule line is set when there is none to go stale", async () => {
		await testDb
			.update(clubs)
			.set({ meetingSchedule: null })
			.where(eq(clubs.id, seed.clubId));
		const p = await preview({ timeOfDay: "19:30" });
		expect(p.plan.warnings).toEqual([
			"No schedule line is set for guests, so nothing there can be out of date.",
		]);
	});

	async function moveUntouchedOntoNextRuleDate() {
		const before = await future();
		const [moved, displaced] = before;
		const originalDate = utcToZonedWallTime(moved.scheduledAt, TZ).slice(0, 10);
		// The officer's move lands on a rule date; the meeting already there is gone.
		await testDb.delete(meetings).where(eq(meetings.id, displaced.id));
		const movedTo = new Date(moved.scheduledAt.getTime() + 7 * 86_400_000);
		await testDb
			.update(meetings)
			.set({ scheduledAt: movedTo, slotDate: originalDate })
			.where(eq(meetings.id, moved.id));
		return { moved, movedTo, originalDate };
	}

	it("an untouched meeting an officer moved onto another rule date survives a time change from update_meeting_schedule (#1521)", async () => {
		const { moved, movedTo, originalDate } =
			await moveUntouchedOntoNextRuleDate();
		const input = { timeOfDay: "19:30" };
		const p = await preview(input);
		expect(p.plan.recreated.map((m) => m.meetingId)).not.toContain(moved.id);
		expect(p.plan.staying.map((m) => m.meetingId)).toContain(moved.id);

		const out = await apply(input, p.planHash as string);
		expect(out.applied).toBe(true);
		const after = await future();
		const survivor = after.find((m) => m.id === moved.id);
		expect(survivor?.scheduledAt.getTime()).toBe(movedTo.getTime());
		const dates = after.map((m) =>
			utcToZonedWallTime(m.scheduledAt, TZ).slice(0, 10),
		);
		expect(dates).not.toContain(originalDate);
		expect(dates).toHaveLength(new Set(dates).size);
	});

	it("the same moved meeting survives a time change saved from the web (#1521)", async () => {
		const { moved, movedTo, originalDate } =
			await moveUntouchedOntoNextRuleDate();
		await saveRecurrenceRule(
			seed.clubId,
			{ ...weeklyThursday, timeOfDay: "19:30" },
			NOW,
		);
		const after = await future();
		expect(after.find((m) => m.id === moved.id)?.scheduledAt.getTime()).toBe(
			movedTo.getTime(),
		);
		expect(
			after.map((m) => utcToZonedWallTime(m.scheduledAt, TZ).slice(0, 10)),
		).not.toContain(originalDate);
	});

	it("preview and apply agree for a club holding a moved meeting, and its slot date stays reserved (#1521)", async () => {
		const before = await future();
		const moved = before[0];
		const slotDate = utcToZonedWallTime(moved.scheduledAt, TZ).slice(0, 10);
		await testDb
			.update(meetings)
			.set({
				scheduledAt: new Date(moved.scheduledAt.getTime() + 2 * 86_400_000),
				slotDate,
			})
			.where(eq(meetings.id, moved.id));
		// Touched, so the time change leaves it alone.
		await testDb
			.update(roleSlots)
			.set({ assignedMemberId: seed.memberId, status: "claimed" })
			.where(eq(roleSlots.meetingId, moved.id));

		const input = { timeOfDay: "19:30" };
		const p = await preview(input);
		// `created` is every meeting the apply will leave in place of the deleted ones.
		const plannedDates = p.plan.created.map((m) => m.date);
		expect(plannedDates).not.toContain(slotDate);
		expect(p.plan.recreated.map((m) => m.date)).not.toContain(slotDate);

		const out = await apply(input, p.planHash as string);
		expect(out.applied).toBe(true);
		const after = await future();
		const afterDates = after.map((m) =>
			utcToZonedWallTime(m.scheduledAt, TZ).slice(0, 10),
		);
		expect(afterDates).not.toContain(slotDate);
		expect(afterDates).toHaveLength(new Set(afterDates).size);
		// Every date the apply produced was in the preview, plus the staying one.
		const stayingDate = utcToZonedWallTime(
			(after.find((m) => m.id === moved.id) as { scheduledAt: Date })
				.scheduledAt,
			TZ,
		).slice(0, 10);
		expect([...afterDates].sort()).toEqual(
			[...plannedDates, stayingDate].sort(),
		);
	});

	describe("location, default location and default link (#1699)", () => {
		async function locations() {
			const rows = await testDb
				.select({
					id: meetings.id,
					scheduledAt: meetings.scheduledAt,
					location: meetings.location,
				})
				.from(meetings)
				.where(eq(meetings.clubId, seed.clubId));
			return rows.sort(
				(a, b) => a.scheduledAt.getTime() - b.scheduledAt.getTime(),
			);
		}
		async function clubRow() {
			return testDb.query.clubs.findFirst({ where: eq(clubs.id, seed.clubId) });
		}
		/** Remove the last meeting and let the top-up create the next one. */
		async function topUpOne() {
			const before = await locations();
			const last = before[before.length - 1];
			await testDb.delete(meetings).where(eq(meetings.id, last.id));
			await ensureScheduleToppedUp(seed.clubId, NOW, testDb);
			const after = await locations();
			return after.filter((m) => !before.some((b) => b.id === m.id));
		}

		it("previews then applies a location change: only the rule's location moves, existing meetings keep theirs, the next top-up uses the new one", async () => {
			const before = await snapshot();
			const meetingsBefore = await locations();
			expect(meetingsBefore.every((m) => m.location === "Main Hall")).toBe(
				true,
			);

			const input = { location: "Room 2" };
			const p = await preview(input);
			expect(p.applied).toBe(false);
			expect(p.plan.changes.location).toEqual({
				from: "Main Hall",
				to: "Room 2",
			});
			expect(p.plan.futureMeetingsKeepingLocation).toBe(4);
			expect(p.plan.warnings.join(" ")).toContain("edit_meeting");
			expect(p.plan.warnings.join(" ")).toContain("4 future scheduled");
			// A preview writes nothing.
			expect((await snapshot()).rule).toEqual(before.rule);

			const out = await apply(input, p.planHash as string);
			expect(out.applied).toBe(true);
			const rule = await getRecurrenceRule(seed.clubId);
			expect(rule).toMatchObject({ ...weeklyThursday, location: "Room 2" });
			expect({
				...rule,
				location: null,
				venueId: null,
				updatedAt: null,
			}).toEqual({
				...before.rule,
				location: null,
				venueId: null,
				updatedAt: null,
			});
			expect(await locations()).toEqual(meetingsBefore);

			const created = await topUpOne();
			expect(created).toHaveLength(1);
			expect(created[0].location).toBe("Room 2");
		});

		it("location null clears the rule's location and top-up falls back to the club default", async () => {
			await testDb
				.update(clubs)
				.set(await defaultVenueSet(seed.clubId, "Library"))
				.where(eq(clubs.id, seed.clubId));
			const input = { location: null };
			const p = await preview(input);
			await apply(input, p.planHash as string);
			expect((await getRecurrenceRule(seed.clubId))?.location).toBeNull();
			const created = await topUpOne();
			expect(created[0].location).toBe("Library");
		});

		it("a location change on a club with no standing schedule is VALIDATION and writes nothing", async () => {
			await testDb
				.delete(clubMeetingRecurrence)
				.where(eq(clubMeetingRecurrence.clubId, seed.clubId));
			const before = await snapshot();
			await expectMcpError(
				preview({ location: "Room 2", defaultLocation: "Library" }),
				"VALIDATION",
			);
			// The apply path reaches the same refusal and writes nothing either.
			await expectMcpError(
				apply({ location: "Room 2", defaultLocation: "Library" }, "any-hash"),
				"VALIDATION",
			);
			expect(await snapshot()).toEqual(before);
		});

		it("a blank location and a blank defaultLocation are stored as null", async () => {
			await testDb
				.update(clubs)
				.set(await defaultVenueSet(seed.clubId, "Library"))
				.where(eq(clubs.id, seed.clubId));
			const input = { location: "   ", defaultLocation: "" };
			const p = await preview(input);
			expect(p.plan.changes.location).toEqual({
				from: "Main Hall",
				to: null,
			});
			expect(p.plan.changes.defaultLocation).toEqual({
				from: "Library",
				to: null,
			});
			await apply(input, p.planHash as string);
			expect((await getRecurrenceRule(seed.clubId))?.location).toBeNull();
			expect((await clubRow())?.defaultLocation).toBeNull();
		});

		it("the location warning says a later time change leaves existing meetings at their old time", async () => {
			const p = await preview({ location: "Room 2" });
			const warning = p.plan.warnings.join(" ");
			expect(warning).toContain("edit_meeting");
			expect(warning).toContain("if the time later changes");
			// True in every case: it names the condition, not a certainty.
			expect(warning).toContain("then differs from the defaults");
			expect(warning).not.toContain("they count as differing");
		});

		it("a defaultLocation change against a rule with its own location does not claim the meetings will differ", async () => {
			const p = await preview({ defaultLocation: "Library" });
			const warning = p.plan.warnings.join(" ");
			expect(warning).toContain("if the time later changes");
			expect(warning).not.toContain("Because they differ");
		});

		it("what the top-up creates differing from the plan rolls everything back and is PLAN_STALE", async () => {
			const last = (await locations()).at(-1);
			await testDb.delete(meetings).where(eq(meetings.id, last?.id ?? ""));
			const before = await snapshot();
			const input = { location: "Room 2" };
			const p = await preview(input);
			expect(p.plan.created).toHaveLength(1);
			// Run the real top-up, then drop the meeting it created: as if a
			// concurrent change had altered the slots after the re-plan.
			const real = vi.mocked(ensureScheduleToppedUp).getMockImplementation();
			vi.mocked(ensureScheduleToppedUp).mockImplementationOnce(
				async (...args) => {
					const r = await (real as NonNullable<typeof real>)(...args);
					// On the apply's own transaction: the new row is not visible elsewhere.
					await (args[2] as typeof testDb)
						.delete(meetings)
						.where(
							and(
								eq(meetings.clubId, seed.clubId),
								eq(meetings.location, "Room 2"),
							),
						);
					return r;
				},
			);
			await expectMcpError(apply(input, p.planHash as string), "PLAN_STALE");
			expect(await snapshot()).toEqual(before);
		});

		it("what the top-up creates differing from the plan with the right count but another location is PLAN_STALE", async () => {
			const last = (await locations()).at(-1);
			await testDb.delete(meetings).where(eq(meetings.id, last?.id ?? ""));
			const before = await snapshot();
			const input = { location: "Room 2" };
			const p = await preview(input);
			expect(p.plan.created).toHaveLength(1);
			// Run the real top-up, then drop the meeting it created: as if a
			// concurrent change had altered the slots after the re-plan.
			const real = vi.mocked(ensureScheduleToppedUp).getMockImplementation();
			vi.mocked(ensureScheduleToppedUp).mockImplementationOnce(
				async (...args) => {
					const r = await (real as NonNullable<typeof real>)(...args);
					// On the apply's own transaction: the new row is not visible elsewhere.
					await (args[2] as typeof testDb)
						.update(meetings)
						.set({ location: "Elsewhere" })
						.where(
							and(
								eq(meetings.clubId, seed.clubId),
								eq(meetings.location, "Room 2"),
							),
						);
					return r;
				},
			);
			await expectMcpError(apply(input, p.planHash as string), "PLAN_STALE");
			expect(await snapshot()).toEqual(before);
		});

		describe("who may send the new fields: officers and admins, as in the app", () => {
			const newFields: [string, Record<string, unknown>][] = [
				["location", { location: "Room 2" }],
				["location with its current value", { location: "Main Hall" }],
				["location null", { location: null }],
				["defaultLocation", { defaultLocation: "Library" }],
				["defaultLocation null", { defaultLocation: null }],
				["defaultJoinUrl", { defaultJoinUrl: "zoom.us/j/123456" }],
				["defaultJoinUrl null", { defaultJoinUrl: null }],
				[
					"an existing field plus a new one",
					{ timeOfDay: "19:30", defaultLocation: "Library" },
				],
			];

			for (const [label, input] of newFields) {
				it(`a plain member sending ${label} is FORBIDDEN on preview and apply, and nothing is written`, async () => {
					const before = await snapshot();
					const clubBefore = await clubRow();
					await expectMcpError(call(memberToken, input), "FORBIDDEN");
					// A real hash from the admin's preview: the member's apply must be
					// refused on the role, not on the plan.
					const p = await preview(input);
					await expectMcpError(
						call(memberToken, { ...input, planHash: p.planHash }),
						"FORBIDDEN",
					);
					expect(await snapshot()).toEqual(before);
					expect(await clubRow()).toEqual(clubBefore);
				});
			}

			describe("an officer (open officer term)", () => {
				beforeEach(async () => {
					await testDb
						.insert(officerTerms)
						.values({ membershipId: seed.memberId, position: "treasurer" });
				});

				const officerCases: [
					string,
					Record<string, unknown>,
					() => Promise<unknown>,
					unknown,
				][] = [
					[
						"location",
						{ location: "Room 2" },
						async () => (await getRecurrenceRule(seed.clubId))?.location,
						"Room 2",
					],
					[
						"defaultLocation",
						{ defaultLocation: "Library" },
						async () => (await clubRow())?.defaultLocation,
						"Library",
					],
					[
						"defaultJoinUrl",
						{ defaultJoinUrl: "zoom.us/j/123456" },
						async () => (await clubRow())?.defaultJoinUrl,
						"https://zoom.us/j/123456",
					],
				];
				for (const [label, input, read, expected] of officerCases) {
					it(`can preview and apply ${label}`, async () => {
						const before = await snapshot();
						const p = (await call(memberToken, input)) as Result;
						expect(p.applied).toBe(false);
						expect(Object.keys(p.plan.changes)).toEqual([label]);
						expect(await snapshot()).toEqual(before);
						const a = (await call(memberToken, {
							...input,
							planHash: p.planHash,
						})) as Result;
						expect(a.applied).toBe(true);
						expect(await read()).toBe(expected);
					});
				}

				it("sending only the existing fields still works", async () => {
					const input = {
						timeOfDay: "19:30",
						scheduleText: "Thursdays, 7:30 PM",
						defaultMeetingMinutes: 60,
					};
					const p = (await call(memberToken, input)) as Result;
					expect(p.applied).toBe(false);
					const a = (await call(memberToken, {
						...input,
						planHash: p.planHash,
					})) as Result;
					expect(a.applied).toBe(true);
					expect((await getRecurrenceRule(seed.clubId))?.timeOfDay).toBe(
						"19:30",
					);
					expect((await clubRow())?.defaultMeetingMinutes).toBe(60);
				});
			});

			it("an admin can send all three new fields together", async () => {
				const input = {
					location: "Room 2",
					defaultLocation: "Library",
					defaultJoinUrl: "zoom.us/j/123456",
				};
				const p = await preview(input);
				await apply(input, p.planHash as string);
				expect((await getRecurrenceRule(seed.clubId))?.location).toBe("Room 2");
				expect((await clubRow())?.defaultLocation).toBe("Library");
			});

			it("an admin of ANOTHER club sending the new fields for this club is FORBIDDEN and nothing is written", async () => {
				const other = await seedClub();
				try {
					const otherToken = await mintToken(other.adminUserId);
					const before = await snapshot();
					const clubBefore = await clubRow();
					const input = {
						location: "Room 2",
						defaultLocation: "Library",
						defaultJoinUrl: "zoom.us/j/123456",
					};
					const p = await preview(input);
					await expectMcpError(call(otherToken, input), "FORBIDDEN");
					await expectMcpError(
						call(otherToken, { ...input, planHash: p.planHash }),
						"FORBIDDEN",
					);
					expect(await snapshot()).toEqual(before);
					expect(await clubRow()).toEqual(clubBefore);
				} finally {
					await testDb
						.delete(apiTokens)
						.where(eq(apiTokens.userId, other.adminUserId));
					await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
				}
			});

			it("an apply on this club leaves a second club's club row and rule row byte-identical", async () => {
				const other = await seedClub();
				try {
					await saveRecurrenceRule(
						other.clubId,
						{ ...weeklyThursday, location: "Other Hall" },
						NOW,
					);
					await testDb
						.update(clubs)
						.set({
							...(await defaultVenueSet(other.clubId, "Other Library")),
							timezone: TZ,
						})
						.where(eq(clubs.id, other.clubId));
					const read = async () => ({
						club: await testDb.query.clubs.findFirst({
							where: eq(clubs.id, other.clubId),
						}),
						rule: await getRecurrenceRule(other.clubId),
					});
					const before = await read();
					const input = {
						location: "Room 2",
						defaultLocation: "Library",
						defaultJoinUrl: "zoom.us/j/123456",
					};
					const p = await preview(input);
					await apply(input, p.planHash as string);
					expect((await clubRow())?.defaultLocation).toBe("Library");
					expect(await read()).toEqual(before);
				} finally {
					await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
				}
			});
		});

		it("a location-only apply that tops up: the preview lists the meeting it creates, with the new location", async () => {
			// 3 future meetings, keep-ahead 4: the apply's top-up creates one.
			const last = (await locations()).at(-1);
			await testDb.delete(meetings).where(eq(meetings.id, last?.id ?? ""));
			const input = { location: "Room 2" };
			const p = await preview(input);
			expect(p.plan.created).toHaveLength(1);
			expect(p.plan.created[0]).toMatchObject({ location: "Room 2" });
			const out = await apply(input, p.planHash as string);
			expect(out.created).toBe(1);
			const after = await locations();
			expect(after).toHaveLength(4);
			const made = after.at(-1);
			expect(made?.location).toBe("Room 2");
			expect(
				utcToZonedWallTime(made?.scheduledAt ?? NOW, TZ).slice(0, 10),
			).toBe(p.plan.created[0].date);
		});

		it("the listed top-up location is the club default when the rule location is cleared", async () => {
			const last = (await locations()).at(-1);
			await testDb.delete(meetings).where(eq(meetings.id, last?.id ?? ""));
			const input = { location: null, defaultLocation: "Library" };
			const p = await preview(input);
			expect(p.plan.created).toHaveLength(1);
			expect(p.plan.created[0].location).toBe("Library");
			await apply(input, p.planHash as string);
			expect((await locations()).at(-1)?.location).toBe("Library");
		});

		it("the calendar changing between preview and apply, so the top-up would differ, is PLAN_STALE", async () => {
			const last = (await locations()).at(-1);
			await testDb.delete(meetings).where(eq(meetings.id, last?.id ?? ""));
			const input = { location: "Room 2" };
			const p = await preview(input);
			expect(p.plan.created).toHaveLength(1);
			// Another meeting vanishes: the apply would now create two.
			const again = (await locations()).at(-1);
			await testDb.delete(meetings).where(eq(meetings.id, again?.id ?? ""));
			await expectMcpError(apply(input, p.planHash as string), "PLAN_STALE");
			expect((await getRecurrenceRule(seed.clubId))?.location).toBe(
				"Main Hall",
			);
		});

		it("a change that moves only the top-up's date (a cancelled meeting taking the slot) is PLAN_STALE", async () => {
			const last = (await locations()).at(-1);
			await testDb.delete(meetings).where(eq(meetings.id, last?.id ?? ""));
			const input = { location: "Room 2" };
			const p = await preview(input);
			expect(p.plan.created).toHaveLength(1);
			// A cancelled meeting keeps its date reserved, so the top-up moves on to
			// the next slot; nothing else in the plan changes.
			await testDb.insert(meetings).values({
				clubId: seed.clubId,
				scheduledAt: new Date(`${p.plan.created[0].date}T12:00:00Z`),
				status: "cancelled",
			});
			await expectMcpError(apply(input, p.planHash as string), "PLAN_STALE");
			expect((await getRecurrenceRule(seed.clubId))?.location).toBe(
				"Main Hall",
			);
		});

		it("a browser edit to defaultJoinUrl between preview and apply is PLAN_STALE", async () => {
			const input = { location: "Room 2" };
			const p = await preview(input);
			await testDb
				.update(clubs)
				.set({ defaultJoinUrl: "https://zoom.us/j/999" })
				.where(eq(clubs.id, seed.clubId));
			await expectMcpError(apply(input, p.planHash as string), "PLAN_STALE");
			expect((await getRecurrenceRule(seed.clubId))?.location).toBe(
				"Main Hall",
			);
		});

		it("the default-change warning says a later time change leaves existing meetings at their old time", async () => {
			const p = await preview({ defaultLocation: "Library" });
			expect(p.plan.warnings.join(" ")).toContain("if the time later changes");
		});

		it("input the browser rejects is rejected: an over-long location, a non-link join URL", async () => {
			const before = await snapshot();
			await expectMcpError(
				preview({ location: "x".repeat(300) }),
				"VALIDATION",
			);
			await expectMcpError(
				preview({ defaultLocation: "x".repeat(300) }),
				"VALIDATION",
			);
			const err = await expectMcpError(
				preview({ defaultJoinUrl: "not a link at all" }),
				"VALIDATION",
			);
			expect(err.message).toContain("defaultJoinUrl");
			expect(await snapshot()).toEqual(before);
		});

		it("defaultLocation and defaultJoinUrl can each be set and cleared; a join URL is normalised", async () => {
			const input = {
				defaultLocation: "Library",
				defaultJoinUrl: "zoom.us/j/123456",
			};
			const p = await preview(input);
			expect(p.plan.changes.defaultLocation).toEqual({
				from: null,
				to: "Library",
			});
			expect(p.plan.warnings.join(" ")).toContain("edit_meeting");
			await apply(input, p.planHash as string);
			const set = await clubRow();
			expect(set?.defaultLocation).toBe("Library");
			expect(set?.defaultJoinUrl).toBe("https://zoom.us/j/123456");

			const clear = { defaultLocation: null, defaultJoinUrl: null };
			const p2 = await preview(clear);
			await apply(clear, p2.planHash as string);
			const cleared = await clubRow();
			expect(cleared?.defaultLocation).toBeNull();
			expect(cleared?.defaultJoinUrl).toBeNull();
		});

		it("club columns that are not sent are unchanged after an apply", async () => {
			await testDb
				.update(clubs)
				.set({
					...(await defaultVenueSet(seed.clubId, "Library")),
					defaultJoinUrl: "https://zoom.us/j/9",
					defaultCountryCode: "+44",
				})
				.where(eq(clubs.id, seed.clubId));
			const before = await clubRow();
			const input = { defaultLocation: "Annex" };
			const p = await preview(input);
			await apply(input, p.planHash as string);
			const after = await clubRow();
			// The default is a different venue now, and the old text moved with it.
			expect(after?.defaultVenueId).not.toBeNull();
			expect(after?.defaultVenueId).not.toBe(before?.defaultVenueId);
			expect(after).toEqual({
				...before,
				defaultLocation: "Annex",
				defaultVenueId: after?.defaultVenueId,
			});
		});

		it("a field sent with its current value is not a change", async () => {
			const p = await preview({ location: "Main Hall" });
			expect(p.plan.noop).toBe(true);
			expect(p.plan.changes).toEqual({});
		});

		it("the rule's location changed in the browser between preview and apply is PLAN_STALE", async () => {
			const input = { location: "Room 2" };
			const p = await preview(input);
			await saveRecurrenceRule(
				seed.clubId,
				{ ...weeklyThursday, location: "Elsewhere" },
				NOW,
			);
			await expectMcpError(apply(input, p.planHash as string), "PLAN_STALE");
			expect((await getRecurrenceRule(seed.clubId))?.location).toBe(
				"Elsewhere",
			);
		});

		it("the club default changed in the browser between preview and apply is PLAN_STALE, even for a field not sent", async () => {
			const input = { location: "Room 2" };
			const p = await preview(input);
			await testDb
				.update(clubs)
				.set(await defaultVenueSet(seed.clubId, "Changed on the web"))
				.where(eq(clubs.id, seed.clubId));
			await expectMcpError(apply(input, p.planHash as string), "PLAN_STALE");
			expect((await getRecurrenceRule(seed.clubId))?.location).toBe(
				"Main Hall",
			);
		});

		it("a plain member is FORBIDDEN", async () => {
			const before = await snapshot();
			await expectMcpError(
				call(memberToken, { location: "Room 2", defaultJoinUrl: "bad" }),
				"FORBIDDEN",
			);
			expect(await snapshot()).toEqual(before);
		});

		it("a time change and a location together: recreated meetings take the new location", async () => {
			const input = { timeOfDay: "19:30", location: "Room 2" };
			const p = await preview(input);
			expect(p.plan.recreated).toHaveLength(4);
			expect(p.plan.futureMeetingsKeepingLocation).toBe(0);
			await apply(input, p.planHash as string);
			const after = await locations();
			expect(after).toHaveLength(4);
			expect(after.every((m) => m.location === "Room 2")).toBe(true);
			expect(await getRecurrenceRule(seed.clubId)).toMatchObject({
				...weeklyThursday,
				timeOfDay: "19:30",
				location: "Room 2",
			});
		});

		it("the nothing-to-change message lists the new fields", async () => {
			const err = await expectMcpError(preview({}), "VALIDATION");
			expect(err.message).toContain("location");
			expect(err.message).toContain("defaultJoinUrl");
		});
	});
	// #1705: the venue pick inputs. Card: protects=the schedule pair
	// (venueId/room) and the club default pair (defaultVenueId/defaultRoom) each
	// set exactly the stored pair the issue's worked examples name and never touch
	// each other; fails_when=a pair moves the other, a text field and a pick in one
	// call is accepted, another club's or an archived venue is accepted, or a
	// rename, address edit or archive between preview and apply applies;
	// no_claim=the resolver's own tables (venue-logic suites) and the app's picker.
	describe("venue pick (#1705)", () => {
		async function mk(name: string, address: string | null = null) {
			const [v] = await testDb
				.insert(venues)
				.values({ clubId: seed.clubId, name, address })
				.returning({ id: venues.id });
			return (v as { id: string }).id;
		}
		async function pairs() {
			const rule = await getRecurrenceRule(seed.clubId);
			const club = await testDb.query.clubs.findFirst({
				where: eq(clubs.id, seed.clubId),
			});
			return {
				rule: { venueId: rule?.venueId, room: rule?.room },
				club: { venueId: club?.defaultVenueId, room: club?.defaultRoom },
			};
		}
		let mainHall: string;
		let annex: string;
		let library: string;
		beforeEach(async () => {
			mainHall = (await pairs()).rule.venueId as string;
			annex = await mk("Annex", "9 Side St");
			library = await mk("Library");
			await testDb
				.update(clubMeetingRecurrence)
				.set({ room: "100" })
				.where(eq(clubMeetingRecurrence.clubId, seed.clubId));
			await testDb
				.update(clubs)
				.set({ defaultVenueId: library, defaultRoom: "Rm 7" })
				.where(eq(clubs.id, seed.clubId));
		});

		it("venueId alone moves the schedule to that venue, drops its room, and leaves the club default alone", async () => {
			const input = { venueId: annex };
			const p = await preview(input);
			expect(p.plan.changes.location).toEqual({
				from: "Main Hall · 100",
				to: "Annex",
			});
			expect(p.plan.changes.defaultLocation).toBeUndefined();
			await apply(input, p.planHash as string);
			expect(await pairs()).toEqual({
				rule: { venueId: annex, room: null },
				club: { venueId: library, room: "Rm 7" },
			});
		});

		it("room alone changes the room at the schedule's current venue", async () => {
			const input = { room: "200" };
			const p = await preview(input);
			expect(p.plan.changes.location).toEqual({
				from: "Main Hall · 100",
				to: "Main Hall · 200",
			});
			await apply(input, p.planHash as string);
			expect((await pairs()).rule).toEqual({ venueId: mainHall, room: "200" });
		});

		it("room alone with no stored venue is VALIDATION and writes nothing", async () => {
			await testDb
				.update(clubMeetingRecurrence)
				.set({ venueId: null, room: null, location: null })
				.where(eq(clubMeetingRecurrence.clubId, seed.clubId));
			const before = await snapshot();
			await expectMcpError(preview({ room: "200" }), "VALIDATION");
			expect(await snapshot()).toEqual(before);
		});

		it("venueId and room together set both", async () => {
			const input = { venueId: annex, room: "B" };
			const p = await preview(input);
			expect(p.plan.changes.location?.to).toBe("Annex · B");
			await apply(input, p.planHash as string);
			expect((await pairs()).rule).toEqual({ venueId: annex, room: "B" });
		});

		it("venueId null clears venue and room; room null clears only the room", async () => {
			const p1 = await preview({ room: null });
			await apply({ room: null }, p1.planHash as string);
			expect((await pairs()).rule).toEqual({ venueId: mainHall, room: null });
			const p2 = await preview({ venueId: null });
			expect(p2.plan.changes.location).toEqual({
				from: "Main Hall",
				to: null,
			});
			await apply({ venueId: null }, p2.planHash as string);
			expect((await pairs()).rule).toEqual({ venueId: null, room: null });
		});

		it("a room with venueId null is VALIDATION", async () => {
			await expectMcpError(
				preview({ venueId: null, room: "200" }),
				"VALIDATION",
			);
		});

		it("the club default pair changes alone: the schedule is untouched", async () => {
			const input = { defaultVenueId: mainHall, defaultRoom: "Hall B" };
			const p = await preview(input);
			expect(p.plan.changes.defaultLocation).toEqual({
				from: "Library · Rm 7",
				to: "Main Hall · Hall B",
			});
			expect(p.plan.changes.location).toBeUndefined();
			await apply(input, p.planHash as string);
			expect(await pairs()).toEqual({
				rule: { venueId: mainHall, room: "100" },
				club: { venueId: mainHall, room: "Hall B" },
			});
		});

		it("defaultRoom alone, and defaultVenueId null, follow the same shapes as the schedule pair", async () => {
			const p1 = await preview({ defaultRoom: "Rm 8" });
			await apply({ defaultRoom: "Rm 8" }, p1.planHash as string);
			expect((await pairs()).club).toEqual({ venueId: library, room: "Rm 8" });
			const p2 = await preview({ defaultRoom: null });
			await apply({ defaultRoom: null }, p2.planHash as string);
			expect((await pairs()).club).toEqual({ venueId: library, room: null });
			const p3 = await preview({ defaultVenueId: null });
			await apply({ defaultVenueId: null }, p3.planHash as string);
			expect((await pairs()).club).toEqual({ venueId: null, room: null });
			await expectMcpError(preview({ defaultRoom: "x" }), "VALIDATION");
		});

		it("both pairs in one call change independently", async () => {
			const input = { venueId: annex, defaultVenueId: mainHall };
			const p = await preview(input);
			await apply(input, p.planHash as string);
			expect(await pairs()).toEqual({
				rule: { venueId: annex, room: null },
				club: { venueId: mainHall, room: null },
			});
		});

		it("text and a pick for the same pair is VALIDATION; text for one pair and a pick for the other is fine", async () => {
			await expectMcpError(
				preview({ location: "Annex", venueId: annex }),
				"VALIDATION",
			);
			await expectMcpError(
				preview({ location: "Annex", room: "B" }),
				"VALIDATION",
			);
			await expectMcpError(
				preview({ defaultLocation: "Annex", defaultVenueId: annex }),
				"VALIDATION",
			);
			await expectMcpError(
				preview({ defaultLocation: "Annex", defaultRoom: "B" }),
				"VALIDATION",
			);
			const ok = await preview({ location: "Annex", defaultVenueId: mainHall });
			expect(ok.plan.changes.location?.to).toBe("Annex");
			expect(ok.plan.changes.defaultLocation?.to).toBe("Main Hall");
		});

		it("another club's venue is VALIDATION for both pairs and writes nothing", async () => {
			const other = await seedClub();
			try {
				const [v] = await testDb
					.insert(venues)
					.values({ clubId: other.clubId, name: "Elsewhere" })
					.returning({ id: venues.id });
				const foreign = (v as { id: string }).id;
				const before = await snapshot();
				await expectMcpError(preview({ venueId: foreign }), "VALIDATION");
				await expectMcpError(
					preview({ defaultVenueId: foreign }),
					"VALIDATION",
				);
				await expectMcpError(
					apply({ venueId: foreign }, "any-hash"),
					"VALIDATION",
				);
				expect(await snapshot()).toEqual(before);
			} finally {
				await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
			}
		});

		it("an archived venue is refused unless it is already the pair's current one", async () => {
			await testDb
				.update(venues)
				.set({ archivedAt: new Date() })
				.where(eq(venues.id, annex));
			await expectMcpError(preview({ venueId: annex }), "VALIDATION");
			// The current venue, archived: its room can still be edited.
			await testDb
				.update(venues)
				.set({ archivedAt: new Date() })
				.where(eq(venues.id, mainHall));
			const p = await preview({ room: "300" });
			await apply({ room: "300" }, p.planHash as string);
			expect((await pairs()).rule).toEqual({ venueId: mainHall, room: "300" });
		});

		for (const [label, change] of [
			["renamed", { name: "Annex Renamed" }],
			["given a new address", { address: "1 New Rd" }],
			["archived", { archivedAt: new Date() }],
		] as const) {
			it(`a venue ${label} between preview and apply is PLAN_STALE and nothing is written`, async () => {
				const input = { venueId: annex };
				const p = await preview(input);
				await testDb.update(venues).set(change).where(eq(venues.id, annex));
				const before = await snapshot();
				const err = await expectMcpError(
					apply(input, p.planHash as string),
					"PLAN_STALE",
				);
				expect(await snapshot()).toEqual(before);
				const fresh = (
					err.detail as {
						plan: {
							venuePicks: {
								schedule: { venue: { name: string }; rejected: string | null };
							};
						};
					}
				).plan;
				const pick = fresh.venuePicks.schedule;
				if (label === "archived") expect(pick.rejected).toMatch(/archived/);
				else expect(pick.rejected).toBeNull();
				if (label === "renamed") expect(pick.venue.name).toBe("Annex Renamed");
			});
		}

		it("the default pair's venue renamed between preview and apply is PLAN_STALE", async () => {
			const input = { defaultVenueId: annex };
			const p = await preview(input);
			await testDb
				.update(venues)
				.set({ name: "Annex Two" })
				.where(eq(venues.id, annex));
			await expectMcpError(apply(input, p.planHash as string), "PLAN_STALE");
		});

		// protects=the club default pair's venue is covered by the planHash for an
		// address edit and an archive, not only a rename; fails_when=either is
		// applied instead of PLAN_STALE, or the archived default is not rejected in
		// the fresh plan; no_claim=the schedule pair (loop above).
		for (const [label, change] of [
			["given a new address", { address: "1 New Rd" }],
			["archived", { archivedAt: new Date() }],
		] as const) {
			it(`the default pair's venue ${label} between preview and apply is PLAN_STALE and nothing is written`, async () => {
				const input = { defaultVenueId: annex };
				const p = await preview(input);
				await testDb.update(venues).set(change).where(eq(venues.id, annex));
				const before = await snapshot();
				const err = await expectMcpError(
					apply(input, p.planHash as string),
					"PLAN_STALE",
				);
				expect(await snapshot()).toEqual(before);
				const fresh = (
					err.detail as {
						plan: { venuePicks: { default: { rejected: string | null } } };
					}
				).plan;
				if (label === "archived") {
					expect(fresh.venuePicks.default.rejected).toMatch(/archived/);
				} else {
					expect(fresh.venuePicks.default.rejected).toBeNull();
				}
			});
		}

		it("a new meeting the top-up creates after a schedule venue change gets that venue's label", async () => {
			const last = (
				await testDb
					.select({ id: meetings.id, scheduledAt: meetings.scheduledAt })
					.from(meetings)
					.where(eq(meetings.clubId, seed.clubId))
			).sort((a, b) => a.scheduledAt.getTime() - b.scheduledAt.getTime());
			await testDb
				.delete(meetings)
				.where(eq(meetings.id, last[last.length - 1]?.id as string));
			const input = { venueId: annex, room: "B" };
			const p = await preview(input);
			expect(p.plan.created[0]?.location).toBe("Annex · B");
			await apply(input, p.planHash as string);
			const made = await testDb
				.select({
					venueId: meetings.venueId,
					room: meetings.room,
					location: meetings.location,
				})
				.from(meetings)
				.where(
					and(eq(meetings.clubId, seed.clubId), eq(meetings.venueId, annex)),
				);
			expect(made).toEqual([
				{ venueId: annex, room: "B", location: "Annex · B" },
			]);
		});
	});
});
