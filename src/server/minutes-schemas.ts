// Input schema for the Table Topics add-speaker server fn (#1774), split out of
// `minutes.ts` so the schema is directly testable while the server-fn module
// exports only server fns and types (`server-modules.guard.test.ts`).
//
// Pure: no `#/db`. Keep the server-fn factory's name out of this file, prose
// included, or the guard's raw substring scan opts it back in.
import { z } from "zod";

const uuid = z.string().uuid();

export const addSpeakerSchema = z
	.object({
		meetingId: uuid,
		// Optional client-supplied id for the new Table Topics speaker row (#176
		// slice 2) — the stable target for later remove/move ops; replays no-op.
		id: uuid.optional(),
		// Optional client-supplied id for an INLINE new guest (#176 slice 5) —
		// distinct from `id` (the speaker-row id). Threads the guest PK so an
		// offline new-guest speaker replays idempotently (no orphan guest).
		newGuestId: uuid.optional(),
		memberId: uuid.optional(),
		guestId: uuid.optional(),
		// Name only (#1157): the Table Topics capture sends a name and nothing else,
		// and an address is written to a Person only under an officer's session.
		// Zod strips an extra key, so one a stale tab still sends is dropped rather
		// than stored. `addGuestSchema` (admin-only) keeps the wider
		// `newGuestSchema`.
		newGuest: z.object({ name: z.string().trim().min(1) }).optional(),
		// Self-asserted Ballot Counter identity (#510) — see
		// `requireVoteCounterCapability`. Omitted (or ignored) on the admin path.
		selfMemberId: uuid.nullable().optional(),
	})
	.refine(
		(d) => Boolean(d.memberId) || Boolean(d.guestId) || Boolean(d.newGuest),
		{ message: "Provide a member or guest speaker." },
	)
	.refine((d) => !(d.memberId && (d.guestId || d.newGuest)), {
		message: "A speaker is a member OR a guest, not both.",
	});
