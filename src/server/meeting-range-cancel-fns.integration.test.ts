/**
 * The range cancel's two server functions and the club-local-today read (#1855,
 * AC 9): who may call them, and that a refusal writes nothing. The range rules
 * are covered by `meeting-range-cancel-logic.integration.test.ts`.
 *
 * Error assertions use the repo's own messages (NO_PERMISSION_MESSAGE,
 * CLUB_ARCHIVED_MESSAGE), as `venues.integration.test.ts` does. Only the
 * cookie -> session lookup is faked; `requireUser` and `requireClubRole` run for
 * real. `createServerFn` cannot be invoked outside a request, so this uses the
 * same minimal adapter: the real validator and body.
 *
 * Each test states its card: protects / fails_when / no_claim.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clubMeetingRecurrence, clubs, meetings } from "#/db/schema";
import { CLUB_ARCHIVED_MESSAGE } from "#/lib/club-archive";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));
vi.mock("@tanstack/react-start", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-start")>()),
	createServerFn: () => {
		// `meetings.ts` also declares functions with no validator, so the chain
		// offers `.handler` directly as well as after `.validator`.
		const handler =
			(parse: (input: unknown) => unknown) =>
			(handle: (input: { data: unknown }) => unknown) =>
			(args?: { data: unknown }) =>
				handle({ data: parse(args?.data) });
		return {
			validator: (parse: (input: unknown) => unknown) => ({
				handler: handler(parse),
			}),
			handler: handler((x) => x),
		};
	},
}));
let sessionUserId: string | null = null;
const request = { headers: new Headers() };
vi.mock("@tanstack/react-start/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-start/server")>()),
	getRequest: () => request,
}));
vi.mock("#/lib/auth", () => ({
	auth: {
		api: {
			getSession: async () =>
				sessionUserId ? { user: { id: sessionUserId } } : null,
		},
	},
}));

const { NO_PERMISSION_MESSAGE } = await import("./guards");
const {
	cancelMeetingsInRange,
	getClubLocalToday,
	previewCancelMeetingsInRange,
} = await import("./meetings");

const ymd = (daysFromNow: number) =>
	new Date(Date.now() + daysFromNow * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!hasTestDb)("range cancel server functions (#1855)", () => {
	let seed: SeededClub;

	beforeEach(async () => {
		seed = await seedClub();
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
		sessionUserId = null;
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	const range = () => ({
		clubId: seed.clubId,
		startDate: ymd(20),
		endDate: ymd(60),
	});
	const meetingCount = async () =>
		(
			await testDb
				.select({ id: meetings.id })
				.from(meetings)
				.where(eq(meetings.clubId, seed.clubId))
		).length;
	const preview = () => previewCancelMeetingsInRange({ data: range() });
	const apply = (planHash: string) =>
		cancelMeetingsInRange({ data: { ...range(), planHash } });

	// protects=an admin previews and applies through the server functions, and
	// the apply writes only cancelled placeholders; fails_when=the admin is
	// refused or the apply writes `scheduled` rows; no_claim=the plan's content
	// is covered by the logic suite.
	it("lets an admin preview and apply", async () => {
		sessionUserId = seed.adminUserId;
		const { plan, planHash } = await preview();
		expect(plan.toCreate.length).toBeGreaterThan(0);
		const res = await apply(planHash);
		if (!res.ok) throw new Error("stale");
		expect(res.created).toBe(plan.toCreate.length);
		expect(await meetingCount()).toBe(res.created);
	});

	// protects=a plain member is refused by BOTH functions and by the
	// club-local-today read, before any plan is built; fails_when=a member gets a
	// plan or a write goes through; no_claim=the hash the member would need is
	// taken from an admin's preview, so the refusal is the role gate, not a bad hash.
	it("refuses a plain member on all three, writing nothing (AC 9)", async () => {
		sessionUserId = seed.adminUserId;
		const { planHash } = await preview();
		sessionUserId = seed.memberUserId;
		await expect(preview()).rejects.toThrow(NO_PERMISSION_MESSAGE);
		await expect(apply(planHash)).rejects.toThrow(NO_PERMISSION_MESSAGE);
		await expect(getClubLocalToday({ data: seed.clubId })).rejects.toThrow(
			NO_PERMISSION_MESSAGE,
		);
		expect(await meetingCount()).toBe(0);
	});

	// protects=an archived club is read-only here: even its admin is refused by
	// both functions; fails_when=the admin of an archived club can apply;
	// no_claim=the hash comes from a preview taken before the club was archived.
	it("refuses an archived club on both, writing nothing (AC 9)", async () => {
		sessionUserId = seed.adminUserId;
		const { planHash } = await preview();
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, seed.clubId));
		await expect(preview()).rejects.toThrow(CLUB_ARCHIVED_MESSAGE);
		await expect(apply(planHash)).rejects.toThrow(CLUB_ARCHIVED_MESSAGE);
		expect(await meetingCount()).toBe(0);
	});

	// protects=the range form's `min` is the club-local day, not the UTC day;
	// fails_when=the read uses the server's UTC date (Pacific/Kiritimati is
	// UTC+14, so for 14 hours a day its date is one ahead of UTC's);
	// no_claim=it reads the real clock, so the expected value is computed with
	// Intl at the same moment; a run exactly at midnight there could differ.
	it("returns the date in the club's own timezone", async () => {
		await testDb
			.update(clubs)
			.set({ timezone: "Pacific/Kiritimati" })
			.where(eq(clubs.id, seed.clubId));
		sessionUserId = seed.adminUserId;
		const today = await getClubLocalToday({ data: seed.clubId });
		const expected = new Intl.DateTimeFormat("en-CA", {
			timeZone: "Pacific/Kiritimati",
		}).format(new Date());
		expect(today).toBe(expected);
		expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});
});
