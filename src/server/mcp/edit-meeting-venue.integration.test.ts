/**
 * DB-backed tests for `edit_meeting`'s venue inputs (#1705).
 *
 * Card: protects=`venueId` / `room` on edit_meeting set the meeting's pair per
 * the issue's four shapes (venue only, room only, both, clear), the plan shows
 * the short label old to new, a Toastmaster may pick a venue but a Grammarian
 * may not, and bad picks write nothing;
 * fails_when=text and a pick are accepted together, a room is stored with no
 * venue, another club's or an archived (non-current) venue is stored, a venue
 * rename, address edit or archive between preview and apply is applied instead
 * of `PLAN_STALE`, or a non-officer's pick is applied past the capability gate;
 * no_claim=the writer's own diffing (meetings-logic suites) and the text
 * location path (edit-meeting.integration.test.ts).
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	apiTokens,
	meetings,
	members,
	people,
	roleDefinitions,
	roleSlots,
	user,
	venues,
} from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { editMeetingTool } = await import("#/server/mcp/tools/edit-meeting");
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { McpError } = await import("#/server/mcp/errors");

interface Result {
	applied: boolean;
	planHash?: string;
	plan: {
		changes: Record<string, { from: unknown; to: unknown }>;
		unchanged: string[];
		blocking: { field: string }[];
		venue?: { rejected: string | null; venue: { name: string | null } | null };
	};
}
type Who = "officer" | "toastmaster" | "grammarian";

describe.skipIf(!hasTestDb)("edit_meeting venue inputs (#1705)", () => {
	let seed: SeededClub;
	let other: SeededClub;
	const extraUsers: string[] = [];
	const tokens = {} as Record<Who, string>;
	let v1: string;
	let v2: string;

	async function mint(userId: string) {
		const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
		await testDb
			.insert(apiTokens)
			.values({ userId, tokenHash: hashApiToken(raw) });
		return raw;
	}
	async function holder(roleName: string, name: string) {
		const userId = randomUUID();
		extraUsers.push(userId);
		await testDb.insert(user).values({
			id: userId,
			name,
			email: `${userId}@test.example`,
			emailVerified: true,
		});
		const [person] = await testDb
			.insert(people)
			.values({ name, email: `${userId}@test.example`, userId })
			.returning({ id: people.id });
		const [member] = await testDb
			.insert(members)
			.values({
				clubId: seed.clubId,
				personId: (person as { id: string }).id,
				name,
				clubRole: "member",
				status: "active",
			})
			.returning({ id: members.id });
		const [def] = await testDb
			.insert(roleDefinitions)
			.values({
				clubId: seed.clubId,
				name: roleName,
				category: "functionary",
				isSpeakerRole: false,
			})
			.returning({ id: roleDefinitions.id });
		await testDb.insert(roleSlots).values({
			meetingId: seed.meetingId,
			roleDefinitionId: (def as { id: string }).id,
			assignedMemberId: (member as { id: string }).id,
			status: "confirmed",
		});
		return userId;
	}
	async function mk(clubId: string, name: string, address?: string) {
		const [v] = await testDb
			.insert(venues)
			.values({ clubId, name, address })
			.returning({ id: venues.id });
		return (v as { id: string }).id;
	}
	const call = (input: Record<string, unknown>, who: Who = "officer") =>
		editMeetingTool.handler(
			{ meetingId: seed.meetingId, ...input },
			{ rawToken: tokens[who] },
		);
	const preview = async (
		input: Record<string, unknown>,
		who: Who = "officer",
	) => (await call(input, who)) as Result;
	async function apply(input: Record<string, unknown>, who: Who = "officer") {
		const p = await preview(input, who);
		return (await call({ ...input, planHash: p.planHash }, who)) as Result;
	}
	async function pair() {
		const [r] = await testDb
			.select({
				venueId: meetings.venueId,
				room: meetings.room,
				location: meetings.location,
			})
			.from(meetings)
			.where(eq(meetings.id, seed.meetingId));
		return r;
	}
	async function expectMcpError(p: Promise<unknown>, code: string) {
		const err = await p.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(McpError);
		expect((err as InstanceType<typeof McpError>).code).toBe(code);
		return err as InstanceType<typeof McpError>;
	}

	beforeEach(async () => {
		seed = await seedClub();
		other = await seedClub();
		v1 = await mk(seed.clubId, "Main Hall", "1 Main St");
		v2 = await mk(seed.clubId, "Annex");
		await testDb
			.update(meetings)
			.set({ venueId: v1, room: "100", location: "Main Hall · 100" })
			.where(eq(meetings.id, seed.meetingId));
		tokens.officer = await mint(seed.adminUserId);
		tokens.toastmaster = await mint(
			await holder("Toastmaster of the Day", "Tess Master"),
		);
		tokens.grammarian = await mint(await holder("Grammarian", "Gus Grammar"));
	});
	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
		await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
		for (const id of extraUsers.splice(0)) {
			await testDb.delete(user).where(eq(user.id, id));
		}
	});

	it("venueId alone moves the meeting to that venue and drops the old room; the plan shows the label old to new", async () => {
		const p = await preview({ venueId: v2 });
		expect(p.plan.changes.location).toEqual({
			from: "Main Hall · 100",
			to: "Annex",
		});
		expect(await pair()).toEqual({
			venueId: v1,
			room: "100",
			location: "Main Hall · 100",
		});
		await apply({ venueId: v2 });
		expect(await pair()).toEqual({
			venueId: v2,
			room: null,
			location: "Annex",
		});
	});

	it("room alone changes the room at the current venue", async () => {
		const p = await preview({ room: "200" });
		expect(p.plan.changes.location).toEqual({
			from: "Main Hall · 100",
			to: "Main Hall · 200",
		});
		await apply({ room: "200" });
		expect(await pair()).toEqual({
			venueId: v1,
			room: "200",
			location: "Main Hall · 200",
		});
	});

	it("room alone on a meeting with no venue is VALIDATION and writes nothing", async () => {
		await testDb
			.update(meetings)
			.set({ venueId: null, room: null, location: null })
			.where(eq(meetings.id, seed.meetingId));
		await expectMcpError(preview({ room: "200" }), "VALIDATION");
		expect(await pair()).toEqual({ venueId: null, room: null, location: null });
	});

	it("venueId with a room sets both", async () => {
		await apply({ venueId: v2, room: "B" });
		expect(await pair()).toEqual({
			venueId: v2,
			room: "B",
			location: "Annex · B",
		});
	});

	it("venueId null clears venue and room; room null clears only the room", async () => {
		await apply({ room: null });
		expect(await pair()).toEqual({
			venueId: v1,
			room: null,
			location: "Main Hall",
		});
		await apply({ venueId: null });
		expect(await pair()).toEqual({ venueId: null, room: null, location: null });
	});

	it("a room with venueId null is VALIDATION", async () => {
		await expectMcpError(preview({ venueId: null, room: "x" }), "VALIDATION");
	});

	it("a pick that matches what is stored is unchanged and writes nothing", async () => {
		const p = await preview({ venueId: v1, room: "100" });
		expect(p.plan.changes).toEqual({});
		expect(p.plan.unchanged).toEqual(["location"]);
	});

	it("text location with venueId, or with room, is VALIDATION and writes nothing", async () => {
		await expectMcpError(
			preview({ location: "Annex", venueId: v2 }),
			"VALIDATION",
		);
		await expectMcpError(
			preview({ location: "Annex", room: "B" }),
			"VALIDATION",
		);
		expect((await pair())?.venueId).toBe(v1);
	});

	it("another club's venue is VALIDATION on preview and apply, and writes nothing", async () => {
		const foreign = await mk(other.clubId, "Elsewhere");
		await expectMcpError(preview({ venueId: foreign }), "VALIDATION");
		await expectMcpError(
			call({ venueId: foreign, planHash: "any-hash" }),
			"VALIDATION",
		);
		expect((await pair())?.venueId).toBe(v1);
	});

	it("an archived venue is refused unless it is the meeting's current one", async () => {
		await testDb
			.update(venues)
			.set({ archivedAt: new Date() })
			.where(eq(venues.id, v2));
		await expectMcpError(preview({ venueId: v2 }), "VALIDATION");
		await testDb
			.update(venues)
			.set({ archivedAt: new Date() })
			.where(eq(venues.id, v1));
		await apply({ room: "300" });
		expect(await pair()).toMatchObject({ venueId: v1, room: "300" });
	});

	for (const [label, change] of [
		["renamed", { name: "Annex Renamed" }],
		["given a new address", { address: "9 Side St" }],
		["archived", { archivedAt: new Date() }],
	] as const) {
		it(`a venue ${label} between preview and apply is PLAN_STALE and nothing is written`, async () => {
			const input = { venueId: v2 };
			const p = await preview(input);
			await testDb.update(venues).set(change).where(eq(venues.id, v2));
			const err = await expectMcpError(
				call({ ...input, planHash: p.planHash }),
				"PLAN_STALE",
			);
			expect((await pair())?.venueId).toBe(v1);
			const fresh = (err.detail as { plan: Result["plan"] }).plan;
			if (label === "archived") {
				expect(fresh.venue?.rejected).toMatch(/archived/);
			} else {
				expect(fresh.venue?.rejected).toBeNull();
			}
			if (label === "renamed") {
				expect(fresh.venue?.venue?.name).toBe("Annex Renamed");
			}
		});
	}

	// TMOD rule (#1703): a Toastmaster may only PICK a venue of the club.
	it("a Toastmaster can pick a venue of the club and set its room, but not another club's", async () => {
		await apply({ venueId: v2, room: "B" }, "toastmaster");
		expect(await pair()).toMatchObject({ venueId: v2, room: "B" });
		const foreign = await mk(other.clubId, "Elsewhere");
		await expectMcpError(
			preview({ venueId: foreign }, "toastmaster"),
			"VALIDATION",
		);
		expect((await pair())?.venueId).toBe(v2);
	});

	// protects=acceptance criterion 5: a Toastmaster obeys the TMOD venue rule
	// through edit_meeting; fails_when=a Toastmaster can pick an archived venue
	// that is not the meeting's current one; no_claim=the officer's path.
	it("a Toastmaster's archived venue that is not the current one is VALIDATION and writes nothing", async () => {
		await testDb
			.update(venues)
			.set({ archivedAt: new Date() })
			.where(eq(venues.id, v2));
		await expectMcpError(preview({ venueId: v2 }, "toastmaster"), "VALIDATION");
		expect((await pair())?.venueId).toBe(v1);
	});

	// protects=a meeting with legacy location text and no venue (the forms can no
	// longer make one) is cleared by venueId null, the plan shows old text to
	// null, and the pair stays null; fails_when=the plan says "unchanged" and the
	// text stays, or the plan's old value is null; no_claim=other fields.
	it("venueId null clears a legacy text-only location, and the plan shows the text old to new", async () => {
		await testDb
			.update(meetings)
			.set({ venueId: null, room: null, location: "The old church hall" })
			.where(eq(meetings.id, seed.meetingId));
		const p = await preview({ venueId: null });
		expect(p.plan.unchanged).toEqual([]);
		expect(p.plan.changes.location).toEqual({
			from: "The old church hall",
			to: null,
		});
		await apply({ venueId: null });
		expect(await pair()).toEqual({ venueId: null, room: null, location: null });
	});

	it("a Grammarian's pick is blocked: the plan names location and the apply is BLOCKED", async () => {
		const p = await preview({ venueId: v2 }, "grammarian");
		expect(p.plan.blocking.map((b) => b.field)).toEqual(["location"]);
		await expectMcpError(
			call({ venueId: v2, planHash: p.planHash }, "grammarian"),
			"BLOCKED",
		);
		expect((await pair())?.venueId).toBe(v1);
	});
});
