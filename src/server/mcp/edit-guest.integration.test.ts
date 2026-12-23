/**
 * DB-backed tests for `edit_guest` (#1909).
 *
 * protects=the preview writes nothing and predicts both refusals that make
 * `applyUpdateGuest` roll the whole edit back; an apply needs the preview's hash
 * and writes exactly the listed fields; no response carries a stored email or
 * phone;
 * fails_when=an omitted field is cleared, a blocked edit writes the name, the
 * clash sentence drifts from the writer's, a changed address that masks the same
 * applies, another club's guest is reachable, or a member can call the tool;
 * no_claim=the writer's locks and contact rules, which
 * `guest-contact-on-person.integration.test.ts` owns.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiTokens, guests, members, people, user } from "#/db/schema";
import { GUEST_CONTACT_REFUSAL_MESSAGES } from "#/lib/guest-contact";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

// A seam for the race the tool's own hash check cannot see: `beforeApply` runs
// after that check and before the writer takes its locks.
const seam = vi.hoisted(() => ({
	beforeApply: null as null | (() => Promise<unknown>),
}));
vi.mock("#/server/guest-pipeline-logic", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("#/server/guest-pipeline-logic")>();
	return {
		...real,
		applyUpdateGuest: async (
			input: Parameters<typeof real.applyUpdateGuest>[0],
		) => {
			const hook = seam.beforeApply;
			seam.beforeApply = null;
			await hook?.();
			return real.applyUpdateGuest(input);
		},
	};
});

const { editGuestTool, NOTHING_TO_EDIT_MESSAGE, GUEST_NOT_FOUND_MESSAGE } =
	await import("#/server/mcp/tools/edit-guest");
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { NOT_OFFICER_MESSAGE } = await import("#/server/mcp/authz-logic");
const { applyUpdateGuest } = await import("#/server/guest-pipeline-logic");

const seeded: SeededClub[] = [];
const extraUsers: string[] = [];
afterEach(async () => {
	seam.beforeApply = null;
	for (const s of seeded.splice(0).reverse()) {
		await cleanup(s.clubId, [s.adminUserId, s.memberUserId]);
	}
	if (extraUsers.length > 0) {
		await testDb.delete(user).where(inArray(user.id, extraUsers.splice(0)));
	}
});

async function club(): Promise<SeededClub> {
	const s = await seedClub();
	seeded.push(s);
	return s;
}

async function tokenFor(userId: string): Promise<string> {
	const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
	await testDb
		.insert(apiTokens)
		.values({ userId, tokenHash: hashApiToken(raw), name: "test" });
	return raw;
}

/** Per-run addresses, so a parallel or earlier run cannot collide. */
const addr = (local: string) => `${local}.${randomUUID().slice(0, 8)}@x.test`;
const num = () =>
	`+1555${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;

async function addGuest(
	clubId: string,
	over: {
		name?: string;
		preferredName?: string | null;
		email?: string | null;
		phone?: string | null;
	} = {},
) {
	const [g] = await testDb
		.insert(guests)
		.values(
			await withGuestPerson(
				{
					clubId,
					name: "Shavon Original",
					preferredName: "Shay",
					email: addr("orig"),
					phone: num(),
					...over,
				},
				testDb,
			),
		)
		.returning({ id: guests.id, personId: guests.personId });
	if (!g) throw new Error("seed guest failed");
	return g;
}

async function stored(guestId: string) {
	const [row] = await testDb
		.select({
			name: guests.name,
			preferredName: guests.preferredName,
			email: people.email,
			phone: people.phone,
		})
		.from(guests)
		.innerJoin(people, eq(people.id, guests.personId))
		.where(eq(guests.id, guestId));
	if (!row) throw new Error("no guest");
	return row;
}

async function setup() {
	const s = await club();
	const token = await tokenFor(s.adminUserId);
	const run = (input: Record<string, unknown>, as = token) =>
		editGuestTool.handler(
			{ clubId: s.clubId, ...input },
			{ rawToken: as, audience: editGuestTool.audience },
		) as Promise<Preview>;
	return { s, run };
}

interface Preview {
	applied: boolean;
	planHash: string;
	plan: {
		changes: { field: string; before: string | null; after: string | null }[];
		blocking: { code: string; message: string }[];
	};
	changed?: { field: string }[];
}

async function failure(p: Promise<unknown>) {
	try {
		await p;
	} catch (e) {
		return e as {
			code?: string;
			message: string;
			detail?: {
				planHash?: string;
				blocking?: { code: string; message: string }[];
			};
		};
	}
	throw new Error("expected a failure");
}

/** Preview then apply the same input. */
async function apply(
	run: (i: Record<string, unknown>) => Promise<Preview>,
	input: Record<string, unknown>,
) {
	const preview = await run(input);
	return run({ ...input, planHash: preview.planHash });
}

describe.skipIf(!hasTestDb)("edit_guest (#1909)", () => {
	it("previews without writing, then applies exactly the listed changes, masked", async () => {
		const { s, run } = await setup();
		const g = await addGuest(s.clubId);
		const before = await stored(g.id);
		const email = addr("siobhan");
		const phone = num();
		const input = {
			guestId: g.id,
			name: "Siobhan Fixed",
			preferredName: "Shiv",
			email,
			phone,
		};

		const preview = await run(input);
		expect(preview.applied).toBe(false);
		expect(preview.plan.blocking).toEqual([]);
		expect(preview.plan.changes.map((c) => c.field)).toEqual([
			"name",
			"preferredName",
			"email",
			"phone",
		]);
		expect(preview.plan.changes[0]).toEqual({
			field: "name",
			before: "Shavon Original",
			after: "Siobhan Fixed",
		});
		expect(preview.plan.changes[2]).toEqual({
			field: "email",
			before: "o•••@x.test",
			after: "s•••@x.test",
		});
		expect(preview.plan.changes[3]?.after).toBe(`•••-${phone.slice(-4)}`);
		expect(await stored(g.id)).toEqual(before);

		const done = await run({ ...input, planHash: preview.planHash });
		expect(done.applied).toBe(true);
		expect(await stored(g.id)).toEqual({
			name: "Siobhan Fixed",
			preferredName: "Shiv",
			email,
			phone,
		});
		for (const body of [preview, done]) {
			const raw = JSON.stringify(body);
			for (const secret of [before.email, before.phone, email, phone]) {
				expect(raw).not.toContain(secret);
			}
		}
	});

	it("leaves every omitted field alone", async () => {
		const { s, run } = await setup();
		const g = await addGuest(s.clubId);
		const before = await stored(g.id);

		await apply(run, { guestId: g.id, name: "Renamed Only" });
		expect(await stored(g.id)).toEqual({ ...before, name: "Renamed Only" });

		const email = addr("only");
		await apply(run, { guestId: g.id, email });
		expect(await stored(g.id)).toEqual({
			...before,
			name: "Renamed Only",
			email,
		});
	});

	it.each([
		["preferredName", null],
		["preferredName", "  "],
		["email", null],
		["email", ""],
		["phone", null],
		["phone", " "],
	] as const)("clears %s with %j and nothing else", async (field, value) => {
		const { s, run } = await setup();
		const g = await addGuest(s.clubId);
		const before = await stored(g.id);
		await apply(run, { guestId: g.id, [field]: value });
		expect(await stored(g.id)).toEqual({ ...before, [field]: null });
	});

	it.each([
		[{ name: "   " }, /name: A guest name is required\./],
		[{ email: "not-an-address" }, /email:/],
		[{}, new RegExp(NOTHING_TO_EDIT_MESSAGE.slice(0, 20))],
	])("refuses %j as VALIDATION and writes nothing", async (fields, message) => {
		const { s, run } = await setup();
		const g = await addGuest(s.clubId);
		const before = await stored(g.id);
		const err = await failure(run({ guestId: g.id, ...fields }));
		expect(err.code).toBe("VALIDATION");
		expect(err.message).toMatch(message);
		expect(await stored(g.id)).toEqual(before);
	});

	it.each([
		"signed_in",
		"member_here",
	] as const)("blocks a contact change for a %s guest, name included; a name-only edit works", async (why) => {
		const { s, run } = await setup();
		const g = await addGuest(s.clubId);
		if (why === "signed_in") {
			const id = randomUUID();
			await testDb.insert(user).values({
				id,
				name: "U",
				email: `u-${id}@test.example`,
				emailVerified: true,
			});
			extraUsers.push(id);
			await testDb
				.update(people)
				.set({ userId: id })
				.where(eq(people.id, g.personId));
		} else {
			await testDb
				.insert(members)
				.values({ clubId: s.clubId, personId: g.personId, name: "M" });
		}
		const before = await stored(g.id);
		const input = { guestId: g.id, name: "New Name", email: addr("new") };
		const blocking = [
			{
				code: "CONTACT_LOCKED",
				message: GUEST_CONTACT_REFUSAL_MESSAGES[why],
			},
		];

		const preview = await run(input);
		expect(preview.plan.blocking).toEqual(blocking);
		const err = await failure(run({ ...input, planHash: preview.planHash }));
		expect(err.code).toBe("BLOCKED");
		expect(err.detail?.blocking).toEqual(blocking);
		expect(await stored(g.id)).toEqual(before);

		await apply(run, { guestId: g.id, name: "New Name" });
		expect(await stored(g.id)).toEqual({ ...before, name: "New Name" });
	});

	it.each([
		"email",
		"phone",
	] as const)("blocks a %s another guest holds, in the writer's own sentence", async (field) => {
		const { s, run } = await setup();
		const g = await addGuest(s.clubId);
		const shared = field === "email" ? addr("taken") : num();
		await addGuest(s.clubId, {
			name: "Shavon Original",
			[field]: shared,
		});
		const before = await stored(g.id);
		const input = { guestId: g.id, [field]: shared };

		const preview = await run(input);
		// What the app itself says, so the tool's copy cannot drift from it.
		const thrown = await failure(
			applyUpdateGuest({
				clubId: s.clubId,
				guestId: g.id,
				name: before.name,
				preferredName: before.preferredName,
				[field]: shared,
			}),
		);
		expect(preview.plan.blocking).toEqual([
			{ code: "CONTACT_IN_USE", message: thrown.message },
		]);
		expect(JSON.stringify(preview)).not.toContain(shared);
		const err = await failure(run({ ...input, planHash: preview.planHash }));
		expect(err.code).toBe("BLOCKED");
		expect(await stored(g.id)).toEqual(before);
	});

	it("is PLAN_STALE when the guest changed, even where the mask did not", async () => {
		const { s, run } = await setup();
		const g = await addGuest(s.clubId, { email: "aaa@x.test" });
		const input = { guestId: g.id, email: addr("next") };
		const preview = await run(input);

		await testDb
			.update(people)
			.set({ email: "abb@x.test" })
			.where(eq(people.id, g.personId));
		const err = await failure(run({ ...input, planHash: preview.planHash }));
		expect(err.code).toBe("PLAN_STALE");
		expect(err.detail?.planHash).not.toBe(preview.planHash);
		expect((await stored(g.id)).email).toBe("abb@x.test");
	});

	it("is PLAN_STALE when the requested address differs under the same mask", async () => {
		const { s, run } = await setup();
		const g = await addGuest(s.clubId);
		const before = await stored(g.id);
		const preview = await run({ guestId: g.id, email: addr("sam") });
		const err = await failure(
			run({
				guestId: g.id,
				email: addr("sue"),
				planHash: preview.planHash,
			}),
		);
		expect(err.code).toBe("PLAN_STALE");
		expect(await stored(g.id)).toEqual(before);
	});

	it("reports a contact locked after the hash check as PLAN_STALE and writes nothing", async () => {
		const { s, run } = await setup();
		const g = await addGuest(s.clubId);
		const before = await stored(g.id);
		const input = { guestId: g.id, name: "New Name", email: addr("new") };
		const preview = await run(input);
		seam.beforeApply = () =>
			testDb
				.insert(members)
				.values({ clubId: s.clubId, personId: g.personId, name: "M" });
		const err = await failure(run({ ...input, planHash: preview.planHash }));
		expect(err.code).toBe("PLAN_STALE");
		expect(await stored(g.id)).toEqual(before);
	});

	it("does not reach another club's guest", async () => {
		const { run } = await setup();
		const other = await club();
		const g = await addGuest(other.clubId);
		const before = await stored(g.id);
		const err = await failure(run({ guestId: g.id, name: "Stolen" }));
		expect(err).toMatchObject({
			code: "NOT_FOUND",
			message: GUEST_NOT_FOUND_MESSAGE,
		});
		expect(await stored(g.id)).toEqual(before);
	});

	it("refuses a member-level token", async () => {
		const { s, run } = await setup();
		const g = await addGuest(s.clubId);
		const err = await failure(
			run({ guestId: g.id, name: "Nope" }, await tokenFor(s.memberUserId)),
		);
		expect(err).toMatchObject({
			code: "FORBIDDEN",
			message: NOT_OFFICER_MESSAGE,
		});
	});
});
