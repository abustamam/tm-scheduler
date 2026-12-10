/**
 * DB-backed tests for `create_meetings`' venue inputs (#1705).
 *
 * Card: protects=`venueId` / `room` on create_meetings give every new meeting
 * exactly that pair (venue only, both, none), the plan shows the short label,
 * and a text location with a pick, a room with no venue, another club's venue
 * or an archived one are `VALIDATION` before anything is written;
 * fails_when=a pick is accepted beside text, a foreign or archived venue is
 * stored, a room is stored with no venue, or a rename, address edit or archive
 * between preview and apply is applied instead of `PLAN_STALE`;
 * no_claim=the date planning (create-meetings.integration.test.ts).
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiTokens, meetings, venues } from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { createMeetingsTool } = await import(
	"#/server/mcp/tools/create-meetings"
);
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { McpError } = await import("#/server/mcp/errors");

interface Preview {
	applied: false;
	plan: {
		location: string | null;
		venue?: { rejected: string | null; venue: { name: string | null } | null };
	};
	planHash: string;
}
interface Applied {
	applied: true;
	created: { meetingId: string; date: string }[];
}

describe.skipIf(!hasTestDb)("create_meetings venue inputs (#1705)", () => {
	let seed: SeededClub;
	let other: SeededClub;
	let adminToken: string;
	let hall: string;
	let baseline: number;
	const dates = ["2031-03-06T19:00", "2031-03-13T19:00"];

	async function mint(userId: string) {
		const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
		await testDb
			.insert(apiTokens)
			.values({ userId, tokenHash: hashApiToken(raw) });
		return raw;
	}
	const run = (input: Record<string, unknown>) =>
		createMeetingsTool.handler(
			{ clubId: seed.clubId, dates, ...input },
			{ rawToken: adminToken },
		);
	async function expectMcpError(p: Promise<unknown>, code: string) {
		const err = await p.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(McpError);
		expect((err as InstanceType<typeof McpError>).code).toBe(code);
		return err as InstanceType<typeof McpError>;
	}
	async function applyInput(input: Record<string, unknown>) {
		const p = (await run(input)) as Preview;
		return (await run({ ...input, planHash: p.planHash })) as Applied;
	}
	async function mk(clubId: string, name: string, address?: string) {
		const [v] = await testDb
			.insert(venues)
			.values({ clubId, name, address })
			.returning({ id: venues.id });
		return (v as { id: string }).id;
	}
	const count = async () =>
		(
			await testDb
				.select({ id: meetings.id })
				.from(meetings)
				.where(eq(meetings.clubId, seed.clubId))
		).length;
	async function stored(ids: string[]) {
		return testDb
			.select({
				venueId: meetings.venueId,
				room: meetings.room,
				location: meetings.location,
			})
			.from(meetings)
			.where(inArray(meetings.id, ids));
	}

	beforeEach(async () => {
		seed = await seedClub();
		other = await seedClub();
		adminToken = await mint(seed.adminUserId);
		hall = await mk(seed.clubId, "Civic Hall", "1 Main St");
		baseline = await count();
	});
	afterEach(async () => {
		await testDb
			.delete(apiTokens)
			.where(inArray(apiTokens.userId, [seed.adminUserId]));
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
		await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
	});

	it("venueId alone gives every new meeting that venue and no room; the plan shows the short label", async () => {
		const p = (await run({ venueId: hall })) as Preview;
		expect(p.plan.location).toBe("Civic Hall");
		const r = await applyInput({ venueId: hall });
		expect(await stored(r.created.map((c) => c.meetingId))).toEqual([
			{ venueId: hall, room: null, location: "Civic Hall" },
			{ venueId: hall, room: null, location: "Civic Hall" },
		]);
	});

	it("venueId with a room stores both", async () => {
		const p = (await run({ venueId: hall, room: "  Rm 4 " })) as Preview;
		expect(p.plan.location).toBe("Civic Hall · Rm 4");
		const r = await applyInput({ venueId: hall, room: "  Rm 4 " });
		expect(await stored(r.created.map((c) => c.meetingId))).toEqual([
			{ venueId: hall, room: "Rm 4", location: "Civic Hall · Rm 4" },
			{ venueId: hall, room: "Rm 4", location: "Civic Hall · Rm 4" },
		]);
	});

	it("a room with no venue is VALIDATION, and so is a room with venueId null; nothing is written", async () => {
		await expectMcpError(run({ room: "Rm 4" }), "VALIDATION");
		await expectMcpError(run({ venueId: null, room: "Rm 4" }), "VALIDATION");
		expect(await count()).toBe(baseline);
	});

	it("venueId null means no venue: the meetings get none", async () => {
		const r = await applyInput({ venueId: null });
		expect(await stored(r.created.map((c) => c.meetingId))).toEqual([
			{ venueId: null, room: null, location: null },
			{ venueId: null, room: null, location: null },
		]);
	});

	it("text location with venueId, or with room, is VALIDATION and writes nothing", async () => {
		await expectMcpError(
			run({ location: "Civic Hall", venueId: hall }),
			"VALIDATION",
		);
		await expectMcpError(
			run({ location: "Civic Hall", room: "Rm 4" }),
			"VALIDATION",
		);
		expect(await count()).toBe(baseline);
	});

	it("another club's venue is VALIDATION on preview and on apply", async () => {
		const foreign = await mk(other.clubId, "Elsewhere");
		await expectMcpError(run({ venueId: foreign }), "VALIDATION");
		await expectMcpError(
			run({ venueId: foreign, planHash: "any-hash" }),
			"VALIDATION",
		);
		expect(await count()).toBe(baseline);
	});

	it("an archived venue is VALIDATION", async () => {
		await testDb
			.update(venues)
			.set({ archivedAt: new Date() })
			.where(eq(venues.id, hall));
		await expectMcpError(run({ venueId: hall }), "VALIDATION");
		expect(await count()).toBe(baseline);
	});

	for (const [label, change] of [
		["renamed", { name: "Civic Hall 2" }],
		["given a new address", { address: "9 Other St" }],
		["archived", { archivedAt: new Date() }],
	] as const) {
		it(`a venue ${label} between preview and apply is PLAN_STALE and nothing is created`, async () => {
			const input = { venueId: hall };
			const p = (await run(input)) as Preview;
			await testDb.update(venues).set(change).where(eq(venues.id, hall));
			const err = await expectMcpError(
				run({ ...input, planHash: p.planHash }),
				"PLAN_STALE",
			);
			expect(await count()).toBe(baseline);
			const fresh = (err.detail as { plan: Preview["plan"] }).plan;
			if (label === "archived") {
				expect(fresh.venue?.rejected).toMatch(/archived/);
			} else {
				expect(fresh.venue?.rejected).toBeNull();
			}
		});
	}
});
