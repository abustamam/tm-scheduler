/**
 * DB-backed tests for the guest-book confirm flow (#806).
 *
 * This is where the apply cases of `record-guest-book.integration.test.ts`
 * moved to. The mechanism is unchanged — plan, hash, re-plan under a lock,
 * refuse while anything blocks, execute the plan and not the input — so the
 * cases that matter are still the REFUSALS, and each asserts on the ROWS
 * afterwards rather than on a result that says ok.
 *
 * What is new is everything the link adds: only its creator may open it, it
 * expires, it can be edited before it is applied, and it applies exactly once.
 *
 * Every pending row here is created by calling the real MCP tool, so the two
 * halves of the flow are exercised against each other rather than against a
 * fixture that agrees with whichever half was written last.
 *
 * Run with:
 *   TEST_DATABASE_URL=postgresql://dev:dev@localhost:5432/tm_test \
 *     bunx vitest run src/server/guest-book-confirm.integration.test.ts
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	activityLog,
	apiTokens,
	clubs,
	guests,
	mcpPendingPlans,
	meetingAttendance,
	meetings,
	members,
	people,
} from "#/db/schema";
// Through the guest-book module deliberately: #812 moved the arithmetic into
// `src/lib/pending-plan.ts` and re-exported it from here, and an importer that
// needed no edit is what AC8 claims.
import {
	PENDING_PLAN_GRACE_MS,
	type PendingEntry,
} from "#/lib/guest-book-pending";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	setGuestContact,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

// Lets one case hand the page's error mapping a driver failure; every other
// case runs the real apply.
const applyFailure = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock("#/server/guest-book-apply", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("#/server/guest-book-apply")>();
	return {
		...actual,
		applyGuestBookPlan: (
			input: Parameters<typeof actual.applyGuestBookPlan>[0],
		) =>
			applyFailure.error
				? Promise.reject(applyFailure.error)
				: actual.applyGuestBookPlan(input),
	};
});

const { CLUB_BUSY_MESSAGE } = await import("#/server/club-write-lock");
const { CLUB_ARCHIVED_MESSAGE } = await import("#/lib/club-archive");
const { NO_PERMISSION_MESSAGE } = await import("#/server/guards");
const { recordGuestBookTool } = await import(
	"#/server/mcp/tools/record-guest-book"
);
const { hashApiToken } = await import("#/server/api-tokens-logic");
const {
	applyPendingPlan,
	loadPendingPlan,
	patchPendingPlan,
	TRY_AGAIN_MESSAGE,
} = await import("#/server/guest-book-pending-logic");
// The sweep is the LIFECYCLE's, not this tool's, since #812.
const { fillBlankGuestBookContact } = await import("#/server/guest-book-apply");
const { matchGuest } = await import("#/server/guest-pipeline-logic");
const { resolvePending, sweepExpiredPendingPlans } = await import(
	"#/server/mcp-pending-logic"
);
const { applyPendingPlanLocked } = await import("#/server/mcp-pending-apply");

type View = Awaited<ReturnType<typeof loadPendingPlan>>;

/**
 * Resolve once something is parked on a ROW lock of the pending-plan table,
 * or fail loudly.
 *
 * Scoped to the relation rather than counting every ungranted lock in the
 * database: vitest runs test FILES in parallel against one `tm_test`, and a
 * global waiter count would be satisfied by an unrelated suite's contention —
 * which would let the race case below pass without its race ever happening.
 */
async function awaitRowLockWaiter(): Promise<void> {
	const deadline = Date.now() + 3000;
	while (Date.now() < deadline) {
		// Read through `pg_stat_activity`, not `pg_locks.relation`. A statement
		// blocked on a row another transaction has locked waits on a
		// `transactionid` lock, and those carry NO relation — so the obvious
		// `JOIN pg_class ON c.oid = l.relation` finds nothing and the wait looks
		// like it never happened. MEASURED: that spelling timed out at 3s while
		// the UPDATE was demonstrably parked.
		const res = await testDb.execute<{ n: number }>(sql`
			SELECT count(*)::int AS n
			FROM pg_stat_activity
			WHERE wait_event_type = 'Lock'
			  AND query ILIKE '%mcp_pending_plans%'
		`);
		if (Number(res.rows[0]?.n ?? 0) > 0) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(
		"the PATCH never parked on the pending-plan row lock — the race this test sets up did not happen, so the assertions below would prove nothing",
	);
}

/** Narrow to the editable state, failing loudly with what came back instead. */
function editable(view: View) {
	if (view.status !== "editable") {
		throw new Error(`expected an editable plan, got ${view.status}`);
	}
	return view;
}

/**
 * The row as it is actually stored, with this tool's payload unpacked (#812).
 *
 * `meetingDate` and `entries` live inside the shared `payload` column now, so
 * every "what is on the row" assertion reads through one projection rather than
 * re-spelling the payload shape twenty times — and a change to that shape moves
 * this function, not the cases.
 *
 * THROWS on a missing row, and that is the whole reason this is not four
 * `?? null`s. MEASURED: while it coalesced an absent row to nulls, the applied
 * tombstone case below passed with the row DELETED outright — `entries` came
 * back null either way, so the assertion could no longer tell "tombstoned" from
 * "gone", which is the one distinction the tombstone exists to make. On `main`
 * the same line read `stored?.entries` off a direct select and got `undefined`,
 * which failed. A projection that swallows absence weakens every caller at once,
 * so absence fails here instead — the same "fail loudly with what came back"
 * shape as `editable` above.
 */
async function storedRow(id: string) {
	const [row] = await testDb
		.select({
			tool: mcpPendingPlans.tool,
			payload: mcpPendingPlans.payload,
			appliedAt: mcpPendingPlans.appliedAt,
		})
		.from(mcpPendingPlans)
		.where(eq(mcpPendingPlans.id, id));
	if (!row) throw new Error(`pending row ${id} is gone, not merely tombstoned`);
	const payload = row.payload as
		| { meetingDate?: string; entries?: PendingEntry[] | null }
		| null
		| undefined;
	return {
		tool: row.tool,
		appliedAt: row.appliedAt,
		meetingDate: payload?.meetingDate ?? null,
		entries: payload?.entries ?? null,
	};
}

describe.skipIf(!hasTestDb)("the guest-book confirm page (#806)", () => {
	let seed: SeededClub;
	let token: string;
	let pastMeetingId: string;
	let pastMeetingDate: string;

	/** Preview through the real tool, returning the pending id. */
	async function preview(
		entries: Record<string, unknown>[],
		meetingDate = pastMeetingDate,
	): Promise<string> {
		const result = (await recordGuestBookTool.handler(
			{ clubId: seed.clubId, meetingDate, entries },
			{ rawToken: token },
		)) as { pendingId: string };
		return result.pendingId;
	}

	function load(pendingId: string, userId = seed.adminUserId) {
		return loadPendingPlan({ pendingId, userId });
	}

	async function rows() {
		const g = await testDb
			.select({ id: guests.id, name: guests.name, email: people.email })
			.from(guests)
			.innerJoin(people, eq(people.id, guests.personId))
			.where(eq(guests.clubId, seed.clubId));
		const a = await testDb
			.select({ guestId: meetingAttendance.guestId })
			.from(meetingAttendance)
			.where(eq(meetingAttendance.meetingId, pastMeetingId));
		return { guests: g, attendance: a };
	}

	beforeEach(async () => {
		seed = await seedClub();
		const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
		await testDb
			.insert(apiTokens)
			.values({ userId: seed.adminUserId, tokenHash: hashApiToken(raw) });
		token = raw;

		// Midday club-local a week back — see the note in the MCP suite for why
		// the time of day is anchored rather than taken from the clock.
		const { utcToZonedWallTime, zonedWallTimeToUtc } = await import(
			"#/lib/datetime"
		);
		const weekAgo = utcToZonedWallTime(
			new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
			"America/Chicago",
		).slice(0, 10);
		const past = zonedWallTimeToUtc(`${weekAgo}T12:00`, "America/Chicago");
		const [row] = await testDb
			.insert(meetings)
			.values({
				clubId: seed.clubId,
				scheduledAt: past,
				status: "completed",
				theme: "Harvest",
			})
			.returning({ id: meetings.id });
		// biome-ignore lint/style/noNonNullAssertion: insert returns a row
		pastMeetingId = row!.id;
		pastMeetingDate = utcToZonedWallTime(past, "America/Chicago").slice(0, 10);
	});

	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	// --- AC4: the creator sees the real values ----------------------------

	it("renders every field unmasked, including an ambiguity's candidates", async () => {
		// The whole point of the page. A masked email cannot be checked against
		// the paper, and on an ambiguous line it is often the ONLY thing telling
		// two guests with the same name apart.
		await testDb.insert(guests).values(
			await withGuestPerson(
				{
					clubId: seed.clubId,
					name: "Samir Patel",
					phone: "+15551234567",
					email: "samir@example.com",
					stage: "prospect",
				},
				testDb,
			),
		);
		const id = await preview([
			{ name: "Vera Real", email: "vera@example.com", phone: "+15559876543" },
			{ name: "Priya Raman", phone: "+1 555 123 4567" },
		]);

		const view = editable(await load(id));
		expect(view.entries[0]).toMatchObject({
			name: "Vera Real",
			email: "vera@example.com",
			phone: "+15559876543",
		});
		const ambiguity = view.blocking.find((b) => b.code === "AMBIGUOUS_GUEST");
		expect(ambiguity?.entryId).toBe(view.entries[1]?.id);
		expect(ambiguity?.candidates).toEqual([
			expect.objectContaining({
				name: "Samir Patel",
				email: "samir@example.com",
				phone: "+15551234567",
			}),
		]);
		// Nothing here is masked. Asserted on the serialized view, so a mask
		// slipping into any field of it fails.
		expect(JSON.stringify(view)).not.toContain("•••");
	});

	// --- AC5: creator-only ------------------------------------------------

	it("is not found for anyone but its creator, including another admin", async () => {
		const id = await preview([{ name: "Private Visitor", email: "p@x.com" }]);

		// A full admin of the same club, and still not their page to read.
		await testDb
			.update(members)
			.set({ clubRole: "admin" })
			.where(eq(members.id, seed.memberId));

		const other = await load(id, seed.memberUserId);
		expect(other).toEqual({ status: "not_found" });
		expect(JSON.stringify(other)).not.toContain("p@x.com");
		expect(JSON.stringify(other)).not.toContain("Private Visitor");

		// And an unknown id is the same answer, so nothing can be enumerated.
		expect(await load(randomUUID())).toEqual({ status: "not_found" });
	});

	it("is not found once the creator is no longer an admin of the club", async () => {
		// A pending row must not outlive the standing that made it.
		const id = await preview([{ name: "Left Behind" }]);
		expect((await load(id)).status).toBe("editable");

		await testDb
			.update(members)
			.set({ status: "inactive" })
			.where(eq(members.id, seed.adminMemberId));
		expect(await load(id)).toEqual({ status: "not_found" });
	});

	// --- #812: the tool discriminator -------------------------------------

	it("is not found when the id is opened with a DIFFERENT tool", async () => {
		// The check that only exists because the tables merged. Two tables made
		// "a guest-book id opened at the agenda page" unrepresentable; one table
		// makes it a missing WHERE, and the failure is silent — both pages load
		// by id and check the creator, so a mismatched id would pass that check
		// and reach a renderer built for another shape.
		const id = await preview([{ name: "Wrong Door", email: "wd@x.com" }]);
		// The control: it really does resolve for its OWN tool, so the refusal
		// below cannot be some unrelated reason.
		const own = await resolvePending(id, seed.adminUserId, "record_guest_book");
		expect(own.ok).toBe(true);

		const wrong = await resolvePending(id, seed.adminUserId, "upsert_agendas");
		// Not a render, and not an error. The same answer a wrong id gets.
		expect(wrong).toEqual({ ok: false, refusal: { status: "not_found" } });
	});

	it("does not render another tool's row through the guest-book page", async () => {
		// The consequence, stated on the surface the reader actually opens. This
		// row's payload has no `entries` and no `meetingDate` at all — a guest
		// book page built from it would draw an empty plan, which is exactly the
		// silent failure the discriminator removes.
		const [row] = await testDb
			.insert(mcpPendingPlans)
			.values({
				clubId: seed.clubId,
				tool: "upsert_agendas",
				createdByUserId: seed.adminUserId,
				payload: { meetings: [{ date: pastMeetingDate, theme: "Not ours" }] },
				expiresAt: new Date(Date.now() + 60 * 60 * 1000),
			})
			.returning({ id: mcpPendingPlans.id });
		// biome-ignore lint/style/noNonNullAssertion: insert returns a row
		const id = row!.id;

		expect(await load(id)).toEqual({ status: "not_found" });

		// And it cannot be edited or applied through this tool either — the
		// discriminator is on every read, not only the load path.
		const patched = await patchPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			edit: { kind: "field", id: "whatever", field: "name", value: "Nope" },
		});
		expect(patched).toEqual({ status: "not_found" });

		const applied = await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: "whatever",
		});
		expect(applied.ok).toBe(false);
		expect(applied.view).toEqual({ status: "not_found" });

		// The foreign row is untouched: a refusal must not write.
		const [after] = await testDb
			.select({
				tool: mcpPendingPlans.tool,
				appliedAt: mcpPendingPlans.appliedAt,
				payload: mcpPendingPlans.payload,
			})
			.from(mcpPendingPlans)
			.where(eq(mcpPendingPlans.id, id));
		expect(after?.tool).toBe("upsert_agendas");
		expect(after?.appliedAt).toBeNull();
		expect(after?.payload).toEqual({
			meetings: [{ date: pastMeetingDate, theme: "Not ours" }],
		});
	});

	it("refuses inside the lock too, before any tool body can run", async () => {
		// MEASURED, and the reason this case is here rather than a comment: the
		// locked `FOR UPDATE` filters on the tool as well, and deleting that
		// predicate left all 27 cases in this file GREEN. `applyPendingPlan`
		// resolves first, so nothing reachable through the confirm page can get
		// past the up-front check with a mismatched tool — which makes the
		// in-lock predicate look like dead defence until a SECOND tool calls the
		// skeleton without resolving first, and then it is the only thing
		// standing between that tool and another tool's row.
		//
		// So the skeleton is driven directly, which is the interface a second
		// tool would use.
		const id = await preview([{ name: "Locked Out" }]);
		let bodyRan = false;

		await expect(
			applyPendingPlanLocked({
				pendingId: id,
				tool: "upsert_agendas",
				clubId: seed.clubId,
				userId: seed.adminUserId,
				copy: {
					notFound: "That plan no longer exists.",
					alreadyApplied: "already",
					expired: "expired",
				},
				apply: async () => {
					bodyRan = true;
					return { result: null, tombstone: null };
				},
			}),
		).rejects.toThrow("That plan no longer exists.");
		// THE claim. A refusal that happened after the body ran would have let a
		// tool plan against a payload shaped for another one.
		expect(bodyRan).toBe(false);

		// And the row is untouched — not claimed, not tombstoned.
		const stored = await storedRow(id);
		expect(stored.appliedAt).toBeNull();
		expect(stored.entries).toHaveLength(1);
	});

	// --- AC15: the archive gate on the READ path --------------------------

	it("refuses the page and its PATCH once the club is archived", async () => {
		const id = await preview([{ name: "Taken Down", email: "td@x.com" }]);
		const before = editable(await load(id));
		const entryId = before.entries[0]?.id as string;

		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, seed.clubId));

		// `SESSION_GUARDS` drops a `requireUser`-bearing server fn from the
		// archive sweep entirely, so nothing but this case can see the gate.
		const view = await load(id);
		expect(view.status).toBe("archived");
		expect(JSON.stringify(view)).not.toContain("td@x.com");

		const patched = await patchPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			edit: { kind: "field", id: entryId, field: "name", value: "Renamed" },
		});
		expect(patched.status).toBe("archived");

		// And the edit did not land: a refused PATCH must not have written.
		expect((await storedRow(id)).entries?.[0]?.name).toBe("Taken Down");

		// Archiving is reversible, so put it back before cleanup cascades.
		await testDb
			.update(clubs)
			.set({ archivedAt: null })
			.where(eq(clubs.id, seed.clubId));
	});

	it("renders no visitor data once the club is archived after a successful apply", async () => {
		// #812 routed the post-apply re-read through `resolvePending`, where
		// `main`'s re-read was ungated — a real behaviour change on a path with
		// no seam to park on: the club is taken down between the write landing
		// and the re-read that builds the view.
		//
		// This case covers the REACHABLE half, and says so rather than claiming
		// the race. A takedown after the apply has returned must not render the
		// visitor's name and email on the next read of that link — which is what
		// the archive gate on the load path exists to stop, and what an ungated
		// re-read would have let through one last time. The unreachable half is
		// now consistent by construction instead of by test: `reread` carries the
		// refusal through rather than flattening it, so every path answers
		// "archived" for an archived club and none of them answers "not found".
		const id = await preview([
			{ name: "Archived Midway", email: "midway@example.com" },
		]);
		const view = editable(await load(id));

		const applied = await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: view.planHash,
		});
		expect(applied.ok).toBe(true);

		// The takedown lands after the write, before the next read of the row.
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, seed.clubId));

		const after = await load(id);
		expect(after).toEqual({ status: "archived", message: expect.any(String) });
		expect(JSON.stringify(after)).not.toContain("midway@example.com");
		expect(JSON.stringify(after)).not.toContain("Archived Midway");

		// Archiving is reversible, so put it back before cleanup cascades.
		await testDb
			.update(clubs)
			.set({ archivedAt: null })
			.where(eq(clubs.id, seed.clubId));
	});

	// --- AC7: edits survive, and the index map holds ----------------------

	it("persists an edit and hands back a FRESH planHash", async () => {
		const id = await preview([{ name: "Typo Nmae", email: "typo@x.com" }]);
		const before = editable(await load(id));
		const entryId = before.entries[0]?.id as string;

		const after = editable(
			await patchPendingPlan({
				pendingId: id,
				userId: seed.adminUserId,
				edit: { kind: "field", id: entryId, field: "name", value: "Typo Name" },
			}),
		);
		expect(after.entries[0]?.name).toBe("Typo Name");
		// Without a fresh hash every apply after an edit would refuse as stale.
		expect(after.planHash).not.toBe(before.planHash);

		// Survives a reload: the edit is in the row, not in the page.
		expect(editable(await load(id)).entries[0]?.name).toBe("Typo Name");
	});

	it("drops the first of three lines and still maps blocking items to the right rows", async () => {
		// THE index-map case. `plan()` numbers the lines it is HANDED, so dropping
		// the first one renumbers the rest — and the two remaining problems would
		// be pinned to the wrong rows by anything that assumed the stored list and
		// the planned list line up.
		const id = await preview([
			{ name: "Fine Line", email: "fine@example.com" },
			{ name: "Bad Email", email: "not an address" },
			{ name: "Bad Phone", phone: "no digits here" },
		]);
		const before = editable(await load(id));
		const [first, second, third] = before.entries;

		const after = editable(
			await patchPendingPlan({
				pendingId: id,
				userId: seed.adminUserId,
				edit: { kind: "dropped", id: first?.id as string, dropped: true },
			}),
		);

		// All three rows are still stored — a drop is reversible.
		expect(after.entries).toHaveLength(3);
		expect(after.entries[0]?.dropped).toBe(true);
		// The dropped row has no outcome; the planner never saw it.
		expect(after.lines[0]).toMatchObject({ entryId: first?.id, outcome: null });

		const emailProblem = after.blocking.find((b) => b.code === "INVALID_EMAIL");
		const phoneProblem = after.blocking.find((b) => b.code === "INVALID_PHONE");
		expect(emailProblem?.entryId).toBe(second?.id);
		expect(phoneProblem?.entryId).toBe(third?.id);

		// Restoring puts it back in the plan.
		const restored = editable(
			await patchPendingPlan({
				pendingId: id,
				userId: seed.adminUserId,
				edit: { kind: "dropped", id: first?.id as string, dropped: false },
			}),
		);
		expect(restored.lines[0]?.outcome).toBe("new");
	});

	it("resolves an ambiguity from the page and applies it", async () => {
		const [existing] = await testDb
			.insert(guests)
			.values(
				await withGuestPerson(
					{
						clubId: seed.clubId,
						name: "Samir Patel",
						phone: "+15551234567",
						stage: "prospect",
					},
					testDb,
				),
			)
			.returning({ id: guests.id });
		// A shared number under a name that does not agree: #488 says these are
		// two prospects, and a transcriber gets asked rather than guessed at.
		const id = await preview([
			{ name: "Priya Raman", phone: "+1 555 123 4567" },
		]);

		const before = editable(await load(id));
		expect(before.blocking).toHaveLength(1);

		const answered = editable(
			await patchPendingPlan({
				pendingId: id,
				userId: seed.adminUserId,
				edit: {
					kind: "resolve",
					id: before.entries[0]?.id as string,
					// biome-ignore lint/style/noNonNullAssertion: insert returns a row
					resolve: { kind: "existing", guestId: existing!.id },
				},
			}),
		);
		expect(answered.blocking).toEqual([]);
		expect(answered.lines[0]?.outcome).toBe("matched");

		const applied = await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: answered.planHash,
		});
		expect(applied.ok).toBe(true);
		// Resolved onto the existing row: no second guest.
		const after = await rows();
		expect(after.guests).toHaveLength(1);
		expect(after.attendance).toHaveLength(1);
	});

	// --- the happy path, and AC13 -----------------------------------------

	it("applies a page: creates new guests, reuses matched ones, records attendance", async () => {
		await testDb.insert(guests).values(
			await withGuestPerson(
				{
					clubId: seed.clubId,
					name: "Rita Vance",
					email: "rita@example.com",
					stage: "prospect",
				},
				testDb,
			),
		);
		const id = await preview([
			{ name: "Rita Vance", email: "rita@example.com" },
			{ name: "Newcomer One", email: "new1@example.com" },
		]);
		const view = editable(await load(id));

		const result = await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: view.planHash,
		});

		expect(result.ok).toBe(true);
		expect(result.applied?.newGuestIds).toHaveLength(1);
		expect(result.applied?.matchedGuestIds).toHaveLength(1);
		expect(result.applied?.attendanceRecorded).toBe(2);
		const after = await rows();
		expect(after.guests).toHaveLength(2);
		expect(after.attendance).toHaveLength(2);

		// AC13: exactly one activity row, crediting the confirming member, ids
		// only — every member of the club can read the feed.
		const log = await testDb
			.select({
				actorMemberId: activityLog.actorMemberId,
				detail: activityLog.detail,
			})
			.from(activityLog)
			.where(
				and(
					eq(activityLog.clubId, seed.clubId),
					eq(activityLog.action, "guest_visits_record"),
				),
			);
		expect(log).toHaveLength(1);
		expect(log[0]?.actorMemberId).toBe(seed.adminMemberId);
		expect(JSON.stringify(log[0]?.detail)).not.toContain("Rita");
		expect(JSON.stringify(log[0]?.detail)).not.toContain("@example.com");
		// `mcp` would name something that is no longer true: the transcription
		// came from a token, the WRITE is this admin's session action.
		expect(log[0]?.detail).toMatchObject({ via: "guest-book-confirm" });
	});

	// --- AC10: the tombstone ----------------------------------------------

	it("sets applied_at, nulls entries, and re-renders as already-applied", async () => {
		const id = await preview([
			{ name: "Wanda Visitor", email: "wanda@example.com" },
		]);
		const view = editable(await load(id));
		await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: view.planHash,
		});

		const stored = await storedRow(id);
		expect(stored.appliedAt).not.toBeNull();
		// No visitor contact details at rest once the write they justified landed.
		expect(stored.entries).toBeNull();
		// The DATE survives the tombstone, and it has to: the applied page still
		// says which meeting the visitors ended up on. That is the one field #812
		// moved out of a column and into the payload, so a tombstone that erased
		// the whole payload would take it with it.
		expect(stored.meetingDate).toBe(pastMeetingDate);

		const reopened = await load(id);
		expect(reopened.status).toBe("applied");
		expect(JSON.stringify(reopened)).not.toContain("wanda@example.com");
		expect(JSON.stringify(reopened)).not.toContain("Wanda");
	});

	// --- AC14: applied once -----------------------------------------------

	it("refuses a second apply and writes nothing the second time", async () => {
		const id = await preview([
			{ name: "Once Only", email: "once@example.com" },
		]);
		const view = editable(await load(id));
		const first = await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: view.planHash,
		});
		expect(first.ok).toBe(true);
		const afterFirst = await rows();

		const second = await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: view.planHash,
		});
		expect(second.ok).toBe(false);
		// The UP-FRONT sentence specifically. The locked guard inside
		// `applyGuestBookPlan` says something different on purpose, so this
		// assertion cannot pass for the wrong reason — the serial path never
		// opens a transaction, and a regex matching both sentences would report
		// the locked guard as covered when nothing had reached it. The race that
		// does reach it lives in
		// `guest-book-confirm-revocation.integration.test.ts`.
		expect(second.message).toBe("That page has already been recorded.");
		expect(second.view.status).toBe("applied");

		const afterSecond = await rows();
		expect(afterSecond.guests).toHaveLength(afterFirst.guests.length);
		expect(afterSecond.attendance).toHaveLength(afterFirst.attendance.length);
	});

	it("cannot write PII back into a tombstone when an apply wins the race", async () => {
		// THE case the `applied_at IS NULL` predicate on the PATCH exists for,
		// and the serial case below cannot reach it: `patchPendingPlan` answers
		// from its own unlocked pre-read and never opens the UPDATE at all.
		//
		// MEASURED: with only the serial case, deleting the predicate left all
		// 23 cases in this file green — the same shape as the locked
		// double-apply guard, which is why both now have a race driving them.
		//
		// The interleaving is made deterministic with a ROW lock rather than
		// sleeps: a held `FOR UPDATE` parks the PATCH's UPDATE after its read
		// has already seen `applied_at` null. Under READ COMMITTED the UPDATE
		// re-evaluates its WHERE against the row version the tombstone left, so
		// the predicate is exactly what decides whether the write lands.
		const id = await preview([{ name: "Raced", email: "raced@example.com" }]);
		const view = editable(await load(id));
		const entryId = view.entries[0]?.id as string;

		let commit!: () => void;
		const held = new Promise<void>((resolve) => {
			commit = resolve;
		});
		const tombstone = testDb.transaction(async (tx) => {
			await tx
				.select({ id: mcpPendingPlans.id })
				.from(mcpPendingPlans)
				.where(eq(mcpPendingPlans.id, id))
				.for("update");
			await tx
				.update(mcpPendingPlans)
				.set({
					appliedAt: new Date(),
					payload: { meetingDate: pastMeetingDate, entries: null },
				})
				.where(eq(mcpPendingPlans.id, id));
			await held;
		});

		const patch = patchPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			edit: { kind: "field", id: entryId, field: "email", value: "new@x.com" },
		});
		// The control: the PATCH is parked on the row lock, so its pre-read is
		// already behind it and a refusal below cannot be that pre-read firing.
		//
		// `finally` because the transaction above holds a row lock the club
		// cascade in `afterEach` would then queue behind — a failed control
		// would otherwise time the whole file's teardown out instead of
		// reporting itself.
		try {
			await awaitRowLockWaiter();
		} finally {
			commit();
			await tombstone;
		}
		const after = await patch;

		// The claim. `entries` stays null: no visitor name, email or phone is at
		// rest on an applied row.
		const stored = await storedRow(id);
		expect(stored.appliedAt).not.toBeNull();
		expect(stored.entries).toBeNull();
		// And the page it hands back is what is actually stored, not the stale
		// row the PATCH had read.
		expect(after.status).toBe("applied");
	});

	it("refuses a PATCH against an applied tombstone, and writes no PII back", async () => {
		// The tombstone is the point: `entries` is nulled when the write lands so
		// no visitor contact detail sits here at rest. An unconditional PATCH
		// would put it all back — the reader has the page open in one tab and
		// clicks Record in another, and the blur fires afterwards.
		const id = await preview([
			{ name: "Done With", email: "done@example.com" },
		]);
		const view = editable(await load(id));
		const entryId = view.entries[0]?.id as string;
		await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: view.planHash,
		});

		const patched = await patchPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			edit: { kind: "field", id: entryId, field: "name", value: "Rewritten" },
		});
		expect(patched.status).toBe("applied");
		const stored = await storedRow(id);
		expect(stored.entries).toBeNull();
		// PAIRED with `appliedAt`, like the other tombstone case. `entries: null`
		// alone is what a swept row and a tombstoned row have in common; only
		// `applied_at` says which one this is.
		expect(stored.appliedAt).not.toBeNull();
	});

	it("refuses a PATCH against an expired plan, and stores nothing", async () => {
		const id = await preview([{ name: "Too Late To Edit" }]);
		const entryId = editable(await load(id)).entries[0]?.id as string;
		await testDb
			.update(mcpPendingPlans)
			.set({ expiresAt: new Date(Date.now() - 60_000) })
			.where(eq(mcpPendingPlans.id, id));

		const patched = await patchPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			edit: { kind: "field", id: entryId, field: "name", value: "Rewritten" },
		});
		expect(patched.status).toBe("expired");
		expect((await storedRow(id)).entries?.[0]?.name).toBe("Too Late To Edit");
	});

	it("refuses a resolve naming a guest of ANOTHER club", async () => {
		// `patchSchema` validates only that `guestId` is a uuid, so the single
		// thing standing between a client-supplied id and this club's attendance
		// is `plan()`'s `byId.get(answer)` miss — built from
		// `loadGuestMatchCandidates(conn, club.clubId)`, this club's guests only.
		const other = await seedClub();
		try {
			const [foreign] = await testDb
				.insert(guests)
				.values(
					await withGuestPerson(
						{ clubId: other.clubId, name: "Outsider", stage: "prospect" },
						testDb,
					),
				)
				.returning({ id: guests.id });
			const id = await preview([{ name: "Who Is This" }]);
			const before = editable(await load(id));

			const answered = editable(
				await patchPendingPlan({
					pendingId: id,
					userId: seed.adminUserId,
					edit: {
						kind: "resolve",
						id: before.entries[0]?.id as string,
						// biome-ignore lint/style/noNonNullAssertion: insert returns a row
						resolve: { kind: "existing", guestId: foreign!.id },
					},
				}),
			);
			expect(answered.lines[0]?.outcome).toBe("ambiguous");
			expect(answered.blocking[0]?.code).toBe("AMBIGUOUS_GUEST");

			const result = await applyPendingPlan({
				pendingId: id,
				userId: seed.adminUserId,
				planHash: answered.planHash,
			});
			expect(result.ok).toBe(false);
			// And nothing attached the other club's guest to this meeting.
			const after = await rows();
			expect(after.attendance).toHaveLength(0);
			expect(after.guests).toHaveLength(0);
		} finally {
			await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
		}
	});

	// --- AC8: a stale plan ------------------------------------------------

	it("refuses a stale plan, renders a fresh one, and writes nothing", async () => {
		const id = await preview([
			{ name: "Rita Vance", email: "rita@example.com" },
		]);
		const view = editable(await load(id));

		// Someone else records that same guest between render and click — the line
		// is now `already_present`, so the plan the human approved is no longer
		// the plan that would run.
		const [g] = await testDb
			.insert(guests)
			.values(
				await withGuestPerson(
					{
						clubId: seed.clubId,
						name: "Rita Vance",
						email: "rita@example.com",
						stage: "prospect",
					},
					testDb,
				),
			)
			.returning({ id: guests.id });
		await testDb.insert(meetingAttendance).values({
			meetingId: pastMeetingId,
			// biome-ignore lint/style/noNonNullAssertion: insert returns a row
			guestId: g!.id,
			status: "present",
		});

		const result = await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: view.planHash,
		});
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/changed since/i);
		// A fresh plan comes back beside the refusal, so the page can show what
		// moved rather than making the reader reload.
		const refreshed = editable(result.view);
		expect(refreshed.planHash).not.toBe(view.planHash);
		expect(refreshed.lines[0]?.outcome).toBe("already_present");

		// Exactly the rows the interloper wrote — the apply added none.
		const after = await rows();
		expect(after.guests).toHaveLength(1);
		expect(after.attendance).toHaveLength(1);
	});

	// --- AC9: blocked ------------------------------------------------------

	it("refuses while a line still blocks, and writes nothing", async () => {
		await testDb.insert(guests).values(
			await withGuestPerson(
				{
					clubId: seed.clubId,
					name: "Samir Patel",
					phone: "+15551234567",
					stage: "prospect",
				},
				testDb,
			),
		);
		const id = await preview([
			{ name: "Priya Raman", phone: "+1 555 123 4567" },
		]);
		const view = editable(await load(id));
		expect(view.blocking).toHaveLength(1);

		const result = await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: view.planHash,
		});
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/need an answer/i);

		const after = await rows();
		expect(after.guests).toHaveLength(1);
		expect(after.attendance).toHaveLength(0);
	});

	it("refuses a page whose every line has been dropped", async () => {
		const id = await preview([{ name: "Only Line" }]);
		const before = editable(await load(id));
		const dropped = editable(
			await patchPendingPlan({
				pendingId: id,
				userId: seed.adminUserId,
				edit: {
					kind: "dropped",
					id: before.entries[0]?.id as string,
					dropped: true,
				},
			}),
		);

		const result = await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: dropped.planHash,
		});
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/nothing to record/i);
		expect((await rows()).guests).toHaveLength(0);
	});

	// --- the same page twice, and one visitor named twice ------------------

	it("is a no-op on a second transcription of the same page", async () => {
		const entries = [
			{ name: "First Timer", email: "first@example.com" },
			{ name: "Second Timer", email: "second@example.com" },
		];
		const first = await preview(entries);
		await applyPendingPlan({
			pendingId: first,
			userId: seed.adminUserId,
			planHash: editable(await load(first)).planHash,
		});
		expect((await rows()).guests).toHaveLength(2);

		const second = await preview(entries);
		const view = editable(await load(second));
		expect(view.lines.every((l) => l.outcome === "already_present")).toBe(true);
		expect(view.summary).toMatchObject({
			already_present: 2,
			minutesRecipients: 0,
			// Worth saying: the apply would otherwise succeed while writing
			// nothing and look like it worked.
			probablyAlreadyTranscribed: true,
		});

		await applyPendingPlan({
			pendingId: second,
			userId: seed.adminUserId,
			planHash: view.planHash,
		});
		const after = await rows();
		expect(after.guests).toHaveLength(2);
		expect(after.attendance).toHaveLength(2);
	});

	it("creates ONE guest when a page names the same visitor twice", async () => {
		const id = await preview([
			{ name: "Dup Visitor", email: "dup@example.com" },
			{ name: "Dup Visitor", email: "dup@example.com" },
		]);
		const view = editable(await load(id));
		expect(view.lines.map((l) => l.outcome)).toEqual([
			"new",
			"already_present",
		]);
		await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: view.planHash,
		});
		const after = await rows();
		expect(after.guests).toHaveLength(1);
		expect(after.attendance).toHaveLength(1);
	});

	it("refuses a row stored in a shape this release cannot read", async () => {
		// The deploy boundary. `entries` is `jsonb` typed by a compile-time cast,
		// migrations apply at container startup with no drain, and a pending row
		// lives for up to 48h — so the first release that changes `PendingEntry`
		// reads the previous one's rows. Without a parse those values go straight
		// into `guests.name/email/phone`.
		//
		// Written directly, because a row this release cannot produce is exactly
		// the point: this is what the PREVIOUS release's shape looks like from
		// here.
		const [row] = await testDb
			.insert(mcpPendingPlans)
			.values({
				clubId: seed.clubId,
				tool: "record_guest_book",
				createdByUserId: seed.adminUserId,
				// The ENVELOPE is fine and the transcription is not, which is the
				// likelier of the two failures and the one that keeps a date: no
				// `id` on the entry — the field every drop, edit and blocking
				// mapping is keyed on.
				payload: {
					meetingDate: pastMeetingDate,
					entries: [{ name: "Shapeless" }],
				},
				expiresAt: new Date(Date.now() + 60 * 60 * 1000),
			})
			.returning({ id: mcpPendingPlans.id });
		// biome-ignore lint/style/noNonNullAssertion: insert returns a row
		const id = row!.id;

		const view = await load(id);
		expect(view).toMatchObject({ status: "unplannable", reason: "UNREADABLE" });
		// It says what to do next rather than failing silently.
		expect(view.status === "unplannable" && view.message).toMatch(
			/older version/i,
		);

		const result = await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: "whatever",
		});
		expect(result.ok).toBe(false);
		expect((await rows()).guests).toHaveLength(0);
	});

	// --- AC16: an McpError becomes a page state ---------------------------

	it("renders a blocked state for a meeting that has not happened yet", async () => {
		// `plan()` THROWS `NOT_RECORDABLE` here, and this page re-plans through
		// the same function — so the error has to become a page state. Letting one
		// escape would surface as a route error boundary on the URL whose whole
		// job is to explain what is wrong.
		//
		// The row is INSERTED rather than previewed, and that is the honest way to
		// reach this: preview throws on a future meeting and stores nothing, so no
		// sequence of tool calls produces a pending row in this state. It is
		// reachable all the same, because the date is re-resolved against live
		// data on every render — a club's timezone edit, or a meeting moved to
		// later on the same club-local day, both land here — and a page state that
		// can be reached by any path at all has to be the state rather than a 500.
		const { utcToZonedWallTime } = await import("#/lib/datetime");
		// +11 days, clear of `seedClub`'s own future meeting — two meetings on
		// one date would make this AMBIGUOUS_DATE instead, which is a different case.
		const soon = new Date(Date.now() + 11 * 24 * 60 * 60 * 1000);
		const futureDate = utcToZonedWallTime(soon, "America/Chicago").slice(0, 10);
		await testDb
			.insert(meetings)
			.values({ clubId: seed.clubId, scheduledAt: soon, status: "scheduled" });
		const [row] = await testDb
			.insert(mcpPendingPlans)
			.values({
				clubId: seed.clubId,
				tool: "record_guest_book",
				createdByUserId: seed.adminUserId,
				payload: {
					meetingDate: futureDate,
					entries: [{ id: "e1", name: "Too Early" }],
				},
				expiresAt: new Date(Date.now() + 60 * 60 * 1000),
			})
			.returning({ id: mcpPendingPlans.id });
		// biome-ignore lint/style/noNonNullAssertion: insert returns a row
		const id = row!.id;

		const view = await load(id);
		expect(view).toMatchObject({
			status: "unplannable",
			reason: "NOT_RECORDABLE",
		});

		// And it cannot apply either.
		const result = await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: "whatever",
		});
		expect(result.ok).toBe(false);
		expect((await rows()).guests).toHaveLength(0);
	});

	it("renders a blocked state when the meeting is moved off the date entirely", async () => {
		// The reachable sibling of the case above: a meeting rescheduled to
		// another day leaves the stored date naming nothing.
		const id = await preview([{ name: "Rescheduled" }]);
		await testDb
			.update(meetings)
			.set({ scheduledAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) })
			.where(eq(meetings.id, pastMeetingId));

		expect(await load(id)).toMatchObject({
			status: "unplannable",
			reason: "NO_MEETING_ON_DATE",
		});
	});

	it("renders a blocked state when the date names no meeting", async () => {
		const id = await preview([{ name: "Nowhere" }], "2001-01-01");
		expect(await load(id)).toMatchObject({
			status: "unplannable",
			reason: "NO_MEETING_ON_DATE",
		});
	});

	// --- AC11 / AC12: expiry and the sweep --------------------------------

	it("renders an expired state inside the grace window, and will not apply", async () => {
		const id = await preview([{ name: "Too Late", email: "late@example.com" }]);
		const view = editable(await load(id));

		// One minute past the deadline: expired, but well inside the grace window
		// the sweep respects.
		await testDb
			.update(mcpPendingPlans)
			.set({ expiresAt: new Date(Date.now() - 60_000) })
			.where(eq(mcpPendingPlans.id, id));

		expect((await load(id)).status).toBe("expired");
		const result = await applyPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			planHash: view.planHash,
		});
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/expired/i);
		expect((await rows()).guests).toHaveLength(0);
	});

	it("sweeps rows past the grace window and leaves rows inside it", async () => {
		const inside = await preview([{ name: "Recently Expired" }]);
		const outside = await preview([{ name: "Long Gone" }]);
		const applied = await preview([{ name: "Done With" }]);

		const now = Date.now();
		// Expired, inside the grace window: still renders an explanation.
		await testDb
			.update(mcpPendingPlans)
			.set({ expiresAt: new Date(now - 60_000) })
			.where(eq(mcpPendingPlans.id, inside));
		// Past it, unapplied.
		await testDb
			.update(mcpPendingPlans)
			.set({ expiresAt: new Date(now - PENDING_PLAN_GRACE_MS - 60_000) })
			.where(eq(mcpPendingPlans.id, outside));
		// Past it, applied — a tombstone is swept on the same rule.
		await testDb
			.update(mcpPendingPlans)
			.set({
				expiresAt: new Date(now - PENDING_PLAN_GRACE_MS - 60_000),
				appliedAt: new Date(now),
				payload: { meetingDate: pastMeetingDate, entries: null },
			})
			.where(eq(mcpPendingPlans.id, applied));

		const swept = await sweepExpiredPendingPlans();
		// Exactly the two this test aged past the window, counted for THIS TOOL.
		//
		// The DELETE is unscoped by construction — the poller sweeps the whole
		// table, and since #812 that table serves every MCP write tool — and
		// vitest runs test FILES in parallel against one `tm_test`. Asserting
		// `deleted` would therefore be reddened by an agenda suite's in-flight
		// rows for a reason that has nothing to do with the guest book. The
		// per-tool count keeps the assertion EXACT rather than fuzzy: a larger
		// number here still means the sweep took another guest-book file's rows,
		// which is what this case was written to make visible.
		expect(swept.byTool.record_guest_book).toBe(2);
		// The total is at least those two. Deliberately NOT
		// `sum(byTool) === deleted`: both are built from the same returned rows,
		// so that comparison is tautological over the implementation and cannot
		// fail for any input.
		expect(swept.deleted).toBeGreaterThanOrEqual(2);
		// What CAN fail: this tool is named in the breakdown at all. A sweep that
		// reported a total and an empty map would satisfy every other line here.
		expect(Object.keys(swept.byTool)).toContain("record_guest_book");

		const left = await testDb
			.select({ id: mcpPendingPlans.id })
			.from(mcpPendingPlans)
			.where(eq(mcpPendingPlans.clubId, seed.clubId));
		expect(left.map((r) => r.id)).toEqual([inside]);
		// The row inside the window still explains itself, which is what stops
		// AC11 and AC12 racing.
		expect((await load(inside)).status).toBe("expired");
	});

	// --- #1895: a line for a guest already on file -------------------------

	/** A guest on file, with its Person. */
	async function addGuest(g: {
		name: string;
		preferredName?: string;
		email?: string;
		phone?: string;
		bookEmail?: string;
		personId?: string;
		attended?: boolean;
	}) {
		const { attended, ...row } = g;
		const [out] = await testDb
			.insert(guests)
			.values(
				await withGuestPerson(
					{ clubId: seed.clubId, stage: "prospect", ...row },
					testDb,
				),
			)
			.returning({ id: guests.id, personId: guests.personId });
		if (!out) throw new Error("insert returned nothing");
		if (attended) {
			await testDb.insert(meetingAttendance).values({
				meetingId: pastMeetingId,
				guestId: out.id,
				status: "present",
			});
		}
		return out;
	}

	async function stored(guestId: string) {
		const [row] = await testDb
			.select({
				name: guests.name,
				preferredName: guests.preferredName,
				bookEmail: guests.bookEmail,
				email: people.email,
				phone: people.phone,
			})
			.from(guests)
			.innerJoin(people, eq(people.id, guests.personId))
			.where(eq(guests.id, guestId));
		if (!row) throw new Error("guest is gone");
		return row;
	}

	async function edit(
		pendingId: string,
		change: Parameters<typeof patchPendingPlan>[0]["edit"],
	) {
		return editable(
			await patchPendingPlan({
				pendingId,
				userId: seed.adminUserId,
				edit: change,
			}),
		);
	}

	/** Point line `index` at a guest, the way the page's picker does. */
	async function pointAt(pendingId: string, guestId: string, index = 0) {
		const view = editable(await load(pendingId));
		return edit(pendingId, {
			kind: "resolve",
			id: view.entries[index]?.id as string,
			resolve: { kind: "existing", guestId },
		});
	}

	function apply(pendingId: string, planHash: string) {
		return applyPendingPlan({
			pendingId,
			userId: seed.adminUserId,
			planHash,
		});
	}

	const ALEX = {
		name: "Alexander Smith",
		email: "alex@example.com",
		phone: "+15552223333",
	};

	it.each([
		["not yet recorded", false],
		["already recorded", true],
	])("saves the missing details of a guest %s, keeping the name", async (_, attended) => {
		const sasha = await addGuest({ name: "Sasha", attended });
		const id = await preview([ALEX]);
		const view = await pointAt(id, sasha.id);
		expect(view.lines[0]).toMatchObject({
			outcome: attended ? "already_present" : "matched",
			changes: { email: ALEX.email, phone: ALEX.phone, rename: null },
			notSaved: [],
		});
		// The delta: saving an address is what puts them on the minutes email.
		expect(view.lines[0]?.minutesRecipient).toBe(true);
		// This page writes something, so it is not "transcribed before".
		expect(view.summary.probablyAlreadyTranscribed).toBe(false);

		const result = await apply(id, view.planHash);
		expect(result.ok).toBe(true);
		expect(result.applied?.updatedGuestIds).toEqual([sasha.id]);
		expect(await stored(sasha.id)).toMatchObject({
			name: "Sasha",
			preferredName: null,
			email: ALEX.email,
			phone: ALEX.phone,
		});
		const after = await rows();
		expect(after.guests).toHaveLength(1);
		expect(after.attendance).toHaveLength(1);
	});

	it("renames only when the officer chooses it, survives a reload, and can be undone", async () => {
		const sasha = await addGuest({ name: "Sasha" });
		const id = await preview([ALEX]);
		const pointed = await pointAt(id, sasha.id);
		expect(pointed.lines[0]?.renameOffer).toEqual({
			name: "Alexander Smith",
			preferredName: "Sasha",
		});
		expect(pointed.lines[0]?.changes?.rename).toBeNull();
		const entryId = pointed.entries[0]?.id as string;

		await edit(id, { kind: "rename", id: entryId, guestId: sasha.id });
		const reloaded = editable(await load(id));
		expect(reloaded.entries[0]?.renameGuestId).toBe(sasha.id);
		expect(reloaded.lines[0]?.changes?.rename).not.toBeNull();

		const undone = await edit(id, {
			kind: "rename",
			id: entryId,
			guestId: null,
		});
		expect(undone.entries[0]).not.toHaveProperty("renameGuestId");
		expect(undone.lines[0]?.changes?.rename).toBeNull();

		const chosen = await edit(id, {
			kind: "rename",
			id: entryId,
			guestId: sasha.id,
		});
		expect((await apply(id, chosen.planHash)).ok).toBe(true);
		expect(await stored(sasha.id)).toMatchObject({
			name: "Alexander Smith",
			preferredName: "Sasha",
		});
	});

	it("takes the line's goes-by name, else keeps the guest's", async () => {
		const own = await addGuest({ name: "Sasha", preferredName: "Sash" });
		const id = await preview([
			{ name: "Alexander Smith", preferredName: "Alex" },
			{ name: "Alexander Jones" },
		]);
		const other = await addGuest({ name: "Zed", preferredName: "Zee" });
		await pointAt(id, own.id, 0);
		const view = await pointAt(id, other.id, 1);
		expect(view.lines[0]?.renameOffer).toEqual({
			name: "Alexander Smith",
			preferredName: "Alex",
		});
		expect(view.lines[1]?.renameOffer).toEqual({
			name: "Alexander Jones",
			preferredName: "Zee",
		});
	});

	it("does not apply a name choice made for a different guest", async () => {
		const first = await addGuest({ name: "Sasha" });
		const second = await addGuest({ name: "Misha" });
		const id = await preview([{ name: "Alexander Smith" }]);
		const view = await pointAt(id, first.id);
		await edit(id, {
			kind: "rename",
			id: view.entries[0]?.id as string,
			guestId: first.id,
		});
		const moved = await pointAt(id, second.id);
		expect(moved.lines[0]?.changes).toBeNull();
		expect((await apply(id, moved.planHash)).ok).toBe(true);
		expect((await stored(second.id)).name).toBe("Misha");
		expect((await stored(first.id)).name).toBe("Sasha");
	});

	it("keeps a different value on file, and shows both", async () => {
		const g = await addGuest({
			name: "Alexander Smith",
			email: "old@example.com",
			phone: "+15550000000",
		});
		const id = await preview([ALEX]);
		const view = await pointAt(id, g.id);
		expect(view.lines[0]?.changes).toBeNull();
		expect(view.lines[0]?.notSaved).toEqual([
			{
				field: "email",
				value: ALEX.email,
				reason: "different",
				onFile: "old@example.com",
			},
			{
				field: "phone",
				value: ALEX.phone,
				reason: "different",
				onFile: "+15550000000",
			},
		]);
		expect((await apply(id, view.planHash)).ok).toBe(true);
		expect(await stored(g.id)).toMatchObject({
			email: "old@example.com",
			phone: "+15550000000",
		});
	});

	it("treats the same value, however written, as no change", async () => {
		await addGuest({
			name: "Alexander Smith",
			email: "Alex@Example.com",
			phone: "+15552223333",
			attended: true,
		});
		const id = await preview([{ ...ALEX, phone: "(555) 222-3333" }]);
		const view = editable(await load(id));
		expect(view.lines[0]).toMatchObject({ changes: null, notSaved: [] });
		expect(view.summary.probablyAlreadyTranscribed).toBe(true);
	});

	it.each([
		["a different address", "typed@example.com", 1],
		["the same address", "note@example.com", 0],
	])("leaves an unconfirmed guest-book address alone, given %s", async (_, lineEmail, reported) => {
		const g = await addGuest({
			name: "Alexander Smith",
			bookEmail: "note@example.com",
		});
		const id = await preview([{ name: "Alexander Smith", email: lineEmail }]);
		const view = await pointAt(id, g.id);
		expect(view.lines[0]?.changes).toBeNull();
		expect(view.lines[0]?.notSaved).toHaveLength(reported);
		expect((await apply(id, view.planHash)).ok).toBe(true);
		expect(await stored(g.id)).toMatchObject({
			bookEmail: "note@example.com",
			email: null,
		});
	});

	it("reports a locked contact as not saved, and records attendance", async () => {
		// A guest card on a member's Person: the roster's contact, not the card's.
		const [member] = await testDb
			.select({ personId: members.personId })
			.from(members)
			.where(eq(members.id, seed.memberId));
		const g = await addGuest({
			name: "Alexander Smith",
			personId: member?.personId,
		});
		const id = await preview([{ name: ALEX.name, phone: ALEX.phone }]);
		const view = await pointAt(id, g.id);
		expect(view.lines[0]?.changes).toBeNull();
		expect(view.lines[0]?.notSaved).toEqual([
			{
				field: "phone",
				value: ALEX.phone,
				reason: "locked",
				refusal: "signed_in",
			},
		]);
		expect(view.blocking).toEqual([]);
		expect((await apply(id, view.planHash)).ok).toBe(true);
		expect((await stored(g.id)).phone).toBeNull();
		expect((await rows()).attendance).toHaveLength(1);
	});

	it("reports a detail another guest holds as not saved, and records attendance", async () => {
		await addGuest({
			name: "Holder One",
			email: ALEX.email.toUpperCase(),
		});
		await addGuest({ name: "Holder Two", phone: ALEX.phone });
		const g = await addGuest({ name: "Sasha" });
		const id = await preview([ALEX]);
		// The line matches the holder by email, so the officer points it.
		const view = await pointAt(id, g.id);
		expect(view.lines[0]?.notSaved).toEqual([
			{ field: "email", value: ALEX.email, reason: "held_by_other" },
			{ field: "phone", value: ALEX.phone, reason: "held_by_other" },
		]);
		expect(view.lines[0]?.minutesRecipient).toBe(false);
		expect((await apply(id, view.planHash)).ok).toBe(true);
		expect(await stored(g.id)).toMatchObject({ email: null, phone: null });
		expect((await rows()).attendance).toHaveLength(1);
	});

	it("does not give two guests on one page the same detail", async () => {
		const a = await addGuest({ name: "Sasha" });
		const b = await addGuest({ name: "Misha" });
		const id = await preview([
			{ name: "Line One", email: "shared@example.com" },
			{ name: "Line Two", email: "shared@example.com" },
		]);
		// Line two is a duplicate of line one until both are pointed.
		await pointAt(id, a.id, 0);
		const view = await pointAt(id, b.id, 1);
		expect(view.lines[1]?.notSaved[0]?.reason).toBe("held_by_other");
		expect((await apply(id, view.planHash)).ok).toBe(true);
		expect((await stored(b.id)).email).toBeNull();
	});

	it("fills a blank once, from the first line for a guest that has a value", async () => {
		const g = await addGuest({ name: "Sasha" });
		const id = await preview([
			{ name: "Sasha" },
			{ name: "Alexander Smith", email: "first@example.com" },
			{ name: "Alex Smith", email: "second@example.com", phone: ALEX.phone },
		]);
		await pointAt(id, g.id, 0);
		await pointAt(id, g.id, 1);
		const view = await pointAt(id, g.id, 2);
		expect(view.lines.map((l) => l.changes?.email ?? null)).toEqual([
			null,
			"first@example.com",
			null,
		]);
		expect(view.lines[2]?.changes?.phone).toBe(ALEX.phone);
		expect(view.lines[2]?.notSaved).toEqual([
			{
				field: "email",
				value: "second@example.com",
				reason: "different",
				onFile: "first@example.com",
				fromEarlierLine: true,
			},
		]);
		const result = await apply(id, view.planHash);
		expect(result.ok).toBe(true);
		expect(result.applied?.attendanceRecorded).toBe(1);
		expect(await stored(g.id)).toMatchObject({
			email: "first@example.com",
			phone: ALEX.phone,
		});
	});

	it.each([
		[
			"the line's goes-by name",
			{ name: "Sasha" },
			{ name: "Alexander Smith", preferredName: "Sasha" },
		],
		[
			"the guest's goes-by name",
			{ name: "Alexander Smith", preferredName: "Sasha" },
			{ name: "Sasha" },
		],
	])("suggests a guest matched on %s, never automatically", async (_, onFile, line) => {
		const g = await addGuest(onFile);
		for (const extra of [{}, { email: "new@example.com" }]) {
			const view = editable(await load(await preview([{ ...line, ...extra }])));
			expect(view.lines[0]?.outcome).toBe("ambiguous");
			expect(view.blocking[0]?.candidates).toEqual([
				expect.objectContaining({ kind: "guest", guestId: g.id }),
			]);
		}
	});

	it("hints at a member matched on the line's goes-by name", async () => {
		await testDb
			.update(members)
			.set({ preferredName: "Sasha" })
			.where(eq(members.id, seed.memberId));
		const view = editable(
			await load(await preview([{ name: "Zed Q", preferredName: "Sasha" }])),
		);
		expect(view.blocking[0]?.candidates).toEqual([
			expect.objectContaining({ kind: "member", memberId: seed.memberId }),
		]);
	});

	it("points a new line at any guest of the club, and undoes it", async () => {
		const g = await addGuest({ name: "Bo" });
		const id = await preview([ALEX]);
		const before = editable(await load(id));
		expect(before.lines[0]?.outcome).toBe("new");
		expect(before.guests.map((x) => x.guestId)).toContain(g.id);

		const pointed = await pointAt(id, g.id);
		expect(pointed.lines[0]?.outcome).toBe("matched");

		const undone = await edit(id, {
			kind: "resolve",
			id: before.entries[0]?.id as string,
			resolve: null,
		});
		expect(undone.lines[0]?.outcome).toBe("new");
		expect(undone.planHash).toBe(before.planHash);
	});

	it.each([
		["an address", { email: "elsewhere@example.com" }],
		["a number", { phone: "+15557778888" }],
		["the goes-by name", { preferredName: "Changed" }],
		// Only `changes` differs here: nothing is left to save, and the same value
		// is neither a "not saved" line nor a different rename offer.
		["the address, filled with the line's own", { email: "alex@example.com" }],
	])("is stale when %s of the guest changes between render and click", async (_, change) => {
		const g = await addGuest({ name: "Sasha" });
		const id = await preview([ALEX]);
		const view = await pointAt(id, g.id);
		if ("preferredName" in change) {
			await testDb.update(guests).set(change).where(eq(guests.id, g.id));
		} else {
			await setGuestContact(g.id, change);
		}
		const before = await stored(g.id);

		const result = await apply(id, view.planHash);
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/changed since/i);
		expect(await stored(g.id)).toEqual(before);
		expect((await rows()).attendance).toHaveLength(0);
	});

	it("opens and applies a page stored before the name choice existed", async () => {
		const g = await addGuest({
			name: "Alexander Smith",
			email: ALEX.email,
		});
		const id = await preview([{ name: "Placeholder" }]);
		await testDb
			.update(mcpPendingPlans)
			.set({
				payload: {
					meetingDate: pastMeetingDate,
					entries: [{ id: "old-1", ...ALEX }],
				},
			})
			.where(eq(mcpPendingPlans.id, id));
		const view = editable(await load(id));
		expect((await apply(id, view.planHash)).ok).toBe(true);
		expect((await stored(g.id)).phone).toBe(ALEX.phone);
	});

	it("will not write a guest contact past the ownership and blank rules", async () => {
		const [member] = await testDb
			.select({ personId: members.personId })
			.from(members)
			.where(eq(members.id, seed.memberId));
		const locked = await addGuest({
			name: "Card",
			personId: member?.personId,
		});
		const filled = await addGuest({
			name: "Filled",
			email: "kept@example.com",
			phone: "+15551110000",
		});
		const blank = await addGuest({ name: "Blank" });
		const other = await seedClub();
		try {
			const attempt = (
				clubId: string,
				personId: string,
				field: "email" | "phone",
			) =>
				testDb.transaction((tx) =>
					fillBlankGuestBookContact(
						tx,
						clubId,
						personId,
						field,
						field === "email" ? "w@example.com" : "+15554443333",
					),
				);
			for (const field of ["email", "phone"] as const) {
				expect(await attempt(seed.clubId, locked.personId, field)).toBe(false);
				expect(await attempt(seed.clubId, filled.personId, field)).toBe(false);
				// No guest row of THAT club on this Person.
				expect(await attempt(other.clubId, blank.personId, field)).toBe(false);
				expect(await attempt(seed.clubId, blank.personId, field)).toBe(true);
			}
			expect((await stored(filled.id)).email).toBe("kept@example.com");
			expect((await stored(filled.id)).phone).toBe("+15551110000");
		} finally {
			await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
		}
	});

	it.each([
		["email", "alex@example.com"],
		["phone", "+15552223333"],
	] as const)("does not put one %s on two guests when the earlier line is pointed at a guest", async (field, value) => {
		const sasha = await addGuest({ name: "Sasha" });
		const line = { name: "Alexander Smith", [field]: value };
		const id = await preview([line, line]);
		const view = await pointAt(id, sasha.id, 0);
		expect(view.lines[0]?.changes?.[field]).toBe(value);
		// The second line matches the value the first one is saving: asked, never
		// merged by itself.
		expect(view.lines[1]?.outcome).toBe("ambiguous");

		// "Someone new" stays an explicit answer: a new guest holding the value,
		// with no warning, as for a value another guest already has on file.
		const asNew = await edit(id, {
			kind: "resolve",
			id: view.entries[1]?.id as string,
			resolve: { kind: "new" },
		});
		expect(asNew.lines[1]?.outcome).toBe("new");
		expect(asNew.blocking).toEqual([]);

		let last = await edit(id, {
			kind: "resolve",
			id: view.entries[1]?.id as string,
			resolve: null,
		});
		expect(last.blocking[0]?.message).toMatch(
			/an earlier line on this page saves/,
		);
		expect(last.blocking[0]?.message).not.toMatch(/on file/);
		// The candidate shows what is on file, not the value still pending.
		expect(last.blocking[0]?.candidates).toEqual([
			expect.objectContaining({ guestId: sasha.id, [field]: null }),
		]);
		last = await pointAt(id, sasha.id, 1);
		expect(last.lines[1]).toMatchObject({ changes: null, notSaved: [] });
		expect((await apply(id, last.planHash)).ok).toBe(true);
		expect((await stored(sasha.id))[field]).toBe(value);
		const after = await rows();
		expect(after.guests).toHaveLength(1);
		expect(after.attendance).toHaveLength(1);
	});

	it.each([
		["email", "alex@example.com"],
		["phone", "+15552223333"],
	] as const)("does not put one %s on two guests when the later line is pointed at a guest", async (field, value) => {
		const sasha = await addGuest({ name: "Sasha" });
		const line = { name: "Alexander Smith", [field]: value };
		const id = await preview([line, line]);
		const view = await pointAt(id, sasha.id, 1);
		expect(view.lines[0]?.outcome).toBe("new");
		expect(view.lines[1]?.notSaved).toEqual([
			{ field, value, reason: "held_by_other" },
		]);
		expect((await apply(id, view.planHash)).ok).toBe(true);
		expect((await stored(sasha.id))[field]).toBeNull();
	});

	it("is stale when the goes-by name a rename would replace changes before the click", async () => {
		const g = await addGuest({ name: "Sasha", preferredName: "Sash" });
		const id = await preview([
			{ name: "Alexander Smith", preferredName: "Alex" },
		]);
		const pointed = await pointAt(id, g.id);
		expect(pointed.lines[0]?.renameFrom).toEqual({
			name: "Sasha",
			preferredName: "Sash",
		});
		const chosen = await edit(id, {
			kind: "rename",
			id: pointed.entries[0]?.id as string,
			guestId: g.id,
		});
		await testDb
			.update(guests)
			.set({ preferredName: "Corrected" })
			.where(eq(guests.id, g.id));

		const result = await apply(id, chosen.planHash);
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/changed since/i);
		expect(await stored(g.id)).toMatchObject({
			name: "Sasha",
			preferredName: "Corrected",
		});
		expect((await rows()).attendance).toHaveLength(0);
	});

	it("lets only the first of two lines rename a guest", async () => {
		const g = await addGuest({ name: "Sasha" });
		const id = await preview([
			{ name: "Alexander Smith" },
			{ name: "Alexandra Smythe" },
		]);
		await pointAt(id, g.id, 0);
		let view = await pointAt(id, g.id, 1);
		for (const entry of view.entries) {
			view = await edit(id, { kind: "rename", id: entry.id, guestId: g.id });
		}
		expect(view.lines.map((l) => l.changes?.rename?.name ?? null)).toEqual([
			"Alexander Smith",
			null,
		]);
		expect(view.lines[1]?.renameOffer).toBeNull();
		expect((await apply(id, view.planHash)).ok).toBe(true);
		expect((await stored(g.id)).name).toBe("Alexander Smith");
	});

	it.each([
		["a guest with a goes-by name", "Sasha", "Sasha"],
		["a guest with none", undefined, "Alexander"],
	])("offers no rename that drops the full name of %s", async (_, goesBy, lineName) => {
		const g = await addGuest({
			name: "Alexander Smith",
			preferredName: goesBy,
		});
		const id = await preview([{ name: lineName }]);
		const view = await pointAt(id, g.id);
		expect(view.lines[0]?.renameOffer).toBeNull();
		expect(view.lines[0]?.renameFrom).toBeNull();
	});

	it("renames nobody from a stored choice that would drop the full name", async () => {
		const g = await addGuest({
			name: "Alexander Smith",
			preferredName: "Sasha",
		});
		const id = await preview([{ name: "Sasha", email: ALEX.email }]);
		const pointed = await pointAt(id, g.id);
		const chosen = await edit(id, {
			kind: "rename",
			id: pointed.entries[0]?.id as string,
			guestId: g.id,
		});
		expect(chosen.entries[0]?.renameGuestId).toBe(g.id);
		expect(chosen.lines[0]?.changes?.rename).toBeNull();

		expect((await apply(id, chosen.planHash)).ok).toBe(true);
		expect(await stored(g.id)).toMatchObject({
			name: "Alexander Smith",
			preferredName: "Sasha",
			email: ALEX.email,
		});
		expect((await rows()).attendance).toHaveLength(1);
	});

	it.each([
		["a full name on a one-word guest", "Sasha", "Alexander Quill"],
		["one word on a one-word guest", "Sasha", "Sash"],
		["a full name on a full-name guest", "Alexander Smith", "Alexander Quill"],
	])("still offers a rename for %s", async (_, guestName, lineName) => {
		const g = await addGuest({ name: guestName });
		const id = await preview([{ name: lineName }]);
		const view = await pointAt(id, g.id);
		expect(view.lines[0]?.renameOffer?.name).toBe(lineName);
	});

	it.each([
		["a different address", "typed@example.com", 1],
		["the same address", "note@example.com", 0],
	])("counts a guest-book address on a sibling row of the same Person, given %s", async (_, lineEmail, reported) => {
		const noted = await addGuest({
			name: "Older Card",
			bookEmail: "note@example.com",
		});
		const g = await addGuest({ name: "Sasha", personId: noted.personId });
		const id = await preview([{ name: "Alexander Smith", email: lineEmail }]);
		const view = await pointAt(id, g.id);
		expect(view.lines[0]?.changes).toBeNull();
		expect(view.lines[0]?.notSaved).toHaveLength(reported);
		expect((await apply(id, view.planHash)).ok).toBe(true);
		expect((await stored(g.id)).email).toBeNull();
		expect((await stored(noted.id)).bookEmail).toBe("note@example.com");
	});

	it("lists a goes-by hit ahead of looser ones, so the cap cannot hide it", async () => {
		for (const name of ["Alexander Ames", "Alexander Boyd", "Alexander Cole"]) {
			await addGuest({ name });
		}
		const sasha = await addGuest({ name: "Sasha" });
		const view = editable(
			await load(
				await preview([{ name: "Alexander Smith", preferredName: "Sasha" }]),
			),
		);
		const candidates = view.blocking[0]?.candidates ?? [];
		expect(candidates).toHaveLength(3);
		expect(candidates[0]).toMatchObject({ guestId: sasha.id });
		// The looser hits keep their order, oldest first.
		expect(candidates.slice(1).map((c) => c.name)).toEqual([
			"Alexander Ames",
			"Alexander Boyd",
		]);
	});

	it("offers a goes-by hit beside a phone on file under another name", async () => {
		const holder = await addGuest({ name: "Bo Vance", phone: ALEX.phone });
		const sasha = await addGuest({ name: "Sasha" });
		const view = editable(
			await load(
				await preview([
					{ name: ALEX.name, preferredName: "Sasha", phone: ALEX.phone },
				]),
			),
		);
		expect(view.blocking[0]?.message).toMatch(/different name/);
		expect(
			view.blocking[0]?.candidates.map((c) => c.kind === "guest" && c.guestId),
		).toEqual([holder.id, sasha.id]);
	});

	it("blocks a malformed address or number on a line for a guest on file", async () => {
		const g = await addGuest({ name: "Sasha" });
		const id = await preview([
			{ name: "Sasha", email: "not-an-address", phone: "call me" },
		]);
		const view = await pointAt(id, g.id);
		expect(view.blocking.map((b) => b.code).sort()).toEqual([
			"INVALID_EMAIL",
			"INVALID_PHONE",
		]);
		expect(view.lines[0]?.changes).toBeNull();
		expect((await apply(id, view.planHash)).ok).toBe(false);
		expect(await stored(g.id)).toMatchObject({ email: null, phone: null });
	});

	it("reports a locked EMAIL as not saved", async () => {
		const [member] = await testDb
			.select({ personId: members.personId })
			.from(members)
			.where(eq(members.id, seed.memberId));
		await testDb
			.update(people)
			.set({ email: null })
			.where(eq(people.id, member?.personId as string));
		const g = await addGuest({
			name: "Alexander Smith",
			personId: member?.personId,
		});
		const id = await preview([{ name: ALEX.name, email: ALEX.email }]);
		const view = await pointAt(id, g.id);
		expect(view.lines[0]?.changes).toBeNull();
		expect(view.lines[0]?.notSaved).toEqual([
			{
				field: "email",
				value: ALEX.email,
				reason: "locked",
				refusal: "signed_in",
			},
		]);
	});

	it.each([
		["a deadlock", "40P01"],
		["a lock timeout", "55P03"],
	])("answers %s with the busy sentence, not the failed query", async (_, code) => {
		const id = await preview([ALEX]);
		const view = editable(await load(id));
		applyFailure.error = new Error(
			`Failed query: update "people" params: ${ALEX.email}`,
			{ cause: Object.assign(new Error("driver"), { code }) },
		);
		try {
			await expect(apply(id, view.planHash)).rejects.toThrow(
				new Error(CLUB_BUSY_MESSAGE),
			);
		} finally {
			applyFailure.error = null;
		}
	});

	const ALICE = { name: "Alice Marsh", phone: "+15551110001" };
	const BOB = { name: "Bob Tanner", phone: "+15551110002" };
	const HOUSEHOLD = "household@example.com";

	it.each([
		["own phones, Alice first", [ALICE, BOB], false],
		["own phones, Bob first", [BOB, ALICE], false],
		[
			"one shared phone, Alice first",
			[ALICE, { ...BOB, phone: ALICE.phone }],
			false,
		],
		[
			"one shared phone, Bob first",
			[{ ...BOB, phone: ALICE.phone }, ALICE],
			false,
		],
		["the first already present", [ALICE, BOB], true],
	])("keeps each line with its own guest under one household email: %s", async (_, order, attended) => {
		const ids: string[] = [];
		for (const [i, g] of order.entries()) {
			ids.push((await addGuest({ ...g, attended: attended && i === 0 })).id);
		}
		const id = await preview(order.map((g) => ({ ...g, email: HOUSEHOLD })));
		const view = editable(await load(id));
		expect(view.blocking).toEqual([]);
		expect(view.lines.map((l) => l.guestId)).toEqual(ids);
		expect(view.lines[1]?.notSaved).toEqual([
			{ field: "email", value: HOUSEHOLD, reason: "held_by_other" },
		]);
		expect((await apply(id, view.planHash)).ok).toBe(true);
		expect((await rows()).attendance.map((a) => a.guestId).sort()).toEqual(
			[...ids].sort(),
		);
	});

	it.each([
		["email", "alex@example.com"],
		["phone", "+15552223333"],
	] as const)("asks about a different visitor sharing a pending %s", async (field, value) => {
		const sasha = await addGuest({ name: "Sasha" });
		const id = await preview([
			{ name: "Alexander Smith", [field]: value },
			{ name: "Jordan Vale", [field]: value },
		]);
		const view = await pointAt(id, sasha.id);
		expect(view.lines[1]?.outcome).toBe("ambiguous");
		expect(view.blocking[0]?.candidates).toEqual([
			expect.objectContaining({ guestId: sasha.id }),
		]);
		expect((await apply(id, view.planHash)).ok).toBe(false);
	});

	it.each([
		["email", "alex@example.com"],
		["phone", "+15552223333"],
	] as const)("offers both the pending holder of a %s and the visitor's own card, the cap notwithstanding", async (field, value) => {
		const own: string[] = [];
		for (const name of ["Jordan Vale", "Jordan Ames", "Jordan Boyd"]) {
			own.push((await addGuest({ name })).id);
		}
		// Added last, so oldest-first ordering alone would cut them.
		const sasha = await addGuest({ name: "Sasha" });
		const id = await preview([
			{ name: "Alexander Smith", [field]: value },
			{ name: "Jordan Vale", [field]: value },
		]);
		const view = await pointAt(id, sasha.id);
		const ids = view.blocking[0]?.candidates.map(
			(c) => c.kind === "guest" && c.guestId,
		);
		expect(ids).toEqual([sasha.id, own[0], own[1]]);
	});

	it("says an earlier line saves a number only this page holds", async () => {
		const view = editable(
			await load(
				await preview([
					{ name: "Alexander Smith", phone: ALEX.phone },
					{ name: "Jordan Vale", phone: ALEX.phone },
				]),
			),
		);
		expect(view.blocking[0]?.message).toMatch(
			/an earlier line on this page saves/,
		);
		expect(view.blocking[0]?.message).not.toMatch(/on file/);
	});

	it("tells an MCP caller of a pending contact without a stored name or contact", async () => {
		const sasha = await addGuest({ name: "Sasha Quimby" });
		const result = (await recordGuestBookTool.handler(
			{
				clubId: seed.clubId,
				meetingDate: pastMeetingDate,
				entries: [
					{ name: "Alexander Smith", email: ALEX.email },
					{ name: "Jordan Vale", email: ALEX.email },
				],
				resolve: { "0": sasha.id },
			},
			{ rawToken: token },
		)) as { blocking: unknown[] };
		const blocking = JSON.stringify(result.blocking);
		expect(blocking).toContain("an earlier line on this page saves");
		expect(blocking).not.toContain("Quimby");
		expect(blocking).not.toContain(ALEX.email);
	});

	it("lists the member who owns the line's number ahead of name hits", async () => {
		for (const [name, phone] of [
			["Quillon", null],
			["Quillon Reyes", null],
			["Reyes", null],
			["Aaron Boyd", ALEX.phone],
		] as const) {
			const [person] = await testDb
				.insert(people)
				.values({ name, phone })
				.returning({ id: people.id });
			await testDb.insert(members).values({
				clubId: seed.clubId,
				personId: person?.id as string,
				name,
			});
		}
		const view = editable(
			await load(await preview([{ name: "Quillon Reyes", phone: ALEX.phone }])),
		);
		expect(view.blocking[0]?.candidates.map((c) => c.name)).toContain(
			"Aaron Boyd",
		);
		expect(view.blocking[0]?.candidates[0]?.name).toBe("Aaron Boyd");
	});

	// --- #1911: a line that matches an earlier NEW visitor on the page --------

	const QUINN = { name: "Quinn Zed", email: HOUSEHOLD };

	/** Every guest a line's question offers must be an answer the edit takes. */
	function offeredIds(view: ReturnType<typeof editable>, line: number) {
		const item = view.blocking.find(
			(b) => b.entryId === view.entries[line]?.id,
		);
		if (!item) throw new Error(`line ${line} has no question`);
		const ids = item.candidates.flatMap((c) =>
			c.kind === "guest" ? [c.guestId] : [],
		);
		for (const id of ids) {
			expect(z.string().uuid().safeParse(id).success).toBe(true);
		}
		return { ids, message: item.message };
	}

	function answerNew(pendingId: string, view: View, line: number) {
		return edit(pendingId, {
			kind: "resolve",
			id: editable(view).entries[line]?.id as string,
			resolve: { kind: "new" },
		});
	}

	it("keeps a guest's own line when an earlier new visitor shares their email", async () => {
		const bob = await addGuest(BOB);
		const id = await preview([QUINN, { ...BOB, email: HOUSEHOLD }]);
		const view = editable(await load(id));
		expect(view.blocking).toEqual([]);
		expect(view.lines.map((l) => [l.outcome, l.guestId])).toEqual([
			["new", null],
			["matched", bob.id],
		]);
		expect((await apply(id, view.planHash)).ok).toBe(true);
		expect((await rows()).attendance).toHaveLength(2);
	});

	it.each([
		["email", { email: HOUSEHOLD }, "that email."],
		["phone number", { phone: ALEX.phone }, "that phone number."],
		[
			"email and phone number",
			{ email: HOUSEHOLD, phone: ALEX.phone },
			"that email and phone number.",
		],
	])("asks about a second new visitor who shares a new visitor's %s", async (_, contact, what) => {
		const id = await preview([
			{ name: "Quinn Zed", ...contact },
			{ name: "Jane Roe", ...contact },
		]);
		const view = editable(await load(id));
		expect(view.lines.map((l) => l.outcome)).toEqual(["new", "ambiguous"]);
		const { ids, message } = offeredIds(view, 1);
		expect(ids).toEqual([]);
		expect(message).toContain(`an earlier line on this page saves ${what}`);
		expect(message).toContain(
			"Drop this line if it is the same visitor, or say that it is someone new.",
		);
		expect(message).not.toMatch(/on file|say who/);

		const answered = await answerNew(id, view, 1);
		expect((await apply(id, answered.planHash)).ok).toBe(true);
		const after = await rows();
		expect(after.guests).toHaveLength(2);
		expect(after.attendance).toHaveLength(2);
	});

	it("says the two lines share a name when neither has any contact", async () => {
		const id = await preview([{ name: "Jane Roe" }, { name: "Jane Roe" }]);
		const view = editable(await load(id));
		const { ids, message } = offeredIds(view, 1);
		expect(ids).toEqual([]);
		expect(message).toContain(
			"an earlier line on this page has a matching name",
		);
		expect(message).not.toMatch(/on file|saves that|say who/);
		// The reason reaches an MCP caller only.
		const mcp = (await recordGuestBookTool.handler(
			{
				clubId: seed.clubId,
				meetingDate: pastMeetingDate,
				entries: [{ name: "Jane Roe" }, { name: "Jane Roe" }],
			},
			{ rawToken: token },
		)) as { blocking: { detail?: { reason?: string } }[] };
		expect(mcp.blocking.map((b) => b.detail?.reason)).toEqual([
			"earlier_line_name",
		]);
		const answered = await answerNew(id, view, 1);
		expect((await apply(id, answered.planHash)).ok).toBe(true);
		expect((await rows()).guests).toHaveLength(2);
	});

	it("offers the stored guest, and nothing unpickable, after a same-phone new visitor", async () => {
		const sasha = await addGuest({ name: "Sasha" });
		const id = await preview([
			{ name: "Alexander Smith", phone: ALEX.phone },
			{ name: "Jordan Vale", phone: ALEX.phone },
			{ name: "Morgan Hale", phone: ALEX.phone },
		]);
		const pointed = await pointAt(id, sasha.id);
		const view = await answerNew(id, pointed, 1);
		expect(view.lines[2]?.outcome).toBe("ambiguous");
		expect(offeredIds(view, 2).ids).toEqual([sasha.id]);
		const picked = await pointAt(id, sasha.id, 2);
		expect(picked.blocking).toEqual([]);
	});

	it("asks about a repeated visitor's line that carries a stored guest's phone", async () => {
		const sasha = await addGuest({ name: "Sasha", phone: ALEX.phone });
		const id = await preview([{ name: ALEX.name, email: ALEX.email }, ALEX]);
		const view = editable(await load(id));
		expect(view.lines.map((l) => l.outcome)).toEqual(["new", "ambiguous"]);
		const { ids, message } = offeredIds(view, 1);
		expect(ids).toEqual([sasha.id]);
		// Without the earlier line, "someone new" would create this visitor twice.
		expect(message).toContain("that phone number is on file");
		expect(message).toContain("An earlier line on this page saves that email.");
		expect(message).toContain(
			"Drop this line if it is the same visitor, or say who this is, or that it is someone new.",
		);
		expect(message).not.toMatch(/Sasha|example\.com|555/);
	});

	it("offers nothing to say when only a member can be hinted", async () => {
		const [person] = await testDb
			.insert(people)
			.values({ name: "Aaron Boyd" })
			.returning({ id: people.id });
		await testDb.insert(members).values({
			clubId: seed.clubId,
			personId: person?.id as string,
			name: "Aaron Boyd",
		});
		const view = editable(
			await load(
				await preview([QUINN, { name: "Aaron Boyd", email: HOUSEHOLD }]),
			),
		);
		const { ids, message } = offeredIds(view, 1);
		expect(ids).toEqual([]);
		expect(view.blocking[0]?.candidates.map((c) => c.kind)).toEqual(["member"]);
		expect(message).toContain("Drop this line");
		expect(message).not.toContain("say who");
	});

	it("absorbs a repeated line once the earlier one answered for that phone", async () => {
		await addGuest({ name: "Sasha", phone: ALEX.phone });
		const id = await preview([ALEX, ALEX]);
		const view = await answerNew(id, await load(id), 0);
		expect(view.lines.map((l) => l.outcome)).toEqual([
			"new",
			"already_present",
		]);
	});

	it("absorbs a repeated new visitor even when another guest holds their email", async () => {
		await addGuest({ name: "Bob Tanner", email: HOUSEHOLD });
		const id = await preview([QUINN, QUINN]);
		const view = await answerNew(id, await load(id), 0);
		expect(view.lines.map((l) => l.outcome)).toEqual([
			"new",
			"already_present",
		]);
	});

	const queryFailure = (code: string) =>
		new Error(`Failed query: update "people" params: ${ALEX.email}`, {
			cause: Object.assign(new Error("driver"), { code }),
		});

	it("answers any other driver failure on apply with a try-again sentence", async () => {
		const id = await preview([ALEX]);
		const view = editable(await load(id));
		const failure = queryFailure("23505");
		applyFailure.error = failure;
		try {
			const thrown = await apply(id, view.planHash).then(
				() => null,
				(e: Error) => e,
			);
			expect(thrown?.message).toBe(TRY_AGAIN_MESSAGE);
			expect(thrown?.cause).toBe(failure);
		} finally {
			applyFailure.error = null;
		}
	});

	it("answers a driver failure on an edit with a try-again sentence", async () => {
		const id = await preview([ALEX]);
		const view = editable(await load(id));
		// A NUL byte is refused by jsonb (22P05): a real driver failure whose
		// query text carries the whole page.
		const thrown = await patchPendingPlan({
			pendingId: id,
			userId: seed.adminUserId,
			edit: {
				kind: "field",
				id: view.entries[0]?.id as string,
				field: "name",
				value: `Bad${String.fromCharCode(0)}Name`,
			},
		}).then(
			() => null,
			(e: Error) => e,
		);
		expect(thrown?.message).toBe(TRY_AGAIN_MESSAGE);
		expect(thrown?.cause).toBeInstanceOf(Error);
	});

	it("still delivers a deliberate refusal from the apply as it is", async () => {
		const id = await preview([ALEX]);
		const view = editable(await load(id));
		applyFailure.error = new Error(NO_PERMISSION_MESSAGE);
		try {
			await expect(apply(id, view.planHash)).resolves.toMatchObject({
				ok: false,
				message: NO_PERMISSION_MESSAGE,
			});
			applyFailure.error = new Error(CLUB_ARCHIVED_MESSAGE);
			await expect(apply(id, view.planHash)).resolves.toMatchObject({
				ok: false,
				message: CLUB_ARCHIVED_MESSAGE,
			});
		} finally {
			applyFailure.error = null;
		}
	});

	it("never suggests a goes-by name as an automatic match on the public matcher", () => {
		// `matchGuest` is the public guest book's rule and must not read it.
		expect(
			matchGuest(
				[
					{
						id: "g",
						name: "Alexander Smith",
						preferredName: "Sasha",
						email: null,
						phone: "+15552223333",
						createdAt: new Date(0),
					},
				],
				{ name: "Sasha", email: null, phone: "+15552223333" },
			).outcome,
		).toBe("ambiguous");
	});
});
