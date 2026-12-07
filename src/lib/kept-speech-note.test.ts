import { describe, expect, it } from "vitest";
import { keptSpeechNote } from "./kept-speech-note";

const base = {
	isSpeakerRole: true,
	assigneeId: "m1",
	assigneeGuestId: null,
	assigneeName: "Ada Lovelace",
	speechTitle: "Ice Breaker",
	isSelf: false,
};

describe("keptSpeechNote (#1712)", () => {
	it("an officer's release names the member and quotes the title", () => {
		// protects=the officer is told whose list the speech went to
		// fails_when=the name or the quoted title is missing
		// no_claim=the toast rendering
		expect(keptSpeechNote(base)).toBe(
			`"Ice Breaker" is saved in Ada Lovelace's unscheduled speeches.`,
		);
	});

	it("your own release says your", () => {
		// protects=a member releasing their own role reads "your"
		// fails_when=isSelf is ignored
		// no_claim=none beyond protects
		expect(keptSpeechNote({ ...base, isSelf: true })).toBe(
			`"Ice Breaker" is saved in your unscheduled speeches.`,
		);
	});

	it("a null name reads the speaker's", () => {
		// protects=a holder with no resolvable name still gets a sentence
		// fails_when=the text says "null's"
		// no_claim=none beyond protects
		expect(keptSpeechNote({ ...base, assigneeName: null })).toBe(
			`"Ice Breaker" is saved in the speaker's unscheduled speeches.`,
		);
	});

	it("a guest holder gets no note", () => {
		// protects=a guest's speech is deleted on unlink (#1533), so nothing is "kept"
		// fails_when=the guest arm is dropped
		// no_claim=none beyond protects
		expect(
			keptSpeechNote({
				...base,
				assigneeId: null,
				assigneeGuestId: "g1",
			}),
		).toBeNull();
	});

	it("a non-speaker role gets no note", () => {
		// protects=only speaker roles carry a speech
		// fails_when=isSpeakerRole is ignored
		// no_claim=none beyond protects
		expect(keptSpeechNote({ ...base, isSpeakerRole: false })).toBeNull();
	});

	it("an open slot and a slot with no speech get no note", () => {
		// protects=nothing is claimed when no speech exists
		// fails_when=a null title still produces a sentence
		// no_claim=none beyond protects
		expect(keptSpeechNote({ ...base, speechTitle: null })).toBeNull();
		expect(keptSpeechNote({ ...base, assigneeId: null })).toBeNull();
	});

	it("a stored TBA title is a kept speech, called 'The speech'", () => {
		// protects=a speech with real content under the placeholder title is
		//   still reported, without quoting "TBA" as its name
		// fails_when=the title is quoted as "TBA", or the note is dropped
		// no_claim=none beyond protects
		expect(keptSpeechNote({ ...base, speechTitle: "TBA" })).toBe(
			"The speech is saved in Ada Lovelace's unscheduled speeches.",
		);
	});
});
