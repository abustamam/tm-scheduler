/**
 * A Table Topics speaker's time (#1696) is a `meeting_timings` row with no
 * slot. The personal meeting page's "has the Timer started" fact
 * (`hasTiming`, #730) asks about slot-backed measurements only, so it must not
 * flip on a Table Topics time.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { meetingTimings, roleSlots, tableTopicsSpeakers } from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { loadPublicPersonalMeetingView } = await import(
	"#/server/personal-meeting-logic"
);

let seeded: SeededClub | null = null;

afterEach(async () => {
	if (seeded) {
		await cleanup(seeded.clubId, [seeded.adminUserId, seeded.memberUserId]);
		seeded = null;
	}
});

describe.skipIf(!hasTestDb)("hasTiming on the personal meeting view", () => {
	it("is false for a Table Topics-only timing and true once a slot is timed", async () => {
		// protects=a Table Topics speaker's time does not count as a slot timing for the Timer duty; fails_when=the slot_id IS NOT NULL filter is dropped from the hasTiming query; no_claim=the duty checklist rendering (meeting-your-jobs.test.tsx)
		const s = await seedClub();
		seeded = s;
		await testDb
			.update(roleSlots)
			.set({ assignedMemberId: s.memberId, status: "claimed" })
			.where(eq(roleSlots.id, s.slotId));
		const [speaker] = await testDb
			.insert(tableTopicsSpeakers)
			.values({ meetingId: s.meetingId, memberId: s.memberId, sortOrder: 0 })
			.returning({ id: tableTopicsSpeakers.id });
		await testDb.insert(meetingTimings).values({
			meetingId: s.meetingId,
			slotId: null,
			tableTopicsSpeakerId: speaker.id,
			elapsedSeconds: 75,
			windowMinSeconds: 60,
			windowMaxSeconds: 120,
			grantedVia: "self",
		});
		const args = {
			clubId: s.clubId,
			meetingKey: s.meetingId,
			memberId: s.memberId,
		};
		expect((await loadPublicPersonalMeetingView(args))?.meeting.hasTiming).toBe(
			false,
		);

		await testDb.insert(meetingTimings).values({
			meetingId: s.meetingId,
			slotId: s.slotId,
			elapsedSeconds: 300,
			grantedVia: "self",
		});
		expect((await loadPublicPersonalMeetingView(args))?.meeting.hasTiming).toBe(
			true,
		);
	});
});
