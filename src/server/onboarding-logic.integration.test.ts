/**
 * DB-backed tests for the superadmin onboarding console logic (#182): the atomic
 * create-club transaction (club + standard role template + first admin), the
 * duplicate-club-number rejection/rollback, and the unclaimed-admin-email edit
 * (allowed while unlinked, refused once linked). Tests the plain `createX` /
 * `updateX` fns directly (the createServerFn wrappers need the Start runtime);
 * `#/db` is redirected to the test database.
 *
 * Run with:
 *   TEST_DATABASE_URL=postgresql://dev:dev@localhost:5432/tm_test \
 *     bunx vitest run src/server/onboarding-logic.integration.test.ts
 */
import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clubs, members, people, roleDefinitions, user } from "#/db/schema";
import {
	DEFAULT_CLUB_TIMEZONE,
	INVALID_TIMEZONE_MESSAGE,
} from "#/lib/club-timezone";
import { ROLE_TEMPLATE } from "#/lib/role-template";
import { cleanup, hasTestDb, testDb } from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const {
	createClubSchema,
	createClubWithAdmin,
	updateUnclaimedAdminEmail,
	listClubsForConsole,
	getClubConsoleDetail,
} = await import("./onboarding-logic");

describe.skipIf(!hasTestDb)("onboarding console (#182)", () => {
	// Track for teardown: cleanup(clubId, userIds) cascades the club and removes
	// the people its members belonged to + any explicitly-created users.
	const createdClubs: string[] = [];
	const createdUsers: string[] = [];

	afterEach(async () => {
		for (const clubId of createdClubs) {
			await cleanup(clubId, createdUsers);
		}
		createdClubs.length = 0;
		createdUsers.length = 0;
	});

	function uniqueNumber() {
		// Digits only: a club number is 1-8 digits since #944.
		return String(Math.floor(10_000_000 + Math.random() * 89_999_999));
	}

	/** 6 digits, so two zeros of padding still fit the 8-digit bound. */
	function shortNumber() {
		return String(Math.floor(100_000 + Math.random() * 899_999));
	}

	it("creates the club, the standard roles, and an unlinked admin membership atomically", async () => {
		const number = uniqueNumber();
		const res = await createClubWithAdmin({
			clubName: "Downtown Speakers",
			clubNumber: number,
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "Jamie Rivera",
			adminEmail: "jamie@example.com",
			timezone: DEFAULT_CLUB_TIMEZONE,
		});
		createdClubs.push(res.clubId);

		// Club row
		const [club] = await testDb
			.select()
			.from(clubs)
			.where(eq(clubs.id, res.clubId));
		expect(club.name).toBe("Downtown Speakers");
		expect(club.clubNumber).toBe(number);
		expect(club.slug.length).toBeGreaterThan(0);
		expect(club.slug).toBe(res.slug);

		// The standard role definitions (reused from ROLE_TEMPLATE)
		const defs = await testDb
			.select({ name: roleDefinitions.name })
			.from(roleDefinitions)
			.where(eq(roleDefinitions.clubId, res.clubId))
			.orderBy(asc(roleDefinitions.sortOrder));
		expect(defs.length).toBe(ROLE_TEMPLATE.length);
		expect(defs.map((d) => d.name)).toEqual(ROLE_TEMPLATE.map((r) => r.name));

		// First admin: a Person with user_id NULL + an admin/active membership
		const [person] = await testDb
			.select()
			.from(people)
			.where(eq(people.id, res.personId));
		expect(person.name).toBe("Jamie Rivera");
		expect(person.email).toBe("jamie@example.com");
		expect(person.userId).toBeNull();

		const memberRows = await testDb
			.select()
			.from(members)
			.where(eq(members.clubId, res.clubId));
		expect(memberRows.length).toBe(1);
		expect(memberRows[0].id).toBe(res.memberId);
		expect(memberRows[0].personId).toBe(res.personId);
		expect(memberRows[0].clubRole).toBe("admin");
		expect(memberRows[0].status).toBe("active");
	});

	it("derives a unique slug, suffixing on collision", async () => {
		const a = await createClubWithAdmin({
			clubName: "Sunrise Club",
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "A Admin",
			adminEmail: "a@example.com",
			timezone: DEFAULT_CLUB_TIMEZONE,
		});
		createdClubs.push(a.clubId);
		const b = await createClubWithAdmin({
			clubName: "Sunrise Club",
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "B Admin",
			adminEmail: "b@example.com",
			timezone: DEFAULT_CLUB_TIMEZONE,
		});
		createdClubs.push(b.clubId);

		expect(a.slug).toBe("sunrise-club");
		expect(b.slug).toBe("sunrise-club-2");
	});

	it("rejects a duplicate club number and writes nothing (transaction rolls back)", async () => {
		const number = uniqueNumber();
		// PER-RUN names, and the reason is the two assertions at the bottom.
		//
		// Both are ABSENCE assertions over an UNSCOPED select on a shared table,
		// and vitest runs test FILES in parallel against one `tm_test` — so a
		// literal name here is answered by whatever any other suite has in flight.
		// `pathways-sync.integration.test.ts` seeds a club named exactly
		// "Second Club", and this case failed on it: the rollback worked, the
		// select found the other file's row, and the failure pointed at this
		// transaction. MEASURED — one red in a full run, green on the next two.
		//
		// An absence assertion cannot be scoped by id (the whole claim is that no
		// row was created), so the value itself has to be one nothing else can
		// produce. Do not tidy these back to literals.
		const run = randomUUID().slice(0, 8);
		const secondName = `Second Club ${run}`;
		const secondEmail = `second-${run}@example.com`;

		const first = await createClubWithAdmin({
			clubName: `First Club ${run}`,
			clubNumber: number,
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "First Admin",
			adminEmail: `first-${run}@example.com`,
			timezone: DEFAULT_CLUB_TIMEZONE,
		});
		createdClubs.push(first.clubId);

		await expect(
			createClubWithAdmin({
				clubName: secondName,
				clubNumber: number, // duplicate
				charteredAt: "2020-01-01", // a chartered club states it (#944)
				adminName: "Second Admin",
				adminEmail: secondEmail,
				timezone: DEFAULT_CLUB_TIMEZONE,
			}),
		).rejects.toThrow(/already exists/i);

		// No partial writes: neither the second club nor its admin person exist.
		const secondClub = await testDb
			.select({ id: clubs.id })
			.from(clubs)
			.where(eq(clubs.name, secondName));
		expect(secondClub.length).toBe(0);
		const orphanPerson = await testDb
			.select({ id: people.id })
			.from(people)
			.where(eq(people.email, secondEmail));
		expect(orphanPerson.length).toBe(0);
	});

	// protects=a padded club number cannot slip past the duplicate check and create a second club;
	// fails_when=00004896 is accepted while 4896 exists (or any row is written);
	// no_claim=goes through createClubSchema.parse like the server fn does; the HTTP layer is not exercised.
	it("refuses a padded duplicate of an existing club number and writes nothing (#1751)", async () => {
		const number = shortNumber();
		const run = randomUUID().slice(0, 8);
		const secondName = `Padded Club ${run}`;
		const first = await createClubWithAdmin(
			createClubSchema.parse({
				clubName: `Unpadded Club ${run}`,
				clubNumber: number,
				charteredAt: "2020-01-01",
				adminName: "First Admin",
				adminEmail: `first-${run}@example.com`,
				timezone: DEFAULT_CLUB_TIMEZONE,
			}),
		);
		createdClubs.push(first.clubId);

		await expect(
			createClubWithAdmin(
				createClubSchema.parse({
					clubName: secondName,
					clubNumber: `00${number}`,
					charteredAt: "2020-01-01",
					adminName: "Second Admin",
					adminEmail: `second-${run}@example.com`,
					timezone: DEFAULT_CLUB_TIMEZONE,
				}),
			),
		).rejects.toThrow(`A club with number ${number} already exists.`);
		const rows = await testDb
			.select({ id: clubs.id })
			.from(clubs)
			.where(eq(clubs.name, secondName));
		expect(rows.length).toBe(0);
		const orphanPerson = await testDb
			.select({ id: people.id })
			.from(people)
			.where(eq(people.email, `second-${run}@example.com`));
		expect(orphanPerson.length).toBe(0);
	});

	// protects=clubs.club_number holds the unpadded digits after a console create;
	// fails_when=the stored value keeps its leading zeros;
	// no_claim=none beyond protects.
	it("stores a padded club number unpadded (#1751)", async () => {
		const number = shortNumber();
		const run = randomUUID().slice(0, 8);
		const res = await createClubWithAdmin(
			createClubSchema.parse({
				clubName: `Stored Club ${run}`,
				clubNumber: `00${number}`,
				charteredAt: "2020-01-01",
				adminName: "Admin",
				adminEmail: `stored-${run}@example.com`,
				timezone: DEFAULT_CLUB_TIMEZONE,
			}),
		);
		createdClubs.push(res.clubId);
		const [row] = await testDb
			.select({ clubNumber: clubs.clubNumber })
			.from(clubs)
			.where(eq(clubs.id, res.clubId));
		expect(row.clubNumber).toBe(number);
	});

	it("allows editing the admin email while the Person is unlinked", async () => {
		const runId = randomUUID();
		const res = await createClubWithAdmin({
			clubName: "Editable Club",
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "Edit Me",
			adminEmail: `old-${runId}@test.example`,
			timezone: DEFAULT_CLUB_TIMEZONE,
		});
		createdClubs.push(res.clubId);

		const out = await updateUnclaimedAdminEmail({
			clubId: res.clubId,
			email: `new-${runId}@test.example`,
		});
		expect(out.ok).toBe(true);
		expect(out.personId).toBe(res.personId);

		const [person] = await testDb
			.select({ email: people.email })
			.from(people)
			.where(eq(people.id, res.personId));
		expect(person.email).toBe(`new-${runId}@test.example`);
	});

	it("the corrected admin email reaches the column sign-in actually matches", async () => {
		// This is the bootstrap repair, and since #756 the sign-in auto-link matches
		// `members.email`, not `people.email`. Writing only the Person row would
		// leave the surface looking like it worked while the admin still could not
		// get in — the exact silent half-failure this repo already shipped once on
		// the roster form. Driven to the observable rather than asserted on the
		// column, so a future re-keying of the match cannot quietly pass.
		const { linkPersonToUser } = await import("#/server/account-link-logic");
		const corrected = `corrected-${randomUUID()}@test.example`;
		const res = await createClubWithAdmin({
			clubName: "Bootstrap Club",
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "Typo Admin",
			adminEmail: `typo-${randomUUID()}@test.example`,
			timezone: DEFAULT_CLUB_TIMEZONE,
		});
		createdClubs.push(res.clubId);

		await updateUnclaimedAdminEmail({ clubId: res.clubId, email: corrected });

		const userId = randomUUID();
		await testDb.insert(user).values({
			id: userId,
			name: "Typo Admin",
			email: corrected,
			emailVerified: true,
		});
		createdUsers.push(userId);

		expect((await linkPersonToUser(userId)).linkedPersonIds).toEqual([
			res.personId,
		]);
	});

	it("the console shows the unclaimed admin's address (#907: the Person's)", async () => {
		// The repair surface must not go blank for exactly the rows it exists to
		// chase: `updateUnclaimedAdminEmail` sits on this screen and prefills it.
		const { listClubsForConsole, getClubConsoleDetail } = await import(
			"#/server/onboarding-logic"
		);
		const addr = `console-${randomUUID()}@test.example`;
		const res = await createClubWithAdmin({
			clubName: "Console Club",
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "Unclaimed Admin",
			adminEmail: addr,
			timezone: DEFAULT_CLUB_TIMEZONE,
		});
		createdClubs.push(res.clubId);

		const detail = await getClubConsoleDetail(res.clubId);
		expect(detail.firstAdmin?.email).toBe(addr);

		const listed = (await listClubsForConsole()).clubs.find(
			(c) => c.clubId === res.clubId,
		);
		expect(listed?.firstAdmin?.email).toBe(addr);
	});

	// protects=the console's first admin is the earliest ACTIVE admin, never an ended founder that still carries admin (#1340);
	// fails_when=firstAdminOf drops its status filter;
	// no_claim=the email repair itself.
	it("skips an ended founder when naming the first admin", async () => {
		const res = await createClubWithAdmin({
			clubName: "Founder Left",
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01",
			adminName: "Ended Founder",
			adminEmail: `founder-${randomUUID()}@test.example`,
			timezone: DEFAULT_CLUB_TIMEZONE,
		});
		createdClubs.push(res.clubId);
		const [founder] = await testDb
			.select({ id: members.id })
			.from(members)
			.where(eq(members.clubId, res.clubId));
		const [person] = await testDb
			.insert(people)
			.values({
				name: "Current Admin",
				email: `current-${randomUUID()}@test.example`,
			})
			.returning({ id: people.id });
		await testDb.insert(members).values({
			clubId: res.clubId,
			personId: person.id,
			name: "Current Admin",
			clubRole: "admin",
			status: "active",
		});
		await testDb
			.update(members)
			.set({ status: "former", endedAt: "2020-02-02" })
			.where(eq(members.id, founder.id));

		const detail = await getClubConsoleDetail(res.clubId);
		expect(detail.firstAdmin?.name).toBe("Current Admin");
	});

	// protects=the console LIST names the earliest ACTIVE admin too, never an ended founder still carrying admin (#1340);
	// fails_when=listClubsForConsole drops its status filter;
	// no_claim=the detail view.
	it("the console list skips an ended founder when naming the first admin", async () => {
		const { listClubsForConsole } = await import("#/server/onboarding-logic");
		const res = await createClubWithAdmin({
			clubName: "Founder Left List",
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01",
			adminName: "Ended Founder",
			adminEmail: `founder-${randomUUID()}@test.example`,
			timezone: DEFAULT_CLUB_TIMEZONE,
		});
		createdClubs.push(res.clubId);
		const [founder] = await testDb
			.select({ id: members.id })
			.from(members)
			.where(eq(members.clubId, res.clubId));
		const [person] = await testDb
			.insert(people)
			.values({
				name: "Current Admin",
				email: `current-${randomUUID()}@test.example`,
			})
			.returning({ id: people.id });
		await testDb.insert(members).values({
			clubId: res.clubId,
			personId: person.id,
			name: "Current Admin",
			clubRole: "admin",
			status: "active",
		});
		await testDb
			.update(members)
			.set({ status: "former", endedAt: "2020-02-02" })
			.where(eq(members.id, founder.id));

		const listed = (await listClubsForConsole()).clubs.find(
			(c) => c.clubId === res.clubId,
		);
		expect(listed?.firstAdmin?.name).toBe("Current Admin");
	});

	it("refuses the admin-email edit if the Person links mid-edit", async () => {
		// The check reads `admin.userId` outside the write's transaction, so the
		// predicate has to be in the STATEMENT too — otherwise a sign-in landing in
		// that window leaves a LINKED Person carrying a superadmin-typed address in
		// place of the one a magic link proved, from the one writer whose waiver
		// claims it is safe. Simulated by linking between the read and the write.
		const res = await createClubWithAdmin({
			clubName: "Racing Club",
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "Racing Admin",
			adminEmail: `race-${randomUUID()}@test.example`,
			timezone: DEFAULT_CLUB_TIMEZONE,
		});
		createdClubs.push(res.clubId);
		const userId = randomUUID();
		await testDb.insert(user).values({
			id: userId,
			name: "Racing Admin",
			email: `race-user-${randomUUID()}@test.example`,
			emailVerified: true,
		});
		createdUsers.push(userId);
		await testDb
			.update(people)
			.set({ userId })
			.where(eq(people.id, res.personId));

		await expect(
			updateUnclaimedAdminEmail({
				clubId: res.clubId,
				email: `hijack-${randomUUID()}@test.example`,
			}),
		).rejects.toThrow(/claimed/i);
	});

	it("refuses editing the admin email once the Person is linked", async () => {
		const res = await createClubWithAdmin({
			clubName: "Claimed Club",
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "Claimed Admin",
			adminEmail: "claimed@example.com",
			timezone: DEFAULT_CLUB_TIMEZONE,
		});
		createdClubs.push(res.clubId);

		// Link the admin Person to a real sign-in account (#188 does this on sign-in).
		const userId = randomUUID();
		await testDb.insert(user).values({
			id: userId,
			name: "Claimed Admin",
			email: `claimed-${userId}@test.example`,
			emailVerified: true,
		});
		createdUsers.push(userId);
		await testDb
			.update(people)
			.set({ userId })
			.where(eq(people.id, res.personId));

		await expect(
			updateUnclaimedAdminEmail({
				clubId: res.clubId,
				email: "hijack@example.com",
			}),
		).rejects.toThrow(/claimed/i);

		// Email is unchanged.
		const [person] = await testDb
			.select({ email: people.email })
			.from(people)
			.where(eq(people.id, res.personId));
		expect(person.email).toBe("claimed@example.com");
	});

	it("lists clubs with member count + first-admin link status", async () => {
		const res = await createClubWithAdmin({
			clubName: "Listed Club",
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "Listed Admin",
			adminEmail: "listed@example.com",
			timezone: DEFAULT_CLUB_TIMEZONE,
		});
		createdClubs.push(res.clubId);

		const list = await listClubsForConsole();
		const row = list.clubs.find((c) => c.clubId === res.clubId);
		expect(row).toBeTruthy();
		expect(row?.memberCount).toBe(1);
		expect(row?.firstAdmin?.name).toBe("Listed Admin");
		expect(row?.firstAdmin?.email).toBe("listed@example.com");
		expect(row?.firstAdmin?.linked).toBe(false);

		// Detail view exposes the Person id + claim status for the email edit.
		const detail = await getClubConsoleDetail(res.clubId);
		expect(detail.firstAdmin?.personId).toBe(res.personId);
		expect(detail.firstAdmin?.linked).toBe(false);
		expect(detail.memberCount).toBe(1);

		// Former and inactive memberships are not counted (#1328).
		for (const [i, status] of (["former", "inactive"] as const).entries()) {
			const [person] = await testDb
				.insert(people)
				.values({ name: `Gone ${i}` })
				.returning({ id: people.id });
			await testDb.insert(members).values({
				clubId: res.clubId,
				personId: person.id,
				name: `Gone ${i}`,
				status,
			});
		}
		const again = await listClubsForConsole();
		expect(again.clubs.find((c) => c.clubId === res.clubId)?.memberCount).toBe(
			1,
		);
		expect((await getClubConsoleDetail(res.clubId)).memberCount).toBe(1);
	});

	// #716/#670. The zone is picked at provisioning rather than left to the
	// column default, because correcting it after the club has meetings re-labels
	// every one of them and can break links already shared (`updateClubTimezone`).
	it("stores the provisioned time zone, and lists it in the console", async () => {
		const res = await createClubWithAdmin({
			clubName: "Pacific Club",
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "Pacific Admin",
			adminEmail: "pacific@example.com",
			timezone: "America/Los_Angeles",
		});
		createdClubs.push(res.clubId);

		const [club] = await testDb
			.select({ timezone: clubs.timezone })
			.from(clubs)
			.where(eq(clubs.id, res.clubId));
		expect(club.timezone).toBe("America/Los_Angeles");
		// Not the column default — a create that silently ignored the input would
		// still read back a plausible zone.
		expect(club.timezone).not.toBe(DEFAULT_CLUB_TIMEZONE);

		const listed = await listClubsForConsole();
		const row = listed.clubs.find((c) => c.clubId === res.clubId);
		expect(row?.timezone).toBe("America/Los_Angeles");

		// The create form's picker renders THIS list, not one the browser built —
		// see `ConsoleClubList.zones`. A payload that stopped carrying it would
		// send the route back to importing `CLUB_TIMEZONES` client-side.
		expect(listed.zones).toContain("America/Los_Angeles");
		expect(listed.zones).toContain(DEFAULT_CLUB_TIMEZONE);
		expect(listed.zones.length).toBeGreaterThan(100);
		expect(listed.defaultZone).toBe(DEFAULT_CLUB_TIMEZONE);
	});

	/**
	 * AC 1. `createClubWithAdmin` does NOT parse its own input — the guarantee
	 * lives entirely in `provisionClub`'s `.validator(createClubSchema.parse)`,
	 * which runs before the handler. A `createServerFn` cannot be invoked from
	 * vitest, so this composes the two halves exactly as that wrapper does.
	 *
	 * Composing them is what makes the three row assertions able to FAIL: they
	 * follow a call that would have written all three rows had the parse let it
	 * through (a dropped `timezone` field would fall back to the column default
	 * and provision the club happily). Asserting them after a bare
	 * `safeParse` — a pure function — cannot fail on any input.
	 */
	async function provision(input: unknown) {
		return createClubWithAdmin(createClubSchema.parse(input));
	}

	/** Run an attempt to completion and hand back its error, tracking the club for
	 *  teardown if it unexpectedly SUCCEEDED. Deliberately not
	 *  `rejects.toThrow`: that aborts the test on the rejection assertion, so the
	 *  three row assertions — the half AC 1 is actually about — would never run
	 *  on the regression they exist to catch. This way a schema that stops
	 *  rejecting fails on "no club row was written", which is the true finding. */
	async function attempt(input: unknown): Promise<unknown> {
		return provision(input).then(
			(res) => {
				createdClubs.push(res.clubId);
				return null;
			},
			(err: unknown) => err,
		);
	}

	it("rejects an unsupported time zone before any row is written", async () => {
		const clubName = `Mars Club ${randomUUID()}`;
		const adminEmail = `mars-${randomUUID()}@example.com`;
		const base = {
			clubName,
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "Mars Admin",
			adminEmail,
		};

		const unsupported = await attempt({ ...base, timezone: "Mars/Olympus" });
		// A MISSING zone takes the same path: the server fn is addressable with no
		// form and no client, so the console's <select> constrains nobody.
		const missing = await attempt(base);

		// AC 1's three tables. Nothing reached the transaction.
		const club = await testDb
			.select({ id: clubs.id })
			.from(clubs)
			.where(eq(clubs.name, clubName));
		expect(club, "a clubs row was written").toHaveLength(0);

		const person = await testDb
			.select({ id: people.id })
			.from(people)
			.where(eq(people.email, adminEmail));
		expect(person, "a people row was written").toHaveLength(0);

		const member = await testDb
			.select({ id: members.id })
			.from(members)
			.innerJoin(people, eq(people.id, members.personId))
			.where(eq(people.email, adminEmail));
		expect(member, "a members row was written").toHaveLength(0);

		// And both failed for the RIGHT reason, with the message AC 1 names —
		// otherwise a schema that rejected everything would satisfy the rows above.
		expect((unsupported as Error | null)?.message).toContain(
			INVALID_TIMEZONE_MESSAGE,
		);
		expect((missing as Error | null)?.message).toContain(
			INVALID_TIMEZONE_MESSAGE,
		);
	});

	it("accepts a supported zone through the same validator path", async () => {
		// The control for the case above: same composition, valid zone, and the
		// club IS provisioned — so the rejections are the schema's doing and not
		// `provision` being broken in some way that would reject anything.
		const res = await provision({
			clubName: `Valid Club ${randomUUID()}`,
			clubNumber: uniqueNumber(),
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "Valid Admin",
			adminEmail: `valid-${randomUUID()}@example.com`,
			timezone: "Europe/London",
		});
		createdClubs.push(res.clubId);

		const [club] = await testDb
			.select({ timezone: clubs.timezone })
			.from(clubs)
			.where(eq(clubs.id, res.clubId));
		expect(club.timezone).toBe("Europe/London");
	});
});

describe.skipIf(!hasTestDb)("createClubWithAdmin dedupe (Rule B)", () => {
	const clubIds: string[] = [];
	const personIds: string[] = [];

	beforeEach(() => {
		clubIds.length = 0;
		personIds.length = 0;
	});
	afterEach(async () => {
		for (const id of clubIds) await cleanup(id, []);
		for (const id of personIds)
			await testDb.delete(people).where(eq(people.id, id));
	});

	function input(
		over: Partial<import("#/server/onboarding-logic").CreateClubInput> = {},
	) {
		return {
			clubName: `C ${randomUUID()}`,
			clubNumber: String(Math.floor(10_000_000 + Math.random() * 89_999_999)),
			charteredAt: "2020-01-01", // a chartered club states it (#944)
			adminName: "Rasheed",
			adminEmail: `r-${randomUUID()}@x.io`,
			timezone: DEFAULT_CLUB_TIMEZONE,
			...over,
		};
	}

	it("creates a fresh Person when no email match exists", async () => {
		const res = await createClubWithAdmin(input());
		clubIds.push(res.clubId);
		personIds.push(res.personId);
		const [p] = await testDb
			.select()
			.from(people)
			.where(eq(people.id, res.personId));
		expect(p).toBeTruthy();
	});

	it("reuses an existing Person (one human, two memberships) on an email match", async () => {
		const email = `share-${randomUUID()}@x.io`;
		const first = await createClubWithAdmin(input({ adminEmail: email }));
		clubIds.push(first.clubId);
		personIds.push(first.personId);

		const second = await createClubWithAdmin(input({ adminEmail: email }));
		clubIds.push(second.clubId);

		expect(second.personId).toBe(first.personId);
		const rosterRows = await testDb
			.select({ id: members.id })
			.from(members)
			.where(eq(members.personId, first.personId));
		expect(rosterRows).toHaveLength(2);
	});
});
