/**
 * The speaker and evaluator counts a club's NEW meetings start with (#1766).
 *
 * A new meeting's slots come from one of two places (`generateMeetingSlots`,
 * #910): the role bank's `role_definitions.default_count` when the club has no
 * default agenda, or the default agenda's `meeting_template_roles.default_count`
 * when it has one. This module reads both and writes both, in one transaction,
 * so the answer to "how many speakers does a new meeting get" cannot depend on
 * which path the club is on.
 *
 * Roles are found by their stable key (`speaker`, `evaluator`), never by display
 * name. The role-bank write goes through the app's own role-row writer
 * (`applyRoleDefaultCountSet`); the template half edits only DECLARATIONS that
 * already exist and never adds a role to a template.
 *
 * Existing meetings are not touched: their slots are rows of their own.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "#/db";
import {
	clubs,
	meetingTemplateRoles,
	meetingTemplates,
	roleDefinitions,
} from "#/db/schema";
import { DEFAULT_ROLE_COUNTS_CHANGE } from "#/lib/activity-format";
import { CLUB_ARCHIVED_MESSAGE, isClubArchived } from "#/lib/club-archive";
import { MAX_ROLE_REPEAT_SLOTS } from "#/lib/meeting-template-limits";
import { MAX_SPEAKER_COUNT } from "#/lib/speaker-slot-limits";
import { logActivity } from "./activity";
import { TemplateChangedError } from "./club-agendas-logic";
import { lockClubForWrite } from "./club-write-lock";
import { applyRoleDefaultCountSet } from "./role-definitions-logic";

export const SPEAKER_KEY = "speaker";
export const EVALUATOR_KEY = "evaluator";

export const NO_SPEAKER_EVALUATOR_ROLES_MESSAGE =
	"This club's role bank has no Speaker or no Evaluator role (by role key), so there is no default count to set. Nothing was changed.";

type Conn =
	| typeof db
	| Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

/** A role-bank row or a template declaration: its id and current default count. */
export type CountRef = { id: string; count: number };

export type DefaultCountState = {
	speaker: CountRef | null;
	evaluator: CountRef | null;
	template: {
		id: string;
		name: string;
		speaker: CountRef | null;
		evaluator: CountRef | null;
	} | null;
};

export type DefaultCountsPlan = {
	clubId: string;
	speakers: number;
	evaluators: number;
	roleBank: {
		speaker: { from: number; to: number };
		evaluator: { from: number; to: number };
	};
	defaultAgenda: null | {
		templateId: string;
		name: string;
		speaker: { from: number; to: number } | null;
		evaluator: { from: number; to: number } | null;
		notes: string[];
	};
	/** Plain words on whether the club has a default agenda. */
	defaultAgendaNote: string;
	existingMeetings: string;
	noop?: true;
};

export const NO_DEFAULT_AGENDA_NOTE =
	"This club has no default agenda, so only the role bank's Speaker and Evaluator defaults are set.";

export const EXISTING_MEETINGS_NOTE =
	"Existing meetings are not changed. Use edit_speaker_slots (speakers and their paired evaluators) or edit_role_slots to change meetings already scheduled.";

/** Read the role bank's and the default agenda's current counts. */
export async function readDefaultCountState(
	conn: Conn,
	clubId: string,
): Promise<DefaultCountState> {
	const roles = await conn
		.select({
			id: roleDefinitions.id,
			key: roleDefinitions.key,
			count: roleDefinitions.defaultCount,
		})
		.from(roleDefinitions)
		.where(
			and(
				eq(roleDefinitions.clubId, clubId),
				inArray(roleDefinitions.key, [SPEAKER_KEY, EVALUATOR_KEY]),
			),
		);
	const ref = (key: string): CountRef | null => {
		const r = roles.find((x) => x.key === key);
		return r ? { id: r.id, count: r.count } : null;
	};

	const [tpl] = await conn
		.select({ id: meetingTemplates.id, name: meetingTemplates.name })
		.from(clubs)
		.innerJoin(
			meetingTemplates,
			and(
				eq(meetingTemplates.id, clubs.defaultTemplateId),
				eq(meetingTemplates.clubId, clubs.id),
				isNull(meetingTemplates.meetingId),
			),
		)
		.where(eq(clubs.id, clubId))
		.limit(1);
	let template: DefaultCountState["template"] = null;
	if (tpl) {
		const decls = await conn
			.select({
				id: meetingTemplateRoles.id,
				key: meetingTemplateRoles.key,
				count: meetingTemplateRoles.defaultCount,
			})
			.from(meetingTemplateRoles)
			.where(
				and(
					eq(meetingTemplateRoles.templateId, tpl.id),
					inArray(meetingTemplateRoles.key, [SPEAKER_KEY, EVALUATOR_KEY]),
				),
			);
		const decl = (key: string): CountRef | null => {
			const d = decls.find((x) => x.key === key);
			return d ? { id: d.id, count: d.count } : null;
		};
		template = {
			id: tpl.id,
			name: tpl.name,
			speaker: decl(SPEAKER_KEY),
			evaluator: decl(EVALUATOR_KEY),
		};
	}
	return { speaker: ref(SPEAKER_KEY), evaluator: ref(EVALUATOR_KEY), template };
}

/** The plan for `speakers` / `evaluators`, or null when the role bank lacks either role. */
export function buildDefaultCountsPlan(
	clubId: string,
	state: DefaultCountState,
	speakers: number,
	evaluators: number,
): DefaultCountsPlan | null {
	if (!state.speaker || !state.evaluator) return null;
	const change = (c: CountRef | null, to: number) =>
		c ? { from: c.count, to } : null;
	const roleBank = {
		speaker: { from: state.speaker.count, to: speakers },
		evaluator: { from: state.evaluator.count, to: evaluators },
	};
	let defaultAgenda: DefaultCountsPlan["defaultAgenda"] = null;
	if (state.template) {
		const t = state.template;
		const notes: string[] = [];
		if (!t.speaker) {
			notes.push(
				"The default agenda does not declare a Speaker role, so its speaker count is left alone and no role is added to it.",
			);
		}
		if (!t.evaluator) {
			notes.push(
				"The default agenda does not declare an Evaluator role, so its evaluator count is left alone and no role is added to it.",
			);
		}
		defaultAgenda = {
			templateId: t.id,
			name: t.name,
			speaker: change(t.speaker, speakers),
			evaluator: change(t.evaluator, evaluators),
			notes,
		};
	}
	const same = (c: { from: number; to: number } | null) =>
		c === null || c.from === c.to;
	const unchanged =
		same(roleBank.speaker) &&
		same(roleBank.evaluator) &&
		(defaultAgenda === null ||
			(same(defaultAgenda.speaker) && same(defaultAgenda.evaluator)));
	return {
		clubId,
		speakers,
		evaluators,
		roleBank,
		defaultAgenda,
		defaultAgendaNote: defaultAgenda
			? `This club's default agenda is "${defaultAgenda.name}"; its Speaker and Evaluator declarations are set too.`
			: NO_DEFAULT_AGENDA_NOTE,
		existingMeetings: EXISTING_MEETINGS_NOTE,
		...(unchanged ? { noop: true as const } : {}),
	};
}

/** Speakers are bounded like the app's speaker slots. */
export const SPEAKER_COUNT_BOUND_MESSAGE = `speakers: must be a whole number from 0 to ${MAX_SPEAKER_COUNT}.`;

/** Evaluators use the bound a role's default count has everywhere else. */
export const EVALUATOR_COUNT_BOUND_MESSAGE = `evaluators: must be a whole number from 0 to ${MAX_ROLE_REPEAT_SLOTS}.`;

/**
 * Write the plan: the role bank's Speaker and Evaluator counts and, when the
 * club has a default agenda, that template's existing declarations, in one
 * transaction under the club write lock. If the counts under the lock are no
 * longer the ones the plan was built from, nothing is written and
 * `TemplateChangedError` says so (the tool turns it into `PLAN_STALE`).
 */
export async function applyDefaultCounts(input: {
	clubId: string;
	actorMemberId: string | null;
	plan: DefaultCountsPlan;
}): Promise<{ roleBankChanged: boolean; templateChanged: boolean }> {
	const { clubId, plan } = input;
	return db.transaction(async (tx) => {
		await lockClubForWrite(tx, clubId);
		const [club] = await tx
			.select({ archivedAt: clubs.archivedAt })
			.from(clubs)
			.where(eq(clubs.id, clubId))
			.for("no key update")
			.limit(1);
		if (!club) throw new Error("Club not found.");
		if (isClubArchived(club)) throw new Error(CLUB_ARCHIVED_MESSAGE);

		const state = await readDefaultCountState(tx, clubId);
		const fresh = buildDefaultCountsPlan(
			clubId,
			state,
			plan.speakers,
			plan.evaluators,
		);
		if (!fresh) throw new Error(NO_SPEAKER_EVALUATOR_ROLES_MESSAGE);
		if (JSON.stringify(fresh) !== JSON.stringify(plan)) {
			throw new TemplateChangedError();
		}
		const { speaker, evaluator, template } = state;
		if (!speaker || !evaluator) {
			throw new Error(NO_SPEAKER_EVALUATOR_ROLES_MESSAGE);
		}

		let roleBankChanged = false;
		let templateChanged = false;
		const bank: [CountRef, number][] = [
			[speaker, plan.speakers],
			[evaluator, plan.evaluators],
		];
		for (const [role, to] of bank) {
			if (role.count === to) continue;
			await applyRoleDefaultCountSet(tx, clubId, role.id, to);
			roleBankChanged = true;
		}
		if (template) {
			const decls: [CountRef | null, number][] = [
				[template.speaker, plan.speakers],
				[template.evaluator, plan.evaluators],
			];
			for (const [decl, to] of decls) {
				if (!decl || decl.count === to) continue;
				await tx
					.update(meetingTemplateRoles)
					.set({ defaultCount: to })
					.where(
						and(
							eq(meetingTemplateRoles.id, decl.id),
							eq(meetingTemplateRoles.templateId, template.id),
						),
					);
				templateChanged = true;
			}
		}
		await logActivity(tx, {
			clubId,
			actorMemberId: input.actorMemberId,
			// No activity action exists for a role-count change and this issue
			// adds no migration; the default-agenda action is the closest, and
			// `detail.change` says what this row really is.
			action: "club_default_template_set",
			targetType: "club",
			targetId: clubId,
			detail: {
				// The feed reads only `detail.change` (`activity-feed-logic.ts`), so
				// the formatter keys on this to word the row.
				change: DEFAULT_ROLE_COUNTS_CHANGE,
				templateId: template?.id ?? null,
				speakers: plan.speakers,
				evaluators: plan.evaluators,
				roleBankChanged,
				templateChanged,
			},
		});
		return { roleBankChanged, templateChanged };
	});
}
