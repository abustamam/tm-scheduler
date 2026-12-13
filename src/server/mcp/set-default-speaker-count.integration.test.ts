/**
 * DB-backed tests for `set_default_speaker_count` (#1766).
 *
 * Every test card reads: protects=<observable>; fails_when=<wrong result it
 * rejects>; no_claim=<what green does not prove>.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	apiTokens,
	clubs,
	meetings,
	meetingTemplateRoles,
	roleDefinitions,
	roleSlots,
} from "#/db/schema";
import { MAX_ROLE_REPEAT_SLOTS } from "#/lib/meeting-template-limits";
import { MAX_SPEAKER_COUNT } from "#/lib/speaker-slot-limits";
import {
	leanTemplate,
	newMeeting,
	standardClub,
} from "#/test/club-agenda-fixtures";
import { cleanup, hasTestDb, type SeededClub, testDb } from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

// Armed by the race test: runs once, as the apply takes the club lock, which is
// after the hash check and before the in-transaction recheck.
const beforeLock = vi.hoisted(() => ({
	run: null as null | (() => Promise<void>),
}));
vi.mock("#/server/club-write-lock", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("#/server/club-write-lock")>();
	return {
		...real,
		lockClubForWrite: async (
			...a: Parameters<typeof real.lockClubForWrite>
		) => {
			const hook = beforeLock.run;
			beforeLock.run = null;
			if (hook) await hook();
			return real.lockClubForWrite(...a);
		},
	};
});

const { hashApiToken } = await import("#/server/api-tokens-logic");
const { setDefaultSpeakerCountTool } = await import(
	"#/server/mcp/tools/set-default-speaker-count"
);
const { createMeetingsTool } = await import(
	"#/server/mcp/tools/create-meetings"
);
const { NOT_OFFICER_MESSAGE } = await import("#/server/mcp/authz-logic");

type Change = { from: number; to: number } | null;
type Plan = {
	roleBank: { speaker: Change; evaluator: Change };
	defaultAgendaNote: string;
	defaultAgenda: null | {
		name: string;
		speaker: Change;
		evaluator: Change;
		notes: string[];
	};
	existingMeetings: string;
	noop?: boolean;
};
type Out = { applied: boolean; noop?: boolean; plan: Plan; planHash?: string };

describe.skipIf(!hasTestDb)("set_default_speaker_count (#1766)", () => {
	let club: SeededClub;
	let adminToken: string;
	let memberToken: string;

	async function mint(userId: string) {
		const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
		await testDb
			.insert(apiTokens)
			.values({ userId, tokenHash: hashApiToken(raw) });
		return raw;
	}
	const call = (token: string, input: Record<string, unknown>) =>
		setDefaultSpeakerCountTool.handler(
			{ clubId: club.clubId, ...input },
			{ rawToken: token, audience: "officer" },
		) as Promise<Out>;
	const preview = (input: Record<string, unknown>) => call(adminToken, input);
	const apply = async (input: Record<string, unknown>) => {
		const p = await preview(input);
		return call(adminToken, { ...input, planHash: p.planHash });
	};
	const bankCount = async (key: string) =>
		(
			await testDb
				.select({ n: roleDefinitions.defaultCount })
				.from(roleDefinitions)
				.where(
					and(
						eq(roleDefinitions.clubId, club.clubId),
						eq(roleDefinitions.key, key),
					),
				)
		)[0]?.n;
	const declared = async (templateId: string, key: string) =>
		(
			await testDb
				.select({ n: meetingTemplateRoles.defaultCount })
				.from(meetingTemplateRoles)
				.where(
					and(
						eq(meetingTemplateRoles.templateId, templateId),
						eq(meetingTemplateRoles.key, key),
					),
				)
		)[0]?.n;
	const slotCounts = async (meetingId: string) => {
		const rows = await testDb
			.select({ key: roleDefinitions.key })
			.from(roleSlots)
			.innerJoin(
				roleDefinitions,
				eq(roleDefinitions.id, roleSlots.roleDefinitionId),
			)
			.where(eq(roleSlots.meetingId, meetingId));
		return {
			speaker: rows.filter((r) => r.key === "speaker").length,
			evaluator: rows.filter((r) => r.key === "evaluator").length,
		};
	};
	const setDefault = (templateId: string) =>
		testDb
			.update(clubs)
			.set({ defaultTemplateId: templateId })
			.where(eq(clubs.id, club.clubId));
	const createNext = async () => {
		const input = { clubId: club.clubId, dates: ["2031-03-05T19:00"] };
		const p = (await createMeetingsTool.handler(input, {
			rawToken: adminToken,
			audience: "officer",
		})) as { planHash: string };
		const r = (await createMeetingsTool.handler(
			{ ...input, planHash: p.planHash },
			{ rawToken: adminToken, audience: "officer" },
		)) as { created: { meetingId: string }[] };
		return r.created[0]?.meetingId ?? "";
	};
	const activityCount = async () =>
		(
			await testDb
				.select({ id: activityLog.id })
				.from(activityLog)
				.where(eq(activityLog.clubId, club.clubId))
		).length;

	beforeEach(async () => {
		club = await standardClub();
		adminToken = await mint(club.adminUserId);
		memberToken = await mint(club.memberUserId);
	});
	afterEach(async () => {
		beforeLock.run = null;
		await testDb
			.delete(apiTokens)
			.where(eq(apiTokens.userId, club.adminUserId));
		await cleanup(club.clubId, [club.adminUserId, club.memberUserId]);
	});

	// protects=a club with no default agenda: after the tool, the next create_meetings meeting has the new speaker AND evaluator counts, and the preview wrote nothing;
	// fails_when=the role bank is not written, evaluators do not follow speakers, or the preview writes;
	// no_claim=a club with a default agenda (next test).
	it("no default agenda: previews without writing, then the next meeting gets 2 speakers and 2 evaluators", async () => {
		const p = await preview({ speakers: 2 });
		expect(p.applied).toBe(false);
		expect(p.plan.roleBank.speaker).toEqual({ from: 3, to: 2 });
		expect(p.plan.roleBank.evaluator).toEqual({ from: 3, to: 2 });
		expect(p.plan.defaultAgenda).toBeNull();
		expect(p.plan.defaultAgendaNote).toContain("no default agenda");
		expect(p.plan.existingMeetings).toContain("edit_speaker_slots");
		expect(await bankCount("speaker")).toBe(3);
		expect(await activityCount()).toBe(0);

		const r = await call(adminToken, { speakers: 2, planHash: p.planHash });
		expect(r.applied).toBe(true);
		expect(await bankCount("speaker")).toBe(2);
		expect(await bankCount("evaluator")).toBe(2);
		expect(await slotCounts(await createNext())).toEqual({
			speaker: 2,
			evaluator: 2,
		});
	});

	// protects=with a default agenda the role bank AND the template's declarations both read the new counts, and a new meeting follows;
	// fails_when=the template half is skipped (the meeting would keep 3);
	// no_claim=other templates (a later test).
	it("default agenda: both the role bank and the template declarations change", async () => {
		const tpl = await leanTemplate(club.clubId, { name: "House agenda" });
		await setDefault(tpl);
		const p = await preview({ speakers: 2 });
		expect(p.plan.defaultAgenda).toMatchObject({
			name: "House agenda",
			speaker: { from: 3, to: 2 },
			evaluator: { from: 3, to: 2 },
			notes: [],
		});
		await call(adminToken, { speakers: 2, planHash: p.planHash });
		expect(await bankCount("speaker")).toBe(2);
		expect(await declared(tpl, "speaker")).toBe(2);
		expect(await declared(tpl, "evaluator")).toBe(2);
		expect(await slotCounts(await createNext())).toEqual({
			speaker: 2,
			evaluator: 2,
		});
	});

	// protects=an explicit evaluator count is applied as given, on both paths;
	// fails_when=evaluators are forced equal to speakers;
	// no_claim=none.
	it("applies an explicit evaluators count that differs from speakers", async () => {
		const tpl = await leanTemplate(club.clubId);
		await setDefault(tpl);
		await apply({ speakers: 2, evaluators: 3 });
		expect(await bankCount("speaker")).toBe(2);
		expect(await bankCount("evaluator")).toBe(3);
		expect(await declared(tpl, "speaker")).toBe(2);
		expect(await declared(tpl, "evaluator")).toBe(3);
	});

	// protects=a default agenda without a Speaker declaration is reported, the role bank still changes, and no role is added to the template;
	// fails_when=the template gains a speaker row, or the role bank is left alone;
	// no_claim=none.
	it("a default agenda without a Speaker declaration: says so, changes the bank, adds no role", async () => {
		const tpl = await leanTemplate(club.clubId, { drop: ["speaker"] });
		await setDefault(tpl);
		const p = await preview({ speakers: 2 });
		expect(p.plan.defaultAgenda?.speaker).toBeNull();
		expect(p.plan.defaultAgenda?.notes.join(" ")).toContain("Speaker");
		await call(adminToken, { speakers: 2, planHash: p.planHash });
		expect(await bankCount("speaker")).toBe(2);
		expect(await declared(tpl, "speaker")).toBeUndefined();
		expect(await declared(tpl, "evaluator")).toBe(2);
	});

	// protects=a count above its limit (speakers MAX_SPEAKER_COUNT, evaluators MAX_ROLE_REPEAT_SLOTS), negative, or fractional is refused naming that field's limit and nothing is written;
	// fails_when=a bound is not enforced, names the other field's limit, or a refusal still writes;
	// no_claim=none.
	it.each([
		[{ speakers: MAX_SPEAKER_COUNT + 1 }, `0 to ${MAX_SPEAKER_COUNT}`],
		[
			{ speakers: 2, evaluators: MAX_ROLE_REPEAT_SLOTS + 1 },
			`0 to ${MAX_ROLE_REPEAT_SLOTS}`,
		],
		[{ speakers: -1 }, `0 to ${MAX_SPEAKER_COUNT}`],
		[{ speakers: 1.5 }, `0 to ${MAX_SPEAKER_COUNT}`],
	])("rejects %j with the limit in the message and writes nothing", async (input, limit) => {
		await expect(preview(input)).rejects.toMatchObject({
			code: "VALIDATION",
			message: expect.stringContaining(limit),
		});
		await expect(
			call(adminToken, { ...input, planHash: "x" }),
		).rejects.toMatchObject({ code: "VALIDATION" });
		expect(await bankCount("speaker")).toBe(3);
		expect(await activityCount()).toBe(0);
	});

	// protects=evaluators above MAX_SPEAKER_COUNT but within MAX_ROLE_REPEAT_SLOTS are accepted and applied to the role bank and the default template;
	// fails_when=evaluators are capped at the speaker limit;
	// no_claim=none.
	it("accepts evaluators above the speaker limit, up to the role limit", async () => {
		const tpl = await leanTemplate(club.clubId);
		await setDefault(tpl);
		const n = MAX_SPEAKER_COUNT + 1;
		await apply({ speakers: 2, evaluators: n });
		expect(await bankCount("evaluator")).toBe(n);
		expect(await declared(tpl, "evaluator")).toBe(n);
		expect(await bankCount("speaker")).toBe(2);
	});

	// protects=zero speakers is accepted, as the app's role editor accepts a default count of 0;
	// fails_when=0 is rejected;
	// no_claim=none.
	it("accepts zero", async () => {
		await apply({ speakers: 0 });
		expect(await bankCount("speaker")).toBe(0);
		expect(await bankCount("evaluator")).toBe(0);
	});

	// protects=a member is refused and nothing is written;
	// fails_when=the officer gate is missing;
	// no_claim=the audience sweep (mcp-member-audience).
	it("refuses a non-officer member and writes nothing", async () => {
		await expect(call(memberToken, { speakers: 2 })).rejects.toMatchObject({
			message: NOT_OFFICER_MESSAGE,
		});
		await expect(
			call(memberToken, { speakers: 2, planHash: "x" }),
		).rejects.toMatchObject({ message: NOT_OFFICER_MESSAGE });
		expect(await bankCount("speaker")).toBe(3);
	});

	// protects=a plan whose counts changed after the preview is PLAN_STALE and writes nothing;
	// fails_when=the stale hash is applied;
	// no_claim=a change landing between the hash check and the transaction (the in-transaction recheck covers it).
	it("PLAN_STALE when the counts changed after the preview", async () => {
		const p = await preview({ speakers: 2 });
		await testDb
			.update(roleDefinitions)
			.set({ defaultCount: 4 })
			.where(
				and(
					eq(roleDefinitions.clubId, club.clubId),
					eq(roleDefinitions.key, "speaker"),
				),
			);
		await expect(
			call(adminToken, { speakers: 2, planHash: p.planHash }),
		).rejects.toMatchObject({ code: "PLAN_STALE" });
		expect(await bankCount("speaker")).toBe(4);
		expect(await bankCount("evaluator")).toBe(3);
	});

	// protects=counts changing between the hash check and the write are PLAN_STALE and nothing is written (the recheck under the club lock);
	// fails_when=the apply writes over counts it was never shown;
	// no_claim=the pre-lock hash check (the test above).
	it("PLAN_STALE when the counts change after the hash check, before the write", async () => {
		const p = await preview({ speakers: 2 });
		beforeLock.run = async () => {
			await testDb
				.update(roleDefinitions)
				.set({ defaultCount: 4 })
				.where(
					and(
						eq(roleDefinitions.clubId, club.clubId),
						eq(roleDefinitions.key, "evaluator"),
					),
				);
		};
		await expect(
			call(adminToken, { speakers: 2, planHash: p.planHash }),
		).rejects.toMatchObject({ code: "PLAN_STALE" });
		expect(await bankCount("speaker")).toBe(3);
		expect(await bankCount("evaluator")).toBe(4);
		expect(await activityCount()).toBe(0);
	});

	// protects=existing meetings keep their slots;
	// fails_when=the tool resyncs or deletes slots of meetings that exist;
	// no_claim=none.
	it("leaves existing meetings' slots unchanged", async () => {
		const m = await newMeeting(club.clubId, 7);
		const before = await slotCounts(m);
		expect(before).toEqual({ speaker: 3, evaluator: 3 });
		await apply({ speakers: 1 });
		expect(await slotCounts(m)).toEqual(before);
		const rows = await testDb
			.select({ id: meetings.id })
			.from(meetings)
			.where(eq(meetings.clubId, club.clubId));
		expect(rows).toHaveLength(1);
	});

	// protects=with a default agenda, an existing meeting's slots are identical before and after apply;
	// fails_when=the template edit resyncs or deletes slots of existing meetings;
	// no_claim=none.
	it("default agenda: existing meetings' slots unchanged", async () => {
		const tpl = await leanTemplate(club.clubId);
		await setDefault(tpl);
		const m = await newMeeting(club.clubId, 7);
		const before = await slotCounts(m);
		await apply({ speakers: 1 });
		expect(await declared(tpl, "speaker")).toBe(1);
		expect(await slotCounts(m)).toEqual(before);
	});

	// protects=a club whose default_template_id points at another club's template treats itself as having no default agenda and leaves that template alone;
	// fails_when=the template is found by id alone (no club match);
	// no_claim=none.
	it("another club's template is never read or written", async () => {
		const other = await standardClub();
		try {
			const foreign = await leanTemplate(other.clubId, { name: "Foreign" });
			await setDefault(foreign);
			const p = await preview({ speakers: 2 });
			expect(p.plan.defaultAgenda).toBeNull();
			expect(p.plan.defaultAgendaNote).toContain("no default agenda");
			await call(adminToken, { speakers: 2, planHash: p.planHash });
			expect(await declared(foreign, "speaker")).toBe(3);
			expect(await declared(foreign, "evaluator")).toBe(3);
			expect(await bankCount("speaker")).toBe(2);
		} finally {
			await testDb
				.update(clubs)
				.set({ defaultTemplateId: null })
				.where(eq(clubs.id, club.clubId));
			await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
		}
	});

	// protects=counts that already match: the preview says noop and apply writes and logs nothing;
	// fails_when=a no-op apply writes or logs;
	// no_claim=none.
	it("already matching: noop, no write, no activity row", async () => {
		const p = await preview({ speakers: 3 });
		expect(p.plan.noop).toBe(true);
		const r = await call(adminToken, { speakers: 3, planHash: p.planHash });
		expect(r.applied).toBe(false);
		expect(r.noop).toBe(true);
		expect(await activityCount()).toBe(0);
	});

	// protects=a role bank with no Speaker or Evaluator (by key) is a plain refusal, not a partial write;
	// fails_when=the Evaluator count is written when the Speaker role is missing;
	// no_claim=none.
	it("a role bank without a Speaker role is refused and nothing is written", async () => {
		await testDb
			.update(roleDefinitions)
			.set({ key: "renamed_speaker" })
			.where(
				and(
					eq(roleDefinitions.clubId, club.clubId),
					eq(roleDefinitions.key, "speaker"),
				),
			);
		await expect(preview({ speakers: 2 })).rejects.toMatchObject({
			code: "VALIDATION",
		});
		await expect(
			call(adminToken, { speakers: 2, planHash: "x" }),
		).rejects.toMatchObject({ code: "VALIDATION" });
		expect(await bankCount("evaluator")).toBe(3);
	});

	// protects=a renamed Speaker role (display name changed, key kept) still works;
	// fails_when=roles are found by display name;
	// no_claim=none.
	it("finds roles by key, so a renamed Speaker role works", async () => {
		await testDb
			.update(roleDefinitions)
			.set({ name: "Prepared Speech" })
			.where(
				and(
					eq(roleDefinitions.clubId, club.clubId),
					eq(roleDefinitions.key, "speaker"),
				),
			);
		await apply({ speakers: 2 });
		expect(await bankCount("speaker")).toBe(2);
	});

	// protects=only the club's DEFAULT template is touched, and one activity row records the change;
	// fails_when=another club template is edited, or the log row is missing;
	// no_claim=another club's templates.
	it("touches only the default template and logs one activity row", async () => {
		const dflt = await leanTemplate(club.clubId, { name: "Default" });
		const other = await leanTemplate(club.clubId, { name: "Other" });
		await setDefault(dflt);
		await apply({ speakers: 2 });
		expect(await declared(dflt, "speaker")).toBe(2);
		expect(await declared(other, "speaker")).toBe(3);
		const rows = await testDb
			.select()
			.from(activityLog)
			.where(eq(activityLog.clubId, club.clubId));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			actorMemberId: club.adminMemberId,
			targetType: "club",
			detail: expect.objectContaining({
				change: "default_role_counts",
				roleBankChanged: true,
				templateChanged: true,
			}),
		});
	});
});
