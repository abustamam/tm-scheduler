/**
 * The public write surface for the Timer's measured times (#730).
 *
 * Wrapper only. Every decision — the archive gate, the meeting window, the
 * timeable-role refusal, the three-arm actor ladder and the overwrite floor —
 * lives in `timings-logic.ts`, because a `createServerFn` handler cannot be
 * invoked from vitest and a rule that lives in one is unreachable by any test
 * or guard (CODING_STANDARDS, "Server modules must keep `pg` out of the client
 * bundle", second motive).
 *
 * PUBLIC and session-less by design: the Timer taps a link out of a chat
 * thread and has no session at all. `actorMemberId` is therefore an ASSERTION
 * rather than proof — the same honour-system identity model the rest of this
 * product runs on (#317) — which is why the arm that admitted the write is
 * persisted on the row and in `activity_log`.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { SPEAKER_NAME_MAX } from "#/lib/table-topics-timer-speakers";
import {
	addTableTopicsSpeakerAsTimer,
	listTableTopicsSpeakersForTimer,
	moveTableTopicsSpeakerAsTimer,
	recordMeetingTiming,
	removeTableTopicsSpeakerAsTimer,
} from "./timings-logic";

const uuid = z.string().uuid();

/**
 * A measured duration in WHOLE SECONDS.
 *
 * Bounded on BOTH sides at the edge, not only by the database's non-negative
 * check. This endpoint takes a number off a public request with no session, and
 * the column is an `integer`: a value past 2^31 makes Postgres throw a range
 * error the caller sees as a 500 rather than as "that is not a time". Twelve
 * hours is far past any meeting this app describes and still leaves a
 * pathological-but-honest measurement recordable.
 */
const MAX_ELAPSED_SECONDS = 12 * 60 * 60;

/** A mark, in MINUTES, as the printed agenda states it. `.nullable()` because a
 *  beat can legitimately carry a partial trio, and the row records that
 *  honestly rather than inventing an edge. */
const mark = z.number().finite().min(0).max(600).nullable();

const recordTimingSchema = z.object({
	meetingId: uuid,
	/** The subject (#1696): EXACTLY ONE of an agenda slot or a Table Topics
	 *  speaker. A request carrying neither, or both, is rejected here, before it
	 *  can reach a row whose subject is nothing — the table's CHECK is the
	 *  second wall, not the first. */
	slotId: uuid.optional(),
	tableTopicsSpeakerId: uuid.optional(),
	elapsedSeconds: z.number().int().min(0).max(MAX_ELAPSED_SECONDS),
	/** The marks in force when the clock stopped. OMITTED on a correction, which
	 *  must leave the stored copy alone — an officer fixing a mistyped number is
	 *  not re-deciding the window it was judged against. */
	marks: z
		.object({ green: mark, yellow: mark, red: mark })
		.partial()
		.optional(),
	/** Self-asserted roster member id (#317). Club-scoped server-side; a real
	 *  session wins over it. */
	actorMemberId: uuid.optional(),
});

const oneSubject = (d: {
	slotId?: string;
	tableTopicsSpeakerId?: string;
}): boolean =>
	(d.slotId === undefined) !== (d.tableTopicsSpeakerId === undefined);

/**
 * Record — or correct — one segment's measured time.
 *
 * POST, and it stays POST: a `createServerFn`'s URL is derived from its file
 * and export name, so flipping the method later is a breaking change for every
 * tab already open (CLAUDE.md's note on #504).
 */
export const recordTiming = createServerFn({ method: "POST" })
	.validator((input: unknown) => {
		const data = recordTimingSchema.parse(input);
		if (!oneSubject(data)) {
			throw new Error("Record a time against a segment or a speaker.");
		}
		return data;
	})
	.handler(async ({ data }) =>
		recordMeetingTiming({
			meetingId: data.meetingId,
			slotId: data.slotId,
			tableTopicsSpeakerId: data.tableTopicsSpeakerId,
			elapsedSeconds: data.elapsedSeconds,
			marks: data.marks,
			// The RAW claim, handed to the seam under the name the resolver uses.
			// Spelled out rather than spread, because the rename is the whole
			// point: what arrives is what a client SAID, and `resolveWriteActor`
			// club-scopes it before anything is credited to it (#396).
			claimedActorMemberId: data.actorMemberId,
		}),
	);

const addSpeakerSchema = z
	.object({
		meetingId: uuid,
		/** The speaker row's id, minted by the client so a replay is a no-op. */
		id: uuid,
		memberId: uuid.optional(),
		guestId: uuid.optional(),
		/** NAME ONLY. `.strict()` so an email or phone sent by a hand-made request
		 *  is rejected rather than silently dropped. */
		newGuest: z
			.object({ name: z.string().trim().min(1).max(SPEAKER_NAME_MAX) })
			.strict()
			.optional(),
		newGuestId: uuid.optional(),
		actorMemberId: uuid.optional(),
	})
	.refine(
		(d) =>
			[d.memberId, d.guestId, d.newGuest].filter((v) => v !== undefined)
				.length === 1,
		{ message: "Pick a member, a guest, or a new guest's name." },
	)
	.refine((d) => d.newGuest === undefined || d.newGuestId !== undefined, {
		message: "A new guest needs an id so a retry does not add twice.",
	});

/**
 * Add a Table Topics speaker from the timer page (#1696). POST and session-less
 * like `recordTiming`; the whole decision lives in
 * `addTableTopicsSpeakerAsTimer`.
 */
export const addTableTopicsSpeakerAsTimerFn = createServerFn({ method: "POST" })
	.validator((input: unknown) => addSpeakerSchema.parse(input))
	.handler(async ({ data }) =>
		addTableTopicsSpeakerAsTimer({
			meetingId: data.meetingId,
			id: data.id,
			memberId: data.memberId,
			guestId: data.guestId,
			newGuest: data.newGuest,
			newGuestId: data.newGuestId,
			claimedActorMemberId: data.actorMemberId,
		}),
	);

const listSpeakersSchema = z.object({
	meetingId: uuid,
	actorMemberId: uuid.optional(),
});

/** The Timer's Table Topics speakers, their times, and who can be added. POST
 *  like the rest of this surface: a claimed identity travels in the body, never
 *  in a URL. */
export const listTableTopicsSpeakersForTimerFn = createServerFn({
	method: "POST",
})
	.validator((input: unknown) => listSpeakersSchema.parse(input))
	.handler(async ({ data }) =>
		listTableTopicsSpeakersForTimer({
			meetingId: data.meetingId,
			claimedActorMemberId: data.actorMemberId,
		}),
	);

const removeSpeakerSchema = z.object({
	meetingId: uuid,
	/** The `table_topics_speakers` row. */
	id: uuid,
	actorMemberId: uuid.optional(),
});

/** Remove a Table Topics speaker from the timer page (#1899). POST and
 *  session-less like the add; the decision is
 *  `removeTableTopicsSpeakerAsTimer`'s. */
export const removeTableTopicsSpeakerAsTimerFn = createServerFn({
	method: "POST",
})
	.validator((input: unknown) => removeSpeakerSchema.parse(input))
	.handler(async ({ data }) =>
		removeTableTopicsSpeakerAsTimer({
			meetingId: data.meetingId,
			id: data.id,
			claimedActorMemberId: data.actorMemberId,
		}),
	);

const moveSpeakerSchema = removeSpeakerSchema.extend({
	/** No upper bound here: the minutes path has no cap, so a list can be longer
	 *  than the Timer's 20. The writer's past-the-end check is the bound. */
	toIndex: z.number().int().min(0),
});

/** Move a Table Topics speaker from the timer page (#1899). POST and
 *  session-less; the decision is `moveTableTopicsSpeakerAsTimer`'s. */
export const moveTableTopicsSpeakerAsTimerFn = createServerFn({
	method: "POST",
})
	.validator((input: unknown) => moveSpeakerSchema.parse(input))
	.handler(async ({ data }) =>
		moveTableTopicsSpeakerAsTimer({
			meetingId: data.meetingId,
			id: data.id,
			toIndex: data.toIndex,
			claimedActorMemberId: data.actorMemberId,
		}),
	);
