/**
 * DB-backed tests for `set_my_speech_details` (#1571), called with a real minted
 * token.
 *
 * Card (shared): protects=a speaker sets the speech in a slot THEY hold, after
 * a preview, with the app's own save, and never a slot another member or a guest
 * holds, even when the slot changes hands between preview and apply;
 * fails_when=an omitted field is cleared, another holder's speech is written, a
 * preview writes, or the log row loses the caller or the connector proof;
 * no_claim=tokens are minted directly (no OAuth round trip).
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	apiTokens,
	guests,
	meetings,
	pathwaysPaths,
	pathwaysProjects,
	roleDefinitions,
	roleSlots,
	speeches,
} from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	seedPerson,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { setMySpeechDetailsTool } = await import(
	"#/server/mcp/tools/set-my-speech-details"
);
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { McpError } = await import("#/server/mcp/errors");
const {
	lockSpeakerSlotForDetails,
	saveSpeakerDetailsCore,
	SPEAKER_SLOT_NOT_YOURS_MESSAGE,
} = await import("#/server/slots-logic");

const seeded: SeededClub[] = [];
afterEach(async () => {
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
	plan: {
		slotLabel: string | null;
		speech: "stored" | "unlinked" | "none";
		changes: { field: string; before: unknown; after: unknown }[];
	};
	planHash: string;
	blocking: { code: string; message: string }[];
};

function call(token: string, args: Record<string, unknown>) {
	return setMySpeechDetailsTool.handler(args, {
		rawToken: token,
		audience: "member",
	});
}
const preview = (token: string, args: Record<string, unknown>) =>
	call(token, args) as Promise<Preview>;

/** Speaker slots in agenda order, held by `holder` (a member, a guest, or nobody). */
async function addSpeakerSlots(
	s: SeededClub,
	holders: ({ memberId: string } | { guestId: string } | null)[],
): Promise<string[]> {
	const [def] = await testDb
		.insert(roleDefinitions)
		.values({
			clubId: s.clubId,
			name: "Speaker",
			category: "speaker",
			isSpeakerRole: true,
			sortOrder: 5,
		})
		.returning({ id: roleDefinitions.id });
	const ids: string[] = [];
	for (const [i, h] of holders.entries()) {
		const [slot] = await testDb
			.insert(roleSlots)
			.values({
				meetingId: s.meetingId,
				roleDefinitionId: def?.id ?? "",
				slotIndex: i,
				status: h ? "claimed" : "open",
				assignedMemberId: h && "memberId" in h ? h.memberId : null,
				assignedGuestId: h && "guestId" in h ? h.guestId : null,
			})
			.returning({ id: roleSlots.id });
		ids.push(slot?.id ?? "");
	}
	return ids;
}

async function speechOf(slotId: string) {
	const [row] = await testDb
		.select({ speech: speeches })
		.from(roleSlots)
		.leftJoin(speeches, eq(speeches.id, roleSlots.speechId))
		.where(eq(roleSlots.id, slotId));
	return row?.speech ?? null;
}

async function expectMcpError(p: Promise<unknown>, code: string) {
	const err = await p.then(
		() => null,
		(e: unknown) => e,
	);
	expect(err).toBeInstanceOf(McpError);
	expect((err as InstanceType<typeof McpError>).code).toBe(code);
	return err as InstanceType<typeof McpError>;
}

/** Preview then apply the same input. */
async function set(token: string, args: Record<string, unknown>) {
	const p = await preview(token, args);
	return call(token, { ...args, planHash: p.planHash });
}

describe.skipIf(!hasTestDb)("set_my_speech_details (#1571)", () => {
	// Card: protects=preview writes nothing, apply writes the speech and one
	// meeting_edit row crediting the caller with before/after and the connector
	// proof; fails_when=the preview writes or the log row is not the caller's.
	it("previews each change, then applies it and logs the caller", async () => {
		const s = await club();
		const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
		const token = await tokenFor(s.memberUserId);
		const args = {
			meetingId: s.meetingId,
			speechTitle: "Ice Breaker",
			projectName: "Ice Breaker",
			minMinutes: 4,
			maxMinutes: 6,
		};
		const p = await preview(token, args);
		expect(p.blocking).toEqual([]);
		expect(p.plan.slotLabel).toBe("Speaker");
		expect(p.plan.changes).toEqual(
			expect.arrayContaining([
				{ field: "speechTitle", before: "TBA", after: "Ice Breaker" },
				{ field: "minMinutes", before: null, after: 4 },
			]),
		);
		expect(await speechOf(slotId ?? "")).toBeNull();

		await call(token, { ...args, planHash: p.planHash });
		expect(await speechOf(slotId ?? "")).toMatchObject({
			title: "Ice Breaker",
			projectName: "Ice Breaker",
			minMinutes: 4,
			maxMinutes: 6,
			personId: s.personId,
		});
		const [row] = (
			await testDb
				.select()
				.from(activityLog)
				.where(eq(activityLog.clubId, s.clubId))
		).filter((r) => r.action === "meeting_edit");
		expect(row?.actorMemberId).toBe(s.memberId);
		expect(row?.detail).toMatchObject({
			change: "speaker_details",
			slotId,
			proof: "connector",
			via: "connector",
			before: { title: null },
			after: { title: "Ice Breaker" },
		});
	});

	// Card: protects=omitted means unchanged; fails_when=a title-only call nulls
	// the project, timing, introduction or URL (the writer's default).
	it("a title-only call leaves everything else as it was", async () => {
		const s = await club();
		const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
		const token = await tokenFor(s.memberUserId);
		await set(token, {
			meetingId: s.meetingId,
			speechTitle: "First",
			introduction: "She is great.",
			pathwayPath: "Dynamic Leadership",
			projectName: "Ice Breaker",
			projectLevel: "Level 1",
			minMinutes: 5,
			maxMinutes: 7,
			presentationUrl: "https://example.com/slides",
		});
		const before = await speechOf(slotId ?? "");
		const p = await preview(token, {
			meetingId: s.meetingId,
			speechTitle: "Second",
		});
		expect(p.plan.changes.map((c) => c.field)).toEqual(["speechTitle"]);
		await call(token, {
			meetingId: s.meetingId,
			speechTitle: "Second",
			planHash: p.planHash,
		});
		expect(await speechOf(slotId ?? "")).toEqual({
			...before,
			title: "Second",
			updatedAt: expect.any(Date),
		});
	});

	it("null clears a field and nothing else", async () => {
		const s = await club();
		const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
		const token = await tokenFor(s.memberUserId);
		await set(token, {
			meetingId: s.meetingId,
			speechTitle: "T",
			introduction: "Intro",
			projectName: "P",
		});
		await set(token, { meetingId: s.meetingId, introduction: null });
		expect(await speechOf(slotId ?? "")).toMatchObject({
			title: "T",
			introduction: null,
			projectName: "P",
		});
	});

	it("an invalid window is a VALIDATION error", async () => {
		const s = await club();
		await addSpeakerSlots(s, [{ memberId: s.memberId }]);
		const token = await tokenFor(s.memberUserId);
		await expectMcpError(
			Promise.resolve(
				call(token, { meetingId: s.meetingId, minMinutes: 9, maxMinutes: 3 }),
			),
			"VALIDATION",
		);
	});

	// Card: protects=own slot only; fails_when=another member's or a guest's
	// slot is written, or the refusal differs between them.
	it("refuses a slot held by another member or by a guest", async () => {
		const s = await club();
		const [guest] = await testDb
			.insert(guests)
			.values({
				clubId: s.clubId,
				name: "Gary Guest",
				personId: await seedPerson({ name: "Gary Guest" }),
			})
			.returning({ id: guests.id });
		const [others, guestSlot] = await addSpeakerSlots(s, [
			{ memberId: s.adminMemberId },
			{ guestId: guest?.id ?? "" },
		]);
		const token = await tokenFor(s.memberUserId);
		expect(
			(await preview(token, { meetingId: s.meetingId, speechTitle: "X" }))
				.blocking[0]?.code,
		).toBe("NO_SPEAKER_SLOT");
		for (const slotId of [others, guestSlot]) {
			const args = { meetingId: s.meetingId, slotId, speechTitle: "X" };
			const p = await preview(token, args);
			expect(p.blocking.map((b) => b.code)).toEqual(["NOT_YOUR_SLOT"]);
			await expectMcpError(
				Promise.resolve(call(token, { ...args, planHash: p.planHash })),
				"BLOCKED",
			);
			expect(await speechOf(slotId ?? "")).toBeNull();
		}
	});

	it("two held slots need a slotId", async () => {
		const s = await club();
		const [a, b] = await addSpeakerSlots(s, [
			{ memberId: s.memberId },
			{ memberId: s.memberId },
		]);
		const token = await tokenFor(s.memberUserId);
		const args = { meetingId: s.meetingId, speechTitle: "Two" };
		expect((await preview(token, args)).blocking[0]?.code).toBe(
			"SLOT_REQUIRED",
		);
		await set(token, { ...args, slotId: b });
		expect(await speechOf(a ?? "")).toBeNull();
		expect(await speechOf(b ?? "")).toMatchObject({ title: "Two" });
	});

	// Card: protects=a reassign between preview and apply never writes the new
	// holder's speech; fails_when=the apply writes the slot's new holder.
	it("a reassign between preview and apply is PLAN_STALE, nothing written", async () => {
		const s = await club();
		const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
		const token = await tokenFor(s.memberUserId);
		const args = { meetingId: s.meetingId, speechTitle: "Mine" };
		const p = await preview(token, args);
		await testDb
			.update(roleSlots)
			.set({ assignedMemberId: s.adminMemberId })
			.where(eq(roleSlots.id, slotId ?? ""));
		await expectMcpError(
			Promise.resolve(call(token, { ...args, planHash: p.planHash })),
			"PLAN_STALE",
		);
		expect(await speechOf(slotId ?? "")).toBeNull();
	});

	// Card: protects=the write site itself refuses a slot whose LOCKED holder is
	// not the caller, independent of the plan hash; fails_when=`onlyHeldBy` is
	// ignored.
	it("saveSpeakerDetailsCore refuses a slot held by someone else", async () => {
		const s = await club();
		const [slotId] = await addSpeakerSlots(s, [{ memberId: s.adminMemberId }]);
		await expect(
			testDb.transaction((tx) =>
				saveSpeakerDetailsCore(tx, {
					meetingId: s.meetingId,
					slotId: slotId ?? "",
					details: { speechTitle: "Not mine" },
					actorMemberId: s.memberId,
					proof: "connector",
					onlyHeldBy: s.memberId,
				}),
			),
		).rejects.toThrow(SPEAKER_SLOT_NOT_YOURS_MESSAGE);
		expect(await speechOf(slotId ?? "")).toBeNull();
	});

	// Card: protects=cancelled and completed meetings accept no write;
	// fails_when=a save lands on either.
	it.each([
		"cancelled",
		"completed",
	] as const)("a %s meeting is LOCKED", async (status) => {
		const s = await club();
		const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
		const token = await tokenFor(s.memberUserId);
		const args = { meetingId: s.meetingId, speechTitle: "Late" };
		const p = await preview(token, args);
		await testDb
			.update(meetings)
			.set({ status })
			.where(eq(meetings.id, s.meetingId));
		await expectMcpError(
			Promise.resolve(call(token, { ...args, planHash: p.planHash })),
			"LOCKED",
		);
		expect(await speechOf(slotId ?? "")).toBeNull();
	});

	// Card: protects=a release between preview and apply writes nothing;
	// fails_when=the apply recreates a speech for a slot the caller let go.
	it("a release between preview and apply is PLAN_STALE, nothing written", async () => {
		const s = await club();
		const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
		const token = await tokenFor(s.memberUserId);
		const args = { meetingId: s.meetingId, speechTitle: "Mine" };
		const p = await preview(token, args);
		await testDb
			.update(roleSlots)
			.set({ assignedMemberId: null, status: "open" })
			.where(eq(roleSlots.id, slotId ?? ""));
		await expectMcpError(
			Promise.resolve(call(token, { ...args, planHash: p.planHash })),
			"PLAN_STALE",
		);
		expect(await speechOf(slotId ?? "")).toBeNull();
	});

	// Card: protects=an app save that commits while the apply is waiting is not
	// overwritten by the tool's copy of the fields it omitted; fails_when=the
	// speech is read before the slot lock is held (the apply then writes back
	// the stale introduction).
	it("an app save committing during the apply is not overwritten", async () => {
		const s = await club();
		const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
		const token = await tokenFor(s.memberUserId);
		await set(token, {
			meetingId: s.meetingId,
			speechTitle: "First",
			introduction: "Old intro",
		});
		const args = { meetingId: s.meetingId, speechTitle: "Second" };
		const p = await preview(token, args);
		let applying: Promise<unknown> | undefined;
		await testDb.transaction(async (tx) => {
			// What updateSpeakerDetails holds while it saves: meeting, then slot.
			const locked = await lockSpeakerSlotForDetails(tx, {
				meetingId: s.meetingId,
				slotId: slotId ?? "",
			});
			applying = call(token, { ...args, planHash: p.planHash }).then(
				() => null,
				(e: unknown) => e,
			);
			await new Promise((r) => setTimeout(r, 400));
			await tx
				.update(speeches)
				.set({ introduction: "App intro" })
				.where(eq(speeches.id, locked.speechId ?? ""));
		});
		const err = await applying;
		expect(err).toBeInstanceOf(McpError);
		expect((err as InstanceType<typeof McpError>).code).toBe("PLAN_STALE");
		expect(await speechOf(slotId ?? "")).toMatchObject({
			title: "First",
			introduction: "App intro",
		});
	});

	// Card: protects=a stored value over today's cap survives an edit of another
	// field; fails_when=an omitted field goes through the truncating schema.
	it("a title-only edit does not truncate a stored over-cap introduction", async () => {
		const s = await club();
		const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
		const token = await tokenFor(s.memberUserId);
		await set(token, { meetingId: s.meetingId, speechTitle: "First" });
		const long = "x".repeat(2_500);
		const [row] = await testDb
			.select({ id: roleSlots.speechId })
			.from(roleSlots)
			.where(eq(roleSlots.id, slotId ?? ""));
		await testDb
			.update(speeches)
			.set({ introduction: long })
			.where(eq(speeches.id, row?.id ?? ""));
		const p = await preview(token, {
			meetingId: s.meetingId,
			speechTitle: "Second",
		});
		expect(p.plan.changes.map((c) => c.field)).toEqual(["speechTitle"]);
		await set(token, { meetingId: s.meetingId, speechTitle: "Second" });
		expect((await speechOf(slotId ?? ""))?.introduction).toBe(long);
		// The same holds for a stored window past the clamp.
		await testDb
			.update(speeches)
			.set({ minMinutes: 700, maxMinutes: 800 })
			.where(eq(speeches.id, row?.id ?? ""));
		await set(token, { meetingId: s.meetingId, speechTitle: "Third" });
		expect(await speechOf(slotId ?? "")).toMatchObject({
			title: "Third",
			minMinutes: 700,
			maxMinutes: 800,
		});
	});

	// Card: protects=trailing whitespace on a free-text field is not a request to
	// unlink the catalogue project; fails_when=the raw compare unlinks.
	it("the catalogue display is what the preview shows, and whitespace does not unlink", async () => {
		const s = await club();
		const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
		const token = await tokenFor(s.memberUserId);
		const tag = randomUUID().slice(0, 8);
		let [path] = await testDb
			.select({ id: pathwaysPaths.id, name: pathwaysPaths.name })
			.from(pathwaysPaths)
			.where(eq(pathwaysPaths.courseCode, "8701"));
		const madePath = !path;
		if (!path) {
			[path] = await testDb
				.insert(pathwaysPaths)
				.values({ courseCode: "8701", name: "Presentation Mastery" })
				.returning({ id: pathwaysPaths.id, name: pathwaysPaths.name });
		}
		const [project] = await testDb
			.insert(pathwaysProjects)
			.values({
				pathId: path?.id ?? "",
				level: 2,
				name: `Catalogue ${tag}`,
				isRequired: true,
			})
			.returning({ id: pathwaysProjects.id });
		try {
			const projectId = project?.id ?? "";
			const args = {
				meetingId: s.meetingId,
				speechTitle: "Linked",
				projectId,
				projectName: "typed name",
			};
			const p = await preview(token, args);
			// The preview shows the catalogue's name, not the typed one.
			expect(p.plan.changes).toContainEqual({
				field: "projectName",
				before: null,
				after: `Catalogue ${tag}`,
			});
			await call(token, { ...args, planHash: p.planHash });
			expect(await speechOf(slotId ?? "")).toMatchObject({
				projectId,
				projectName: `Catalogue ${tag}`,
			});
			// Same value plus a space: no change, still linked.
			const same = await preview(token, {
				meetingId: s.meetingId,
				projectName: `Catalogue ${tag} `,
			});
			expect(same.blocking.map((b) => b.code)).toEqual(["NO_CHANGE"]);
			// A different name with the link kept unlinks, and the preview says so.
			const diff = await preview(token, {
				meetingId: s.meetingId,
				projectName: "Something else",
			});
			expect(diff.plan.changes).toContainEqual({
				field: "projectId",
				before: projectId,
				after: null,
			});
		} finally {
			await testDb
				.update(roleSlots)
				.set({ speechId: null })
				.where(eq(roleSlots.id, slotId ?? ""));
			await testDb.delete(speeches).where(eq(speeches.title, "Linked"));
			await testDb
				.delete(pathwaysProjects)
				.where(eq(pathwaysProjects.id, project?.id ?? ""));
			if (madePath) {
				await testDb
					.delete(pathwaysPaths)
					.where(eq(pathwaysPaths.id, path?.id ?? ""));
			}
		}
	});

	// Card: protects=the project's own window (#1674) is what the preview LISTS
	// and what the apply stores, through the tool and not just the writer;
	// fails_when=the preview omits the filled minutes, a fill-only change is
	// blocked NO_CHANGE, a project change writes the old window back over the new
	// one, or a window the caller sent loses to the project's.
	describe("project window (#1674)", () => {
		async function withProjects<T>(
			work: (ids: { lead: string; reflect: string }) => Promise<T>,
		): Promise<T> {
			let [path] = await testDb
				.select({ id: pathwaysPaths.id })
				.from(pathwaysPaths)
				.where(eq(pathwaysPaths.courseCode, "8701"));
			const madePath = !path;
			if (!path) {
				[path] = await testDb
					.insert(pathwaysPaths)
					.values({ courseCode: "8701", name: "Presentation Mastery" })
					.returning({ id: pathwaysPaths.id });
			}
			const made = await testDb
				.insert(pathwaysProjects)
				.values([
					{
						pathId: path?.id ?? "",
						level: 2,
						name: "Lead in Any Situation",
						isRequired: false,
					},
					{
						pathId: path?.id ?? "",
						level: 3,
						name: "Reflect on Your Path",
						isRequired: false,
					},
				])
				.returning({ id: pathwaysProjects.id });
			try {
				return await work({
					lead: made[0]?.id ?? "",
					reflect: made[1]?.id ?? "",
				});
			} finally {
				// Unlink first: the speeches reference the projects.
				await testDb
					.update(speeches)
					.set({ projectId: null })
					.where(eq(speeches.title, "Window talk"));
				await testDb.delete(speeches).where(eq(speeches.title, "Window talk"));
				for (const m of made) {
					await testDb
						.delete(pathwaysProjects)
						.where(eq(pathwaysProjects.id, m.id));
				}
				if (madePath) {
					await testDb
						.delete(pathwaysPaths)
						.where(eq(pathwaysPaths.id, path?.id ?? ""));
				}
			}
		}

		const win = (
			sp: { minMinutes: number | null; maxMinutes: number | null } | null,
		) => [sp?.minMinutes, sp?.maxMinutes];

		it("claiming with a projectId and no minutes lists and stores the project's window", async () => {
			const s = await club();
			const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
			const token = await tokenFor(s.memberUserId);
			await withProjects(async ({ lead }) => {
				const args = {
					meetingId: s.meetingId,
					speechTitle: "Window talk",
					projectId: lead,
				};
				const p = await preview(token, args);
				expect(p.plan.changes).toEqual(
					expect.arrayContaining([
						{ field: "minMinutes", before: null, after: 8 },
						{ field: "maxMinutes", before: null, after: 10 },
					]),
				);
				await call(token, { ...args, planHash: p.planHash });
				expect(win(await speechOf(slotId ?? ""))).toEqual([8, 10]);
			});
		});

		it("a change whose only effect is the fill is not NO_CHANGE", async () => {
			const s = await club();
			const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
			const token = await tokenFor(s.memberUserId);
			await withProjects(async ({ lead }) => {
				await set(token, {
					meetingId: s.meetingId,
					speechTitle: "Window talk",
					projectId: lead,
				});
				// A speech linked to a project but with no window stored.
				await testDb
					.update(speeches)
					.set({ minMinutes: null, maxMinutes: null })
					.where(eq(speeches.title, "Window talk"));
				const p = await preview(token, {
					meetingId: s.meetingId,
					projectId: lead,
				});
				expect(p.blocking).toEqual([]);
				expect(p.plan.changes.map((c) => c.field)).toEqual([
					"minMinutes",
					"maxMinutes",
				]);
				await call(token, {
					meetingId: s.meetingId,
					projectId: lead,
					planHash: p.planHash,
				});
				expect(win(await speechOf(slotId ?? ""))).toEqual([8, 10]);
			});
		});

		it("a project change re-fills; a window the caller sends wins", async () => {
			const s = await club();
			const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
			const token = await tokenFor(s.memberUserId);
			await withProjects(async ({ lead, reflect }) => {
				await set(token, {
					meetingId: s.meetingId,
					speechTitle: "Window talk",
					projectId: lead,
				});
				expect(win(await speechOf(slotId ?? ""))).toEqual([8, 10]);
				await set(token, { meetingId: s.meetingId, projectId: reflect });
				expect(win(await speechOf(slotId ?? ""))).toEqual([10, 12]);
				// The caller's own window beats the project's.
				await set(token, {
					meetingId: s.meetingId,
					projectId: lead,
					minMinutes: 6,
					maxMinutes: 9,
				});
				expect(win(await speechOf(slotId ?? ""))).toEqual([6, 9]);
				// An unchanged project keeps the stored window.
				await set(token, { meetingId: s.meetingId, introduction: "Hello" });
				expect(win(await speechOf(slotId ?? ""))).toEqual([6, 9]);
			});
		});

		// Card: protects=clearing a project over the connector does what the web
		// sheet's pickProject(null) does (#1683): window back to 5-7, the free-text
		// name/path/level not carried over, and the preview lists each of them;
		// fails_when=the old window or the old project text survives the clear.
		it("clearing the project resets the window to 5-7 and drops the project text", async () => {
			const s = await club();
			const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
			const token = await tokenFor(s.memberUserId);
			await withProjects(async ({ lead }) => {
				await set(token, {
					meetingId: s.meetingId,
					speechTitle: "Window talk",
					projectId: lead,
				});
				expect(win(await speechOf(slotId ?? ""))).toEqual([8, 10]);
				const before = await speechOf(slotId ?? "");
				expect(before?.projectName).toBe("Lead in Any Situation");
				const p = await preview(token, {
					meetingId: s.meetingId,
					projectId: null,
				});
				expect(p.plan.speech).toBe("stored");
				expect(p.plan.changes).toEqual([
					{ field: "pathwayPath", before: "Presentation Mastery", after: null },
					{
						field: "projectName",
						before: "Lead in Any Situation",
						after: null,
					},
					{ field: "projectLevel", before: before?.projectLevel, after: null },
					{ field: "projectId", before: lead, after: null },
					{ field: "minMinutes", before: 8, after: 5 },
					{ field: "maxMinutes", before: 10, after: 7 },
				]);
				await call(token, {
					meetingId: s.meetingId,
					projectId: null,
					planHash: p.planHash,
				});
				const after = await speechOf(slotId ?? "");
				expect(win(after)).toEqual([5, 7]);
				expect(after?.projectId).toBeNull();
				expect(after?.projectName).toBeNull();
				expect(after?.pathwayPath).toBeNull();
				expect(after?.projectLevel).toBeNull();
				expect(after?.title).toBe("Window talk");
			});
		});

		it("clearing the project with free text sent keeps what was sent", async () => {
			const s = await club();
			const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
			const token = await tokenFor(s.memberUserId);
			await withProjects(async ({ lead }) => {
				await set(token, {
					meetingId: s.meetingId,
					speechTitle: "Window talk",
					projectId: lead,
				});
				await set(token, {
					meetingId: s.meetingId,
					projectId: null,
					projectName: "My own project",
				});
				const after = await speechOf(slotId ?? "");
				expect(after?.projectName).toBe("My own project");
				expect(after?.pathwayPath).toBeNull();
				expect(win(after)).toEqual([5, 7]);
			});
		});

		it("clearing the project of a project-only speech unlinks it, and the preview says so", async () => {
			const s = await club();
			const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
			const token = await tokenFor(s.memberUserId);
			await withProjects(async ({ lead }) => {
				await set(token, { meetingId: s.meetingId, projectId: lead });
				expect((await speechOf(slotId ?? ""))?.projectId).toBe(lead);
				const p = await preview(token, {
					meetingId: s.meetingId,
					projectId: null,
				});
				expect(p.blocking).toEqual([]);
				expect(p.plan.speech).toBe("unlinked");
				expect(p.plan.changes).toEqual(
					expect.arrayContaining([
						{ field: "projectId", before: lead, after: null },
						{ field: "minMinutes", before: 8, after: null },
					]),
				);
				await call(token, {
					meetingId: s.meetingId,
					projectId: null,
					planHash: p.planHash,
				});
				expect(await speechOf(slotId ?? "")).toBeNull();
			});
		});

		it("clearing the last content field while keeping minutes unlinks, and the preview says so", async () => {
			const s = await club();
			const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
			const token = await tokenFor(s.memberUserId);
			await set(token, {
				meetingId: s.meetingId,
				speechTitle: "Window talk",
				minMinutes: 6,
				maxMinutes: 9,
			});
			const args = { meetingId: s.meetingId, speechTitle: null };
			const p = await preview(token, args);
			expect(p.plan.speech).toBe("unlinked");
			expect(p.plan.changes).toEqual([
				{ field: "speechTitle", before: "Window talk", after: "TBA" },
				{ field: "minMinutes", before: 6, after: null },
				{ field: "maxMinutes", before: 9, after: null },
			]);
			// The planHash covers what the preview says.
			const kept = await preview(token, {
				...args,
				speechTitle: "Window talk",
			});
			expect(kept.planHash).not.toBe(p.planHash);
			await call(token, { ...args, planHash: p.planHash });
			expect(await speechOf(slotId ?? "")).toBeNull();
		});

		it("a minutes-only call on a slot with no speech stores nothing and is blocked", async () => {
			const s = await club();
			const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
			const token = await tokenFor(s.memberUserId);
			const args = { meetingId: s.meetingId, minMinutes: 6, maxMinutes: 9 };
			const p = await preview(token, args);
			expect(p.plan.speech).toBe("none");
			expect(p.plan.changes).toEqual([]);
			expect(p.blocking.map((b) => b.code)).toEqual(["NOTHING_TO_STORE"]);
			await expectMcpError(
				call(token, { ...args, planHash: p.planHash }),
				"BLOCKED",
			);
			expect(await speechOf(slotId ?? "")).toBeNull();
		});

		it("projectId: null on a never-linked speech keeps its window", async () => {
			const s = await club();
			const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
			const token = await tokenFor(s.memberUserId);
			await set(token, {
				meetingId: s.meetingId,
				speechTitle: "Window talk",
				minMinutes: 3,
				maxMinutes: 4,
			});
			const p = await preview(token, {
				meetingId: s.meetingId,
				projectId: null,
				introduction: "Hi",
			});
			expect(p.plan.changes.map((c) => c.field)).toEqual(["introduction"]);
			await call(token, {
				meetingId: s.meetingId,
				projectId: null,
				introduction: "Hi",
				planHash: p.planHash,
			});
			expect(win(await speechOf(slotId ?? ""))).toEqual([3, 4]);
		});

		it("naming free text without a projectId unlinks but keeps the window", async () => {
			const s = await club();
			const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
			const token = await tokenFor(s.memberUserId);
			await withProjects(async ({ lead }) => {
				await set(token, {
					meetingId: s.meetingId,
					speechTitle: "Window talk",
					projectId: lead,
				});
				await set(token, { meetingId: s.meetingId, projectName: "Mine" });
				const after = await speechOf(slotId ?? "");
				expect(after?.projectId).toBeNull();
				expect(after?.projectName).toBe("Mine");
				expect(win(after)).toEqual([8, 10]);
			});
		});

		it("clearing the project with a window sent keeps the sent window", async () => {
			const s = await club();
			const [slotId] = await addSpeakerSlots(s, [{ memberId: s.memberId }]);
			const token = await tokenFor(s.memberUserId);
			await withProjects(async ({ lead }) => {
				await set(token, {
					meetingId: s.meetingId,
					speechTitle: "Window talk",
					projectId: lead,
				});
				await set(token, {
					meetingId: s.meetingId,
					projectId: null,
					minMinutes: 3,
					maxMinutes: 4,
				});
				expect(win(await speechOf(slotId ?? ""))).toEqual([3, 4]);
			});
		});
	});
});
