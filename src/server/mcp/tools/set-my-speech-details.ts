/**
 * `set_my_speech_details` — "my speech is called X, Pathways project Y, 5 to 7
 * minutes" through the member's own agent (#1571, child of #1560).
 *
 * `audience: "member"`. OWN SLOT ONLY (maintainer decision, 2026-11-09): the
 * tool writes a speaker slot whose holder is the token owner's own membership.
 * Another member's or a guest's speech is edited in the app. The holder is
 * checked twice: in the plan (so a preview says so) and again by
 * `saveSpeakerDetailsCore` against the LOCKED slot (`onlyHeldBy`), so a release
 * or reassign between preview and apply can never write the new holder's speech.
 *
 * Omitted means unchanged. The app's writer (`editSlotSpeech`) turns every
 * field it is not sent into null, because the edit sheet resubmits all of them,
 * so this tool fills each omitted field from the speech as it stands before
 * calling it. `null` (or an empty string) clears a field.
 *
 * The save itself is `saveSpeakerDetailsCore` in `slots-logic.ts`, shared with
 * the app's `updateSpeakerDetails`: same locks, same asserts, same log row.
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { roleDefinitions, roleSlots, speeches } from "#/db/schema";
import { planHash } from "#/lib/mcp-plan";
import { DEFAULT_SPEECH_WINDOW } from "#/lib/project-speech-windows";
import { TBA_SPEECH_TITLE } from "#/lib/speech-title";
import { lockClubForWrite } from "#/server/club-write-lock";
import {
	applyProjectDisplay,
	lockMeetingSpeakerSlots,
	normalizeSpeech,
	SPEAKER_SLOT_NOT_YOURS_MESSAGE,
	type SpeechInput,
	saveSpeakerDetailsCore,
} from "#/server/slots-logic";
import { speakerDetailsUpdateSchema } from "#/server/speaker-details-schema";
import { authorizeTokenForMeeting } from "../authz-logic";
import { McpError } from "../errors";
import {
	type DbOrTx,
	loadLabelledSlots,
	loadMeetingFacts,
	type MemberBlockingItem,
	meetingStateBlocking,
	throwIfLocked,
} from "../member-meeting";
import type { McpToolDefinition } from "../tool";
import { isoInTimezone } from "./get-my-schedule";

const TOOL = "set_my_speech_details";

const clearableText = (what: string) =>
	z
		.string()
		.nullable()
		.optional()
		.describe(`${what} Omit to keep it; null or "" clears it.`);

const inputSchema = {
	meetingId: z.string().uuid().describe("From get_my_schedule."),
	slotId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"Only needed when the caller holds two speaker slots at that meeting; the preview lists them.",
		),
	speechTitle: clearableText("The speech title."),
	introduction: clearableText("The introduction the speaker wants read out."),
	pathwayPath: clearableText("The Pathways path, e.g. Dynamic Leadership."),
	projectName: clearableText("The Pathways project name."),
	projectLevel: clearableText("The Pathways level, e.g. Level 2."),
	projectId: z
		.string()
		.uuid()
		.nullable()
		.optional()
		.describe(
			"A Pathways catalogue project id, only if the caller already has one. null unlinks it.",
		),
	minMinutes: z
		.number()
		.int()
		.nullable()
		.optional()
		.describe("Shortest length in minutes. Send with maxMinutes."),
	maxMinutes: z
		.number()
		.int()
		.nullable()
		.optional()
		.describe("Longest length in minutes. Send with minMinutes."),
	presentationUrl: clearableText("A link to the slides."),
	planHash: z
		.string()
		.optional()
		.describe(
			"Omit to preview. Pass the planHash a preview returned, with the same input, to apply it.",
		),
};

const FIELDS = [
	"speechTitle",
	"introduction",
	"pathwayPath",
	"projectName",
	"projectLevel",
	"projectId",
	"minMinutes",
	"maxMinutes",
	"presentationUrl",
] as const;
type Field = (typeof FIELDS)[number];
type Values = Record<Field, string | number | null>;

const FREE_TEXT_PROJECT: Field[] = [
	"pathwayPath",
	"projectName",
	"projectLevel",
];

interface Change {
	field: Field;
	before: string | number | null;
	after: string | number | null;
}

interface Computed {
	plan: {
		meeting: {
			meetingId: string;
			clubName: string;
			startsAt: string;
			status: string;
		};
		slotLabel: string | null;
		speech: "stored" | "unlinked" | "none";
		changes: Change[];
	};
	planHash: string;
	blocking: MemberBlockingItem[];
	slotId: string | null;
	details: SpeechInput | null;
}

type Args = z.infer<z.ZodObject<typeof inputSchema>>;

/** The speech as stored, in the writer's vocabulary; all null for a TBA slot. */
async function currentValues(
	conn: DbOrTx,
	speechId: string | null,
): Promise<Values> {
	const empty: Values = {
		speechTitle: null,
		introduction: null,
		pathwayPath: null,
		projectName: null,
		projectLevel: null,
		projectId: null,
		minMinutes: null,
		maxMinutes: null,
		presentationUrl: null,
	};
	if (!speechId) return empty;
	const [row] = await conn
		.select({
			speechTitle: speeches.title,
			introduction: speeches.introduction,
			pathwayPath: speeches.pathwayPath,
			projectName: speeches.projectName,
			projectLevel: speeches.projectLevel,
			projectId: speeches.projectId,
			minMinutes: speeches.minMinutes,
			maxMinutes: speeches.maxMinutes,
			presentationUrl: speeches.presentationUrl,
		})
		.from(speeches)
		.where(eq(speeches.id, speechId))
		.limit(1);
	return row ?? empty;
}

async function compute(
	conn: DbOrTx,
	args: Args,
	who: { clubId: string; userId: string; memberId: string },
): Promise<Computed> {
	const facts = await loadMeetingFacts(conn, args.meetingId);
	const labelled = await loadLabelledSlots(conn, args.meetingId);
	const labels = new Map(labelled.map((s) => [s.slotId, s.label]));
	const speakerSlots = await conn
		.select({
			slotId: roleSlots.id,
			holderMemberId: roleSlots.assignedMemberId,
			speechId: roleSlots.speechId,
		})
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.where(
			and(
				eq(roleSlots.meetingId, args.meetingId),
				eq(roleDefinitions.isSpeakerRole, true),
			),
		);
	const mine = speakerSlots.filter((s) => s.holderMemberId === who.memberId);

	const blocking = meetingStateBlocking(facts);
	let chosen: (typeof mine)[number] | null = null;
	if (args.slotId) {
		chosen = mine.find((s) => s.slotId === args.slotId) ?? null;
		if (!chosen) {
			blocking.push({
				code: "NOT_YOUR_SLOT",
				message: SPEAKER_SLOT_NOT_YOURS_MESSAGE,
			});
		}
	} else if (mine.length === 0) {
		blocking.push({
			code: "NO_SPEAKER_SLOT",
			message:
				"You don't hold a speaker slot at that meeting. Claim one first (claim_open_role).",
		});
	} else if (mine.length > 1) {
		blocking.push({
			code: "SLOT_REQUIRED",
			message: `You hold more than one speaker slot there; say which with slotId: ${mine
				.map((s) => `${labels.get(s.slotId) ?? "Speaker"} (${s.slotId})`)
				.join(", ")}.`,
		});
	} else {
		chosen = mine[0] ?? null;
	}

	const before = await currentValues(conn, chosen?.speechId ?? null);
	let details: SpeechInput | null = null;
	// What the apply does to the slot's speech: store it, unlink it (the call
	// leaves no content), or nothing (no content and none to unlink).
	let speech: "stored" | "unlinked" | "none" = "stored";
	const changes: Change[] = [];
	if (chosen) {
		const merged: Record<Field, string | number | null> = { ...before };
		for (const f of FIELDS) {
			const sent = args[f];
			if (sent !== undefined) merged[f] = sent;
		}
		// The writer overwrites the free-text triple from a linked catalogue
		// project, so changing one of them while the link stays would be undone.
		// Naming free text without a project is a request to unlink. Compared
		// normalized (trimmed, "" as null), so "Ice Breaker " is not a change.
		const norm = (v: string | number | null | undefined) =>
			typeof v === "string" ? v.trim() || null : (v ?? null);
		if (
			args.projectId === undefined &&
			before.projectId !== null &&
			FREE_TEXT_PROJECT.some(
				(f) => args[f] !== undefined && norm(args[f]) !== norm(before[f]),
			)
		) {
			merged.projectId = null;
		}
		// Validate and clamp only what the caller SENT. An omitted field is
		// written back as stored: the update schema truncates, and a legacy value
		// over today's cap must survive an edit of something else.
		const sent = (f: Field) => args[f] !== undefined;
		const minutesSent = sent("minMinutes") || sent("maxMinutes");
		const parsed = speakerDetailsUpdateSchema.safeParse({
			speechTitle: sent("speechTitle") ? (merged.speechTitle ?? "") : "",
			introduction: sent("introduction") ? (merged.introduction ?? "") : "",
			pathwayPath: sent("pathwayPath") ? (merged.pathwayPath ?? "") : "",
			projectName: sent("projectName") ? (merged.projectName ?? "") : "",
			projectLevel: sent("projectLevel") ? (merged.projectLevel ?? "") : "",
			projectId: merged.projectId,
			minMinutes: merged.minMinutes ?? undefined,
			maxMinutes: merged.maxMinutes ?? undefined,
			presentationUrl: sent("presentationUrl")
				? (merged.presentationUrl ?? "")
				: "",
		});
		if (!parsed.success) {
			throw new McpError(
				"VALIDATION",
				parsed.error.issues
					.map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
					.join("; "),
			);
		}
		// A project CHANGE with no minutes sent re-fills the window from the new
		// project (#1674): the stored window belongs to the old one. A window the
		// caller sent always wins; an unchanged project keeps it.
		const projectChanged =
			args.projectId !== undefined &&
			args.projectId !== null &&
			args.projectId !== before.projectId;
		// Explicitly unlinking a linked project (projectId: null) does what the
		// web sheet's pickProject(null) does (#1683): the window resets to the
		// house 5-7, and the name, path and level are not carried over (the
		// picker has no free-text inputs, so the writer is sent none and stores
		// null). Anything the caller sends still wins. The implicit unlink (free
		// text named) is not this: the sheet keeps the window when only text is
		// edited.
		const projectCleared = args.projectId === null && before.projectId !== null;
		const data: SpeechInput = { ...parsed.data };
		if (!sent("speechTitle"))
			data.speechTitle = (before.speechTitle as string | null) ?? "";
		for (const f of [
			"introduction",
			"pathwayPath",
			"projectName",
			"projectLevel",
			"presentationUrl",
		] as const) {
			if (sent(f)) continue;
			data[f] =
				projectCleared && FREE_TEXT_PROJECT.includes(f)
					? ""
					: ((before[f] as string | null) ?? "");
		}
		if (!minutesSent) {
			// `parsed.data` already carries the stored window (merged from `before`);
			// a project change drops it so applyProjectDisplay re-fills.
			const window = projectChanged
				? null
				: projectCleared
					? DEFAULT_SPEECH_WINDOW
					: {
							min: (before.minMinutes as number | null) ?? undefined,
							max: (before.maxMinutes as number | null) ?? undefined,
						};
			data.minMinutes = window?.min;
			data.maxMinutes = window?.max;
		}
		details = data;
		// What the writer will actually store. A call with no content (a window
		// alone is not content, #1674) stores no speech: on a slot with none it
		// writes nothing, on a slot with one it UNLINKS it, and the values the
		// call named are not kept either way (editSlotSpeech).
		const normalized = normalizeSpeech(data);
		if (!normalized.hasContent) {
			speech = chosen.speechId ? "unlinked" : "none";
			if (speech === "none") {
				blocking.push({
					code: "NOTHING_TO_STORE",
					message:
						"That would store no speech: a length alone is not a speech. Send a title, project, introduction or slides link too.",
				});
			} else {
				const gone: Values = {
					speechTitle: TBA_SPEECH_TITLE,
					introduction: null,
					pathwayPath: null,
					projectName: null,
					projectLevel: null,
					projectId: null,
					minMinutes: null,
					maxMinutes: null,
					presentationUrl: null,
				};
				for (const f of FIELDS) {
					const was =
						f === "speechTitle" ? (before[f] ?? TBA_SPEECH_TITLE) : before[f];
					if (was !== gone[f])
						changes.push({ field: f, before: was, after: gone[f] });
				}
			}
		} else {
			// A linked project's catalogue display replaces the free-text triple
			// and fills an unset window (applyProjectDisplay, the writer's step).
			const after = await applyProjectDisplay(conn, normalized.content);
			const afterValues: Values = {
				speechTitle: after.title,
				introduction: after.introduction,
				pathwayPath: after.pathwayPath,
				projectName: after.projectName,
				projectLevel: after.projectLevel,
				projectId: after.projectId,
				minMinutes: after.minMinutes,
				maxMinutes: after.maxMinutes,
				presentationUrl: after.presentationUrl,
			};
			for (const f of FIELDS) {
				// A slot with no speech reads as "TBA" on the agenda.
				const was =
					f === "speechTitle" ? (before[f] ?? TBA_SPEECH_TITLE) : before[f];
				if (was !== afterValues[f]) {
					changes.push({ field: f, before: was, after: afterValues[f] });
				}
			}
			if (changes.length === 0) {
				blocking.push({
					code: "NO_CHANGE",
					message: "Those details are already what the speech says.",
				});
			}
		}
	}

	const plan = {
		meeting: {
			meetingId: facts.meetingId,
			clubName: facts.clubName,
			startsAt: isoInTimezone(facts.scheduledAt, facts.timezone),
			status: facts.status,
		},
		slotLabel: chosen ? (labels.get(chosen.slotId) ?? null) : null,
		speech,
		changes,
	};
	return {
		plan,
		planHash: planHash({
			tool: TOOL,
			clubId: who.clubId,
			userId: who.userId,
			plan: {
				...plan,
				status: "set",
				state: {
					slotId: chosen?.slotId ?? null,
					holderMemberId: chosen?.holderMemberId ?? null,
					speechId: chosen?.speechId ?? null,
					before,
				},
			},
		}),
		blocking,
		slotId: chosen?.slotId ?? null,
		details,
	};
}

export const setMySpeechDetailsTool: McpToolDefinition = {
	name: TOOL,
	audience: "member",
	// Overwrites the speech's stored values, and null/"" clears them. Idempotent:
	// the same input leaves the same speech.
	annotations: {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: true,
	},
	config: {
		title: "Set my speech details",
		description:
			"Set the title, Pathways project, length, introduction or slides link of " +
			"the speech in a speaker slot the CALLER holds. Never another member's or " +
			"a guest's slot; those are edited in the app. Call get_my_schedule first " +
			"to find the meetingId. A field you leave out keeps its current value; " +
			'null or "" clears it. Call once WITHOUT planHash to preview (each ' +
			"changed field, before and after), show it to the user, and only after " +
			"they agree call again with the same input plus the planHash. Naming " +
			"pathwayPath, projectName or projectLevel without a projectId unlinks a " +
			"linked catalogue project, since the link would overwrite them. projectId " +
			"null unlinks it, resets the length to 5-7 and drops the stored " +
			"project name, path and level, as the app does; the preview lists each. " +
			"A call that leaves no title, project, introduction or slides link " +
			"stores no speech (an existing one is unlinked); the preview says so.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		const args = z.object(inputSchema).parse(input);
		const { club, user } = await authorizeTokenForMeeting(ctx, args.meetingId);
		const who = {
			clubId: club.clubId,
			userId: user.id,
			memberId: club.membershipId,
		};

		if (!args.planHash) {
			const c = await compute(db, args, who);
			return { plan: c.plan, planHash: c.planHash, blocking: c.blocking };
		}
		const hash = args.planHash;

		return db.transaction(async (tx) => {
			await lockClubForWrite(tx, who.clubId);
			// The meeting lock and its speaker-slot rows, BEFORE compute
			// reads the speech it merges omitted fields from: an app save that
			// commits first is then seen by compute, and one that arrives later
			// waits for this transaction. Same order as the app's save (meeting,
			// then slot), so no deadlock.
			await lockMeetingSpeakerSlots(tx, {
				meetingId: args.meetingId,
			});
			const facts = await loadMeetingFacts(tx, args.meetingId);
			throwIfLocked(facts);
			const c = await compute(tx, args, who);
			if (c.planHash !== hash) {
				throw new McpError(
					"PLAN_STALE",
					"That speech changed since you previewed it. Review the fresh plan and ask the user again.",
					{ plan: c.plan, planHash: c.planHash, blocking: c.blocking },
				);
			}
			const first = c.blocking[0];
			if (first || !c.slotId || !c.details) {
				throw new McpError("BLOCKED", first?.message ?? "Nothing to save.", {
					blocking: c.blocking,
				});
			}
			await saveSpeakerDetailsCore(tx, {
				meetingId: args.meetingId,
				slotId: c.slotId,
				details: c.details,
				actorMemberId: who.memberId,
				proof: "connector",
				onlyHeldBy: who.memberId,
			});
			return { saved: c.plan.slotLabel, changes: c.plan.changes };
		});
	},
};
