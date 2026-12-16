/**
 * DB-backed tests for `cancel_meetings_in_range` (#1855): the connector's gate
 * (an officer of the club and nobody else, never an archived club) and its
 * preview-then-apply contract. The range logic itself is covered by
 * `meeting-range-cancel-logic.integration.test.ts`; this suite is where WHO may
 * call it is exercised, and that the tool shares the app's plan hash.
 *
 * The tool runs on the real clock, so every date is computed from today.
 * Each test states its card: protects / fails_when / no_claim.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiTokens, clubMeetingRecurrence, clubs, meetings } from "#/db/schema";
import { CLUB_ARCHIVED_MESSAGE } from "#/lib/club-archive";
import { IMMEDIATE_APPLY_TOOLS } from "#/lib/mcp-plan";
import {
	RANGE_BAD_DATE_MESSAGE,
	RANGE_NO_RULE_MESSAGE,
	RANGE_START_PAST_MESSAGE,
} from "#/lib/meeting-range-cancel";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { cancelMeetingsInRangeTool } = await import(
	"#/server/mcp/tools/cancel-meetings-in-range"
);
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { rangePlanHash } = await import("#/server/meeting-range-cancel-logic");
const { McpError } = await import("#/server/mcp/errors");

const ymd = (daysFromNow: number) =>
	new Date(Date.now() + daysFromNow * 86_400_000).toISOString().slice(0, 10);

interface Preview {
	applied: false;
	clubId: string;
	plan: { toCreate: { date: string }[]; toCancel: unknown[] };
	planHash: string;
}
interface Applied {
	applied: true;
	created: number;
	cancelled: number;
	notices: unknown[];
}

describe.skipIf(!hasTestDb)("cancel_meetings_in_range (#1855)", () => {
	let seed: SeededClub;
	let adminToken: string;
	let memberToken: string;

	async function mintToken(userId: string): Promise<string> {
		const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
		await testDb
			.insert(apiTokens)
			.values({ userId, tokenHash: hashApiToken(raw) });
		return raw;
	}

	function call(token: string, extra: Record<string, unknown> = {}) {
		return cancelMeetingsInRangeTool.handler(
			{
				clubId: seed.clubId,
				startDate: ymd(20),
				endDate: ymd(60),
				...extra,
			},
			{ rawToken: token },
		);
	}

	async function expectMcpError(p: Promise<unknown>, code: string) {
		const err = await p.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(McpError);
		expect((err as InstanceType<typeof McpError>).code).toBe(code);
		return err as InstanceType<typeof McpError>;
	}

	const meetingCount = async () =>
		(
			await testDb
				.select({ id: meetings.id })
				.from(meetings)
				.where(eq(meetings.clubId, seed.clubId))
		).length;

	beforeEach(async () => {
		seed = await seedClub();
		adminToken = await mintToken(seed.adminUserId);
		memberToken = await mintToken(seed.memberUserId);
		await testDb.delete(meetings).where(eq(meetings.clubId, seed.clubId));
		await testDb.insert(clubMeetingRecurrence).values({
			clubId: seed.clubId,
			mode: "interval",
			weekday: 4,
			intervalWeeks: 1,
			anchorDate: "2026-01-01",
			timeOfDay: "18:45",
			keepAhead: 4,
			enabled: true,
		});
	});
	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	// protects=the tool is preview-then-apply, never immediate (a 52-meeting write
	// needs a person's yes); fails_when=it is added to IMMEDIATE_APPLY_TOOLS;
	// no_claim=none beyond protects.
	it("is not an immediate-apply tool", () => {
		expect(IMMEDIATE_APPLY_TOOLS as readonly string[]).not.toContain(
			"cancel_meetings_in_range",
		);
		expect(cancelMeetingsInRangeTool.annotations).toMatchObject({
			destructiveHint: true,
		});
	});

	// protects=a preview is read-only and hands back a plan the app would also
	// hash; fails_when=the preview writes a row, or the hash is not
	// `rangePlanHash` (the app's server functions use it);
	// no_claim=none beyond protects.
	it("previews without writing and returns the shared plan hash", async () => {
		const out = (await call(adminToken)) as Preview;
		expect(out.applied).toBe(false);
		expect(out.plan.toCreate.length).toBeGreaterThan(0);
		expect(out.planHash).toBe(
			rangePlanHash(seed.clubId, seed.adminUserId, out.plan as never),
		);
		expect(await meetingCount()).toBe(0);
	});

	// protects=the apply writes exactly the previewed placeholders, cancelled;
	// fails_when=it writes `scheduled` rows or a different count;
	// no_claim=none beyond protects.
	it("applies a previewed plan", async () => {
		const preview = (await call(adminToken)) as Preview;
		const out = (await call(adminToken, {
			planHash: preview.planHash,
		})) as Applied;
		expect(out).toMatchObject({ applied: true, cancelled: 0 });
		expect(out.created).toBe(preview.plan.toCreate.length);
		const rows = await testDb
			.select({ status: meetings.status })
			.from(meetings)
			.where(eq(meetings.clubId, seed.clubId));
		expect(rows).toHaveLength(out.created);
		expect(rows.every((r) => r.status === "cancelled")).toBe(true);
	});

	// protects=the connector says the no-schedule sentence beside the plan (the
	// app's dialog shows it too), and a club WITH a rule does not;
	// fails_when=the sentence is missing for a club with no enabled rule, shows
	// for one with a rule, or sits inside `plan` and changes the hash;
	// no_claim=the sentence is text; what a caller does with it is not tested.
	it("says the no-schedule sentence in the preview when the club has no rule", async () => {
		const withRule = (await call(adminToken)) as Preview & {
			noRuleMessage?: string;
		};
		expect(withRule.noRuleMessage).toBeUndefined();
		await testDb
			.delete(clubMeetingRecurrence)
			.where(eq(clubMeetingRecurrence.clubId, seed.clubId));
		const out = (await call(adminToken)) as Preview & {
			noRuleMessage?: string;
		};
		expect(out.noRuleMessage).toBe(RANGE_NO_RULE_MESSAGE);
		expect(out.plan.toCreate).toEqual([]);
		expect(out.planHash).toBe(
			rangePlanHash(seed.clubId, seed.adminUserId, out.plan as never),
		);
	});

	// protects=a changed schedule is PLAN_STALE with the fresh plan and a usable
	// hash; fails_when=it applies, or the error carries no plan;
	// no_claim=none beyond protects.
	it("answers PLAN_STALE with a fresh plan when the schedule changed", async () => {
		const preview = (await call(adminToken)) as Preview;
		const first = preview.plan.toCreate[0]?.date ?? "";
		await testDb.insert(meetings).values({
			clubId: seed.clubId,
			scheduledAt: new Date(`${first}T12:00:00Z`),
			slotDate: first,
			status: "scheduled",
		});
		const err = await expectMcpError(
			call(adminToken, { planHash: preview.planHash }),
			"PLAN_STALE",
		);
		const detail = err.detail as { plan: Preview["plan"]; planHash: string };
		expect(detail.plan.toCancel).toHaveLength(1);
		expect(detail.planHash).not.toBe(preview.planHash);
		expect(await meetingCount()).toBe(1);
	});

	// protects=a bad range is VALIDATION and writes nothing; fails_when=a raw Error
	// escapes (INTERNAL) or rows appear; no_claim=more refusals in the logic suite.
	it("maps range refusals to VALIDATION", async () => {
		const bad = await expectMcpError(
			call(adminToken, { startDate: "2027-02-30" }),
			"VALIDATION",
		);
		expect(bad.message).toBe(RANGE_BAD_DATE_MESSAGE);
		const past = await expectMcpError(
			call(adminToken, { startDate: ymd(-3), endDate: ymd(5) }),
			"VALIDATION",
		);
		expect(past.message).toBe(RANGE_START_PAST_MESSAGE);
		expect(await meetingCount()).toBe(0);
	});

	// protects=a plain member is refused before anything about the range is
	// revealed; fails_when=a member gets a plan or a VALIDATION message;
	// no_claim=none beyond protects.
	it("refuses a plain member with FORBIDDEN, even with a bad range", async () => {
		await expectMcpError(call(memberToken), "FORBIDDEN");
		await expectMcpError(call(memberToken, { startDate: "nope" }), "FORBIDDEN");
		await expectMcpError(call(memberToken, { planHash: "x" }), "FORBIDDEN");
		expect(await meetingCount()).toBe(0);
	});

	// protects=an archived club is read-only here too; fails_when=its admin can
	// preview or apply; no_claim=none beyond protects.
	it("refuses an archived club", async () => {
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, seed.clubId));
		const err = await expectMcpError(call(adminToken), "ARCHIVED");
		expect(err.message).toBe(CLUB_ARCHIVED_MESSAGE);
		expect(await meetingCount()).toBe(0);
	});
});
