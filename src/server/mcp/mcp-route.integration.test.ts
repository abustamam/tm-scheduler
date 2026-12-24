/**
 * DB-backed tests for `/api/mcp` itself (#773, design D12): what the token
 * proves, what it does not, and that the transport survives a second call.
 *
 * Drives `handleMcpRequest` with real `Request` objects rather than going
 * through the route file, because a `createFileRoute` handler body is
 * unreachable from vitest (#544) — which is exactly why the handler lives in a
 * module of its own.
 *
 * Run with:
 *   TEST_DATABASE_URL=postgresql://dev:dev@localhost:5432/tm_test \
 *     bunx vitest run src/server/mcp/mcp-route.integration.test.ts
 */
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { session, user } from "#/db/auth-schema";
import {
	activityLog,
	apiTokens,
	clubs,
	guests,
	impersonationSessions,
	meetings,
	meetingTemplates,
	members,
	officerTerms,
	people,
	roleDefinitions,
	roleSlots,
} from "#/db/schema";
import { utcToZonedWallTime } from "#/lib/datetime";
import { maskEmail, maskPhone } from "#/server/mcp/serialize";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	seedPerson,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { handleMcpRequest } = await import("#/server/mcp/handle-request");
const oauth = await import("#/test/oauth-flow");
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { MCP_TOOLS } = await import("#/server/mcp/tools");

/**
 * A REAL session cookie for `userId`: a session row, and its token signed the
 * way Better Auth signs its own cookie (`better-call`'s `signCookieValue`).
 *
 * An unsigned token is not one. Better Auth refuses it before it ever looks
 * the session up, so a bearer-only test that sends one proves nothing — it
 * would stay green if `/api/mcp` started accepting browser sessions, which is
 * the one regression the test exists for (Codex, reviewing #849: both the
 * #773 case and #843's copy of it sent an unsigned UUID). Every caller asserts
 * `getSession` accepts the cookie before asserting that `/api/mcp` refuses it.
 */
async function realSessionCookie(userId: string): Promise<string> {
	const token = randomUUID().replaceAll("-", "");
	await testDb.insert(session).values({
		id: randomUUID(),
		token,
		userId,
		expiresAt: new Date(Date.now() + 60 * 60 * 1000),
		updatedAt: new Date(),
	});
	const { makeSignature } = await import("better-auth/crypto");
	const signature = await makeSignature(
		token,
		process.env.BETTER_AUTH_SECRET as string,
	);
	const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
	const { auth } = await import("#/lib/auth");
	const resolved = await auth.api.getSession({
		headers: new Headers({ cookie }),
	});
	// The positive control: without it, a 401 below could mean the cookie was
	// never a session at all.
	expect(resolved?.user.id, "Better Auth must accept this cookie").toBe(userId);
	return cookie;
}

/** A JSON-RPC POST to /api/mcp, with an optional bearer token and cookie. */
function mcpRequest(
	body: unknown,
	opts: { token?: string | null; cookie?: string } = {},
): Request {
	return new Request("https://club.test/api/mcp", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
			...(opts.cookie ? { cookie: opts.cookie } : {}),
		},
		body: JSON.stringify(body),
	});
}

let rpcId = 0;
function toolsCall(name: string, args: Record<string, unknown> = {}) {
	rpcId += 1;
	return {
		jsonrpc: "2.0",
		id: rpcId,
		method: "tools/call",
		params: { name, arguments: args },
	};
}

/** The tool's own payload, or its error envelope. */
async function readToolResult(res: Response): Promise<{
	status: number;
	isError: boolean;
	body: Record<string, unknown>;
	raw: string;
}> {
	const raw = await res.text();
	if (!res.ok) return { status: res.status, isError: true, body: {}, raw };
	const parsed = JSON.parse(raw) as {
		result?: {
			isError?: boolean;
			structuredContent?: Record<string, unknown>;
		};
	};
	return {
		status: res.status,
		isError: Boolean(parsed.result?.isError),
		body: parsed.result?.structuredContent ?? {},
		raw,
	};
}

describe.skipIf(!hasTestDb)("/api/mcp (#773)", () => {
	let seed: SeededClub;
	let adminToken: string;
	/** Rows created directly by a test, cleaned up by id.  */
	let extraUsers: string[] = [];
	let extraClubs: string[] = [];
	let extraPeople: string[] = [];

	/** Mint a token for a user, as `/me` would. */
	async function mintToken(userId: string): Promise<string> {
		const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
		await testDb
			.insert(apiTokens)
			.values({ userId, tokenHash: hashApiToken(raw), name: "test" });
		return raw;
	}

	beforeEach(async () => {
		seed = await seedClub();
		extraUsers = [];
		extraClubs = [];
		extraPeople = [];
		adminToken = await mintToken(seed.adminUserId);
	});

	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
		for (const id of extraClubs) {
			await testDb.delete(clubs).where(eq(clubs.id, id));
		}
		if (extraPeople.length > 0) {
			await testDb.delete(people).where(inArray(people.id, extraPeople));
		}
		if (extraUsers.length > 0) {
			await testDb.delete(user).where(inArray(user.id, extraUsers));
		}
	});

	// --- AC1: what a token proves --------------------------------------

	it("authenticates tools/list with a minted token", async () => {
		const res = await handleMcpRequest(
			mcpRequest(
				{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
				{ token: adminToken },
			),
		);
		expect(res.status).toBe(200);
		const listed = JSON.parse(await res.text()) as {
			result: { tools: { name: string }[] };
		};
		expect(listed.result.tools.map((t) => t.name).sort()).toEqual([
			"add_members",
			"adopt_standard_agenda",
			"apply_agenda_template",
			"assign_roles",
			"cancel_meeting",
			"cancel_meetings_in_range",
			"claim_open_role",
			"complete_meeting",
			"confirm_my_role",
			"confirm_roles",
			"convert_guest",
			"create_meetings",
			"delete_agenda_template",
			"duplicate_agenda_template",
			"edit_agenda",
			"edit_agenda_template",
			"edit_guest",
			"edit_meeting",
			"edit_member",
			"edit_role_slots",
			"edit_speaker_slots",
			"find_people",
			"get_agenda",
			"get_attendance",
			"get_import_report",
			"get_lineup_blast",
			"get_meeting_recap",
			"get_my_feedback",
			"get_my_schedule",
			"list_agenda_templates",
			"list_meetings",
			"list_venues",
			"merge_guests",
			"merge_members",
			"record_attendance",
			"record_guest_book",
			"record_table_topics",
			"release_my_role",
			"reopen_meeting",
			"request_cover",
			"reschedule_meeting",
			"restore_meeting",
			"save_agenda_as_template",
			"set_attendance",
			"set_awards",
			"set_contact_preference",
			"set_default_agenda_template",
			"set_default_speaker_count",
			"set_member_standing",
			"set_my_attendance",
			"set_my_contact_preference",
			"set_my_speech_details",
			"undo_guest_conversion",
			"unlink_guest",
			"update_meeting_schedule",
			"upsert_agendas",
			"whoami",
		]);
	});

	it("tools/list carries each tool's annotations", async () => {
		const res = await handleMcpRequest(
			mcpRequest(
				{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
				{ token: adminToken },
			),
		);
		const listed = JSON.parse(await res.text()) as {
			result: { tools: { name: string; annotations?: unknown }[] };
		};
		const byName = new Map(
			listed.result.tools.map((t) => [t.name, t.annotations]),
		);
		expect(byName.get("whoami")).toEqual({
			readOnlyHint: true,
			openWorldHint: false,
		});
		expect(byName.get("assign_roles")).toEqual({
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: false,
			openWorldHint: false,
		});
		for (const tool of MCP_TOOLS) {
			expect(byName.get(tool.name), tool.name).toEqual({
				...tool.annotations,
				openWorldHint: false,
			});
		}
	});

	it("401s an unknown token", async () => {
		const res = await handleMcpRequest(
			mcpRequest(
				{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
				{ token: "tmk_not_a_real_token" },
			),
		);
		expect(res.status).toBe(401);
	});

	it("401s a REVOKED token", async () => {
		await testDb
			.update(apiTokens)
			.set({ revokedAt: new Date() })
			.where(eq(apiTokens.tokenHash, hashApiToken(adminToken)));
		const res = await handleMcpRequest(
			mcpRequest(
				{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
				{ token: adminToken },
			),
		);
		expect(res.status).toBe(401);
	});

	it("401s a missing Authorization header", async () => {
		const res = await handleMcpRequest(
			mcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		);
		expect(res.status).toBe(401);
	});

	// --- AC2: bearer-only, tested behaviourally -------------------------

	it("401s a request carrying a VALID session cookie and no token, and writes nothing", async () => {
		// The behavioural half of the bearer-only claim. The import grep in
		// `mcp-authz.guard.test.ts` is blind to a cookie reaching the path through
		// a helper or a re-export, and this is the one claim in the design where
		// being wrong is a security hole rather than a bug. So: a REAL session for
		// a REAL club admin, sent as the app's own signed cookie, which Better
		// Auth itself accepts.
		const cookie = await realSessionCookie(seed.adminUserId);

		const before = await testDb
			.select({ id: guests.id })
			.from(guests)
			.where(eq(guests.clubId, seed.clubId));

		const res = await handleMcpRequest(
			mcpRequest(
				toolsCall("record_guest_book", {
					clubId: seed.clubId,
					meetingDate: "2026-01-01",
					entries: [{ name: "Should Not Exist" }],
				}),
				{ cookie },
			),
		);
		expect(res.status).toBe(401);

		const after = await testDb
			.select({ id: guests.id })
			.from(guests)
			.where(eq(guests.clubId, seed.clubId));
		expect(after).toEqual(before);
	});

	// --- AC3: who may act on which club ---------------------------------

	it("FORBIDs a member who is not an admin", async () => {
		const memberToken = await mintToken(seed.memberUserId);
		const r = await readToolResult(
			await handleMcpRequest(
				mcpRequest(toolsCall("list_meetings", { clubId: seed.clubId }), {
					token: memberToken,
				}),
			),
		);
		expect(r.isError).toBe(true);
		expect(r.body).toMatchObject({ error: { code: "FORBIDDEN" } });
	});

	it("grants an elected officer who is not a stored admin (#202)", async () => {
		// Effective-admin: the same grant `requireClubRole` gives in the browser.
		// Without this case the officer path would be untested and could be
		// dropped by a refactor with every other test green.
		await testDb.insert(officerTerms).values({
			membershipId: seed.memberId,
			position: "vp_education",
			termStart: new Date(Date.now() - 24 * 60 * 60 * 1000),
		});
		const memberToken = await mintToken(seed.memberUserId);
		const r = await readToolResult(
			await handleMcpRequest(
				mcpRequest(toolsCall("whoami"), { token: memberToken }),
			),
		);
		expect(r.isError).toBe(false);
		expect(r.body).toMatchObject({
			clubs: [{ clubId: seed.clubId, via: "officer" }],
		});
	});

	it("FORBIDs an admin of club A naming club B's meeting", async () => {
		const other = await seedClub();
		try {
			const r = await readToolResult(
				await handleMcpRequest(
					mcpRequest(toolsCall("get_agenda", { meetingId: other.meetingId }), {
						token: adminToken,
					}),
				),
			);
			expect(r.isError).toBe(true);
			expect(r.body).toMatchObject({ error: { code: "FORBIDDEN" } });
		} finally {
			await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
		}
	});

	it("FORBIDs a superadmin holding a read_write impersonation session and no membership", async () => {
		// The finding that motivated splitting these entry points off from
		// `requireClubRole`: that function falls through to
		// `requireReadWriteImpersonation`, so a superadmin with a browser "act as
		// admin" session open would have passed that authority to every token
		// call on the same club. An impersonation grant is something a human did
		// in a browser under ADR-0020's audit trail; a token is not that browser.
		const superId = randomUUID();
		await testDb.insert(user).values({
			id: superId,
			name: "Super Admin",
			email: `super-${superId}@test.example`,
			emailVerified: true,
			isSuperadmin: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		extraUsers.push(superId);
		const [person] = await testDb
			.insert(people)
			.values({ name: "Super Admin", userId: superId })
			.returning({ id: people.id });
		// biome-ignore lint/style/noNonNullAssertion: insert returns a row
		extraPeople.push(person!.id);

		await testDb.insert(impersonationSessions).values({
			superadminUserId: superId,
			clubId: seed.clubId,
			mode: "read_write",
			reason: "testing",
			expiresAt: new Date(Date.now() + 60 * 60 * 1000),
		});

		const superToken = await mintToken(superId);
		const r = await readToolResult(
			await handleMcpRequest(
				mcpRequest(toolsCall("list_meetings", { clubId: seed.clubId }), {
					token: superToken,
				}),
			),
		);
		expect(r.isError).toBe(true);
		expect(r.body).toMatchObject({ error: { code: "FORBIDDEN" } });
	});

	it("FORBIDs a club the token owner has no membership in at all", async () => {
		const r = await readToolResult(
			await handleMcpRequest(
				mcpRequest(toolsCall("list_meetings", { clubId: randomUUID() }), {
					token: adminToken,
				}),
			),
		);
		expect(r.isError).toBe(true);
		// FORBIDDEN, not NOT_FOUND: distinguishing the two would let a token
		// enumerate the platform's clubs.
		expect(r.body).toMatchObject({ error: { code: "FORBIDDEN" } });
	});

	it("reports ARCHIVED — not FORBIDDEN — to a real admin of an archived club", async () => {
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, seed.clubId));
		const r = await readToolResult(
			await handleMcpRequest(
				mcpRequest(toolsCall("list_meetings", { clubId: seed.clubId }), {
					token: adminToken,
				}),
			),
		);
		expect(r.body).toMatchObject({ error: { code: "ARCHIVED" } });

		// …and it is not NAMED by whoami either: archiving is the takedown lever.
		const who = await readToolResult(
			await handleMcpRequest(
				mcpRequest(toolsCall("whoami"), { token: adminToken }),
			),
		);
		expect(who.body).toMatchObject({ clubs: [] });
	});

	// --- AC4: the transport survives a second call ----------------------

	it("handles two sequential tools/call requests in one process", async () => {
		// In stateless mode the SDK transport refuses a second use
		// (`webStandardStreamableHttp.js:172-177`), so hoisting the server or the
		// transport to module scope works once and fails on the NEXT call — the
		// worst failure shape there is, because every smoke test passes.
		const first = await readToolResult(
			await handleMcpRequest(
				mcpRequest(toolsCall("whoami"), { token: adminToken }),
			),
		);
		const second = await readToolResult(
			await handleMcpRequest(
				mcpRequest(toolsCall("list_meetings", { clubId: seed.clubId }), {
					token: adminToken,
				}),
			),
		);
		expect(first.isError).toBe(false);
		expect(second.isError).toBe(false);
		expect(second.body).toMatchObject({ clubId: seed.clubId });
	});

	it("stamps last_used_at", async () => {
		await handleMcpRequest(
			mcpRequest(toolsCall("whoami"), { token: adminToken }),
		);
		const [row] = await testDb
			.select({ lastUsedAt: apiTokens.lastUsedAt })
			.from(apiTokens)
			.where(eq(apiTokens.tokenHash, hashApiToken(adminToken)));
		expect(row?.lastUsedAt).toBeInstanceOf(Date);
	});

	// --- AC11: nothing unmasked leaves ----------------------------------

	it("returns no raw guest email or phone from ANY tool", async () => {
		const email = "raw.address@example.com";
		const phone = "+15551234567";
		const [contactful] = await testDb
			.insert(guests)
			.values(
				await withGuestPerson(
					{
						clubId: seed.clubId,
						name: "Contactful Guest",
						email,
						phone,
						stage: "prospect",
					},
					testDb,
				),
			)
			.returning({ id: guests.id });

		// #1664. A second guest with contact details on file, so the merge and
		// convert previews read a raw email and phone they must not echo.
		const [dupe] = await testDb
			.insert(guests)
			.values(
				await withGuestPerson(
					{
						clubId: seed.clubId,
						name: "Duplicate Guest",
						email: "dupe.address@example.com",
						phone: "+15559876543",
						stage: "prospect",
					},
					testDb,
				),
			)
			.returning({ id: guests.id });

		// #1665. Two unsigned roster members with contact on file, so the
		// merge_members preview reads a raw email and phone it must not echo.
		const mkRosterMember = async (
			name: string,
			email: string,
			phone: string,
		) => {
			const personId = await seedPerson({ name, email, phone });
			const [m] = await testDb
				.insert(members)
				.values({ clubId: seed.clubId, personId, name })
				.returning({ id: members.id });
			return m;
		};
		const mergeKeep = await mkRosterMember(
			"Roster Keeper",
			"roster.keeper@example.com",
			"+15553334444",
		);
		const mergeAbsorb = await mkRosterMember(
			"Roster Absorbed",
			"roster.absorbed@example.com",
			"+15555556666",
		);

		// `record_guest_book` needs a meeting whose club-local day has ARRIVED, or
		// it returns `plan: null` and its masking code never runs — which is how
		// an earlier version of this test passed vacuously on the one tool that
		// actually ingests raw contact details. `seedClub`'s meeting is in the
		// future by design, so add a past one.
		const past = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
		await testDb.insert(meetings).values({
			clubId: seed.clubId,
			scheduledAt: past,
			status: "completed",
			theme: "Past",
		});
		const pastDate = utcToZonedWallTime(past, "America/Chicago").slice(0, 10);
		const [seedMeeting] = await testDb
			.select({ scheduledAt: meetings.scheduledAt, timezone: clubs.timezone })
			.from(meetings)
			.innerJoin(clubs, eq(clubs.id, meetings.clubId))
			.where(eq(meetings.id, seed.meetingId));
		const seedMeetingDate = utcToZonedWallTime(
			seedMeeting.scheduledAt,
			seedMeeting.timezone,
		).slice(0, 10);
		// #1630. The template tools preview against one of the club's own.
		const [sweepTemplate] = await testDb
			.insert(meetingTemplates)
			.values({
				clubId: seed.clubId,
				key: `sweep-${randomUUID().slice(0, 8)}`,
				name: "Sweep managed template",
			})
			.returning({ id: meetingTemplates.id });
		const sweepTemplateId = sweepTemplate?.id as string;
		// #1766. `set_default_speaker_count` finds the role bank's Speaker and
		// Evaluator by key and answers VALIDATION without them.
		await testDb.insert(roleDefinitions).values([
			{
				clubId: seed.clubId,
				key: "speaker",
				name: "Speaker",
				category: "speaker",
				isSpeakerRole: true,
			},
			{
				clubId: seed.clubId,
				key: "evaluator",
				name: "Evaluator",
				category: "evaluator",
				isSpeakerRole: false,
			},
		]);

		// Sweep every tool that can name a guest, on the raw response text rather
		// than a parsed field: a leak through an unexpected key is exactly the
		// kind this is meant to catch.
		const calls = [
			toolsCall("whoami"),
			// #1281. A member tool: names nobody but the caller, but it reads
			// through `loadMyCommitments` and the plan seam, so it is swept too.
			toolsCall("get_my_schedule"),
			toolsCall("list_meetings", { clubId: seed.clubId }),
			toolsCall("find_people", { clubId: seed.clubId }),
			toolsCall("get_agenda", { meetingId: seed.meetingId }),
			toolsCall("get_attendance", { meetingId: seed.meetingId }),
			toolsCall("record_guest_book", {
				clubId: seed.clubId,
				meetingDate: pastDate,
				entries: [{ name: "Contactful Guest", email }],
			}),
			// #809. It names this guest twice — once assigning, once in the plan
			// line's `to` — and it reads `guests` with its own select rather than
			// through `toMcpGuest`, which `serialize.ts` calls THE serializer
			// every guest passes through. That is exactly the shape this sweep is
			// the compensating control for, so the tool has to be in it.
			toolsCall("assign_roles", {
				meetingId: seed.meetingId,
				assignments: [
					// biome-ignore lint/style/noNonNullAssertion: insert returns a row
					{ slotId: seed.slotId, guestId: contactful!.id },
				],
			}),
			// #1172. Records a GUEST winner, so its plan line names this guest
			// ("<name> (guest)") through its own select rather than `toMcpGuest`:
			// the sweep sees a contactful guest and would see a leaked address. It
			// runs before `cancel_meeting`, which freezes the meeting to writes.
			toolsCall("set_awards", {
				meetingId: seed.meetingId,
				awards: [
					// biome-ignore lint/style/noNonNullAssertion: insert returns a row
					{ category: "best_speaker", guestId: contactful!.id },
				],
			}),
			// #1172. AFTER `set_awards`, so `awards` carries the contactful guest as a
			// winner: the first `get_agenda` above ran before any award existed, and
			// a sweep of an empty `awards` proves nothing about a guest winner. Still
			// before `cancel_meeting`, which freezes the meeting.
			toolsCall("get_agenda", { meetingId: seed.meetingId }),
			// #1024. It reads slot holders by NAME through `loadMeetingSlots`, never
			// a guest row, so it cannot leak one today; it is here because the sweep
			// is derived, and the day the draft grows a holder's contact this fails.
			toolsCall("get_lineup_blast", { meetingId: seed.meetingId }),
			// #987. It returns only the caller's own role-feedback notes and reads
			// no guest row; in the sweep because the sweep is derived.
			toolsCall("get_my_feedback"),
			// #1051. Returns a stored reconciliation report (names only) or NOT_FOUND.
			toolsCall("get_import_report", { clubId: seed.clubId }),
			// #808. It reads no guest and writes no guest, so on the face of it
			// it cannot leak one — which is exactly the reasoning that would keep
			// it out of a HAND-WRITTEN sweep and is why the sweep is derived. It
			// echoes free text the caller sent and re-reads a club's meetings, and
			// the day either of those grows a guest name this case is already
			// watching. A `time` is passed because this club has no standing
			// recurrence rule, so without one the entry would block on
			// `MISSING_TIME` and the plan it is being swept for would be empty.
			toolsCall("upsert_agendas", {
				clubId: seed.clubId,
				meetings: [{ date: "2027-03-02", time: "19:00", theme: "Harvest" }],
			}),
			// #966. A PREVIEW only (no planHash), so it writes nothing at all — not
			// even the meeting's own agenda copy. It reads the
			// run sheet, whose role rows name slot holders, and echoes the
			// caller's own labels — the day a holder's contact reaches either, this
			// case is already watching.
			toolsCall("edit_agenda", {
				meetingId: seed.meetingId,
				operations: [
					{ op: "add", label: "Introductions", minutes: 15, at: "start" },
				],
			}),
			// #1628. Template reads and a save PREVIEW (writes nothing): neither
			// carries a guest row, and the sweep watches the day one does.
			toolsCall("list_agenda_templates", { clubId: seed.clubId }),
			// #1705. A read of the club's venues; no guest row can ride on it.
			toolsCall("list_venues", { clubId: seed.clubId }),
			toolsCall("save_agenda_as_template", {
				meetingId: seed.meetingId,
				target: { mode: "new", name: "Sweep template" },
			}),
			// #1629. A PREVIEW (no planHash) back to the standard agenda: it names
			// the people it would release, so the sweep watches for a guest row.
			toolsCall("apply_agenda_template", {
				meetingId: seed.meetingId,
				templateId: null,
			}),
			// #1630. PREVIEWS of the five template-management tools (no planHash,
			// nothing written). They name templates and meetings by date, never a
			// guest row, and the sweep watches the day one does.
			toolsCall("edit_agenda_template", {
				clubId: seed.clubId,
				templateId: sweepTemplateId,
				name: "Sweep renamed",
			}),
			toolsCall("duplicate_agenda_template", {
				clubId: seed.clubId,
				templateId: sweepTemplateId,
			}),
			toolsCall("delete_agenda_template", {
				clubId: seed.clubId,
				templateId: sweepTemplateId,
			}),
			toolsCall("set_default_agenda_template", {
				clubId: seed.clubId,
				templateId: sweepTemplateId,
			}),
			toolsCall("adopt_standard_agenda", { clubId: seed.clubId }),
			// #1766. A PREVIEW of the role-bank default counts; it names roles and
			// counts, never a guest row. Needs `speaker`/`evaluator` bank roles.
			toolsCall("set_default_speaker_count", {
				clubId: seed.clubId,
				speakers: 2,
			}),
			// #1057. LAST, after `assign_roles` has put the contact-bearing guest on
			// a slot: the cancel's result carries a drafted notice that names every
			// role holder, so this is the one tool in the sweep whose text is BUILT
			// from a guest row. It must name the guest and never the address. The
			// restore follows so the meeting is back as the cases after this expect.
			// #1855. A PREVIEW (no planHash), while the guest still holds a slot and
			// the meeting is live: the plan lists each meeting's holders by name.
			toolsCall("cancel_meetings_in_range", {
				clubId: seed.clubId,
				startDate: seedMeetingDate,
				endDate: seedMeetingDate,
			}),
			toolsCall("cancel_meeting", { meetingId: seed.meetingId }),
			toolsCall("restore_meeting", { meetingId: seed.meetingId }),
			// #1283. The two member writes, LAST so the meeting is live again, and
			// PREVIEWS only (no planHash) so nothing is written. They name the
			// caller's own roles and the meeting's open labels, never a guest row.
			toolsCall("set_my_attendance", {
				meetingId: seed.meetingId,
				status: "not_coming",
			}),
			// #1570. Preview only: the caller's own preference, no guest row.
			toolsCall("set_my_contact_preference", { preferredContact: null }),
			// #1303. The officer write: names another member, never a guest row.
			// A preview only (no planHash), so nothing is written.
			toolsCall("set_attendance", {
				meetingId: seed.meetingId,
				memberId: seed.memberId,
				status: "not_coming",
			}),
			// #1573. The roll: a preview only (no planHash). Names a member, never a
			// guest row.
			toolsCall("record_attendance", {
				meetingId: seed.meetingId,
				members: [{ memberId: seed.memberId, status: "present" }],
			}),
			toolsCall("claim_open_role", {
				meetingId: seed.meetingId,
				role: "Toastmaster",
			}),
			// #1569. Preview only: the caller's own role, never a guest row.
			toolsCall("request_cover", {
				meetingId: seed.meetingId,
				role: "Toastmaster",
				action: "release",
				kind: "dropped",
			}),
			// #1568. Preview only: the caller's own role, never a guest row.
			toolsCall("release_my_role", {
				meetingId: seed.meetingId,
				role: "Toastmaster",
			}),
			// Preview only: the caller's own role / a named member's role, never a
			// guest row.
			toolsCall("confirm_my_role", {
				meetingId: seed.meetingId,
				role: "Toastmaster",
			}),
			toolsCall("confirm_roles", {
				meetingId: seed.meetingId,
				items: [{ memberId: seed.memberId, role: "Toastmaster" }],
			}),
			// #1571. Preview only: the caller's own speaker slot, never a guest row.
			toolsCall("set_my_speech_details", {
				meetingId: seed.meetingId,
				speechTitle: "Ice Breaker",
			}),
			// Preview only (no planHash): writes nothing.
			toolsCall("reschedule_meeting", {
				meetingId: seed.meetingId,
				lengthMinutes: 45,
			}),
			toolsCall("update_meeting_schedule", {
				clubId: seed.clubId,
				scheduleText: "Tuesdays 7 PM",
			}),
			// #1542. A preview only (no planHash): names holders and roles, never a
			// guest row.
			toolsCall("edit_role_slots", {
				meetingId: seed.meetingId,
				operations: [{ op: "add", role: "Timer" }],
			}),
			// #1576. A preview only (no planHash): rolls its steps back.
			toolsCall("edit_speaker_slots", {
				meetingId: seed.meetingId,
				addSpeakers: 1,
			}),
			// #1575. A preview only (no planHash): a member entry and a new guest,
			// rolled back; the list it echoes carries names, never contact detail.
			toolsCall("record_table_topics", {
				meetingId: seed.meetingId,
				add: [
					{ memberId: seed.memberId },
					{ newGuest: { name: "Quill Passerby" } },
				],
			}),
			// #1574. A preview only (no planHash): text fields before and after,
			// never a person's contact detail.
			toolsCall("edit_meeting", {
				meetingId: seed.meetingId,
				theme: "Harvest",
				notes: null,
			}),
			// #1543. A preview only (no planHash): names members, reads their
			// contact detail to decide, and must never echo it.
			toolsCall("set_contact_preference", {
				clubId: seed.clubId,
				memberIds: [seed.memberId],
				method: "email",
			}),
			// #1577. A preview only (no planHash): names the member and the roles and
			// answers a status change touches, never a contact detail.
			toolsCall("set_member_standing", {
				clubId: seed.clubId,
				memberId: seed.memberId,
				status: "inactive",
			}),
			// #1664. Previews only (no planHash): both records are shown to the
			// officer, and each has an email and phone on file.
			toolsCall("merge_guests", {
				clubId: seed.clubId,
				keepGuestId: contactful!.id,
				absorbGuestId: dupe!.id,
			}),
			// #1909. A preview only: the other guest holds the address and the
			// number, so the plan is blocked and shows both contacts, masked.
			toolsCall("edit_guest", {
				clubId: seed.clubId,
				guestId: contactful!.id,
				email: "dupe.address@example.com",
				phone: "+15559876543",
			}),
			toolsCall("merge_members", {
				clubId: seed.clubId,
				keepMemberId: mergeKeep!.id,
				absorbMemberId: mergeAbsorb!.id,
			}),
			toolsCall("convert_guest", {
				clubId: seed.clubId,
				guestId: dupe!.id,
			}),
			// #1736. A preview only: this guest was never converted.
			toolsCall("undo_guest_conversion", {
				clubId: seed.clubId,
				guestId: dupe!.id,
			}),
			// #1741. A preview only: this guest is not linked, so the plan is one
			// blocking item and names no contact detail.
			toolsCall("unlink_guest", {
				clubId: seed.clubId,
				guestId: dupe!.id,
			}),
			// #1563. Previews only: a new name, and a name-only edit (which shows
			// only the changed field, never the contact detail).
			// #1572. A preview only (no planHash): dates and a location, never a guest.
			toolsCall("create_meetings", {
				clubId: seed.clubId,
				dates: ["2031-03-04T19:00"],
			}),
			toolsCall("add_members", {
				clubId: seed.clubId,
				rows: [{ name: "Zed Newcomer" }],
			}),
			toolsCall("edit_member", {
				clubId: seed.clubId,
				memberId: seed.memberId,
				name: "Renamed Member",
			}),
			// #1572. LAST: completing needs a meeting whose date has arrived (the
			// loop below moves it into the past first) and freezes it; reopen puts
			// it back. Neither reads a guest row; both are in the sweep because it
			// is derived.
			toolsCall("complete_meeting", { meetingId: seed.meetingId }),
			// #1761. Only answers for a COMPLETED meeting, so it sits between
			// complete and reopen. The guest holds a slot and won an award in this
			// meeting, so the recap renders them (first name only).
			toolsCall("get_meeting_recap", { meetingId: seed.meetingId }),
			toolsCall("reopen_meeting", { meetingId: seed.meetingId }),
		];
		const rawByTool = new Map<string, string>();
		const bodyByTool = new Map<string, unknown>();
		const isErrorByTool = new Map<string, boolean>();
		for (const call of calls) {
			if (call.params.name === "complete_meeting") {
				await testDb
					.update(meetings)
					.set({ scheduledAt: new Date(Date.now() - 2 * 86_400_000) })
					.where(eq(meetings.id, seed.meetingId));
			}
			const { raw, body, isError } = await readToolResult(
				await handleMcpRequest(mcpRequest(call, { token: adminToken })),
			);
			isErrorByTool.set(call.params.name, isError);
			// A later call to the same tool replaces the earlier one: the second
			// `get_agenda` (after `set_awards`) is the one asserted on below.
			rawByTool.set(call.params.name, raw);
			bodyByTool.set(call.params.name, body);
			expect(raw, `${call.params.name} leaked a raw email`).not.toContain(
				email,
			);
			expect(raw, `${call.params.name} leaked a raw phone`).not.toContain(
				"5551234567",
			);
			expect(raw, `${call.params.name} leaked a raw email`).not.toContain(
				"dupe.address@example.com",
			);
			expect(raw, `${call.params.name} leaked a raw phone`).not.toContain(
				"5559876543",
			);
			// #1665: the roster members merge_members previews.
			for (const rawValue of [
				"roster.keeper@example.com",
				"roster.absorbed@example.com",
				"5553334444",
				"5555556666",
			]) {
				expect(raw, `${call.params.name} leaked ${rawValue}`).not.toContain(
					rawValue,
				);
			}
		}

		// The positive half for #1664: the merge and convert previews SUCCEEDED and
		// show both guests, so the no-raw-contact assertions above were made against
		// a body that carried the masked forms, not against an error.
		const maskedBoth = [
			maskEmail(email),
			maskPhone(phone),
			maskEmail("dupe.address@example.com"),
			maskPhone("+15559876543"),
		];
		for (const name of ["merge_guests", "convert_guest"]) {
			expect(isErrorByTool.get(name), `${name} must not be an error`).toBe(
				false,
			);
		}
		expect(isErrorByTool.get("merge_members")).toBe(false);
		// #1909: the edit preview succeeded and shows before and after, masked.
		expect(isErrorByTool.get("edit_guest")).toBe(false);
		for (const m of maskedBoth) {
			expect(rawByTool.get("edit_guest")).toContain(m);
		}
		for (const m of [
			maskEmail("roster.keeper@example.com"),
			maskPhone("+15555556666"),
		]) {
			expect(rawByTool.get("merge_members")).toContain(m);
		}
		for (const m of maskedBoth) {
			expect(
				rawByTool.get("merge_guests"),
				"merge_guests names both guests masked",
			).toContain(m);
		}
		expect(rawByTool.get("convert_guest")).toContain(
			maskEmail("dupe.address@example.com"),
		);
		expect(rawByTool.get("convert_guest")).toContain(maskPhone("+15559876543"));

		// The positive half for `cancel_meeting` (review of #1084, H): its notice
		// is BUILT from the slot holders, and `assign_roles` above put this guest
		// on a slot — so the sweep must see the guest's NAME there. Without it, a
		// notice that named nobody (or a tool that returned nothing) would pass
		// the no-contact assertions above for the wrong reason.
		expect(
			rawByTool.get("cancel_meeting"),
			"cancel_meeting's notice must name the guest holding a role",
		).toContain("Contactful Guest");
		// The same positive half for the range preview (#1855).
		expect(
			rawByTool.get("cancel_meetings_in_range"),
			"cancel_meetings_in_range's plan must name the guest holding a role",
		).toContain("Contactful Guest");

		// The positive half for `set_awards` and the awards in `get_agenda` (#1172,
		// AC14): the call APPLIED, and its plan and the swept `awards` both name
		// the guest as the winner. Without this, a call that was refused (a
		// blocking item carries no winner) or an `awards` that was empty would
		// pass the no-contact assertions above for the wrong reason.
		expect(
			bodyByTool.get("set_awards"),
			"set_awards must have applied, or the sweep saw no guest winner",
		).toMatchObject({
			applied: true,
			plan: [
				{
					category: "best_speaker",
					from: "none",
					to: "Contactful Guest (guest)",
					unchanged: false,
				},
			],
		});
		expect(
			bodyByTool.get("get_agenda"),
			"the get_agenda swept after set_awards must carry the guest as a winner",
		).toMatchObject({
			awards: [
				{
					category: "best_speaker",
					winner: {
						kind: "guest",
						// biome-ignore lint/style/noNonNullAssertion: insert returns a row
						id: contactful!.id,
						name: "Contactful Guest",
					},
				},
				{ category: "best_evaluator", winner: null },
				{ category: "best_table_topics", winner: null },
			],
		});

		// The positive half for `get_meeting_recap` (#1761): it must have SUCCEEDED
		// and rendered the guest, or the no-contact sweep above read an error.
		expect(
			isErrorByTool.get("get_meeting_recap"),
			"get_meeting_recap must not be an error",
		).toBe(false);
		expect(
			rawByTool.get("get_meeting_recap"),
			"the recap must render the guest holding a role (first name)",
		).toContain("Contactful");

		// DERIVED completeness, the `mcp-authz.guard.test.ts` pattern: a
		// hand-written list cannot fail for the case it exists to catch. #809
		// added its tool to the registry assertion 280 lines above this one and
		// not to the sweep, and nothing noticed — so the next tool fails HERE
		// until someone writes it a call, rather than shipping unswept.
		expect(
			[...new Set(calls.map((c) => c.params.name))].sort(),
			"a tool is registered but not swept for unmasked guest contact. Add a call for it above; do not delete this case.",
		).toEqual(MCP_TOOLS.map((t) => t.name).sort());

		// The masked forms ARE there — otherwise this test would pass on a tool
		// that simply returned nothing.
		const found = await readToolResult(
			await handleMcpRequest(
				mcpRequest(toolsCall("find_people", { clubId: seed.clubId }), {
					token: adminToken,
				}),
			),
		);
		expect(JSON.stringify(found.body)).toContain("r•••@example.com");
		expect(JSON.stringify(found.body)).toContain("•••-4567");
	});

	// --- Limits ----------------------------------------------------------

	it("rejects an oversized body before parsing it", async () => {
		const res = await handleMcpRequest(
			new Request("https://club.test/api/mcp", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-length": "2000000",
					authorization: `Bearer ${adminToken}`,
				},
				body: "{}",
			}),
		);
		expect(res.status).toBe(413);
	});

	it("rejects a body that is not JSON", async () => {
		const res = await handleMcpRequest(
			new Request("https://club.test/api/mcp", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${adminToken}`,
				},
				body: "not json",
			}),
		);
		expect(res.status).toBe(400);
	});

	it("rejects a BATCHED JSON-RPC request", async () => {
		// In JSON-response mode the SDK dispatches every message of a batch at
		// once without awaiting them (`webStandardStreamableHttp.js:588-591`), so
		// one 1 MB body could start thousands of applies together. Each blocks on
		// the club advisory lock holding a pooled connection, and the app shares
		// node-postgres' default pool of 10 — ten queued applies from one valid
		// token would starve the whole web app, not just this endpoint.
		const res = await handleMcpRequest(
			mcpRequest([toolsCall("whoami"), toolsCall("whoami")], {
				token: adminToken,
			}),
		);
		expect(res.status).toBe(400);
	});

	it("sends no CORS headers — the clients are not browsers", async () => {
		const res = await handleMcpRequest(
			mcpRequest(toolsCall("whoami"), { token: adminToken }),
		);
		expect(res.headers.get("access-control-allow-origin")).toBeNull();
	});
});

/**
 * The second credential kind (#843): an OAuth access token, minted by a REAL
 * authorization-code grant through GavelUp's own `auth.handler` — magic-link
 * sign-in, authorize with PKCE, consent, token redemption — so what `/api/mcp`
 * is asked to accept is exactly what claude.ai would present. See
 * `#/test/oauth-flow` for why nothing here signs a token by hand, except the
 * three tokens that exist to be WRONG, which are signed by the real key via
 * the jwt plugin so that the one thing wrong with each is the thing named.
 */
describe.skipIf(!hasTestDb)(
	"/api/mcp with an OAuth access token (#843)",
	() => {
		const SUFFIX = randomBytes(4).toString("hex");
		const SUPERADMIN_EMAIL = `oauth-route-admin-${SUFFIX}@example.com`;
		/** Every email a magic link went to, so their verification rows are removed. */
		const emails = new Set<string>([SUPERADMIN_EMAIL]);
		let loaded: Awaited<ReturnType<typeof oauth.loadAuthForTest>>;
		let restoreFetch: () => void;
		let jwksFetches = 0;
		let client: Awaited<ReturnType<typeof oauth.registerClient>>;
		let seed: SeededClub;

		beforeAll(async () => {
			loaded = await oauth.loadAuthForTest(SUPERADMIN_EMAIL);
			// Counted, so the forged-kid case can assert the verifier never
			// fetched for a key GavelUp does not have.
			restoreFetch = oauth.routeJwksToHandler((request) => {
				jwksFetches += 1;
				return loaded.handler(request);
			});
			const superCookie = await oauth.signInCookie(loaded, SUPERADMIN_EMAIL);
			client = await oauth.registerClient(
				loaded,
				superCookie,
				`mcp-route probe ${SUFFIX}`,
			);
		});

		afterAll(async () => {
			restoreFetch();
			await oauth.cleanupOAuth(client ? [client.clientId] : [], [...emails]);
			loaded.restoreEnv();
		});

		beforeEach(async () => {
			seed = await seedClub();
		});

		afterEach(async () => {
			await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
		});

		/** A seeded user's email — `seedClub` derives it from the id. */
		const emailOf = (kind: "admin" | "member", userId: string) =>
			`${kind}-${userId}@test.example`;

		/** An access token for a seeded user, via the full grant. */
		async function accessTokenFor(
			kind: "admin" | "member",
			userId: string,
		): Promise<string> {
			const email = emailOf(kind, userId);
			emails.add(email);
			const cookie = await oauth.signInCookie(loaded, email);
			return oauth.mintAccessToken(loaded, client, cookie);
		}

		async function mintPersonalToken(userId: string): Promise<string> {
			const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
			await testDb
				.insert(apiTokens)
				.values({ userId, tokenHash: hashApiToken(raw), name: "test" });
			return raw;
		}

		/**
		 * A JWT signed by GavelUp's REAL key with these claims. Starts from claims a
		 * valid token carries, so each negative case changes exactly one of them —
		 * and `signedWith({})` is the positive control proving the rest is right.
		 */
		async function signedWith(
			overrides: Record<string, unknown>,
		): Promise<string> {
			const now = Math.floor(Date.now() / 1000);
			const { token } = await loaded.auth.api.signJWT({
				body: {
					payload: {
						sub: seed.adminUserId,
						aud: oauth.TEST_RESOURCE,
						iss: oauth.TEST_ISSUER,
						client_id: client.clientId,
						azp: client.clientId,
						jti: randomUUID(),
						iat: now,
						exp: now + 600,
						...overrides,
					},
				},
			});
			return token;
		}

		const whoami = (token: string | null) =>
			handleMcpRequest(mcpRequest(toolsCall("whoami"), { token }));

		// --- AC2: same user, same clubs --------------------------------------

		it("resolves to the same user and clubs as that user's tmk_ token", async () => {
			const accessToken = await accessTokenFor("admin", seed.adminUserId);
			const personal = await mintPersonalToken(seed.adminUserId);

			const viaOAuth = await readToolResult(await whoami(accessToken));
			const viaPersonal = await readToolResult(await whoami(personal));

			expect(viaOAuth.status).toBe(200);
			expect(viaOAuth.isError).toBe(false);
			// The whole payload, not a field: a divergence anywhere — a club missing,
			// a different membershipId, a different `via` — is a second authorization
			// model, which is what the shared resolve exists to prevent.
			expect(viaOAuth.body).toEqual(viaPersonal.body);
			expect(viaOAuth.body).toMatchObject({
				user: { id: seed.adminUserId },
				clubs: [{ clubId: seed.clubId, via: "admin" }],
			});
		});

		it("refuses a flood of forged-kid tokens without a single JWKS fetch, and still serves a real one", async () => {
			// The anonymous denial of service four review passes found: the
			// verifier refetches the JWKS for every unknown `kid`, from this
			// server's own address, so ~21 junk tokens a minute drained the shared
			// rate-limit bucket and the next real refresh failed with a 500.
			const junk = (kid: string) =>
				`${Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "at+jwt", kid })).toString("base64url")}.e30.c2ln`;
			const before = jwksFetches;
			for (let i = 0; i < 30; i++) {
				const res = await whoami(junk(`forged-${SUFFIX}-${i}`));
				expect(res.status).toBe(401);
				expect(res.headers.get("www-authenticate")).toContain(
					"resource_metadata=",
				);
			}
			expect(jwksFetches - before).toBe(0);
			const r = await readToolResult(await whoami(await signedWith({})));
			expect(r.status).toBe(200);
		});

		it("closes every gate bypass the re-review reproduced, each without a fetch", async () => {
			// Each of these once reached the verifier, which then fetched: a `kid`
			// spelled like the gate's own sentinels, a numeric `kid`, and a token
			// with embedded whitespace that this gate's parser skipped and the
			// verifier's more lenient one still read.
			const header = (h: Record<string, unknown>) =>
				Buffer.from(JSON.stringify({ alg: "EdDSA", ...h })).toString(
					"base64url",
				);
			const before = jwksFetches;
			for (const token of [
				`${header({ kid: "absent" })}.e30.c2ln`,
				`${header({ kid: "malformed" })}.e30.c2ln`,
				`${header({ kid: 12345 })}.e30.c2ln`,
				`${header({ kid: `ws-${SUFFIX}` })}.e 30.AA`,
			]) {
				for (let i = 0; i < 3; i++) {
					const res = await whoami(token);
					expect(res.status, token).toBe(401);
				}
			}
			expect(jwksFetches - before).toBe(0);
		});

		for (const [label, overrides] of [
			["whose subject is the client itself", "client"],
			["that carries no jti", "no-jti"],
		] as const) {
			it(`401s a correctly signed token ${label} — not issued to a person`, async () => {
				const token = await signedWith(
					overrides === "client"
						? { sub: client.clientId }
						: { jti: undefined },
				);
				const res = await whoami(token);
				expect(res.status).toBe(401);
				expect(res.headers.get("www-authenticate")).toContain(
					"resource_metadata=",
				);
				expect(JSON.stringify(await res.json())).toContain(
					"not issued to a person",
				);
			});
		}

		it("the signed-claims helper produces a token the endpoint accepts (control)", async () => {
			// Without this, the three refusals below could pass because `signJWT`
			// makes tokens the verifier rejects for some OTHER reason.
			const r = await readToolResult(await whoami(await signedWith({})));
			expect(r.status).toBe(200);
			expect(r.isError).toBe(false);
		});

		// --- AC3 / AC4: audience, issuer, expiry -----------------------------

		for (const [label, overrides] of [
			["audience is a different resource", { aud: "https://evil.example/mcp" }],
			[
				"audience is the userinfo endpoint alone",
				{ aud: `${oauth.TEST_ISSUER}/oauth2/userinfo` },
			],
			[
				"issuer is a different server",
				{ iss: "https://evil.example/api/auth" },
			],
			[
				"token has expired",
				{
					iat: Math.floor(Date.now() / 1000) - 7200,
					exp: Math.floor(Date.now() / 1000) - 3600,
				},
			],
		] as const) {
			it(`401s with a challenge, and runs no tool, when the ${label}`, async () => {
				const before = await testDb
					.select({ id: roleSlots.id, status: roleSlots.status })
					.from(roleSlots)
					.where(eq(roleSlots.meetingId, seed.meetingId));

				const res = await handleMcpRequest(
					mcpRequest(
						toolsCall("assign_roles", {
							meetingId: seed.meetingId,
							assignments: [{ slotId: seed.slotId, memberId: seed.memberId }],
						}),
						{ token: await signedWith(overrides) },
					),
				);
				expect(res.status).toBe(401);
				expect(res.headers.get("www-authenticate")).toContain(
					"resource_metadata=",
				);

				const after = await testDb
					.select({ id: roleSlots.id, status: roleSlots.status })
					.from(roleSlots)
					.where(eq(roleSlots.meetingId, seed.meetingId));
				expect(after).toEqual(before);
			});
		}

		it("401s an access token whose user has since been deleted", async () => {
			// A signed JWT outlives its user until it expires; the FK cascade that
			// makes this unreachable for a `tmk_` token does nothing for it.
			const email = `oauth-gone-${SUFFIX}@example.com`;
			emails.add(email);
			const cookie = await oauth.signInCookie(loaded, email);
			// An officer, so the approval that mints the token is allowed (#852).
			await oauth.joinClub(loaded, cookie, seed.clubId);
			const accessToken = await oauth.mintAccessToken(loaded, client, cookie);
			expect((await whoami(accessToken)).status).toBe(200);

			await testDb.delete(user).where(eq(user.email, email));
			const res = await whoami(accessToken);
			expect(res.status).toBe(401);
			expect(res.headers.get("www-authenticate")).toContain(
				"resource_metadata=",
			);
		});

		// --- AC6: no api_tokens write ----------------------------------------

		it("does NOT stamp any api_tokens row on an OAuth call", async () => {
			const personal = await mintPersonalToken(seed.adminUserId);
			const accessToken = await accessTokenFor("admin", seed.adminUserId);

			const r = await readToolResult(await whoami(accessToken));
			expect(r.isError).toBe(false);

			const rows = await testDb
				.select({ lastUsedAt: apiTokens.lastUsedAt })
				.from(apiTokens)
				.where(eq(apiTokens.userId, seed.adminUserId));
			expect(rows).toEqual([{ lastUsedAt: null }]);

			// …and the personal token, used, still is — so the assertion above is
			// about which credential was presented, not a broken stamp.
			await whoami(personal);
			const [stamped] = await testDb
				.select({ lastUsedAt: apiTokens.lastUsedAt })
				.from(apiTokens)
				.where(eq(apiTokens.tokenHash, hashApiToken(personal)));
			expect(stamped?.lastUsedAt).toBeInstanceOf(Date);
		});

		// --- AC5a: every 401 says where to authorize -------------------------

		it("every 401 carries a WWW-Authenticate challenge naming metadata that resolves", async () => {
			const cookie = await realSessionCookie(seed.adminUserId);
			const cases: [string, Request][] = [
				["no credential", mcpRequest(toolsCall("whoami"))],
				[
					"a session cookie and no credential",
					mcpRequest(toolsCall("whoami"), { cookie }),
				],
				[
					"a malformed OAuth token",
					mcpRequest(toolsCall("whoami"), { token: "not.a.jwt" }),
				],
				[
					"an unknown tmk_ token",
					mcpRequest(toolsCall("whoami"), { token: "tmk_not_a_real_token" }),
				],
			];
			const challenges = new Set<string>();
			for (const [label, request] of cases) {
				const res = await handleMcpRequest(request);
				expect(res.status, label).toBe(401);
				const header = res.headers.get("www-authenticate");
				expect(header, `${label} had no WWW-Authenticate`).toMatch(
					/^Bearer resource_metadata="[^"]+"/,
				);
				challenges.add(header as string);
			}
			// One value across both branches: the `tmk_` refusal is built in this
			// repo (`oauth-claims.ts`), the others by Better Auth, and a client
			// that reads them must not be told two different things.
			expect([...challenges]).toHaveLength(1);

			// Fetch the URL the challenge names, through the same root route
			// production serves it on. A challenge pointing at a 404 is how a
			// connector dead-ends with no diagnosis.
			const url = /resource_metadata="([^"]+)"/.exec(
				[...challenges][0] ?? "",
			)?.[1];
			expect(url).toBe(
				`${oauth.TEST_ORIGIN}/.well-known/oauth-protected-resource/api/mcp`,
			);
			const { serveWellKnownDiscovery } = await import(
				"#/lib/well-known-forward"
			);
			const doc = await serveWellKnownDiscovery(
				new Request(url as string),
				loaded.handler,
			);
			expect(doc.status).toBe(200);
			expect((await doc.json()).resource).toBe(oauth.TEST_RESOURCE);
		});

		// --- a write, credited to the right member ---------------------------

		it("applies a write over OAuth and credits it to the token owner's membership", async () => {
			const accessToken = await accessTokenFor("admin", seed.adminUserId);
			const r = await readToolResult(
				await handleMcpRequest(
					mcpRequest(
						toolsCall("assign_roles", {
							meetingId: seed.meetingId,
							assignments: [{ slotId: seed.slotId, memberId: seed.memberId }],
						}),
						{ token: accessToken },
					),
				),
			);
			expect(r.isError, r.raw).toBe(false);

			const [slot] = await testDb
				.select({ assignedMemberId: roleSlots.assignedMemberId })
				.from(roleSlots)
				.where(eq(roleSlots.id, seed.slotId));
			expect(slot?.assignedMemberId).toBe(seed.memberId);

			const actors = await testDb
				.select({ actorMemberId: activityLog.actorMemberId })
				.from(activityLog)
				.where(
					and(
						eq(activityLog.clubId, seed.clubId),
						eq(activityLog.targetId, seed.slotId),
					),
				);
			expect(actors.length).toBeGreaterThan(0);
			expect(actors.every((a) => a.actorMemberId === seed.adminMemberId)).toBe(
				true,
			);
		});

		it("FORBIDs an OAuth token whose owner is no longer an officer, exactly as a tmk_ token would", async () => {
			// A plain member cannot approve a connection at all (#852; asserted in
			// `oauth-consent.integration.test.ts`). What remains reachable is a
			// grant approved while an officer whose term has since ended: the
			// token outlives the office, and every call must re-check it.
			const [term] = await testDb
				.insert(officerTerms)
				.values({ membershipId: seed.memberId, position: "secretary" })
				.returning({ id: officerTerms.id });
			const accessToken = await accessTokenFor("member", seed.memberUserId);
			const whileOfficer = await readToolResult(
				await handleMcpRequest(
					mcpRequest(toolsCall("list_meetings", { clubId: seed.clubId }), {
						token: accessToken,
					}),
				),
			);
			expect(whileOfficer.isError, whileOfficer.raw).toBe(false);

			await testDb
				.update(officerTerms)
				.set({ termEnd: new Date() })
				.where(eq(officerTerms.id, term?.id as string));
			const r = await readToolResult(
				await handleMcpRequest(
					mcpRequest(toolsCall("list_meetings", { clubId: seed.clubId }), {
						token: accessToken,
					}),
				),
			);
			expect(r.isError).toBe(true);
			expect(r.body).toMatchObject({ error: { code: "FORBIDDEN" } });
		});
	},
);
