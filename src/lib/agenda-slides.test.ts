import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgendaSlot } from "./agenda-runsheet";
import {
	beatDuration,
	beatTiming,
	buildRunOfShow,
	resolveAgendaRows,
} from "./agenda-runsheet";
import {
	buildSlideDeck,
	type ClubForDeck,
	type MeetingForDeck,
	type Slide,
	type SlideDeckInput,
} from "./agenda-slides";
import { buildTemplateSlideDeck } from "./agenda-template-slides";
import type { NextMeetingSummary } from "./next-meeting-summary";
import { slideLayout } from "./slide-layout";

function slot(over: Partial<AgendaSlot>): AgendaSlot {
	return {
		id: "s",
		roleName: "Timer",
		category: "functionary",
		isSpeakerRole: false,
		slotIndex: 0,
		assigneeName: null,
		speechTitle: null,
		projectLevel: null,
		minMinutes: null,
		maxMinutes: null,
		evaluatesSlotId: null,
		evaluates: null,
		...over,
	};
}

const meeting: MeetingForDeck = {
	scheduledAt: new Date("2026-06-25T23:45:00Z"),
	theme: null,
	wordOfTheDay: null,
	wodDefinition: null,
	wodExample: null,
	reminders: null,
	tableTopicsNotes: null,
};

const club: ClubForDeck = {
	name: "MCF Toastmasters Club",
	clubNumber: "28677176",
	district: "District 39",
	timezone: "America/Chicago",
	meetingSchedule: "2nd & 4th Thursday",
	logoUrl: null,
	tableTopicsMinSeconds: null,
	tableTopicsMaxSeconds: null,
};

/** A fixture ballot URL (#510) — no test but the one below cares about its
 *  exact value, only that every vote slide carries one. */
const BALLOT_URL = "https://gavelup.test/club/mcf/meeting/2026-06-25/vote";

/** `buildSlideDeck` with the standard fixtures, overridden per test. The club
 *  config is required (#367), so the helper pins the standard flow and each
 *  test opts into MCF's variant explicitly. */
const build = (over: Partial<SlideDeckInput> = {}) =>
	buildSlideDeck({
		meeting,
		club,
		slots: [],
		geIntroducesFunctionaries: false,
		ballotUrl: BALLOT_URL,
		...over,
	});

const kinds = (slots: AgendaSlot[] = []) => build({ slots }).map((s) => s.kind);

describe("buildSlideDeck anchors", () => {
	it("always emits title and thankYou — even with no slots", () => {
		// The Toastmaster slide is NOT an anchor: it is the Toastmaster's opening
		// beat in slide form and is gated on the role, like every other section
		// (#367).
		expect(kinds([])).toEqual(["title", "guestComments", "thankYou"]);
	});

	it("title slide carries club identity + schedule time", () => {
		const [title] = build();
		expect(title).toMatchObject({
			kind: "title",
			clubName: "MCF Toastmasters Club",
			clubNumber: "28677176",
			district: "District 39",
			timezone: "America/Chicago",
		});
	});

	it("toastmaster slide shows the assignee, or the open placeholder when unclaimed", () => {
		const withTmod = build({
			slots: [
				slot({
					roleName: "Toastmaster of the Day",
					assigneeName: "Schinthia",
				}),
			],
		});
		expect(withTmod[1]).toMatchObject({
			kind: "toastmaster",
			name: "Schinthia",
		});
		// Enabled but unclaimed: the role still has a slot, so it still projects —
		// as a sign-up prompt, exactly as the run sheet prints it.
		const unclaimed = build({
			slots: [slot({ roleName: "Toastmaster of the Day", assigneeName: null })],
		});
		expect(unclaimed[1]).toMatchObject({
			kind: "toastmaster",
			name: "— open —",
		});
	});

	it("omits the toastmaster slide when the club does not run the role (#367)", () => {
		// No Toastmaster-of-the-Day slot at all (the role is disabled, #368) ⇒ the
		// run sheet omits that beat, so the deck must omit the slide rather than
		// projecting "— open —" for a role the club never configured.
		expect(kinds([slot({ roleName: "Grammarian" })])).not.toContain(
			"toastmaster",
		);
	});

	it("thankYou carries the club meeting schedule", () => {
		expect(build().at(-1)).toMatchObject({
			kind: "thankYou",
			meetingSchedule: "2nd & 4th Thursday",
		});
	});
});

describe("buildSlideDeck toastmaster intro + word of the day", () => {
	it("merges theme + WOD word into one toastmasterIntro slide", () => {
		const deck = build({
			meeting: { ...meeting, theme: "Unity", wordOfTheDay: "Synergy" },
		});
		const intro = deck.find((s) => s.kind === "toastmasterIntro");
		expect(intro).toMatchObject({ theme: "Unity", word: "Synergy" });
	});

	it("emits a standalone wordOfDay slide whenever a word is on file (#1677)", () => {
		const withDef = build({
			meeting: {
				...meeting,
				wordOfTheDay: "Synergy",
				wodDefinition: "cooperation",
			},
		});
		expect(withDef.some((s) => s.kind === "wordOfDay")).toBe(true);

		// A word with no definition or example still gets its slide.
		const wordOnly = build({
			meeting: { ...meeting, wordOfTheDay: "Synergy" },
		});
		const slide = wordOnly.find((s) => s.kind === "wordOfDay");
		expect(slide).toMatchObject({
			word: "Synergy",
			definition: null,
			example: null,
		});
		expect(wordOnly.some((s) => s.kind === "toastmasterIntro")).toBe(true);

		// No word: no slide, even with a definition on file.
		const noWord = build({
			meeting: { ...meeting, wordOfTheDay: "  ", wodDefinition: "cooperation" },
		});
		expect(noWord.some((s) => s.kind === "wordOfDay")).toBe(false);
	});

	it("omits toastmasterIntro when neither theme nor WOD is set", () => {
		expect(build().some((s) => s.kind === "toastmasterIntro")).toBe(false);
	});

	it("sits with the Toastmaster's opening, BEFORE the functionary intro (#354)", () => {
		// The word, its definition and its example land together up front, where
		// the room can use them — not stranded several beats later, after the
		// functionaries have been introduced.
		expect(
			build({
				meeting: {
					...meeting,
					theme: "Unity",
					wordOfTheDay: "Synergy",
					wodDefinition: "cooperation",
				},
				slots: [tmod, grammarian],
			}).map((s) => s.kind),
		).toEqual([
			"title",
			"toastmaster",
			"toastmasterIntro",
			"wordOfDay",
			"functionaryIntro",
			// No General Evaluator at this club, so the Toastmaster covers the GE's
			// closing slides (#363). They sit AFTER the functionary intro, which is
			// what this test is about. No `evaluatorEvaluation`: the club runs no
			// evaluators, and that slide is gated on them.
			"functionaryReports",
			"generalEvaluation",
			"guestComments",
			"thankYou",
		]);
	});
});

/**
 * The Grammarian presents the Word of the Day (#354). The slide sits inside the
 * Toastmaster's opening, so it has to say whose it is — otherwise its position
 * implies the Toastmaster (or, under MCF's variant, the General Evaluator)
 * delivers it.
 */
describe("buildSlideDeck word of the day presenter (#354)", () => {
	const wodMeeting: MeetingForDeck = {
		...meeting,
		wordOfTheDay: "Synergy",
		wodDefinition: "cooperation",
	};
	const wod = (slots: AgendaSlot[]) =>
		build({ meeting: wodMeeting, slots }).find((s) => s.kind === "wordOfDay");

	it("attributes the Grammarian and who holds the role", () => {
		expect(wod([tmod, grammarian])).toMatchObject({
			presenter: { role: "Grammarian", name: "Mona" },
		});
	});

	it("shows the open placeholder when the Grammarian is unclaimed", () => {
		expect(
			wod([
				tmod,
				slot({ id: "gr", roleName: "Grammarian", assigneeName: null }),
			]),
		).toMatchObject({ presenter: { role: "Grammarian", name: "— open —" } });
	});

	it("uses the club's OWN name for a renamed Grammarian (#368)", () => {
		expect(
			wod([
				tmod,
				slot({
					id: "gr",
					roleKey: "grammarian",
					roleName: "Wordsmith",
					assigneeName: "Mona",
				}),
			]),
		).toMatchObject({ presenter: { role: "Wordsmith", name: "Mona" } });
	});

	it("attributes nobody when the club does not run a Grammarian", () => {
		// Better a bare word than crediting a role this club never configured.
		expect(wod([tmod, timer])).toMatchObject({ presenter: null });
	});
});

describe("buildSlideDeck speeches", () => {
	const speakers = [
		slot({
			id: "sp1",
			roleName: "Speaker",
			category: "speaker",
			isSpeakerRole: true,
			slotIndex: 0,
			assigneeName: "Rehanna Khan",
			speechTitle: "A Tasteful Historic Profile",
			projectLevel: "Level 1",
			minMinutes: 5,
			maxMinutes: 7,
		}),
		slot({
			id: "sp2",
			roleName: "Speaker",
			category: "speaker",
			isSpeakerRole: true,
			slotIndex: 1,
			assigneeName: "Sudheer Isanaka",
			minMinutes: 5,
			maxMinutes: 7,
		}),
	];

	it("emits one speech slide per speaker then a vote slide", () => {
		expect(kinds(speakers)).toEqual([
			"title",
			"speech",
			"speech",
			"voteSpeaker",
			"awards",
			"guestComments",
			"thankYou",
		]);
	});

	it("binds speakers by role key, not the isSpeakerRole flag (#367/#368)", () => {
		// A club-invented role can also carry isSpeakerRole. It binds to no beat,
		// so it must project no speech slide and win no Best-Speaker vote either.
		const custom = slot({
			id: "cus",
			roleName: "Ice Breaker",
			roleKey: null,
			category: "speaker",
			isSpeakerRole: true,
			assigneeName: "Nadia",
		});
		expect(kinds([custom])).toEqual(["title", "guestComments", "thankYou"]);
		// …while a RENAMED standard speaker role keeps its key and still binds.
		const renamed = slot({
			id: "sp",
			roleName: "Featured Speaker",
			roleKey: "speaker",
			category: "speaker",
			isSpeakerRole: true,
			assigneeName: "Rehanna Khan",
		});
		expect(kinds([renamed])).toContain("speech");
	});

	it("speech slide carries speaker, title, level, and real time range", () => {
		const speech = build({ slots: speakers }).find((s) => s.kind === "speech");
		expect(speech).toMatchObject({
			label: "First Speech",
			speaker: "Rehanna Khan",
			title: "A Tasteful Historic Profile",
			projectLevel: "Level 1",
			time: "5–7 minutes",
		});
	});

	it("vote slide lists assigned speaker names, skipping open slots", () => {
		const withOpen = [
			...speakers,
			slot({
				id: "sp3",
				roleName: "Speaker",
				category: "speaker",
				isSpeakerRole: true,
				slotIndex: 2,
				assigneeName: null,
			}),
		];
		const vote = build({ slots: withOpen }).find(
			(s) => s.kind === "voteSpeaker",
		);
		expect(vote).toMatchObject({ names: ["Rehanna Khan", "Sudheer Isanaka"] });
	});

	it("labels multiple speeches with ordinal words; a lone speech is 'Speech'", () => {
		const two = build({ slots: speakers }).filter((s) => s.kind === "speech");
		expect(two.map((s) => (s as { label: string }).label)).toEqual([
			"First Speech",
			"Second Speech",
		]);
		const one = build({ slots: [speakers[0]] }).find(
			(s) => s.kind === "speech",
		);
		expect(one).toMatchObject({ label: "Speech" });
	});
});

describe("buildSlideDeck table topics", () => {
	const tt = slot({
		id: "tt",
		roleName: "Table Topics Master",
		category: "leadership",
		assigneeName: "Rasheed Bustamam",
	});

	it("emits tableTopics + voteTableTopics when the role exists", () => {
		expect(kinds([tt])).toEqual([
			"title",
			"tableTopics",
			"voteTableTopics",
			"awards",
			"guestComments",
			"thankYou",
		]);
	});

	it("carries the meeting's Table Topics notes, line by line (#880)", () => {
		const slide = build({
			slots: [tt],
			meeting: {
				...meeting,
				tableTopicsNotes:
					"\n1. 🏆 THE COMEBACK  \r\nTell us your story.\n\n\n2. 🤪 WHAT COULD GO WRONG?\n\n",
			},
		}).find((s) => s.kind === "tableTopics");
		expect(slide).toMatchObject({
			notes: [
				"1. 🏆 THE COMEBACK",
				"Tell us your story.",
				"",
				"2. 🤪 WHAT COULD GO WRONG?",
			],
		});
	});

	it("blank or whitespace-only notes leave the slide exactly as before (#880)", () => {
		const plain = build({ slots: [tt] }).find((s) => s.kind === "tableTopics");
		for (const tableTopicsNotes of ["", "   ", " \n\t\n "]) {
			const slide = build({
				slots: [tt],
				meeting: { ...meeting, tableTopicsNotes },
			}).find((s) => s.kind === "tableTopics");
			expect(slide).toEqual(plain);
			expect(slide).toMatchObject({ notes: [] });
		}
	});

	it("table topics slide has master + the standard timing by default", () => {
		const slide = build({ slots: [tt] }).find((s) => s.kind === "tableTopics");
		expect(slide).toMatchObject({
			master: "Rasheed Bustamam",
			timing: "1–2 minutes per speaker · 2:31+ disqualified",
		});
	});

	it("projects the CLUB's window, and the run sheet's marks agree (#443)", () => {
		// The bug this closes: the projector told the room "1–2 minutes" at a club
		// whose own printed agenda says 2:30, while the Timer's card said red at
		// 2:00. Three sources, two of them hardcoded.
		//
		// Both halves are asserted from ONE fixture, because the failure mode is
		// them DISAGREEING — a test that only checked the deck would pass with the
		// marks still hardcoded, which is exactly how this shipped.
		const mcf = {
			...club,
			tableTopicsMinSeconds: 60,
			tableTopicsMaxSeconds: 150,
		};
		const slide = buildSlideDeck({
			meeting,
			club: mcf,
			slots: [tt],
			geIntroducesFunctionaries: false,
			ballotUrl: "https://example.test/ballot",
		}).find((s) => s.kind === "tableTopics");
		expect(slide).toMatchObject({
			timing: "1:00 minimum · 2:30 maximum · 3:01+ disqualified",
		});

		// The Timer's marks, through `resolveAgendaRows` — the seam the printed
		// run sheet, the on-screen agenda and the present page ALL use.
		//
		// Deliberately NOT `buildRunOfShow` directly. The first cut of this test
		// did exactly that, which is why it passed while the run sheet was still
		// unwired: it asserted the BUILDER, not the path production takes. A test
		// that reaches the right answer by a route no user travels proves nothing
		// about the surfaces the issue is about.
		const rows = resolveAgendaRows({
			geIntroducesFunctionaries: false,
			tableTopicsLimits: { minSeconds: 60, maxSeconds: 150 },
			template: null,
			slots: [tt],
		});
		const segment = rows.find(
			(r) => r.roleKey === "table_topics_master" && r.marks,
		);
		// Non-null first: without it, a row that stopped carrying marks entirely
		// would compare undefined to undefined and pass.
		expect(segment).toBeDefined();
		// ABSOLUTE values from 60s/150s, never `toEqual(TABLE_TOPICS_MARKS)`.
		expect(segment?.marks).toEqual({ green: 1, yellow: 1.75, red: 2.5 });
	});

	it("the run sheet falls back to the standard trio when unset (#443)", () => {
		// The half that fails if someone "fixes" the case above by hardcoding a
		// club window into the seam.
		const rows = resolveAgendaRows({
			geIntroducesFunctionaries: false,
			tableTopicsLimits: null,
			template: null,
			slots: [tt],
		});
		const segment = rows.find(
			(r) => r.roleKey === "table_topics_master" && r.marks,
		);
		expect(segment).toBeDefined();
		expect(segment?.marks).toEqual({ green: 1, yellow: 1.5, red: 2 });
	});

	it("omits both table-topics slides when the role is absent", () => {
		expect(kinds([])).not.toContain("tableTopics");
		expect(kinds([])).not.toContain("voteTableTopics");
	});

	// #355: the beat is literally "Impromptu topics using the Word of the Day", so
	// the word has to be on the slide the room is looking at while they use it.
	// The standalone `wordOfDay` slide (#354) is a dozen slides back by then.
	describe("carries the Word of the Day (#355)", () => {
		const wodOf = (over: Partial<MeetingForDeck>) =>
			build({ slots: [tt], meeting: { ...meeting, ...over } }).find(
				(s) => s.kind === "tableTopics",
			);

		it("reminds the room of the word and its definition", () => {
			expect(
				wodOf({
					wordOfTheDay: "Momentum",
					wodDefinition: "impetus gained by a moving object",
				}),
			).toMatchObject({
				word: "Momentum",
				definition: "impetus gained by a moving object",
			});
		});

		it("shows the word even with no definition — a narrower gate than #354's", () => {
			// The standalone slide needs a definition or an example to be worth a
			// slide of its own, so a club that sets only the word gets none at all —
			// which is exactly the club whose Table Topics segment would otherwise
			// have no record of the word anywhere.
			expect(wodOf({ wordOfTheDay: "Momentum" })).toMatchObject({
				word: "Momentum",
				definition: null,
			});
		});

		it("carries no example — the word is being used here, not presented", () => {
			expect(
				wodOf({
					wordOfTheDay: "Momentum",
					wodDefinition: "impetus",
					wodExample: "The momentum of the river keeps moving forward.",
				}),
			).not.toMatchObject({ example: expect.anything() });
		});

		it("is blank when the meeting has no Word of the Day", () => {
			expect(wodOf({})).toMatchObject({ word: null, definition: null });
		});

		it("ignores a whitespace-only word, like every other WOD surface", () => {
			expect(wodOf({ wordOfTheDay: "   ", wodDefinition: "  " })).toMatchObject(
				{
					word: null,
					definition: null,
				},
			);
		});
	});
});

describe("buildSlideDeck vote slides (#367)", () => {
	const timer = slot({ id: "ti", roleName: "Timer", assigneeName: "Alex" });
	const speaker = slot({
		id: "sp1",
		roleName: "Speaker",
		category: "speaker",
		isSpeakerRole: true,
		assigneeName: "Rehanna Khan",
	});
	const ttm = slot({
		id: "tt",
		roleName: "Table Topics Master",
		category: "leadership",
		assigneeName: "Rasheed Bustamam",
	});
	const evaluator = slot({
		id: "ev",
		roleName: "Evaluator",
		category: "evaluator",
		assigneeName: "Saiful Haque",
	});

	// Every vote beat in the run sheet (6, 8 and 10) drops its timer's-report
	// clause via the same `fallback` when the club runs no Timer. All three vote
	// SLIDES have to adapt on the same signal or the deck prompts the presenter
	// to call for a report from a role nobody holds.
	it("all three vote slides carry whether the club runs a Timer", () => {
		const votes = (slots: AgendaSlot[]) => {
			const deck = build({ slots });
			return {
				speaker: deck.find((s) => s.kind === "voteSpeaker"),
				tableTopics: deck.find((s) => s.kind === "voteTableTopics"),
				evaluator: deck.find((s) => s.kind === "voteEvaluator"),
			};
		};
		const withTimer = votes([speaker, ttm, evaluator, timer]);
		expect(withTimer.speaker).toMatchObject({ hasTimer: true });
		expect(withTimer.tableTopics).toMatchObject({ hasTimer: true });
		expect(withTimer.evaluator).toMatchObject({ hasTimer: true });

		const noTimer = votes([speaker, ttm, evaluator]);
		expect(noTimer.speaker).toMatchObject({ hasTimer: false });
		expect(noTimer.tableTopics).toMatchObject({ hasTimer: false });
		expect(noTimer.evaluator).toMatchObject({ hasTimer: false });
	});

	it("keeps every vote slide, with a null ballot URL, when digital voting is off (#770)", () => {
		const on = build({ slots: [speaker, ttm, evaluator] });
		const off = build({ slots: [speaker, ttm, evaluator], ballotUrl: null });
		const voteKinds = (d: typeof on) =>
			d.filter((s) => s.kind.startsWith("vote")).map((s) => s.kind);
		// The SAME vote slides, in the same places — a paper-ballot room still
		// needs the nominees on the wall.
		expect(voteKinds(off)).toEqual(voteKinds(on));
		expect(voteKinds(off).length).toBeGreaterThan(0);
		for (const s of off.filter((x) => x.kind.startsWith("vote"))) {
			expect((s as { ballotUrl: string | null }).ballotUrl).toBeNull();
		}
	});

	it("carries the ballot URL on every vote slide (#510)", () => {
		const deck = build({ slots: [speaker, ttm, evaluator] });
		const voteSlides = deck.filter((s) => s.kind.startsWith("vote"));
		expect(voteSlides.length).toBeGreaterThan(0);
		for (const s of voteSlides) {
			expect(s).toHaveProperty("ballotUrl");
			expect((s as { ballotUrl: string }).ballotUrl).toContain("/vote");
		}
	});
});

/**
 * The deck's half of #363. The printed run sheet already says who hands the room
 * to whom; these slides put the same cue on the wall at the moment the person on
 * deck needs it, and name the segment leader who calls each vote.
 *
 * Every gate and every fallback here mirrors the run sheet's hand-off beats —
 * `agenda-parity.test.ts` proves the two agree row-for-slide across the whole
 * degenerate-club matrix; this suite pins the copy.
 */
describe("hand-off slides (#363)", () => {
	const totd = slot({
		id: "tm",
		roleName: "Toastmaster of the Day",
		category: "leadership",
		assigneeName: "Faisal",
	});
	const ttMaster = slot({
		id: "tt",
		roleName: "Table Topics Master",
		category: "leadership",
		assigneeName: "Rasheed",
	});
	const genEval = slot({
		id: "ge",
		roleName: "General Evaluator",
		category: "leadership",
		assigneeName: "Riyaz",
	});
	const speaker = slot({
		id: "sp1",
		roleName: "Speaker",
		category: "speaker",
		isSpeakerRole: true,
		assigneeName: "Jagpal",
	});
	const evaluator = slot({
		id: "ev1",
		roleName: "Evaluator",
		category: "evaluator",
		assigneeName: "Priya",
		evaluatesSlotId: "sp1",
		evaluates: { speakerName: "Jagpal" },
	});
	const CLUB = [totd, ttMaster, genEval, speaker, evaluator];

	const handoffs = (over: Partial<SlideDeckInput> = {}) =>
		build({ slots: CLUB, ...over }).filter(
			(s): s is Extract<Slide, { kind: "handoff" }> => s.kind === "handoff",
		);

	/** The three vote slides, named rather than matched on a `"vote"` prefix — a
	 *  future kind starting with "vote" but carrying no caller would otherwise
	 *  slip through and read `undefined` instead of failing to compile. */
	const VOTE_KINDS = [
		"voteSpeaker",
		"voteTableTopics",
		"voteEvaluator",
	] as const;
	const isVoteSlide = (
		s: Slide,
	): s is Extract<Slide, { kind: (typeof VOTE_KINDS)[number] }> =>
		(VOTE_KINDS as readonly string[]).includes(s.kind);

	// `CLUB` runs no functionary, so the OPENING hand-off into the General
	// Evaluator no longer fires (#449): it exists only to set up the functionary
	// intro, which this club has nothing to fill. The post-Table-Topics hand-off
	// into the GE is unaffected and still appears below, from the Table Topics
	// Master. The next test covers the club that does run functionaries.
	it("projects each hand-off, in run-sheet order, naming both parties", () => {
		expect(handoffs({ geIntroducesFunctionaries: true })).toEqual([
			{
				kind: "handoff",
				key: "handoff:the speakers@speakers",
				from: { role: "Toastmaster of the Day", name: "Faisal" },
				to: "the speakers",
				toLabel: "the speakers",
				toNames: [],
			},
			{
				kind: "handoff",
				key: "handoff:the Table Topics Master@tableTopicsMaster",
				from: { role: "Toastmaster of the Day", name: "Faisal" },
				to: "the Table Topics Master",
				toLabel: "the Table Topics Master",
				toNames: ["Rasheed"],
			},
			{
				kind: "handoff",
				key: "handoff:the General Evaluator@generalEvaluator",
				from: { role: "Table Topics Master", name: "Rasheed" },
				to: "the General Evaluator",
				toLabel: "the General Evaluator",
				toNames: ["Riyaz"],
			},
			{
				kind: "handoff",
				key: "handoff:the speech evaluators@evaluators",
				from: { role: "General Evaluator", name: "Riyaz" },
				to: "the speech evaluators",
				toLabel: "the speech evaluators",
				toNames: [],
			},
		]);
	});

	// The other half of the narrowing above: with functionaries present the
	// opening hand-off is back, so #449 gated the beat rather than removing it.
	it("MCF variant: the opening GE hand-off returns once the club runs functionaries", () => {
		const timer = {
			...totd,
			id: "ti",
			roleKey: "timer",
			roleName: "Timer",
			category: "functionary" as const,
			assigneeName: "Tara",
		};
		expect(
			handoffs({
				geIntroducesFunctionaries: true,
				slots: [...CLUB, timer],
			}).map((s) => s.to),
		).toEqual([
			"the General Evaluator",
			"the speakers",
			"the Table Topics Master",
			"the General Evaluator",
			"the speech evaluators",
		]);
	});

	it("has no opening GE hand-off in the standard flow — the GE is not introduced there", () => {
		// The beat exists only under MCF's variant, where the swap puts the General
		// Evaluator in front of the room at the top of the meeting.
		expect(handoffs().map((s) => s.to)).toEqual([
			"the speakers",
			"the Table Topics Master",
			"the General Evaluator",
			"the speech evaluators",
		]);
	});

	it("names the caller on each vote slide", () => {
		const deck = build({ slots: CLUB, geIntroducesFunctionaries: true });
		const votes = deck.filter(isVoteSlide);
		expect(votes.map((s) => s.caller)).toEqual([
			{ role: "Toastmaster of the Day", name: "Faisal" },
			{ role: "Table Topics Master", name: "Rasheed" },
			{ role: "General Evaluator", name: "Riyaz" },
		]);
	});

	it("leaves the caller null when the club runs no such role — the vote still happens", () => {
		// The run sheet keeps the row via `renderUnowned` and prints the bare role
		// name in its `who` column; the slide has no column to fill, so it drops the
		// attribution line rather than crediting a role nobody holds.
		const deck = build({ slots: [speaker, evaluator] });
		expect(deck.find((s) => s.kind === "voteSpeaker")).toMatchObject({
			caller: null,
		});
	});

	it("hands the room back to the Toastmaster when the club runs no Table Topics Master", () => {
		// Mirrors the beat's `fallback: { unless: TABLE_TOPICS_ROLE, owner:
		// TOASTMASTER_ROLE }` — with no Table Topics segment the Toastmaster never
		// gave the room away, so the hand-off stays on them rather than vanishing.
		expect(handoffs({ slots: [totd, genEval, speaker, evaluator] })).toEqual([
			{
				kind: "handoff",
				key: "handoff:the speakers@speakers",
				from: { role: "Toastmaster of the Day", name: "Faisal" },
				to: "the speakers",
				toLabel: "the speakers",
				toNames: [],
			},
			{
				kind: "handoff",
				key: "handoff:the General Evaluator@generalEvaluator",
				from: { role: "Toastmaster of the Day", name: "Faisal" },
				to: "the General Evaluator",
				toLabel: "the General Evaluator",
				toNames: ["Riyaz"],
			},
			{
				kind: "handoff",
				key: "handoff:the speech evaluators@evaluators",
				from: { role: "General Evaluator", name: "Riyaz" },
				to: "the speech evaluators",
				toLabel: "the speech evaluators",
				toNames: [],
			},
		]);
	});

	it("hands the evaluators to the Toastmaster when the club runs no General Evaluator", () => {
		const tos = handoffs({ slots: [totd, ttMaster, speaker, evaluator] });
		// No General Evaluator ⇒ nobody to introduce, so that hand-off is gone…
		expect(tos.map((s) => s.to)).toEqual([
			"the speakers",
			"the Table Topics Master",
			"the speech evaluators",
		]);
		// …and the Toastmaster introduces the evaluators instead.
		expect(tos.at(-1)?.from).toEqual({
			role: "Toastmaster of the Day",
			name: "Faisal",
		});
	});

	it("drops the hand-off when neither the owner nor the fallback owner exists", () => {
		// No Table Topics Master AND no Toastmaster of the Day: the beat has nobody
		// to own it and carries no `renderUnowned`, so print omits the row and the
		// deck must omit the slide.
		expect(handoffs({ slots: [genEval, speaker, evaluator] })).toEqual([
			{
				kind: "handoff",
				key: "handoff:the speech evaluators@evaluators",
				from: { role: "General Evaluator", name: "Riyaz" },
				to: "the speech evaluators",
				toLabel: "the speech evaluators",
				toNames: [],
			},
		]);
	});

	/**
	 * The deck half of the printed row's "names nobody when unassigned" case
	 * (#585). Both surfaces derive `toNames` through `introducedNames`, so this
	 * is the one place the DECK's empty list is produced by the real derivation
	 * rather than hand-written into a fixture — every other `toNames` assertion
	 * in this file is non-empty, and slide-layout.test.ts constructs its `[]` by
	 * hand, so without this the empty path is unreached on this side.
	 *
	 * Note the contrast with the test directly below: `from.name` DOES show the
	 * "— open —" placeholder for an unclaimed introducer, because that is a
	 * person the room has to be told is missing. `toNames` does not, because a
	 * list of people to introduce has nobody in it. Same slide, two rules, and
	 * they are easy to conflate.
	 */
	it("carries an empty toNames when the target role is unassigned", () => {
		// An unclaimed SPEAKER slot is dropped from the deck (#1484), so the
		// unassigned target here is the evaluator slot of a booked speaker.
		const open = handoffs({
			slots: [totd, speaker, { ...evaluator, assigneeName: null }],
		});
		expect(open).toEqual([
			{
				kind: "handoff",
				key: "handoff:the speakers@speakers",
				from: { role: "Toastmaster of the Day", name: "Faisal" },
				to: "the speakers",
				toLabel: "the speakers",
				toNames: [],
			},
			{
				kind: "handoff",
				key: "handoff:the speech evaluators@evaluators",
				from: { role: "Toastmaster of the Day", name: "Faisal" },
				to: "the speech evaluators",
				toLabel: "the speech evaluators",
				toNames: [],
			},
		]);
	});

	it("names an unclaimed role's placeholder, exactly as the printed row does", () => {
		// An enabled-but-unclaimed role still has a slot, so both surfaces still
		// render the hand-off — print as "Toastmaster of the Day · — open —", and
		// the slide the same way. Suppressing it here would hide a cue the printed
		// agenda keeps.
		const open = handoffs({
			slots: [{ ...totd, assigneeName: null }, speaker],
		});
		expect(open).toEqual([
			{
				kind: "handoff",
				key: "handoff:the speakers@speakers",
				from: { role: "Toastmaster of the Day", name: "— open —" },
				to: "the speakers",
				toLabel: "the speakers",
				toNames: [],
			},
		]);
	});

	it("gives every hand-off it projects its own label in the jump grid", () => {
		// `slideLayout`'s HANDOFF_HEADER is keyed on `to` and falls back to a bare
		// "Hand-off" for an unmapped target — deliberately, so a new one cannot take
		// the deck down mid-meeting. Nothing tied that map to the targets this
		// function actually emits, though: slide-layout.test.ts asserts the four
		// keys as literals, the tests above assert the four `to` values as literals,
		// and neither notices the other. Add a fifth hand-off here and both lists
		// fail, both get updated, and the new slide lands in the overview grid as a
		// second row reading "Hand-off" — the exact ambiguity #363 exists to remove,
		// arriving silently. This is the assertion that says the fallback is
		// defensive rather than load-bearing.
		// Deliberately NOT `slideName` (#446), though the shape is the same: this maps
		// splash to the literal "splash" so an accidentally-splash hand-off trips the
		// `not.toContain("Hand-off")` check below, whereas `slideName` would return
		// the headline and hide it. Keep the copy; it is load-bearing here.
		const headers = handoffs({ geIntroducesFunctionaries: true }).map((s) => {
			const layout = slideLayout(s, null);
			return layout.chrome === "content" ? layout.header : "splash";
		});
		expect(headers).not.toContain("Hand-off");
		// Four labels for five slides: the two hand-offs INTO the General Evaluator
		// are the same transition and share one, which is why this is not 5.
		expect(new Set(headers).size).toBe(4);
	});

	it("binds by role key, so a renamed role keeps its hand-offs under the club's name", () => {
		const renamed = handoffs({
			slots: [
				{ ...totd, roleKey: "toastmaster_of_the_day", roleName: "Emcee" },
				speaker,
			],
		});
		expect(renamed).toEqual([
			{
				kind: "handoff",
				key: "handoff:the speakers@speakers",
				from: { role: "Emcee", name: "Faisal" },
				to: "the speakers",
				toLabel: "the speakers",
				toNames: [],
			},
		]);
	});
});

// Shared fixtures for the functionary + evaluation-session suites below.
const tmod = slot({
	id: "tm",
	roleName: "Toastmaster of the Day",
	category: "leadership",
	assigneeName: "Schinthia",
});
const ge = slot({
	id: "ge",
	roleName: "General Evaluator",
	category: "leadership",
	assigneeName: "Saiful Haque",
});
const grammarian = slot({
	id: "gr",
	roleName: "Grammarian",
	category: "functionary",
	assigneeName: "Mona",
});
const timer = slot({
	id: "ti",
	roleName: "Timer",
	category: "functionary",
	assigneeName: "Bilal",
});

/**
 * The functionary-intro slide (#367) — that beat of the run-of-show in slide
 * form: whoever owns it introduces the functionaries and each explains their
 * role. The default owner is the Toastmaster of the Day — the standard flow —
 * and the `geIntroducesFunctionaries` flag hands it to the General Evaluator
 * (MCF). This is the slide that used to be `geIntro`, which hardcoded MCF's
 * variant.
 */
describe("buildSlideDeck functionary intro (#367)", () => {
	it("is owned by the Toastmaster of the Day by default", () => {
		const slide = build({ slots: [tmod, ge, grammarian] }).find(
			(s) => s.kind === "functionaryIntro",
		);
		expect(slide).toMatchObject({
			owner: "Toastmaster of the Day",
			name: "Schinthia",
			team: [{ role: "Grammarian", name: "Mona" }],
		});
	});

	it("is owned by the General Evaluator under MCF's variant", () => {
		const slide = build({
			slots: [tmod, ge, grammarian],
			geIntroducesFunctionaries: true,
		}).find((s) => s.kind === "functionaryIntro");
		expect(slide).toMatchObject({
			owner: "General Evaluator",
			name: "Saiful Haque",
			team: [{ role: "Grammarian", name: "Mona" }],
		});
	});

	it("lists every functionary the club runs, open ones included", () => {
		const openTimer = slot({ id: "ti", roleName: "Timer", assigneeName: null });
		const slide = build({ slots: [tmod, grammarian, openTimer] }).find(
			(s) => s.kind === "functionaryIntro",
		);
		expect(slide).toMatchObject({
			team: [
				{ role: "Grammarian", name: "Mona" },
				{ role: "Timer", name: "— open —" },
			],
		});
	});

	it("is omitted when the club runs no functionary roles", () => {
		expect(kinds([tmod, ge])).not.toContain("functionaryIntro");
	});

	it("renders for a club whose functionaries are ALL club-invented (#371)", () => {
		// #368's disable lifecycle plus a club's own roles: the slide used to
		// vanish because the gate resolved against the four standard keys, while
		// its own `team` came from the category. Same definition now.
		const jokeMaster = slot({
			id: "jm",
			roleName: "Joke Master",
			assigneeName: "Nadia",
		});
		const slide = build({ slots: [tmod, jokeMaster] }).find(
			(s) => s.kind === "functionaryIntro",
		);
		expect(slide).toMatchObject({
			owner: "Toastmaster of the Day",
			team: [{ role: "Joke Master", name: "Nadia" }],
		});
	});

	it("is omitted when neither the owning role nor its cover has a slot", () => {
		// Default owner is the Toastmaster of the Day: a GE + functionaries is
		// not enough under the standard flow.
		expect(kinds([ge, grammarian])).not.toContain("functionaryIntro");
		// Under MCF's variant the owner is the General Evaluator — but the
		// Toastmaster covers that whole role (#363), so it takes losing BOTH.
		const mcf = build({
			slots: [grammarian],
			geIntroducesFunctionaries: true,
		}).map((s) => s.kind);
		expect(mcf).not.toContain("functionaryIntro");
	});

	it("is covered by the Toastmaster under MCF's variant when the club runs no General Evaluator (#363)", () => {
		// This slide is GE-owned under the variant, so it needs the same cover as
		// the GE's other slides. Without it a club with functionaries and no GE
		// projected no intro at all — and then projected the reports slide cueing
		// the very functionaries nobody had introduced.
		const deck = build({
			slots: [tmod, timer, grammarian],
			geIntroducesFunctionaries: true,
		});
		expect(deck.find((s) => s.kind === "functionaryIntro")).toMatchObject({
			owner: "Toastmaster of the Day",
			name: "Schinthia",
			team: [
				{ role: "Timer", name: "Bilal" },
				{ role: "Grammarian", name: "Mona" },
			],
		});
		// The slide it cues is owned by the same person, on the same deck.
		expect(deck.find((s) => s.kind === "functionaryReports")).toMatchObject({
			owner: "Toastmaster of the Day",
			name: "Schinthia",
		});
	});

	it("binds the owner by role key, so a renamed role still owns it (#368)", () => {
		const renamed = slot({
			id: "tm",
			roleName: "Master of Ceremonies",
			roleKey: "toastmaster_of_the_day",
			category: "leadership",
			assigneeName: "Schinthia",
		});
		const slide = build({ slots: [renamed, grammarian] }).find(
			(s) => s.kind === "functionaryIntro",
		);
		expect(slide).toMatchObject({ name: "Schinthia" });
	});

	it("sits before the speeches, where the old geIntro slide did", () => {
		expect(kinds([tmod, grammarian])).toEqual([
			"title",
			"toastmaster",
			"functionaryIntro",
			// This club runs no General Evaluator, so the Toastmaster covers the
			// role's closing slides (#363) — including the functionary reports, which
			// is what cues the Grammarian introduced one slide earlier. No
			// `evaluatorEvaluation`: the club runs no evaluators to evaluate.
			"functionaryReports",
			"generalEvaluation",
			"guestComments",
			"thankYou",
		]);
	});
});

/**
 * The functionary-reports slide (#367, absorbs #353). The General Evaluator
 * calls for the functionary reports, between evaluating the evaluators and the
 * overall meeting evaluation. Unaffected by `geIntroducesFunctionaries` — MCF's
 * closing sequence is everyone else's.
 */
describe("buildSlideDeck functionary reports (#367 / #353)", () => {
	it("lists the functionary roles that report and who holds each", () => {
		const slide = build({ slots: [ge, grammarian, timer] }).find(
			(s) => s.kind === "functionaryReports",
		);
		expect(slide).toMatchObject({
			name: "Saiful Haque",
			team: [
				{ role: "Grammarian", name: "Mona" },
				{ role: "Timer", name: "Bilal" },
			],
		});
	});

	it("comes immediately before the general evaluation", () => {
		const ks = kinds([tmod, ge, grammarian]);
		expect(ks.indexOf("functionaryReports")).toBe(
			ks.indexOf("generalEvaluation") - 1,
		);
	});

	it("follows the evaluations and the Best Evaluator vote", () => {
		const speaker = slot({
			id: "sp1",
			roleName: "Speaker",
			category: "speaker",
			isSpeakerRole: true,
			assigneeName: "Rehanna Khan",
		});
		const evaluator = slot({
			id: "ev1",
			roleName: "Evaluator",
			category: "evaluator",
			assigneeName: "Faisal Ali",
			evaluatesSlotId: "sp1",
			evaluates: { speakerName: "Rehanna Khan" },
		});
		expect(kinds([tmod, ge, grammarian, speaker, evaluator])).toEqual([
			"title",
			"toastmaster",
			"functionaryIntro",
			// The Toastmaster introduces the speakers (#363).
			"handoff",
			"speech",
			"voteSpeaker",
			// No Table Topics segment, so the Toastmaster — who never gave the room
			// away — introduces the General Evaluator, who then introduces the
			// evaluators. Both hand-offs mirror their beats' fallbacks.
			"handoff",
			"handoff",
			"evaluation",
			"voteEvaluator",
			"evaluatorEvaluation",
			"functionaryReports",
			"generalEvaluation",
			"awards",
			"guestComments",
			"thankYou",
		]);
	});

	it("is omitted when the club runs no functionary roles", () => {
		expect(kinds([tmod, ge])).not.toContain("functionaryReports");
	});

	it("omits the Vote Counter, who is a functionary but gives no report (#371)", () => {
		const voteCounter = slot({
			id: "vc",
			roleName: "Vote Counter",
			assigneeName: "Omar",
		});
		const slide = build({ slots: [ge, grammarian, voteCounter] }).find(
			(s) => s.kind === "functionaryReports",
		);
		expect(slide).toMatchObject({
			team: [{ role: "Grammarian", name: "Mona" }],
		});
		// …and with nobody else to report, the slide goes away entirely — the same
		// signal that beat's gate reads, so print and deck can't disagree.
		expect(kinds([tmod, ge, voteCounter])).not.toContain("functionaryReports");
		// The Vote Counter is still introduced: they ARE a functionary.
		expect(kinds([tmod, ge, voteCounter])).toContain("functionaryIntro");
	});

	it("renders for a club whose only functionary is a club-invented one (#371)", () => {
		const jokeMaster = slot({
			id: "jm",
			roleName: "Joke Master",
			assigneeName: "Nadia",
		});
		const slide = build({ slots: [ge, jokeMaster] }).find(
			(s) => s.kind === "functionaryReports",
		);
		expect(slide).toMatchObject({
			team: [{ role: "Joke Master", name: "Nadia" }],
		});
	});

	it("moves to the Toastmaster when there is no General Evaluator (#363)", () => {
		// This used to assert the slide was OMITTED — which meant a club running a
		// Grammarian and no GE introduced them at the top of the meeting and never
		// called for their report. The Toastmaster covers the role instead, and the
		// slide says so rather than announcing "General Evaluator: Schinthia".
		const slide = build({ slots: [tmod, grammarian] }).find(
			(s) => s.kind === "functionaryReports",
		);
		expect(slide).toMatchObject({
			owner: "Toastmaster of the Day",
			name: "Schinthia",
			team: [{ role: "Grammarian", name: "Mona" }],
		});
	});

	it("is omitted when there is neither a General Evaluator nor a Toastmaster", () => {
		// The fallback has nowhere to fall back to, so both surfaces drop it.
		expect(kinds([grammarian])).not.toContain("functionaryReports");
	});

	it("renders identically under MCF's variant, apart from the opening GE hand-off the swap needs", () => {
		const standard = kinds([tmod, ge, grammarian]);
		const mcf = build({
			slots: [tmod, ge, grammarian],
			geIntroducesFunctionaries: true,
		}).map((s) => s.kind);
		// The flag adds exactly one slide — the Toastmaster introducing the General
		// Evaluator before handing them the functionary intro (#363) — and moves
		// nothing else. The functionary-reports stretch this suite is about is
		// untouched.
		expect(mcf.filter((k) => k !== "handoff")).toEqual(
			standard.filter((k) => k !== "handoff"),
		);
		expect(mcf.filter((k) => k === "handoff")).toHaveLength(
			standard.filter((k) => k === "handoff").length + 1,
		);
	});
});

describe("buildSlideDeck evaluation session", () => {
	const speaker = slot({
		id: "sp1",
		roleName: "Speaker",
		category: "speaker",
		isSpeakerRole: true,
		slotIndex: 0,
		assigneeName: "Rehanna Khan",
	});
	const evaluator = slot({
		id: "ev1",
		roleName: "Evaluator",
		category: "evaluator",
		slotIndex: 0,
		assigneeName: "Faisal Ali",
		evaluatesSlotId: "sp1",
		evaluates: { speakerName: "Rehanna Khan" },
	});

	it("orders the full evaluation session correctly", () => {
		expect(kinds([ge, speaker, evaluator])).toEqual([
			"title",
			// No Toastmaster of the Day, so the speakers' hand-off has no owner and
			// no `renderUnowned` — the printed row is dropped too (#363).
			"speech",
			"voteSpeaker",
			// The General Evaluator introduces the evaluators. The hand-off INTO the
			// GE is gone with the Toastmaster: its fallback owner is missing too.
			"handoff",
			"evaluation",
			"voteEvaluator",
			// The evaluator-evaluation beat — the GE evaluates the evaluators, AFTER
			// the Best-Evaluator vote, where the run sheet puts it. The old
			// `evalIntro` slide sat before the evaluations, matching no beat at all.
			"evaluatorEvaluation",
			"generalEvaluation",
			"awards",
			"guestComments",
			"thankYou",
		]);
	});

	it("evaluation slide pairs evaluator to the speaker they evaluate", () => {
		const slide = build({ slots: [ge, speaker, evaluator] }).find(
			(s) => s.kind === "evaluation",
		);
		expect(slide).toMatchObject({
			evaluator: "Faisal Ali",
			speaker: "Rehanna Khan",
			// The window the speech-evaluation beat is TIMED against, derived from
			// that beat's own marks — not a second opinion about it (#356, #583).
			// The deck once hardcoded "2–3 minutes" beside a run sheet that booked
			// 3; #356 removed the hardcoded copy, #507 gave the beat real marks,
			// and this now reads them, so the two agree by construction.
			time: "2–3 minutes",
		});
	});

	it("quotes the beat's timing, so a retimed beat moves the slide (#356)", () => {
		const template = buildRunOfShow({ geIntroducesFunctionaries: false });
		const deck = build({ slots: [ge, speaker, evaluator] });
		expect(deck.find((s) => s.kind === "evaluation")).toMatchObject({
			time: beatTiming(template, "evaluation"),
		});
		expect(deck.find((s) => s.kind === "evaluatorEvaluation")).toMatchObject({
			time: beatTiming(template, "evaluatorEvaluation"),
		});
		expect(deck.find((s) => s.kind === "generalEvaluation")).toMatchObject({
			time: beatTiming(template, "generalEvaluation"),
		});
	});

	/**
	 * The absolute values, because the test above cannot fail on its own (#583).
	 * Stated relative to the very helper it guards, `time: beatTiming(...)` holds
	 * for EVERY definition of `beatTiming` — including one that goes back to
	 * projecting a bare "3 minutes" at an evaluator the Timer red-cards at 3:00.
	 * These are the strings the room reads off the wall.
	 */
	it("projects the window an evaluator is actually timed against (#583)", () => {
		const deck = build({ slots: [ge, speaker, evaluator] });
		expect(deck.find((s) => s.kind === "evaluation")).toMatchObject({
			time: "2–3 minutes",
		});
		// The two GE beats carry no marks — nothing signals against them — so they
		// keep stating a plain budget. Pinned so "give every timed slide a range"
		// cannot quietly become the rule.
		expect(deck.find((s) => s.kind === "evaluatorEvaluation")).toMatchObject({
			time: "2 minutes",
		});
		expect(deck.find((s) => s.kind === "generalEvaluation")).toMatchObject({
			time: "2 minutes",
		});
	});

	/**
	 * The invariant #356 was actually defending, kept intact by #583: the top of
	 * the projected range IS the beat's booked minutes, so the number on the wall
	 * and the number the printed clock reserves cannot drift apart. Same rule
	 * #394 gives the prepared-speech slides.
	 */
	it("ends the evaluation range on the beat's booked duration, not a second opinion", () => {
		const template = buildRunOfShow({ geIntroducesFunctionaries: false });
		const time = beatTiming(template, "evaluation");
		expect(time.split("–")[1]).toBe(beatDuration(template, "evaluation"));
	});

	it("omits GE slides when no General Evaluator slot exists", () => {
		expect(kinds([])).not.toContain("generalEvaluation");
		expect(kinds([])).not.toContain("functionaryReports");
		expect(kinds([])).not.toContain("evaluatorEvaluation");
	});

	/**
	 * This replaces "gates the evaluator evaluation on the General Evaluator, NOT
	 * on the evaluators (#367)", which pinned the decision #363 reverses. The
	 * slide needs BOTH: somebody to give it (the GE, or the Toastmaster covering
	 * the role) and somebody to have evaluated. #367's symmetry argument — a GE
	 * with no evaluators still gets the slide — was defending wrong copy: there
	 * is nothing to evaluate, whoever is holding the room.
	 */
	it("needs an owner AND evaluators, and never names a role the club does not run", () => {
		// Evaluators but nobody to run it: no General Evaluator and no Toastmaster
		// of the Day to cover. The deck used to gate this slide on the EVALUATORS
		// and fall back to the literal role name, projecting "General Evaluator:
		// General Evaluator".
		const noOwner = build({ slots: [speaker, evaluator] });
		expect(noOwner.map((s) => s.kind)).not.toContain("evaluatorEvaluation");
		expect(JSON.stringify(noOwner)).not.toContain("General Evaluator");

		// An owner but nothing to evaluate — the case #367 kept and #363 drops.
		expect(kinds([ge])).not.toContain("evaluatorEvaluation");
		expect(kinds([tmod])).not.toContain("evaluatorEvaluation");

		// Both present ⇒ the slide is there. Not vacuous: the two negatives above
		// would pass if the slide never rendered at all.
		expect(kinds([ge, speaker, evaluator])).toContain("evaluatorEvaluation");
		// …and the Toastmaster covering the role satisfies the owner half (#363).
		expect(kinds([tmod, speaker, evaluator])).toContain("evaluatorEvaluation");
	});

	it("the evaluator-evaluation slide names the GE holder, or the open placeholder when unclaimed", () => {
		const openGe = slot({
			id: "ge",
			roleName: "General Evaluator",
			category: "leadership",
			assigneeName: null,
		});
		expect(
			build({ slots: [ge, speaker, evaluator] }).find(
				(s) => s.kind === "evaluatorEvaluation",
			),
		).toMatchObject({
			owner: "General Evaluator",
			name: "Saiful Haque",
			time: "2 minutes",
		});
		expect(
			build({ slots: [openGe, speaker, evaluator] }).find(
				(s) => s.kind === "evaluatorEvaluation",
			),
		).toMatchObject({ owner: "General Evaluator", name: "— open —" });
	});

	it("the Best-Evaluator vote carries whether the club runs a Timer (#367)", () => {
		// The Best-Evaluator vote beat's fallback drops the timer's-report clause
		// when there is no Timer; the slide's copy has to adapt on the same signal.
		const voteOf = (slots: AgendaSlot[]) =>
			build({ slots }).find((s) => s.kind === "voteEvaluator");
		expect(voteOf([speaker, evaluator])).toMatchObject({ hasTimer: false });
		expect(voteOf([speaker, evaluator, timer])).toMatchObject({
			hasTimer: true,
		});
	});
});

/**
 * The Toastmaster of the Day covers the whole General Evaluator role at a club
 * that runs no GE (#363). The deck has to mirror the run sheet's five relocated
 * beats exactly — `agenda-parity.test.ts` proves the SEQUENCES match; this suite
 * is about the COPY, which ordering parity cannot see.
 *
 * The failure it guards against is specific: three of these slides used to carry
 * only a `name`, and `slide-layout.ts` hardcoded the literal "General Evaluator"
 * beside it. Rendering them for a covering Toastmaster without an `owner` would
 * have projected "General Evaluator: Schinthia" — a role nobody in the room
 * holds, which is the exact defect on the printed side that started #363.
 */
describe("the Toastmaster covers the General Evaluator's role — deck (#363)", () => {
	const speaker = slot({
		id: "sp1",
		roleName: "Speaker",
		category: "speaker",
		isSpeakerRole: true,
		assigneeName: "Rehanna Khan",
	});
	const evaluator = slot({
		id: "ev1",
		roleName: "Evaluator",
		category: "evaluator",
		assigneeName: "Faisal Ali",
		evaluatesSlotId: "sp1",
		evaluates: { speakerName: "Rehanna Khan" },
	});
	/** A full club minus its General Evaluator. */
	const noGe = [tmod, grammarian, timer, speaker, evaluator];

	it("gives all three closing slides to the Toastmaster, naming the right role", () => {
		const deck = build({ slots: noGe });
		expect(deck.find((s) => s.kind === "evaluatorEvaluation")).toMatchObject({
			owner: "Toastmaster of the Day",
			name: "Schinthia",
		});
		expect(deck.find((s) => s.kind === "functionaryReports")).toMatchObject({
			owner: "Toastmaster of the Day",
			name: "Schinthia",
			team: [{ role: "Grammarian", name: "Mona" }, { role: "Timer" }],
		});
		// No `name` on this one: the slide names the ROLE only (`slideLayout` has
		// never shown the holder), so it carries no holder to assert.
		expect(deck.find((s) => s.kind === "generalEvaluation")).toMatchObject({
			owner: "Toastmaster of the Day",
		});
	});

	it("hands the Best-Evaluator vote to the Toastmaster too", () => {
		expect(
			build({ slots: noGe }).find((s) => s.kind === "voteEvaluator"),
		).toMatchObject({
			caller: { role: "Toastmaster of the Day", name: "Schinthia" },
			hasTimer: true,
		});
	});

	it("never projects the words 'General Evaluator' at a club that runs none", () => {
		// Through `slideLayout`, i.e. the text actually rendered on the wall and
		// exported to .pptx — not just the slide data. This is the assertion that
		// would have caught a hardcoded header.
		const rendered = build({ slots: noGe }).map((s) =>
			JSON.stringify(slideLayout(s, null)),
		);
		expect(rendered.filter((t) => t.includes("General Evaluator"))).toEqual([]);
		// Not vacuous: the same club WITH a General Evaluator says it plenty.
		const withGe = build({ slots: [...noGe, ge] }).map((s) =>
			JSON.stringify(slideLayout(s, null)),
		);
		expect(
			withGe.filter((t) => t.includes("General Evaluator")).length,
		).toBeGreaterThan(0);
	});

	it("drops all three when there is no Toastmaster to cover either", () => {
		const ks = kinds([grammarian, timer, speaker, evaluator]);
		expect(ks).not.toContain("evaluatorEvaluation");
		expect(ks).not.toContain("functionaryReports");
		expect(ks).not.toContain("generalEvaluation");
	});

	it("names the covering role as the CLUB names it (#368)", () => {
		const renamed = slot({
			id: "tm",
			roleKey: "toastmaster_of_the_day",
			roleName: "Master of Ceremonies",
			category: "leadership",
			assigneeName: "Schinthia",
		});
		expect(
			build({ slots: [renamed, grammarian] }).find(
				(s) => s.kind === "functionaryReports",
			),
		).toMatchObject({ owner: "Master of Ceremonies", name: "Schinthia" });
	});
});

describe("buildSlideDeck awards + reminders", () => {
	const speaker = slot({
		id: "sp1",
		isSpeakerRole: true,
		roleName: "Speaker",
		category: "speaker",
		assigneeName: "Rehanna Khan",
	});
	const tt = slot({
		id: "tt",
		roleName: "Table Topics Master",
		assigneeName: "Rasheed",
	});
	const evaluator = slot({
		id: "ev",
		roleName: "Evaluator",
		category: "evaluator",
		assigneeName: "Faisal",
	});

	it("awards lists only categories whose sections exist", () => {
		const slide = build({ slots: [speaker, tt, evaluator] }).find(
			(s) => s.kind === "awards",
		);
		expect(slide).toMatchObject({
			categories: [
				{ key: "best_table_topics", label: "Best Table Topics" },
				{ key: "best_evaluator", label: "Best Evaluator" },
				{ key: "best_speaker", label: "Best Speaker" },
			],
		});

		const speakerOnly = build({ slots: [speaker] }).find(
			(s) => s.kind === "awards",
		);
		expect(speakerOnly).toMatchObject({
			categories: [{ key: "best_speaker", label: "Best Speaker" }],
		});
	});

	it("no awards slide when no scored sections exist", () => {
		expect(kinds([])).not.toContain("awards");
	});

	/**
	 * The deck half of #442's golden order. `agenda-parity.test.ts` cannot pin
	 * this: `SECTION_BY_SLIDE` maps `reminders` to `null`, so announcements are
	 * excluded from the run-sheet/deck comparison entirely and parity stays
	 * green whichever order they sit in. `agenda-runsheet.test.ts` carries the
	 * matching assertion for the printed side.
	 */
	it("projects awards → announcements → guest comments (#352, reordered #442)", () => {
		const deck = build({
			slots: [speaker, tt, evaluator],
			meeting: { ...meeting, reminders: "Choose a learning path." },
		});
		const kindsOf = deck.map((s) => s.kind);
		expect(kindsOf.indexOf("reminders")).toBe(kindsOf.indexOf("awards") + 1);
		expect(kindsOf.indexOf("guestComments")).toBe(
			kindsOf.indexOf("reminders") + 1,
		);
		// And the deck ends on the guests, not on the club talking to itself.
		expect(kindsOf.indexOf("guestComments")).toBeLessThan(
			kindsOf.indexOf("thankYou"),
		);
	});

	it("guest comments are projected even for a club that scores nothing (#352)", () => {
		// The beat is ungated — every meeting can have guests — so the slide is
		// too, or the deck skips a segment the printed agenda books time for.
		expect(kinds([])).toEqual(["title", "guestComments", "thankYou"]);
	});

	it("reminders slide only when reminders non-blank, before guest comments", () => {
		expect(kinds([])).not.toContain("reminders");
		const deck = build({
			meeting: { ...meeting, reminders: "Choose a learning path." },
		});
		// #442 moved announcements ahead of guest comments on both surfaces.
		expect(deck.map((s) => s.kind)).toEqual([
			"title",
			"reminders",
			"guestComments",
			"thankYou",
		]);
		expect(deck[1]).toMatchObject({
			kind: "reminders",
			text: "Choose a learning path.",
		});
	});

	it("thankYou carries nextMeetingAt + timezone when provided", () => {
		const next = new Date("2026-07-23T23:45:00Z");
		expect(build({ nextMeetingAt: next }).at(-1)).toMatchObject({
			kind: "thankYou",
			nextMeetingAt: next,
			timezone: "America/Chicago",
		});
	});
});

describe("buildSlideDeck full meeting ordering", () => {
	const slots: AgendaSlot[] = [
		slot({ roleName: "Toastmaster of the Day", assigneeName: "Schinthia" }),
		slot({
			id: "ge",
			roleName: "General Evaluator",
			category: "leadership",
			assigneeName: "Saiful",
		}),
		slot({ id: "gr", roleName: "Grammarian", assigneeName: "Mona" }),
		slot({
			id: "sp1",
			roleName: "Speaker",
			category: "speaker",
			isSpeakerRole: true,
			slotIndex: 0,
			assigneeName: "Rehanna",
			minMinutes: 5,
			maxMinutes: 7,
		}),
		slot({
			id: "sp2",
			roleName: "Speaker",
			category: "speaker",
			isSpeakerRole: true,
			slotIndex: 1,
			assigneeName: "Sudheer",
			minMinutes: 5,
			maxMinutes: 7,
		}),
		slot({
			id: "tt",
			roleName: "Table Topics Master",
			assigneeName: "Rasheed",
		}),
		slot({
			id: "ev1",
			roleName: "Evaluator",
			category: "evaluator",
			slotIndex: 0,
			assigneeName: "Faisal",
			evaluatesSlotId: "sp1",
			evaluates: { speakerName: "Rehanna" },
		}),
		slot({
			id: "ev2",
			roleName: "Evaluator",
			category: "evaluator",
			slotIndex: 1,
			assigneeName: "Priya",
			evaluatesSlotId: "sp2",
			evaluates: { speakerName: "Sudheer" },
		}),
	];
	const full: MeetingForDeck = {
		...meeting,
		theme: "A Fresh Start",
		wordOfTheDay: "Momentum",
		wodDefinition: "impetus gained by a moving object",
		reminders: "Choose a learning path.",
	};

	it("produces the canonical slide sequence", () => {
		expect(build({ meeting: full, slots }).map((s) => s.kind)).toEqual([
			"title",
			"toastmaster",
			// #354: the Word of the Day belongs to the Toastmaster's opening, not
			// several beats downstream of the functionary intro.
			"toastmasterIntro",
			"wordOfDay",
			"functionaryIntro",
			// Each 0-minute hand-off beat gets its slide (#363), in the run sheet's
			// order: to the speakers, to the Table Topics Master, to the General
			// Evaluator, to the speech evaluators.
			"handoff",
			"speech",
			"speech",
			"voteSpeaker",
			"handoff",
			"tableTopics",
			"voteTableTopics",
			"handoff",
			"handoff",
			"evaluation",
			"evaluation",
			"voteEvaluator",
			"evaluatorEvaluation",
			"functionaryReports",
			"generalEvaluation",
			"awards",
			// #442 reordered these two: the club finishes its own business, then
			// hands the floor to visitors and ends on that. Guest comments were
			// added by #352; they were briefly before the announcements.
			"reminders",
			"guestComments",
			"thankYou",
		]);
	});

	it("MCF's variant differs in who owns the functionary intro, plus the hand-off that swap needs", () => {
		const standard = build({ meeting: full, slots });
		const mcf = build({
			meeting: full,
			slots,
			geIntroducesFunctionaries: true,
		});
		// One extra slide, in one place: the Toastmaster introducing the General
		// Evaluator immediately before the intro the swap handed them (#363).
		const at = mcf.findIndex((s) => s.kind === "functionaryIntro");
		expect(mcf[at - 1]).toEqual({
			kind: "handoff",
			key: "handoff:the General Evaluator@earlyGeneralEvaluator",
			from: { role: "Toastmaster of the Day", name: "Schinthia" },
			to: "the General Evaluator",
			toLabel: "the General Evaluator",
			toNames: ["Saiful"],
		});
		// TWO differences now, not one (#581): drop the extra hand-off AND put the
		// Word of the Day back where the standard flow keeps it, and the variants
		// are otherwise the same deck. Stated as a transform rather than a second
		// literal ordering, so this keeps failing on an unintended third
		// difference the way it always has.
		const withoutHandoff = [...mcf.slice(0, at - 1), ...mcf.slice(at)];
		const wodAt = withoutHandoff.findIndex((s) => s.kind === "wordOfDay");
		const introAt = withoutHandoff.findIndex(
			(s) => s.kind === "functionaryIntro",
		);
		expect(wodAt).toBe(introAt + 1);
		const [wod] = withoutHandoff.splice(wodAt, 1);
		withoutHandoff.splice(introAt, 0, wod);
		expect(withoutHandoff.map((s) => s.kind)).toEqual(
			standard.map((s) => s.kind),
		);
		expect(mcf.find((s) => s.kind === "functionaryIntro")).toMatchObject({
			owner: "General Evaluator",
			name: "Saiful",
		});
	});

	/**
	 * The Word of the Day lands at the beat the Grammarian delivers it (#581).
	 *
	 * Positional, against `functionaryIntro`, rather than an absolute index: the
	 * deck gains and loses slides with the club's role set, and an index would
	 * pin the wrong thing the next time one moves.
	 */
	it("projects the Word of the Day after the functionary intro under MCF's variant", () => {
		const mcf = build({
			meeting: full,
			slots,
			geIntroducesFunctionaries: true,
		});
		const kinds = mcf.map((s) => s.kind);
		expect(kinds.indexOf("wordOfDay")).toBe(
			kinds.indexOf("functionaryIntro") + 1,
		);
		// Not merely "somewhere later" — it is still inside the opening, ahead of
		// the hand-off that starts the speeches.
		expect(kinds.indexOf("wordOfDay")).toBeLessThan(kinds.indexOf("speech"));
	});

	it("projects a word-only slide in both the standard and the MCF position (#1677)", () => {
		const wordOnly = { ...full, wodDefinition: null, wodExample: null };
		const mcf = build({
			meeting: wordOnly,
			slots,
			geIntroducesFunctionaries: true,
		}).map((s) => s.kind);
		expect(mcf.indexOf("wordOfDay")).toBe(mcf.indexOf("functionaryIntro") + 1);
		const std = build({ meeting: wordOnly, slots }).map((s) => s.kind);
		expect(std.indexOf("wordOfDay")).toBe(std.indexOf("toastmasterIntro") + 1);
	});

	it("keeps the Word of the Day in the Toastmaster's opening in the standard flow (#354)", () => {
		const kinds = build({ meeting: full, slots }).map((s) => s.kind);
		expect(kinds.indexOf("wordOfDay")).toBe(
			kinds.indexOf("toastmasterIntro") + 1,
		);
		expect(kinds.indexOf("wordOfDay")).toBeLessThan(
			kinds.indexOf("functionaryIntro"),
		);
	});

	/**
	 * A club on MCF's variant that runs NO functionaries projects no
	 * functionary-intro slide, so the second push has no anchor. The word must
	 * still be shown — losing it entirely is a worse outcome than showing it a
	 * beat early, and it is the case the conditional makes reachable.
	 */
	it("still projects the Word of the Day under MCF when the club runs no functionaries", () => {
		const kinds = build({
			meeting: full,
			slots: slots.filter((s) => s.category !== "functionary"),
			geIntroducesFunctionaries: true,
		}).map((s) => s.kind);
		expect(kinds).not.toContain("functionaryIntro");
		expect(kinds).toContain("wordOfDay");
		expect(kinds.indexOf("wordOfDay")).toBeLessThan(kinds.indexOf("speech"));
	});
});

// #719 — the printed agenda gained a row before each speech introducing that
// speech's evaluator. The DECK gains nothing, and that is a requirement rather
// than an accident: one extra slide per speech, projected at the room, saying
// something addressed to the Toastmaster.
describe("the speech preamble adds no slide (#719)", () => {
	const speechClub = (n: number): AgendaSlot[] => [
		slot({
			id: "tm",
			roleKey: "toastmaster_of_the_day",
			roleName: "Toastmaster of the Day",
			category: "leadership",
			assigneeName: "Faisal",
		}),
		...Array.from({ length: n }, (_, i) =>
			slot({
				id: `sp${i + 1}`,
				roleKey: "speaker",
				roleName: "Speaker",
				category: "speaker",
				isSpeakerRole: true,
				slotIndex: i,
				assigneeName: `Speaker${i + 1}`,
			}),
		),
		...Array.from({ length: n }, (_, i) =>
			slot({
				id: `ev${i + 1}`,
				roleKey: "evaluator",
				roleName: "Evaluator",
				category: "evaluator",
				slotIndex: 10 + i,
				assigneeName: `Evaluator${i + 1}`,
				evaluatesSlotId: `sp${i + 1}`,
			}),
		),
	];

	// ABSOLUTE counts, measured 2026-09-11, never `rows.length - something`: the
	// whole claim is that the two surfaces DIFFER here by exactly the preamble
	// rows, so a count derived from the rows would move with them.
	for (const [n, want] of [
		[1, 13],
		[2, 15],
		[3, 17],
	] as const) {
		it(`projects ${want} slides for ${n} speaker(s), preambles included`, () => {
			expect(build({ slots: speechClub(n) })).toHaveLength(want);
		});
	}

	it("projects exactly one hand-off slide into the speeches, not one per speech", () => {
		// The specific shape that would go wrong: `buildSlideDeck` emits a slide
		// per hand-off BEAT, and the preamble is not a beat. If it ever became
		// one, this count moves with the speaker count.
		for (const n of [1, 2, 3]) {
			const toSpeakers = build({ slots: speechClub(n) }).filter(
				(s) => s.kind === "handoff" && s.to === "the speakers",
			);
			expect(toSpeakers, `${n} speakers`).toHaveLength(1);
		}
	});

	it("names the evaluator on no slide at all", () => {
		// The deck's evaluation slides name evaluators, but nothing in the SPEECH
		// stretch does — that is the copy the preamble row exists to carry, and
		// projecting it would be the extra slide this case forbids.
		const deck = build({ slots: speechClub(2) });
		const speechStretch = deck.slice(
			deck.findIndex((s) => s.kind === "handoff"),
			deck.findIndex((s) => s.kind === "voteSpeaker"),
		);
		expect(
			JSON.stringify(speechStretch).includes("objectives and timing"),
		).toBe(false);
	});
});

describe("What's on tap for next meeting (#932)", () => {
	const NEXT: NextMeetingSummary = {
		scheduledAt: new Date("2026-07-09T23:45:00Z"),
		location: "Library Room B",
		theme: "Momentum",
		meetingNumber: 57,
		urlKey: "2026-07-09",
		toastmaster: {
			label: "Toastmaster of the Day",
			names: ["Schinthia"],
			openCount: 0,
		},
		roles: [
			{ label: "Timer", names: [], openCount: 1 },
			{ label: "Speaker", names: ["Rehanna"], openCount: 2 },
		],
	};
	const SIGNUP = "https://gavelup.test/club/mcf/meeting/2026-07-09";
	const full = [
		slot({ roleName: "Toastmaster of the Day", assigneeName: "A" }),
		slot({ id: "t", roleName: "Timer", assigneeName: "B" }),
	];

	it("sits immediately before the Thank-You splash", () => {
		const deck = build({
			slots: full,
			nextMeeting: NEXT,
			nextMeetingSignupUrl: SIGNUP,
		});
		const at = deck.findIndex((s) => s.kind === "nextMeeting");
		expect(at).toBe(deck.length - 2);
		expect(deck[deck.length - 1]?.kind).toBe("thankYou");
		// After guest comments: the room's last content slide.
		expect(deck[at - 1]?.kind).toBe("guestComments");
	});

	it("carries the summary, the club timezone and the sign-up URL", () => {
		const s = build({ nextMeeting: NEXT, nextMeetingSignupUrl: SIGNUP }).find(
			(x) => x.kind === "nextMeeting",
		);
		expect(s).toEqual({
			kind: "nextMeeting",
			key: "nextMeeting",
			scheduledAt: new Date("2026-07-09T23:45:00Z"),
			timezone: "America/Chicago",
			location: "Library Room B",
			theme: "Momentum",
			meetingNumber: 57,
			toastmaster: NEXT.toastmaster,
			roles: NEXT.roles,
			signupUrl: SIGNUP,
		});
	});

	it("revives a serialised date and blanks whitespace-only text", () => {
		const s = build({
			nextMeeting: {
				...NEXT,
				scheduledAt: "2026-07-09T23:45:00.000Z",
				location: "  ",
				theme: "",
			},
		}).find((x) => x.kind === "nextMeeting");
		if (s?.kind !== "nextMeeting") throw new Error("no slide");
		expect(s.scheduledAt).toBeInstanceOf(Date);
		expect(s.location).toBeNull();
		expect(s.theme).toBeNull();
		// No origin yet: no URL, rather than a relative one.
		expect(s.signupUrl).toBeNull();
	});

	it("leaves the deck byte-for-byte unchanged with no next meeting", () => {
		const before = build({ slots: full });
		expect(JSON.stringify(build({ slots: full, nextMeeting: null }))).toBe(
			JSON.stringify(before),
		);
		expect(
			JSON.stringify(
				build({ slots: full, nextMeeting: null, nextMeetingSignupUrl: SIGNUP }),
			),
		).toBe(JSON.stringify(before));
		expect(before.some((s) => s.kind === "nextMeeting")).toBe(false);
	});
});

describe("buildSlideDeck feedback QR placement (#1282)", () => {
	const FB = "https://gavelup.test/club/mcf/meeting/2026-06-25/feedback";
	const geSlot = slot({
		roleName: "General Evaluator",
		assigneeName: "Riyaz",
	});

	// protects=the General Evaluation slide carries the URL and the Thank-You
	// slide does not, so the QR shows once; fails_when=both slides carry it or
	// neither does; no_claim=deck data only, rendering is meeting-present.test.
	it("puts the feedback URL on the General Evaluation slide only", () => {
		const deck = build({ slots: [geSlot], feedbackUrl: FB });
		expect(deck.find((s) => s.kind === "generalEvaluation")).toMatchObject({
			feedbackUrl: FB,
		});
		expect(deck.find((s) => s.kind === "thankYou")).toMatchObject({
			feedbackUrl: null,
		});
	});

	// protects=a meeting with no General Evaluation slide still shows the
	// invitation, on Thank-You; fails_when=the URL is dropped when geOwner is
	// null; no_claim=an empty slot list stands in for "no GE and no Toastmaster".
	it("falls back to the Thank-You slide when the deck has no General Evaluation", () => {
		const deck = build({ slots: [], feedbackUrl: FB });
		expect(deck.some((s) => s.kind === "generalEvaluation")).toBe(false);
		expect(deck.find((s) => s.kind === "thankYou")).toMatchObject({
			feedbackUrl: FB,
		});
	});

	// protects=a templated (contest) deck, which has no General Evaluation slide,
	// still carries the invitation on Thank-You; fails_when=buildTemplateSlideDeck
	// drops feedbackUrl; no_claim=an empty-rows deck stands in for a contest.
	it("carries it on the templated deck's Thank-You slide", () => {
		const deck = buildTemplateSlideDeck({
			meeting,
			club,
			rows: [],
			feedbackUrl: FB,
		});
		expect(deck.at(-1)).toMatchObject({ kind: "thankYou", feedbackUrl: FB });
	});
});

describe("buildSlideDeck open speech slots (#1484)", () => {
	const speakerSlot = (id: string, index: number, name: string | null) =>
		slot({
			id,
			roleName: "Speaker",
			category: "speaker",
			isSpeakerRole: true,
			slotIndex: index,
			assigneeName: name,
		});
	const evaluatorSlot = (
		id: string,
		index: number,
		name: string | null,
		evaluatesSlotId: string | null,
	) =>
		slot({
			id,
			roleName: "Evaluator",
			category: "evaluator",
			slotIndex: index,
			assigneeName: name,
			evaluatesSlotId,
			evaluates: null,
		});
	/** The `label` of every slide of one kind, narrowed by `kind`, no cast. */
	const labels = (slots: AgendaSlot[], kind: "speech" | "evaluation") =>
		build({ slots }).flatMap((s) =>
			s.kind === "speech" || s.kind === "evaluation"
				? s.kind === kind
					? [s.label]
					: []
				: [],
		);
	const text = (slots: AgendaSlot[]) => JSON.stringify(build({ slots }));

	// The first criterion's meeting: three speakers, slot 0 open, and evaluator
	// slot 0 linked to it.
	const openFirstSpeech = [
		speakerSlot("a", 0, null),
		speakerSlot("b", 1, "Bea"),
		speakerSlot("c", 2, "Cy"),
		evaluatorSlot("ea", 3, null, "a"),
		evaluatorSlot("eb", 4, "Eli", "b"),
		evaluatorSlot("ec", 5, "Fay", "c"),
	];

	it("drops the open speech and its orphaned evaluation, renumbering the rest", () => {
		// protects=the standard deck shows only booked speeches and their evaluations, numbered among themselves; fails_when=buildSlideDeck stops using openSpeechView's live slots; no_claim=the legend slide or the template deck
		expect(labels(openFirstSpeech, "speech")).toEqual([
			"First Speech",
			"Second Speech",
		]);
		expect(labels(openFirstSpeech, "evaluation")).toEqual([
			"Evaluation 1",
			"Evaluation 2",
		]);
		const deck = build({ slots: openFirstSpeech });
		for (const slide of deck.filter(
			(x) => x.kind === "speech" || x.kind === "evaluation",
		)) {
			expect(JSON.stringify(slide)).not.toContain("— open —");
		}
		expect(deck.find((s) => s.kind === "voteSpeaker")).toMatchObject({
			names: ["Bea", "Cy"],
		});
	});

	it("a lone booked speech among open ones is labelled 'Speech'", () => {
		// protects=single-versus-multi counts booked slots only; fails_when=the multi flag counts open slots; no_claim=evaluation labels
		const slots = [
			speakerSlot("a", 0, null),
			speakerSlot("b", 1, "Bea"),
			speakerSlot("c", 2, null),
		];
		expect(labels(slots, "speech")).toEqual(["Speech"]);
	});

	it("all speech slots open: no speech, evaluation, vote or speaker hand-off slides, and no throw", () => {
		// protects=an all-open meeting projects none of the speech section; fails_when=the filter is dropped or a hand-off is built from an empty list; no_claim=the legend slide
		const slots = [
			speakerSlot("a", 0, null),
			speakerSlot("b", 1, null),
			evaluatorSlot("ea", 2, null, "a"),
			evaluatorSlot("eb", 3, "Eli", "b"),
		];
		const slideKinds = kinds(slots);
		for (const gone of [
			"speech",
			"voteSpeaker",
			"evaluation",
			"voteEvaluator",
		]) {
			expect(slideKinds).not.toContain(gone);
		}
		expect(text(slots)).not.toContain("the speakers");
		expect(text(slots)).not.toContain("the speech evaluators");
	});

	it("all speech slots open: the awards slide loses Best Speaker and Best Evaluator, and the GE's evaluator-evaluation slide goes", () => {
		// protects=the awards categories and the evaluator-evaluation slide read the filtered speakers and evaluators, so an all-open meeting offers no speech awards (maintainer call, 2026-11-02); fails_when=they are read from the unfiltered slots again; no_claim=Best Table Topics, which does not depend on speech slots
		const geAndTopics = [
			slot({
				id: "tm",
				roleName: "Toastmaster of the Day",
				category: "leadership",
				assigneeName: "Faisal",
			}),
			slot({
				id: "ge",
				roleName: "General Evaluator",
				category: "leadership",
				assigneeName: "Riyaz",
			}),
			slot({
				id: "tt",
				roleName: "Table Topics Master",
				category: "leadership",
				assigneeName: "Rasheed",
			}),
		];
		const slots = [
			...geAndTopics,
			speakerSlot("a", 0, null),
			evaluatorSlot("ea", 1, "Eli", "a"),
		];
		const deck = build({ slots });
		expect(deck.find((s) => s.kind === "awards")).toMatchObject({
			categories: [{ key: "best_table_topics", label: "Best Table Topics" }],
		});
		expect(deck.some((s) => s.kind === "evaluatorEvaluation")).toBe(false);
		// The control: booked, the same meeting offers both and the slide.
		const booked = build({
			slots: [
				...geAndTopics,
				speakerSlot("a", 0, "Bea"),
				evaluatorSlot("ea", 1, "Eli", "a"),
			],
		});
		expect(booked.find((s) => s.kind === "awards")).toMatchObject({
			categories: [
				{ key: "best_table_topics", label: "Best Table Topics" },
				{ key: "best_evaluator", label: "Best Evaluator" },
				{ key: "best_speaker", label: "Best Speaker" },
			],
		});
		expect(booked.some((s) => s.kind === "evaluatorEvaluation")).toBe(true);
	});

	it("an unlinked evaluator, and an open evaluator of a booked speaker, keep their slides", () => {
		// protects=only speech slots and evaluators linked to them are dropped; fails_when=the filter drops all open evaluators or all unlinked ones; no_claim=ordering
		const slots = [
			speakerSlot("a", 0, null),
			speakerSlot("b", 1, "Bea"),
			evaluatorSlot("eu", 2, "Una", null),
			evaluatorSlot("eb", 3, null, "b"),
		];
		expect(labels(slots, "evaluation")).toEqual([
			"Evaluation 1",
			"Evaluation 2",
		]);
	});

	it("a meeting with only booked slots yields the deck origin/main produced", () => {
		// protects=a booked-only meeting's Slide[] is deep-equal to the pre-#1484 output; fails_when=any slide of a booked-only meeting changes; no_claim=meetings with an open speech slot. The expectation is agenda-slides-booked-only.fixture.json, generated by running origin/main's (1ba089dc) buildSlideDeck on this exact fixture before the change, and compared after a JSON round-trip.
		const slots = [
			slot({
				id: "tm",
				roleName: "Toastmaster of the Day",
				category: "leadership",
				assigneeName: "Faisal",
			}),
			slot({
				id: "ge",
				roleName: "General Evaluator",
				category: "leadership",
				assigneeName: "Riyaz",
			}),
			slot({ id: "t", roleName: "Timer", assigneeName: "Tess" }),
			{ ...speakerSlot("b", 1, "Bea"), speechTitle: "Ice" },
			{ ...speakerSlot("c", 2, "Cy"), speechTitle: "Fire" },
			{
				...evaluatorSlot("eb", 3, "Eli", "b"),
				evaluates: { speakerName: "Bea" },
			},
			{
				...evaluatorSlot("ec", 4, "Fay", "c"),
				evaluates: { speakerName: "Cy" },
			},
		];
		const expected = JSON.parse(
			readFileSync(
				new URL("./agenda-slides-booked-only.fixture.json", import.meta.url),
				"utf8",
			),
		);
		const deck = build({ slots });
		// The fixture predates slide keys (#1637); compare the deck without them
		// and assert the keys on their own.
		const withoutKeys = deck.map(({ key: _key, ...rest }) => rest);
		expect(JSON.parse(JSON.stringify(withoutKeys))).toEqual(expected);
		expect(deck.every((x) => typeof x.key === "string" && x.key !== "")).toBe(
			true,
		);
		expect(new Set(deck.map((x) => x.key)).size).toBe(deck.length);
	});
});
