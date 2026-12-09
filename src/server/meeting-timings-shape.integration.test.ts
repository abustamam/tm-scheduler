/**
 * Migration 0136 (#1696) loosened `meeting_timings.slot_id` to nullable and
 * added `table_topics_speaker_id` and the window columns, under a CHECK that
 * exactly one of slot / speaker is set. A row written BEFORE the migration has
 * `slot_id` set and the new columns null; it must still satisfy the CHECK and
 * read back unchanged.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { meetingTimings } from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

let seeded: SeededClub | null = null;

afterEach(async () => {
	if (seeded) {
		await cleanup(seeded.clubId, [seeded.adminUserId, seeded.memberUserId]);
		seeded = null;
	}
});

describe.skipIf(!hasTestDb)("meeting_timings rows from before 0136", () => {
	it("a slot row with the new columns null passes the one-subject CHECK and reads back unchanged", async () => {
		// protects=a pre-migration row shape (slot_id set, speaker and window columns null) is still valid and is returned as written; fails_when=the CHECK is tightened so a slot-only row is refused, or a column gains a default that rewrites it; no_claim=the migration's data backfill (there is none) and the speaker arm (timings.integration.test.ts)
		const s = await seedClub();
		seeded = s;
		await testDb.insert(meetingTimings).values({
			meetingId: s.meetingId,
			slotId: s.slotId,
			elapsedSeconds: 421,
			markGreen: 5,
			markYellow: 6,
			markRed: 7,
			grantedVia: "self",
		});
		const [row] = await testDb
			.select()
			.from(meetingTimings)
			.where(eq(meetingTimings.slotId, s.slotId));
		expect(row).toMatchObject({
			meetingId: s.meetingId,
			slotId: s.slotId,
			elapsedSeconds: 421,
			markGreen: 5,
			markYellow: 6,
			markRed: 7,
			tableTopicsSpeakerId: null,
			windowMinSeconds: null,
			windowMaxSeconds: null,
		});
	});
});
