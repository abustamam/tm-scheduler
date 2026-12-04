/**
 * DB-backed tests for `confirm_my_role` and `confirm_roles` (#1673), called with
 * real minted tokens.
 *
 * Card (shared): protects=a member's agent confirms a role THEY hold, and an
 * officer's agent relays another member's yes, through `confirmSlotCore` with a
 * connector proof; fails_when=a foreign member's token confirms someone else's
 * role, a non-officer or another club's officer relays one, a preview writes, a
 * changed slot is applied over, the officer arm writes a plan row, or a locked
 * meeting or archived club accepts the write; no_claim=tokens are minted
 * directly (no OAuth round trip); the app's own session confirm is covered by
 * `slots-confirm.integration.test.ts`.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	apiTokens,
	clubs,
	guests,
	meetingAttendancePlan,
	meetings,
	roleSlots,
} from "#/db/schema";
import { NO_PERMISSION_MESSAGE } from "#/lib/permission-message";
import { SIGN_IN_REQUIRED_MESSAGE } from "#/lib/write-proof";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

// A seam into the one point between `confirmSlotCore`'s grant and its write: the
// officer arm's last step is `isEffectiveAdmin`, so a hook that runs after it
// lands a concurrent change exactly in the race window. Passthrough when unset.
const raceHook = vi.hoisted(() => ({
	afterGrant: null as null | (() => Promise<void>),
	calls: 0,
}));
vi.mock("#/server/officers-logic", async (orig) => {
	const real = await orig<typeof import("#/server/officers-logic")>();
	return {
		...real,
		isEffectiveAdmin: async (
			...a: Parameters<typeof real.isEffectiveAdmin>
		) => {
			const r = await real.isEffectiveAdmin(...a);
			raceHook.calls++;
			await raceHook.afterGrant?.();
			return r;
		},
	};
});

const { confirmMyRoleTool } = await import(
	"#/server/mcp/tools/confirm-my-role"
);
const { confirmRolesTool } = await import("#/server/mcp/tools/confirm-roles");
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { McpError } = await import("#/server/mcp/errors");
const { connectorOfficerActor } = await import("#/server/availability-logic");
const { confirmSlotCore, SLOT_NO_LONGER_CLAIMED_MESSAGE } = await import(
	"#/server/slots-logic"
);

const seeded: SeededClub[] = [];
// The self arm's equivalent window: its transaction's first act, after the grant.
vi.mock("#/server/membership-merge-lock", async (orig) => {
	const real = await orig<typeof import("#/server/membership-merge-lock")>();
	return {
		...real,
		lockMembershipsAgainstMerge: async (
			...a: Parameters<typeof real.lockMembershipsAgainstMerge>
		) => {
			raceHook.calls++;
			await raceHook.afterGrant?.();
			return real.lockMembershipsAgainstMerge(...a);
		},
	};
});

afterEach(async () => {
	raceHook.afterGrant = null;
	raceHook.calls = 0;
	for (const s of seeded.splice(0).reverse()) {
		await cleanup(s.clubId, [s.adminUserId, s.memberUserId]);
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

type Preview = {
	plan: { confirm: { slotId: string; label: string }[] };
	planHash: string;
	blocking: { code: string; message: string }[];
};

const mine = (token: string, args: Record<string, unknown>) =>
	confirmMyRoleTool.handler(args, { rawToken: token, audience: "member" });
const relay = (token: string, args: Record<string, unknown>) =>
	confirmRolesTool.handler(args, { rawToken: token, audience: "officer" });

async function expectMcpError(p: Promise<unknown>, code: string) {
	const err = await p.then(
		() => null,
		(e: unknown) => e,
	);
	expect(err).toBeInstanceOf(McpError);
	expect((err as InstanceType<typeof McpError>).code).toBe(code);
	return err as InstanceType<typeof McpError>;
}

async function hold(
	s: SeededClub,
	memberId: string | null,
	status: "claimed" | "confirmed" | "open" = memberId ? "claimed" : "open",
) {
	await testDb
		.update(roleSlots)
		.set({ assignedMemberId: memberId, status })
		.where(eq(roleSlots.id, s.slotId));
}
/** A second Timer slot at the same meeting, claimed by `memberId`. */
async function addTimerSlot(s: SeededClub, memberId: string): Promise<string> {
	const [row] = await testDb
		.insert(roleSlots)
		.values({
			meetingId: s.meetingId,
			roleDefinitionId: s.roleDefinitionId,
			slotIndex: 1,
			status: "claimed",
			assignedMemberId: memberId,
		})
		.returning({ id: roleSlots.id });
	if (!row) throw new Error("no slot");
	return row.id;
}
async function slotRow(s: SeededClub) {
	const [row] = await testDb
		.select({ holder: roleSlots.assignedMemberId, status: roleSlots.status })
		.from(roleSlots)
		.where(eq(roleSlots.id, s.slotId));
	return row;
}
async function planRows(s: SeededClub) {
	return testDb
		.select({
			memberId: meetingAttendancePlan.memberId,
			status: meetingAttendancePlan.status,
		})
		.from(meetingAttendancePlan)
		.where(eq(meetingAttendancePlan.meetingId, s.meetingId));
}
async function claimLog(s: SeededClub) {
	const rows = await testDb
		.select({ actor: activityLog.actorMemberId, detail: activityLog.detail })
		.from(activityLog)
		.where(
			and(eq(activityLog.clubId, s.clubId), eq(activityLog.action, "claim")),
		);
	return rows.filter(
		(r) => (r.detail as { confirmed?: boolean } | null)?.confirmed === true,
	);
}

describe.skipIf(!hasTestDb)("confirm_my_role (#1673)", () => {
	it("previews without writing, then confirms the holder's own role and records the connector", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.memberUserId);
		const args = { meetingId: s.meetingId, role: "timer" };
		const p = (await mine(token, args)) as Preview;
		expect(p.blocking).toEqual([]);
		expect(p.plan.confirm).toEqual([{ slotId: s.slotId, label: "Timer" }]);
		expect(await slotRow(s)).toEqual({ holder: s.memberId, status: "claimed" });
		expect(await claimLog(s)).toEqual([]);

		await mine(token, { ...args, planHash: p.planHash });
		expect(await slotRow(s)).toEqual({
			holder: s.memberId,
			status: "confirmed",
		});
		expect(await planRows(s)).toEqual([
			{ memberId: s.memberId, status: "coming" },
		]);
		const rows = await claimLog(s);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.actor).toBe(s.memberId);
		expect(rows[0]?.detail).toMatchObject({
			grantedVia: "self",
			proof: "connector",
			via: "connector",
		});
	});

	it("a member confirming over their own not_coming flips both (#763)", async () => {
		const s = await club();
		await hold(s, s.memberId);
		await testDb.insert(meetingAttendancePlan).values({
			meetingId: s.meetingId,
			memberId: s.memberId,

			status: "not_coming",
		});
		const token = await tokenFor(s.memberUserId);
		const args = { meetingId: s.meetingId };
		const p = (await mine(token, args)) as Preview;
		await mine(token, { ...args, planHash: p.planHash });
		expect((await slotRow(s))?.status).toBe("confirmed");
		expect(await planRows(s)).toEqual([
			{ memberId: s.memberId, status: "coming" },
		]);
	});

	it("a role someone else holds is blocking, and nothing is written", async () => {
		const s = await club();
		await hold(s, s.adminMemberId);
		const token = await tokenFor(s.memberUserId);
		const p = (await mine(token, {
			meetingId: s.meetingId,
			role: "Timer",
		})) as Preview;
		expect(p.blocking.map((b) => b.code)).toEqual(["NOT_YOURS"]);
		await expectMcpError(
			Promise.resolve(
				mine(token, {
					meetingId: s.meetingId,
					role: "Timer",
					planHash: p.planHash,
				}),
			),
			"BLOCKED",
		);
		expect(await slotRow(s)).toEqual({
			holder: s.adminMemberId,
			status: "claimed",
		});
	});

	it("an already confirmed role is blocking: nothing to confirm", async () => {
		const s = await club();
		await hold(s, s.memberId, "confirmed");
		const token = await tokenFor(s.memberUserId);
		const p = (await mine(token, { meetingId: s.meetingId })) as Preview;
		expect(p.blocking.map((b) => b.code)).toEqual(["NOTHING_TO_CONFIRM"]);
	});

	it("the slot moving to another holder between preview and apply is PLAN_STALE and confirms nothing", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.memberUserId);
		const args = { meetingId: s.meetingId, role: "Timer" };
		const p = (await mine(token, args)) as Preview;
		await hold(s, s.adminMemberId);
		await expectMcpError(
			Promise.resolve(mine(token, { ...args, planHash: p.planHash })),
			"PLAN_STALE",
		);
		expect(await slotRow(s)).toEqual({
			holder: s.adminMemberId,
			status: "claimed",
		});
		expect(await claimLog(s)).toEqual([]);
	});

	it("a released slot between preview and apply is PLAN_STALE", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.memberUserId);
		const args = { meetingId: s.meetingId };
		const p = (await mine(token, args)) as Preview;
		await hold(s, null);
		await expectMcpError(
			Promise.resolve(mine(token, { ...args, planHash: p.planHash })),
			"PLAN_STALE",
		);
		expect((await slotRow(s))?.status).toBe("open");
	});

	it("a reassignment between the grant and the write is PLAN_STALE (the LOST_RACE arm)", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.memberUserId);
		const args = { meetingId: s.meetingId, role: "Timer" };
		const p = (await mine(token, args)) as Preview;
		raceHook.afterGrant = () => hold(s, s.adminMemberId);
		await expectMcpError(
			Promise.resolve(mine(token, { ...args, planHash: p.planHash })),
			"PLAN_STALE",
		);
		expect(raceHook.calls).toBeGreaterThan(0);
		expect(await slotRow(s)).toEqual({
			holder: s.adminMemberId,
			status: "claimed",
		});
		expect(await planRows(s)).toEqual([]);
	});

	it("completed and cancelled meetings are LOCKED; an archived club is ARCHIVED", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.memberUserId);
		const args = { meetingId: s.meetingId, role: "Timer" };
		const p = (await mine(token, args)) as Preview;
		for (const status of ["completed", "cancelled"] as const) {
			await testDb
				.update(meetings)
				.set({ status })
				.where(eq(meetings.id, s.meetingId));
			await expectMcpError(
				Promise.resolve(mine(token, { ...args, planHash: p.planHash })),
				"LOCKED",
			);
		}
		await testDb
			.update(meetings)
			.set({ status: "scheduled" })
			.where(eq(meetings.id, s.meetingId));
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, s.clubId));
		await expectMcpError(
			Promise.resolve(mine(token, { ...args, planHash: p.planHash })),
			"ARCHIVED",
		);
		expect((await slotRow(s))?.status).toBe("claimed");
	});
});

describe.skipIf(!hasTestDb)("confirm_roles (#1673)", () => {
	it("an officer relays a member's yes: no plan row, grantedVia officer, via connector", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.adminUserId);
		const args = {
			meetingId: s.meetingId,
			items: [{ memberId: s.memberId, role: "Timer" }],
		};
		const p = (await relay(token, args)) as Preview & {
			plan: { confirm: { holder: { memberId: string; name: string } }[] };
		};
		expect(p.blocking).toEqual([]);
		expect(p.plan.confirm[0]?.holder).toEqual({
			memberId: s.memberId,
			name: "Member User",
		});
		expect(await slotRow(s)).toEqual({ holder: s.memberId, status: "claimed" });

		await relay(token, { ...args, planHash: p.planHash });
		expect(await slotRow(s)).toEqual({
			holder: s.memberId,
			status: "confirmed",
		});
		expect(await planRows(s)).toEqual([]);
		const rows = await claimLog(s);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.actor).toBe(s.adminMemberId);
		expect(rows[0]?.detail).toMatchObject({
			grantedVia: "officer",
			proof: "connector",
			via: "connector",
		});
	});

	it("a slotId item works, and an open or confirmed slot is blocking", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.adminUserId);
		const ok = (await relay(token, {
			meetingId: s.meetingId,
			items: [{ slotId: s.slotId }],
		})) as Preview;
		expect(ok.blocking).toEqual([]);
		for (const status of ["confirmed", "open"] as const) {
			await hold(s, status === "open" ? null : s.memberId, status);
			const p = (await relay(token, {
				meetingId: s.meetingId,
				items: [{ slotId: s.slotId }],
			})) as Preview;
			expect(p.blocking.map((b) => b.code)).toEqual(["NOT_CLAIMED"]);
		}
	});

	it("a plain member's token is FORBIDDEN", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.memberUserId);
		await expectMcpError(
			Promise.resolve(
				relay(token, {
					meetingId: s.meetingId,
					items: [{ slotId: s.slotId }],
				}),
			),
			"FORBIDDEN",
		);
		expect((await slotRow(s))?.status).toBe("claimed");
	});

	it("an officer of club A is FORBIDDEN on a club B meeting", async () => {
		const a = await club();
		const b = await club();
		await hold(b, b.memberId);
		const token = await tokenFor(a.adminUserId);
		await expectMcpError(
			Promise.resolve(
				relay(token, {
					meetingId: b.meetingId,
					items: [{ slotId: b.slotId }],
				}),
			),
			"FORBIDDEN",
		);
		expect((await slotRow(b))?.status).toBe("claimed");
	});

	it("the core itself refuses another club's officer actor (not just the tool)", async () => {
		const a = await club();
		const b = await club();
		await hold(b, b.memberId);
		await expect(
			confirmSlotCore({
				slotId: b.slotId,
				sessionUserId: null,
				selfMemberId: null,
				proof: "connector",
				connectorOfficer: connectorOfficerActor("admin", a.adminMemberId),
			}),
		).rejects.toThrow(NO_PERMISSION_MESSAGE);
		expect((await slotRow(b))?.status).toBe("claimed");
	});

	it("the core refuses a connector proof with no officer actor and no holder", async () => {
		const s = await club();
		await hold(s, s.memberId);
		await expect(
			confirmSlotCore({
				slotId: s.slotId,
				sessionUserId: null,
				selfMemberId: null,
				proof: "connector",
			}),
		).rejects.toThrow(SIGN_IN_REQUIRED_MESSAGE);
		expect((await slotRow(s))?.status).toBe("claimed");
	});

	it("core level: a reassignment landing between the grant and the write confirms nothing", async () => {
		const s = await club();
		await hold(s, s.memberId);
		raceHook.afterGrant = () => hold(s, s.adminMemberId);
		await expect(
			confirmSlotCore({
				slotId: s.slotId,
				sessionUserId: null,
				selfMemberId: null,
				proof: "connector",
				connectorOfficer: connectorOfficerActor("admin", s.adminMemberId),
				expectedHolderMemberId: s.memberId,
			}),
		).rejects.toThrow(SLOT_NO_LONGER_CLAIMED_MESSAGE);
		expect(raceHook.calls).toBe(1);
		expect(await slotRow(s)).toEqual({
			holder: s.adminMemberId,
			status: "claimed",
		});
		expect(await claimLog(s)).toEqual([]);
	});

	it("an item naming a member who holds nothing is NOT_HELD", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.adminUserId);
		const none = (await relay(token, {
			meetingId: s.meetingId,
			items: [{ memberId: s.adminMemberId, role: "Timer" }],
		})) as Preview;
		expect(none.blocking.map((b) => b.code)).toEqual(["NOT_HELD"]);
	});

	it("an unknown slotId, a duplicated slot and a member holding two of the role are blocking", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const second = await addTimerSlot(s, s.memberId);
		const token = await tokenFor(s.adminUserId);
		const none = (await relay(token, {
			meetingId: s.meetingId,
			items: [{ slotId: randomUUID() }],
		})) as Preview;
		expect(none.blocking.map((b) => b.code)).toEqual(["NO_SUCH_SLOT"]);
		const dup = (await relay(token, {
			meetingId: s.meetingId,
			items: [{ slotId: s.slotId }, { slotId: s.slotId }],
		})) as Preview;
		expect(dup.blocking.map((b) => b.code)).toEqual(["DUPLICATE_ITEM"]);
		const amb = (await relay(token, {
			meetingId: s.meetingId,
			items: [{ memberId: s.memberId, role: "Timer" }],
		})) as Preview;
		expect(amb.blocking.map((b) => b.code)).toEqual(["AMBIGUOUS_SLOT"]);
		expect(amb.blocking[0]?.message).toContain(s.slotId);
		expect(amb.blocking[0]?.message).toContain(second);
	});

	it("a guest-held role is GUEST_HELD, with no guest detail", async () => {
		const s = await club();
		const guest = await withGuestPerson({
			clubId: s.clubId,
			name: "Zelda Guestwoman",
		});
		const [g] = await testDb
			.insert(guests)
			.values(guest)
			.returning({ id: guests.id });
		await testDb
			.update(roleSlots)
			.set({
				assignedMemberId: null,
				assignedGuestId: g?.id ?? null,
				status: "claimed",
			})
			.where(eq(roleSlots.id, s.slotId));
		const token = await tokenFor(s.adminUserId);
		const p = (await relay(token, {
			meetingId: s.meetingId,
			items: [{ slotId: s.slotId }],
		})) as Preview;
		expect(p.blocking.map((b) => b.code)).toEqual(["GUEST_HELD"]);
		expect(p.blocking[0]?.message).not.toContain("Zelda");
		expect(p.blocking[0]?.message).not.toContain("only a claimed role");
	});

	it("a holder who is not coming is a non-blocking warning naming them and the role, and the relay still applies", async () => {
		const s = await club();
		await hold(s, s.memberId);
		await testDb.insert(meetingAttendancePlan).values({
			meetingId: s.meetingId,
			memberId: s.memberId,
			status: "not_coming",
		});
		const token = await tokenFor(s.adminUserId);
		const args = { meetingId: s.meetingId, items: [{ slotId: s.slotId }] };
		const p = (await relay(token, args)) as Preview & {
			warnings: { code: string; message: string }[];
		};
		expect(p.blocking).toEqual([]);
		expect(p.warnings.map((w) => w.code)).toEqual(["HOLDER_NOT_COMING"]);
		expect(p.warnings[0]?.message).toContain("Member User");
		expect(p.warnings[0]?.message).toContain("Timer");
		await relay(token, { ...args, planHash: p.planHash });
		expect((await slotRow(s))?.status).toBe("confirmed");
		expect(await planRows(s)).toEqual([
			{ memberId: s.memberId, status: "not_coming" },
		]);
	});

	it("an officer-arm reassignment between the grant and the write is PLAN_STALE (the LOST_RACE arm)", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.adminUserId);
		const args = { meetingId: s.meetingId, items: [{ slotId: s.slotId }] };
		const p = (await relay(token, args)) as Preview;
		raceHook.afterGrant = () => hold(s, s.adminMemberId);
		await expectMcpError(
			Promise.resolve(relay(token, { ...args, planHash: p.planHash })),
			"PLAN_STALE",
		);
		expect(raceHook.calls).toBeGreaterThan(0);
		expect(await slotRow(s)).toEqual({
			holder: s.adminMemberId,
			status: "claimed",
		});
		expect(await claimLog(s)).toEqual([]);
	});

	it("a 2-item apply whose second item fails leaves the first unconfirmed (all or nothing)", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const second = await addTimerSlot(s, s.memberId);
		const token = await tokenFor(s.adminUserId);
		const args = {
			meetingId: s.meetingId,
			items: [{ slotId: s.slotId }, { slotId: second }],
		};
		const p = (await relay(token, args)) as Preview;
		expect(p.blocking).toEqual([]);
		// Lands on the first core's grant, so the second item's write misses.
		raceHook.afterGrant = async () => {
			await testDb
				.update(roleSlots)
				.set({ assignedMemberId: s.adminMemberId })
				.where(eq(roleSlots.id, second));
		};
		await expectMcpError(
			Promise.resolve(relay(token, { ...args, planHash: p.planHash })),
			"PLAN_STALE",
		);
		expect(raceHook.calls).toBeGreaterThan(0);
		expect(await slotRow(s)).toEqual({ holder: s.memberId, status: "claimed" });
		expect(await claimLog(s)).toEqual([]);
		expect(await planRows(s)).toEqual([]);
	});

	it("the slot changing between preview and apply is PLAN_STALE", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.adminUserId);
		const args = { meetingId: s.meetingId, items: [{ slotId: s.slotId }] };
		const p = (await relay(token, args)) as Preview;
		await hold(s, s.adminMemberId);
		await expectMcpError(
			Promise.resolve(relay(token, { ...args, planHash: p.planHash })),
			"PLAN_STALE",
		);
		expect((await slotRow(s))?.status).toBe("claimed");
		expect(await claimLog(s)).toEqual([]);
	});

	it("an officer demoted between preview and apply writes nothing", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.adminUserId);
		const args = { meetingId: s.meetingId, items: [{ slotId: s.slotId }] };
		const p = (await relay(token, args)) as Preview;
		const { members } = await import("#/db/schema");
		await testDb
			.update(members)
			.set({ clubRole: "member" })
			.where(eq(members.id, s.adminMemberId));
		await expectMcpError(
			Promise.resolve(relay(token, { ...args, planHash: p.planHash })),
			"FORBIDDEN",
		);
		expect((await slotRow(s))?.status).toBe("claimed");
	});

	it("completed and cancelled meetings are LOCKED; an archived club is ARCHIVED", async () => {
		const s = await club();
		await hold(s, s.memberId);
		const token = await tokenFor(s.adminUserId);
		const args = { meetingId: s.meetingId, items: [{ slotId: s.slotId }] };
		const p = (await relay(token, args)) as Preview;
		for (const status of ["completed", "cancelled"] as const) {
			await testDb
				.update(meetings)
				.set({ status })
				.where(eq(meetings.id, s.meetingId));
			await expectMcpError(
				Promise.resolve(relay(token, { ...args, planHash: p.planHash })),
				"LOCKED",
			);
		}
		await testDb
			.update(meetings)
			.set({ status: "scheduled" })
			.where(eq(meetings.id, s.meetingId));
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, s.clubId));
		await expectMcpError(
			Promise.resolve(relay(token, { ...args, planHash: p.planHash })),
			"ARCHIVED",
		);
		expect((await slotRow(s))?.status).toBe("claimed");
	});
});
