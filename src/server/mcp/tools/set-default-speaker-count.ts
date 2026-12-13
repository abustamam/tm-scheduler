/**
 * `set_default_speaker_count` — how many speaker (and evaluator) slots a club's
 * NEW meetings start with (#1766). The app's `/admin/roles` Speaker and
 * Evaluator "default count", plus the club's default agenda's declarations,
 * which the app has no control for.
 *
 * Both paths a new meeting can take are written in one transaction
 * (`applyDefaultCounts`); the role-bank half is the app's own role-row writer.
 * Existing meetings are never changed.
 */
import { z } from "zod";
import { db } from "#/db";
import { MAX_ROLE_REPEAT_SLOTS } from "#/lib/meeting-template-limits";
import { MAX_SPEAKER_COUNT } from "#/lib/speaker-slot-limits";
import {
	applyDefaultCounts,
	buildDefaultCountsPlan,
	type DefaultCountsPlan,
	EVALUATOR_COUNT_BOUND_MESSAGE,
	NO_SPEAKER_EVALUATOR_ROLES_MESSAGE,
	readDefaultCountState,
	SPEAKER_COUNT_BOUND_MESSAGE,
} from "#/server/default-speaker-count-logic";
import { authorizeToken } from "../authz-logic";
import { McpError } from "../errors";
import type { McpToolDefinition } from "../tool";
import {
	inputOrValidation,
	planFlow,
	planHashField,
} from "./agenda-template-plan";

export const SET_DEFAULT_SPEAKER_COUNT_TOOL = "set_default_speaker_count";

const count = (max: number, message: string) =>
	z.number({ error: message }).int(message).min(0, message).max(max, message);

const inputSchema = {
	clubId: z.string().uuid(),
	speakers: count(MAX_SPEAKER_COUNT, SPEAKER_COUNT_BOUND_MESSAGE).describe(
		`How many speaker slots each NEW meeting starts with (0 to ${MAX_SPEAKER_COUNT}).`,
	),
	evaluators: count(MAX_ROLE_REPEAT_SLOTS, EVALUATOR_COUNT_BOUND_MESSAGE)
		.optional()
		.describe(
			`Evaluator slots for new meetings (0 to ${MAX_ROLE_REPEAT_SLOTS}). Defaults to \`speakers\`.`,
		),
	planHash: planHashField,
};

export const setDefaultSpeakerCountTool: McpToolDefinition = {
	name: SET_DEFAULT_SPEAKER_COUNT_TOOL,
	audience: "officer",
	// Overwrites the previous defaults; the same input twice leaves the same state.
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
	},
	config: {
		title: "Set how many speakers new meetings start with",
		description:
			"Set the number of speaker and evaluator slots the club's NEW meetings " +
			"start with: the role bank's Speaker and Evaluator defaults and, when " +
			"the club has a default agenda, that agenda's Speaker and Evaluator " +
			"declarations. `speakers` is 0 to " +
			MAX_SPEAKER_COUNT +
			"; `evaluators` is " +
			"0 to " +
			MAX_ROLE_REPEAT_SLOTS +
			" and defaults to `speakers`. This changes NEW " +
			"meetings only; meetings already scheduled keep their slots, so when " +
			"asked for 'all future meetings' offer this AND edit_speaker_slots / " +
			"edit_role_slots for the existing ones. Without planHash this writes " +
			"nothing and returns a plan (current and new counts, the default " +
			"agenda's name and counts) and a planHash; show the plan to the user, " +
			"then call again with the same input plus that planHash.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		const clubId = inputOrValidation(
			z.object({ clubId: inputSchema.clubId }),
			input,
		).clubId;
		const { club, user } = await authorizeToken(ctx, clubId);
		const args = inputOrValidation(z.object(inputSchema), input);
		const speakers = args.speakers;
		const evaluators = args.evaluators ?? speakers;

		return planFlow<DefaultCountsPlan, unknown>({
			tool: SET_DEFAULT_SPEAKER_COUNT_TOOL,
			clubId: club.clubId,
			userId: user.id,
			planHash: args.planHash,
			build: async () => {
				const state = await readDefaultCountState(db, club.clubId);
				const plan = buildDefaultCountsPlan(
					club.clubId,
					state,
					speakers,
					evaluators,
				);
				if (!plan) {
					throw new McpError("VALIDATION", NO_SPEAKER_EVALUATOR_ROLES_MESSAGE);
				}
				return plan;
			},
			apply: (plan) =>
				applyDefaultCounts({
					clubId: club.clubId,
					actorMemberId: club.membershipId,
					plan,
				}),
		});
	},
};
