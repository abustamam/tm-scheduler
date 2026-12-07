/**
 * DB-backed tests for `get_agenda`'s `guestBookUrl` field (#1690): the link an
 * assistant hands an officer to paste in the call chat.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiTokens, clubs, meetings } from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { getAgendaTool } = await import("#/server/mcp/tools/get-agenda");
const { hashApiToken } = await import("#/server/api-tokens-logic");

describe.skipIf(!hasTestDb)("get_agenda guestBookUrl (#1690)", () => {
	let seed: SeededClub;
	let token: string;

	const getAgenda = async () =>
		(await getAgendaTool.handler(
			{ meetingId: seed.meetingId },
			{ rawToken: token },
		)) as { guestBookUrl: string | null };

	const setMeeting = (patch: Partial<typeof meetings.$inferInsert>) =>
		testDb.update(meetings).set(patch).where(eq(meetings.id, seed.meetingId));

	beforeEach(async () => {
		seed = await seedClub();
		const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
		await testDb
			.insert(apiTokens)
			.values({ userId: seed.adminUserId, tokenHash: hashApiToken(raw) });
		token = raw;
	});

	afterEach(async () => {
		await testDb
			.delete(apiTokens)
			.where(inArray(apiTokens.userId, [seed.adminUserId, seed.memberUserId]));
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	it("returns the absolute guest-book URL for a meeting with a join URL", async () => {
		// protects=AC12 (present): <base>/club/<slug>/meeting/<urlKey>/guest-book, and the join URL itself is not in the output
		// fails_when=the field is null for a linked meeting, uses the meeting uuid instead of the url key, or leaks the join URL
		// no_claim=appBaseUrl()'s value in production is env-driven; only its shape is asserted
		await setMeeting({ joinUrl: "https://zoom.example/j/931-secret-room" });
		const [club] = await testDb
			.select({ slug: clubs.slug })
			.from(clubs)
			.where(eq(clubs.id, seed.clubId));
		const out = await getAgenda();
		expect(out.guestBookUrl).toMatch(
			new RegExp(`/club/${club?.slug}/meeting/[^/]+/guest-book$`),
		);
		expect(out.guestBookUrl).not.toContain(seed.meetingId);
		expect(JSON.stringify(out)).not.toContain("zoom.example");
	});

	it("is null for a meeting with no join URL", async () => {
		// protects=AC12 (no link): no call, no link to paste it in
		// fails_when=the URL is emitted unconditionally
		// no_claim=none beyond protects
		await setMeeting({ joinUrl: null });
		expect((await getAgenda()).guestBookUrl).toBeNull();
	});

	it("is null for a cancelled meeting with a join URL", async () => {
		// protects=AC12 (cancelled): a cancelled meeting hands out no sign-in link
		// fails_when=the cancelled check is dropped
		// no_claim=none beyond protects
		await setMeeting({
			joinUrl: "https://zoom.example/j/931-secret-room",
			status: "cancelled",
		});
		expect((await getAgenda()).guestBookUrl).toBeNull();
	});

	it("is null for a blank or unusable stored join URL, like the meeting page", async () => {
		// protects=the open point: get_agenda uses normalizePresentationUrl, the rule the page and #1680's "online" offer use, so one stored value cannot show a link in one surface and not another
		// fails_when=the check reverts to `is not null` and a whitespace or word-only value yields a link
		// no_claim=rows like these are unreachable through the app's writers (they normalise); this is a legacy-row guard
		for (const bad of ["   ", "tbd"]) {
			await setMeeting({ joinUrl: bad });
			expect((await getAgenda()).guestBookUrl).toBeNull();
		}
	});
});
