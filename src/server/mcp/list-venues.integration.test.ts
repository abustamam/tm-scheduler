/**
 * DB-backed tests for `list_venues` (#1705).
 *
 * Card: protects=the connector lists exactly the calling club's venues, active
 * ones by default and archived ones only on request, to any active member;
 * fails_when=another club's venue appears, an archived venue is listed by
 * default or to a plain member (`includeArchived` is officer-only, #1703), an
 * active member is refused the active list, or an inactive member or stranger
 * is served;
 * no_claim=the venue rows' own invariants (venue-logic suites) and that the
 * address is safe to show (it is already public on every meeting).
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiTokens, meetings, members, venues } from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { listVenuesTool } = await import("#/server/mcp/tools/list-venues");
const { getAgendaTool } = await import("#/server/mcp/tools/get-agenda");
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { NOT_OFFICER_MESSAGE } = await import("#/server/mcp/authz-logic");

interface Listed {
	clubId: string;
	venues: {
		venueId: string;
		name: string | null;
		address: string | null;
		archived: boolean;
	}[];
}

describe.skipIf(!hasTestDb)("list_venues (#1705)", () => {
	let seed: SeededClub;
	let other: SeededClub;
	let adminToken: string;
	let memberToken: string;
	let strangerToken: string;

	async function mint(userId: string) {
		const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
		await testDb
			.insert(apiTokens)
			.values({ userId, tokenHash: hashApiToken(raw) });
		return raw;
	}
	const call = (token: string, input: Record<string, unknown> = {}) =>
		listVenuesTool.handler(
			{ clubId: seed.clubId, ...input },
			{ rawToken: token, audience: listVenuesTool.audience },
		) as Promise<Listed>;

	beforeEach(async () => {
		seed = await seedClub();
		other = await seedClub();
		await testDb.insert(venues).values([
			{ clubId: seed.clubId, name: "Beta Hall", address: "2 Two St" },
			{ clubId: seed.clubId, name: "Alpha Hall" },
			{
				clubId: seed.clubId,
				name: "Old Hall",
				archivedAt: new Date("2030-01-01T00:00:00Z"),
			},
			{ clubId: other.clubId, name: "Other Club Hall" },
		]);
		adminToken = await mint(seed.adminUserId);
		memberToken = await mint(seed.memberUserId);
		strangerToken = await mint(other.memberUserId);
	});
	afterEach(async () => {
		await testDb
			.delete(apiTokens)
			.where(
				inArray(apiTokens.userId, [
					seed.adminUserId,
					seed.memberUserId,
					other.memberUserId,
				]),
			);
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
		await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
	});

	it("lists only this club's active venues by default, with id, name, address and archived", async () => {
		const r = await call(adminToken);
		expect(r.clubId).toBe(seed.clubId);
		expect(r.venues.map((v) => v.name)).toEqual(["Alpha Hall", "Beta Hall"]);
		expect(r.venues.every((v) => v.archived === false)).toBe(true);
		const beta = r.venues.find((v) => v.name === "Beta Hall");
		expect(beta?.address).toBe("2 Two St");
		const [row] = await testDb
			.select({ id: venues.id })
			.from(venues)
			.where(eq(venues.id, beta?.venueId ?? ""));
		expect(row?.id).toBe(beta?.venueId);
	});

	it("includeArchived adds this club's archived venues, flagged, and still no other club's", async () => {
		const r = await call(adminToken, { includeArchived: true });
		expect(r.venues.map((v) => [v.name, v.archived])).toEqual([
			["Alpha Hall", false],
			["Beta Hall", false],
			["Old Hall", true],
		]);
		expect(JSON.stringify(r)).not.toContain("Other Club Hall");
	});

	it("an active plain member is served, and a member of another club is refused like a stranger", async () => {
		const r = await call(memberToken);
		expect(r.venues.map((v) => v.name)).toEqual(["Alpha Hall", "Beta Hall"]);
		const err = await call(strangerToken).catch((e: unknown) => e);
		expect(err).toMatchObject({
			code: "FORBIDDEN",
			message: NOT_OFFICER_MESSAGE,
		});
	});
	// protects=`includeArchived` is officer-only, as listClubVenues in the app;
	// fails_when=a plain member gets archived venues or the refusal is not
	// FORBIDDEN, or the member loses the active list; no_claim=the officer path.
	it("a plain member with includeArchived is FORBIDDEN; the same member without it gets the active venues only", async () => {
		const err = await call(memberToken, { includeArchived: true }).catch(
			(e: unknown) => e,
		);
		expect(err).toMatchObject({ code: "FORBIDDEN" });
		const r = await call(memberToken);
		expect(r.venues.map((v) => v.name)).toEqual(["Alpha Hall", "Beta Hall"]);
		const explicitFalse = await call(memberToken, { includeArchived: false });
		expect(explicitFalse.venues.map((v) => v.name)).toEqual([
			"Alpha Hall",
			"Beta Hall",
		]);
	});

	// protects=a member who left the club (inactive) is refused outright;
	// fails_when=their token still lists the club's venues; no_claim=who counts as
	// active (the authz suites).
	it("an inactive member of the club is refused", async () => {
		await testDb
			.update(members)
			.set({ status: "inactive" })
			.where(eq(members.id, seed.memberId));
		const err = await call(memberToken).catch((e: unknown) => e);
		expect(err).toMatchObject({ code: "FORBIDDEN" });
	});

	// protects=get_agenda names the venue behind `location` (venueId, room,
	// address) so a caller can pass the id back to edit_meeting; fails_when=the
	// fields are missing or carry another meeting's venue; no_claim=the agenda.
	it("get_agenda returns venueId, room and address beside location (#1705)", async () => {
		const [v] = await testDb
			.select({ id: venues.id, address: venues.address })
			.from(venues)
			.where(eq(venues.name, "Beta Hall"));
		await testDb
			.update(meetings)
			.set({ venueId: v?.id, room: "Rm 3", location: "Beta Hall · Rm 3" })
			.where(eq(meetings.id, seed.meetingId));
		const r = (await getAgendaTool.handler(
			{ meetingId: seed.meetingId },
			{ rawToken: adminToken },
		)) as Record<string, unknown>;
		expect(r).toMatchObject({
			location: "Beta Hall · Rm 3",
			venueId: v?.id,
			room: "Rm 3",
			address: "2 Two St",
		});
		await testDb
			.update(meetings)
			.set({ venueId: null, room: null, location: null })
			.where(eq(meetings.id, seed.meetingId));
		const none = (await getAgendaTool.handler(
			{ meetingId: seed.meetingId },
			{ rawToken: adminToken },
		)) as Record<string, unknown>;
		expect(none).toMatchObject({
			location: null,
			venueId: null,
			room: null,
			address: null,
		});
	});
});
