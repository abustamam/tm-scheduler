// src/lib/table-topics-timer-speakers.ts
//
// The two bounds on a Table Topics speaker added from the Timer (#1696), stated
// ONCE. The server (`timings-logic.ts`, `timings.ts`) enforces them, and the
// Timer's add form (`meeting-timer.tsx`) reads the same numbers to say so.
// `table-topics-timer-speakers.test.ts` pins the absolute values, so raising
// either one fails a test instead of passing silently.

/** A meeting may carry at most this many Table Topics speakers through the
 *  Timer. Bounds what a claimed (honour-system) identity can mint. */
export const MAX_TABLE_TOPICS_SPEAKERS = 20;

export const TABLE_TOPICS_CAP_MESSAGE = `This meeting already has ${MAX_TABLE_TOPICS_SPEAKERS} Table Topics speakers.`;

/** The longest name, in characters, the Timer accepts for a new guest speaker.
 *  The server's schema (`addTableTopicsSpeakerAsTimerFn`) enforces it and the
 *  add form's input carries it as `maxLength`. */
export const SPEAKER_NAME_MAX = 80;
