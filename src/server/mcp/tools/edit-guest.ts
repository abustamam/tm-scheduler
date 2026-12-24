/**
 * `edit_guest` — an officer corrects one guest's name, goes-by name, email or
 * phone (#1909). The connector twin of the guest board's Edit guest dialog
 * (`updateGuest`), writing through THE SAME WRITER: `applyUpdateGuest`
 * (guest-pipeline-logic.ts). No rule of the edit is reimplemented as a gate.
 *
 * A refused contact change fails the WHOLE edit, the name included (unlike
 * `edit_member`, which saves the rest): the contact is locked
 * (`guestContactRefusalFor`), or `findGuestForContact` finds another guest in
 * the club with that email, or with that phone under an agreeing name (a shared
 * household phone under another name is allowed, as in the app). The preview
 * predicts both as blocking items, and apply returns `BLOCKED` before reaching
 * the writer while one stands. The writer re-checks under its own locks.
 *
 * As in `edit_member`, an omitted `preferredName` would be CLEARED by the
 * writer, so the current `name` and `preferredName` are passed through when the
 * caller did not send them. `email` and `phone` are forwarded only when sent.
 *
 * Saving any edit on a guest who is left with an email also removes the card's
 * unconfirmed guest-book address (`guests.bookEmail`); the plan says so.
 *
 * Email and phone are MASKED in every response, before and after. The plan hash
 * covers the raw values, current and requested, because two different addresses
 * can mask the same.
 *
 * `applyUpdateGuest` takes no freshness hook, so a change committed between the
 * hash comparison and the writer's locks is not caught here (as with
 * `merge_guests`). The writer re-reads the contact under its locks; a name or
 * goes-by name passed through could overwrite one saved in that instant.
 *
 * Authorization: `audience: "officer"` through `authorizeToken`, and the guest is
 * looked up inside the token's club, so another club's guest is NOT_FOUND.
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { guests, people } from "#/db/schema";
import { GUEST_CONTACT_REFUSAL_MESSAGES } from "#/lib/guest-contact";
import { planHash } from "#/lib/mcp-plan";
import { toStoredPhone } from "#/lib/phone";
import { guestContactRefusalFor } from "#/server/account-link-logic";
import { loadClubDefaultCountryCode } from "#/server/clubs-logic";
import {
	applyUpdateGuest,
	findGuestForContact,
} from "#/server/guest-pipeline-logic";
import { updateGuestSchema } from "#/server/guest-pipeline-schemas";
import { authorizeToken } from "../authz-logic";
import { McpError } from "../errors";
import { maskEmail, maskPhone } from "../serialize";
import type { McpToolDefinition } from "../tool";

const TOOL = "edit_guest";

const inputSchema = {
	clubId: z.string().uuid(),
	guestId: z.string().uuid().describe("The guest, from find_people."),
	// No `.min(1)`: a blank name reaches `updateGuestSchema`, which refuses it as
	// a VALIDATION error in the app's own words.
	name: z.string().trim().max(200).optional().describe("Omit to leave it."),
	preferredName: z
		.string()
		.trim()
		.max(80)
		.nullable()
		.optional()
		.describe("What they go by. null or blank clears it. Omit to leave it."),
	email: z
		.string()
		.trim()
		.max(320)
		.nullable()
		.optional()
		.describe("Omit to leave it. null or blank clears it."),
	phone: z
		.string()
		.trim()
		.max(40)
		.nullable()
		.optional()
		.describe("Omit to leave it. null or blank clears it."),
	planHash: z
		.string()
		.optional()
		.describe(
			"Omit to preview. Pass the planHash a preview returned, with the same input, to apply it.",
		),
};

export const GUEST_NOT_FOUND_MESSAGE =
	"That guest is not in this club. find_people lists the club's guests.";
export const NOTHING_TO_EDIT_MESSAGE =
	"Pass at least one of name, preferredName, email or phone.";
export const PLAN_STALE_MESSAGE =
	"The guest changed since you previewed this. Review the fresh plan and ask the user again.";
/** The sentence `applyUpdateGuest` throws; the test pins the two together. */
export const contactInUseMessage = (otherName: string) =>
	`Another guest in this club (${otherName}) already has that phone number or email.`;

type Field = "name" | "preferredName" | "email" | "phone";
interface Change {
	field: Field;
	before: string | null;
	after: string | null;
	/** Set when the masked `before` and `after` read the same. */
	note?: string;
}

interface Plan {
	guestId: string;
	/** Only fields whose value would differ; email and phone masked. */
	changes: Change[];
	blocking: { code: "CONTACT_LOCKED" | "CONTACT_IN_USE"; message: string }[];
	/** The unconfirmed guest-book address (masked) this edit would remove. */
	clearsGuestBookEmail?: string;
}

interface Built {
	plan: Plan;
	/** Hashed, never returned: the stored values and the ones to be written. */
	raw: unknown;
	input: z.infer<typeof updateGuestSchema>;
}

const blankToNull = (v: string | null | undefined) => v?.trim() || null;

export const SAME_MASK_NOTE =
	"The value does differ; only the masked forms look the same.";
export const STORED_PREFERRED_NAME_TOO_LONG_MESSAGE =
	"the STORED goes-by name is longer than 80 characters, so this edit cannot keep it. Send a shorter preferredName, or null, in the same call.";

/** `maskPhone` returns null for text with no digits, which is still a value. */
const showPhone = (p: string | null | undefined) =>
	maskPhone(p) ?? (p?.trim() ? "•••" : null);

const contactChange = (
	field: "email" | "phone",
	before: string | null,
	after: string | null,
): Change => ({
	field,
	before,
	after,
	...(before !== null && before === after ? { note: SAME_MASK_NOTE } : {}),
});

type Args = z.infer<z.ZodObject<typeof inputSchema>>;

async function build(
	clubId: string,
	guestId: string,
	args: Args,
): Promise<Built> {
	const [cur] = await db
		.select({
			personId: guests.personId,
			name: guests.name,
			preferredName: guests.preferredName,
			email: people.email,
			phone: people.phone,
			bookEmail: guests.bookEmail,
		})
		.from(guests)
		.innerJoin(people, eq(people.id, guests.personId))
		.where(and(eq(guests.id, guestId), eq(guests.clubId, clubId)));
	if (!cur) throw new McpError("NOT_FOUND", GUEST_NOT_FOUND_MESSAGE);

	// The app's own validator, on the input as it will be written.
	const parsed = updateGuestSchema.safeParse({
		clubId,
		guestId,
		name: args.name ?? cur.name,
		preferredName:
			args.preferredName === undefined
				? cur.preferredName
				: blankToNull(args.preferredName),
		...(args.email !== undefined ? { email: blankToNull(args.email) } : {}),
		...(args.phone !== undefined ? { phone: blankToNull(args.phone) } : {}),
	});
	if (!parsed.success) {
		throw new McpError(
			"VALIDATION",
			parsed.error.issues
				.map((i) => {
					const path = i.path.join(".") || "input";
					const stored =
						path === "preferredName" && args.preferredName === undefined;
					return `${path}: ${stored ? STORED_PREFERRED_NAME_TOO_LONG_MESSAGE : i.message}`;
				})
				.join("; "),
		);
	}
	const input = parsed.data;

	const changes: Change[] = [];
	if (args.name !== undefined && input.name !== cur.name) {
		changes.push({ field: "name", before: cur.name, after: input.name });
	}
	const preferredName = input.preferredName || null;
	if (args.preferredName !== undefined && preferredName !== cur.preferredName) {
		changes.push({
			field: "preferredName",
			before: cur.preferredName,
			after: preferredName,
		});
	}

	// "Changed" exactly as `applyUpdateGuest` decides it, so the prediction and
	// the write agree on whether the contact rules apply at all.
	const cc = await loadClubDefaultCountryCode(clubId);
	const email =
		input.email === undefined ? undefined : blankToNull(input.email);
	const phone =
		input.phone === undefined ? undefined : toStoredPhone(input.phone, cc);
	const emailChanged = email !== undefined && email !== blankToNull(cur.email);
	const phoneChanged =
		phone !== undefined &&
		phone !== cur.phone &&
		phone !== toStoredPhone(cur.phone, cc);
	if (emailChanged) {
		changes.push(
			contactChange("email", maskEmail(cur.email), maskEmail(email)),
		);
	}
	if (phoneChanged) {
		changes.push(
			contactChange("phone", showPhone(cur.phone), showPhone(phone)),
		);
	}

	const blocking: Plan["blocking"] = [];
	if (emailChanged || phoneChanged) {
		const refusal = await guestContactRefusalFor(cur.personId, clubId);
		if (refusal) {
			blocking.push({
				code: "CONTACT_LOCKED",
				message: GUEST_CONTACT_REFUSAL_MESSAGES[refusal],
			});
		}
		const clash = await findGuestForContact(
			db,
			clubId,
			{
				name: input.name,
				email: emailChanged ? email : null,
				phone: phoneChanged ? phone : null,
			},
			{ excludeGuestId: guestId, excludePersonId: cur.personId },
		);
		if (clash) {
			blocking.push({
				code: "CONTACT_IN_USE",
				message: contactInUseMessage(clash.name),
			});
		}
	}

	// The writer drops the note whenever the guest is left with an email, even on
	// a name-only edit. An edit with no changes never calls the writer.
	const resultingEmail = emailChanged ? email : cur.email;
	const clears =
		changes.length > 0 && resultingEmail !== null
			? maskEmail(cur.bookEmail)
			: null;

	return {
		plan: {
			guestId,
			changes,
			blocking,
			...(clears ? { clearsGuestBookEmail: clears } : {}),
		},
		raw: { current: cur, next: { ...input, email, phone } },
		input,
	};
}

export const editGuestTool: McpToolDefinition = {
	name: TOOL,
	audience: "officer",
	// A write can overwrite or clear a stored name, email or phone.
	annotations: {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: true,
	},
	config: {
		title: "Edit a guest",
		description:
			"Correct one guest's name, goes-by name (preferredName), email or " +
			"phone, as a club admin would on the guest board. Id from " +
			"find_people. Send only what changes: omitted fields are left as they " +
			"are. For a guest who has already joined, correct the roster entry " +
			"with edit_member, since a guest-name edit does not change it. Call " +
			"once WITHOUT planHash to preview: it writes nothing and shows " +
			"each changed field before and after (email and phone masked), any " +
			"blocking item, any unconfirmed guest-book address the edit would " +
			"remove, and a planHash. Show the plan to the user in full; " +
			"after they agree, call again with the same input plus the planHash. " +
			"A contact change is blocked when the person has signed in or is or was " +
			"a member, or another guest in the club has that email, or has that " +
			"phone under a matching name (one phone shared under different names " +
			"is allowed); a blocked edit writes nothing, the name included. " +
			"GavelUp messages no one.",
		inputSchema,
	},
	handler: async (rawInput, ctx) => {
		const args = z.object(inputSchema).parse(rawInput);
		const { club, user } = await authorizeToken(ctx, args.clubId);
		if (
			args.name === undefined &&
			args.preferredName === undefined &&
			args.email === undefined &&
			args.phone === undefined
		) {
			throw new McpError("VALIDATION", NOTHING_TO_EDIT_MESSAGE);
		}
		const guestId = args.guestId.toLowerCase();

		const hashOf = (b: Built) =>
			planHash({
				tool: TOOL,
				clubId: club.clubId,
				userId: user.id,
				plan: { shown: b.plan, raw: b.raw },
			});
		const view = (p: Plan) => ({ clubId: club.clubId, ...p });
		const stale = (b: Built) =>
			new McpError("PLAN_STALE", PLAN_STALE_MESSAGE, {
				plan: view(b.plan),
				planHash: hashOf(b),
			});

		const built = await build(club.clubId, guestId, args);
		const p = built.plan;
		if (!args.planHash) {
			return { applied: false, plan: view(p), planHash: hashOf(built) };
		}
		if (hashOf(built) !== args.planHash) throw stale(built);
		if (p.blocking.length > 0) {
			throw new McpError(
				"BLOCKED",
				`Nothing was changed — ${p.blocking.length} problem${p.blocking.length === 1 ? "" : "s"} to fix first.`,
				{ blocking: p.blocking },
			);
		}
		if (p.changes.length === 0) {
			return { applied: true, clubId: club.clubId, plan: view(p), changed: [] };
		}

		try {
			await applyUpdateGuest(built.input);
		} catch (e) {
			// The writer refused or lost a race. Re-plan rather than read its
			// message: if the guest moved under us, say so with the fresh plan.
			const fresh = await build(club.clubId, guestId, args);
			if (hashOf(fresh) !== args.planHash) throw stale(fresh);
			throw e;
		}
		return {
			applied: true,
			clubId: club.clubId,
			changed: p.changes,
			...(p.clearsGuestBookEmail
				? { clearedGuestBookEmail: p.clearsGuestBookEmail }
				: {}),
			note: "GavelUp tells no one. Let the guest know yourself if they should hear of this.",
		};
	},
};
