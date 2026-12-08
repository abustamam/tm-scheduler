import { isRealSpeechTitle } from "#/lib/speech-title";

/**
 * The line that tells an officer a speech was kept (#1712). Releasing a member
 * speaker, or reassigning their slot, unlinks the speech but never deletes it
 * (ADR-0009): it stays with the person under "Unscheduled speeches".
 *
 * Null unless the slot was a speaker role held by a MEMBER with a speech row.
 * `speechTitle` is NOT NULL on the speech row, so a non-null title means a row
 * exists, and a stored `TBA` with real content is a kept speech too; it reads
 * as "The speech" because a placeholder is no name to quote.
 */
export function keptSpeechNote(args: {
	isSpeakerRole: boolean;
	assigneeId: string | null;
	assigneeGuestId: string | null;
	assigneeName: string | null;
	speechTitle: string | null;
	isSelf: boolean;
}): string | null {
	if (
		!args.isSpeakerRole ||
		args.assigneeId === null ||
		args.assigneeGuestId !== null ||
		args.speechTitle === null
	) {
		return null;
	}
	const subject = isRealSpeechTitle(args.speechTitle)
		? `"${args.speechTitle}"`
		: "The speech";
	const whose = args.isSelf
		? "your"
		: args.assigneeName
			? `${args.assigneeName}'s`
			: "the speaker's";
	return `${subject} is saved in ${whose} unscheduled speeches.`;
}
