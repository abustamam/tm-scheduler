/**
 * The projected deck for a templated meeting (#agenda-templates PR 2).
 *
 * Two properties get most of the weight here, because they are the ones a
 * generic beat-driven deck can plausibly get wrong:
 *
 * - It PASSES THE ROWS THROUGH rather than re-walking the template. That is what
 *   makes the deck and the printed run sheet structurally unable to disagree,
 *   and it is why `agenda-parity.test.ts` excludes both new slide kinds instead
 *   of comparing them: there is no second derivation to compare against. If this
 *   file ever has to sort, filter or renumber, that claim is void.
 * - SPEAKING ORDER IS DATA. A contest's order is drawn by lot outside the app
 *   (deliberately no randomizer) and RECORDED by moving contestants, so the deck
 *   must follow the rows' order and renumber with it — never remember an order
 *   of its own, and never cache one.
 */
import { describe, expect, it } from "vitest";
import { MCF_ROLES } from "../test/mcf-agenda-fixture";
import { withBeatIds } from "../test/template-beat-ids";
import { materialiseRunOfShow } from "./agenda-materialise";
import type { AgendaRow, AgendaSlot } from "./agenda-runsheet";
import { resolveAgendaRows } from "./agenda-runsheet";
import type { ClubForDeck, MeetingForDeck, Slide } from "./agenda-slides";
import type { TemplateRoleRow } from "./agenda-template-rows";
import { buildTemplateSlideDeck } from "./agenda-template-slides";
import { CONTEST_TEMPLATE } from "./contest-template";
import { slideLayout, slideName } from "./slide-layout";
import { formatTableTopicsTiming } from "./table-topics-limits";

const meeting: MeetingForDeck = {
	scheduledAt: new Date("2026-09-10T01:00:00Z"),
	theme: "Courage",
	wordOfTheDay: "Intrepid",
	wodDefinition: null,
	wodExample: null,
	reminders: null,
	tableTopicsNotes: null,
};

const club: ClubForDeck = {
	name: "MCF Toastmasters",
	logoUrl: null,
	clubNumber: "1234567",
	district: "District 39",
	timezone: "America/Chicago",
	meetingSchedule: "2nd & 4th Thursdays",
	tableTopicsMinSeconds: null,
	tableTopicsMaxSeconds: null,
};

/** A contestant slot for the prepared-speech contest, in draw position `i`. */
function contestant(i: number, name: string): AgendaSlot {
	return {
		id: `c${i}`,
		roleName: "Prepared Speech Contestant",
		roleKey: "contestant_prepared",
		category: "speaker",
		isSpeakerRole: true,
		slotIndex: i,
		assigneeName: name,
		speechTitle: null,
		projectLevel: null,
		minMinutes: 5,
		maxMinutes: 7,
		evaluatesSlotId: null,
		evaluates: null,
	};
}

/** The real seeded contest, rendered through the real row derivation. */
function contestRows(slots: AgendaSlot[]): AgendaRow[] {
	return resolveAgendaRows({
		geIntroducesFunctionaries: false,
		tableTopicsLimits: null,
		template: {
			beats: withBeatIds(CONTEST_TEMPLATE.beats),
			roles: CONTEST_TEMPLATE.roles,
		},
		slots,
	});
}

function deckFor(slots: AgendaSlot[], over: Partial<MeetingForDeck> = {}) {
	return buildTemplateSlideDeck({
		meeting: { ...meeting, ...over },
		club,
		rows: contestRows(slots),
	});
}

const kinds = (deck: Slide[]) => deck.map((s) => s.kind);
const beatLabels = (deck: Slide[]) =>
	deck.flatMap((s) => (s.kind === "templateBeat" ? [s.label] : []));

describe("buildTemplateSlideDeck anchors", () => {
	it("opens on the title splash and closes on the thank-you", () => {
		const deck = deckFor([]);
		expect(deck[0]?.kind).toBe("title");
		expect(deck.at(-1)?.kind).toBe("thankYou");
	});

	it("carries the club identity onto the title slide", () => {
		const title = deckFor([])[0];
		if (title?.kind !== "title") throw new Error("expected a title slide");
		expect(title.clubName).toBe("MCF Toastmasters");
		expect(title.district).toBe("District 39");
		expect(title.clubNumber).toBe("1234567");
	});

	// An empty template must not silently produce a two-slide deck — the exact
	// failure PR 1's guard was standing in for. `resolveAgendaRows` returns [] for
	// an empty template and never falls back, so the deck is anchors-only, which
	// is honest rather than misleading. Pinned so a future "helpful" fallback here
	// is a failing test.
	it("emits anchors only when the template has no beats", () => {
		const deck = buildTemplateSlideDeck({ meeting, club, rows: [] });
		expect(kinds(deck)).toEqual(["title", "thankYou"]);
	});
});

describe("buildTemplateSlideDeck sections and beats", () => {
	it("projects every section band as its own divider slide", () => {
		const deck = deckFor([contestant(0, "Ada")]);
		const sections = deck.flatMap((s) =>
			s.kind === "templateSection" ? [s.title] : [],
		);
		// The seeded contest divides into three segments; the print sheet asserts
		// the same count from the same rows (contest-template.test.ts).
		expect(sections).toHaveLength(3);
		expect(new Set(sections).size).toBe(3);
	});

	it("projects one beat slide per non-section row, in row order", () => {
		const slots = [contestant(0, "Ada"), contestant(1, "Grace")];
		const rows = contestRows(slots);
		const deck = buildTemplateSlideDeck({ meeting, club, rows });

		// The pass-through property, stated as an equality rather than a count: the
		// deck's beat slides ARE the non-section rows, in order, by their `who`.
		// A deck that re-walked the template could match on count and still
		// reorder, renumber or drop a repeat.
		expect(beatLabels(deck)).toEqual(
			rows.filter((r) => !r.section).map((r) => r.who),
		);
		// And the interleaving survives: sections sit where they sit among beats.
		expect(kinds(deck).slice(1, -1)).toEqual(
			rows.map((r) => (r.section ? "templateSection" : "templateBeat")),
		);
	});

	it("names a contestant beat with the person, not just the role", () => {
		const deck = deckFor([contestant(0, "Ada Lovelace")]);
		expect(beatLabels(deck)).toContain("Contest speech · Ada Lovelace");
	});

	it("carries the beat's detail and drops it when blank", () => {
		const deck = deckFor([contestant(0, "Ada")]);
		const withDetail = deck.find(
			(s) => s.kind === "templateBeat" && s.detail !== null,
		);
		expect(withDetail).toBeTruthy();
		for (const s of deck) {
			// Never an empty string — the layout tests `if (slide.detail)`, so ""
			// would render an empty bullet rather than no bullet.
			if (s.kind === "templateBeat") expect(s.detail).not.toBe("");
		}
	});

	it("emits no vote slides, and no standard-meeting beats", () => {
		const deck = deckFor([contestant(0, "Ada")]);
		// A contest is scored by judges on paper, not by the club's digital ballot
		// (#510); projecting a club vote QR would invite the room to vote in a
		// contest they are not the judges of.
		for (const forbidden of [
			"voteSpeaker",
			"voteTableTopics",
			"voteEvaluator",
			"toastmaster",
			"tableTopics",
			"awards",
			"guestComments",
			"functionaryIntro",
		]) {
			expect(kinds(deck)).not.toContain(forbidden);
		}
	});

	it("keeps meeting announcements, which no beat would carry", () => {
		const deck = deckFor([], { reminders: "  Dues are due.  " });
		const reminders = deck.find((s) => s.kind === "reminders");
		if (reminders?.kind !== "reminders") throw new Error("no reminders slide");
		expect(reminders.text).toBe("Dues are due.");
		// Before the closing splash, matching the standard deck's closing order.
		expect(kinds(deck).at(-2)).toBe("reminders");
	});

	it("omits the announcements slide when the club typed none", () => {
		expect(kinds(deckFor([], { reminders: "   " }))).not.toContain("reminders");
	});
});

describe("buildTemplateSlideDeck timing", () => {
	it("projects the contest signals and the qualifying window", () => {
		const deck = deckFor([contestant(0, "Ada")]);
		const timed = deck.find(
			(s) => s.kind === "templateBeat" && s.timing !== null,
		);
		if (timed?.kind !== "templateBeat" || !timed.timing)
			throw new Error("expected a timed beat");
		// Absolute clock strings, not a restatement of whatever the marks are: in a
		// contest the ±30s grace window IS the disqualification rule (#357), so the
		// wall and the paper agreeing on it is the point.
		expect(timed.timing.green).toMatch(/^\d+:\d\d$/);
		expect(timed.timing.qualifies).toContain("–");
	});

	it("leaves an untimed beat's timing null rather than inventing one", () => {
		const rows: AgendaRow[] = [
			{ who: "Call to order", detail: "", minutes: 2, marks: null },
		];
		const deck = buildTemplateSlideDeck({ meeting, club, rows });
		const beat = deck.find((s) => s.kind === "templateBeat");
		if (beat?.kind !== "templateBeat") throw new Error("no beat slide");
		expect(beat.timing).toBeNull();
		expect(beat.minutes).toBe(2);
	});

	// `qualifyingWindowForMarks` returns null unless BOTH edges are real, so a
	// half-specified beat must not project a window built from one of them.
	it("treats a half-specified window as untimed", () => {
		const rows: AgendaRow[] = [
			{
				who: "Odd beat",
				detail: "",
				minutes: 5,
				marks: { green: 5, yellow: 6, red: Number.NaN },
			},
		];
		const beat = buildTemplateSlideDeck({ meeting, club, rows })[1];
		if (beat?.kind !== "templateBeat") throw new Error("no beat slide");
		expect(beat.timing).toBeNull();
	});
});

/**
 * The drawn-order contract. A contest's speaking order is drawn by lot at the
 * briefing — physically, with the room watching — and the app has no randomizer
 * on purpose. The officer records the result by moving contestants, which swaps
 * `slot_index` (`applyMoveSpeakerSlot`). Everything downstream must simply
 * follow.
 */
describe("buildTemplateSlideDeck follows the drawn speaking order", () => {
	const ada = "Ada Lovelace";
	const grace = "Grace Hopper";
	const alan = "Alan Turing";

	it("projects contestants in slot order", () => {
		const deck = deckFor([
			contestant(0, ada),
			contestant(1, grace),
			contestant(2, alan),
		]);
		const speeches = beatLabels(deck).filter((l) =>
			l.startsWith("Contest speech"),
		);
		expect(speeches).toEqual([
			`Contest speech 1 · ${ada}`,
			`Contest speech 2 · ${grace}`,
			`Contest speech 3 · ${alan}`,
		]);
	});

	// The property that makes recording a draw work: the NUMBER is the position,
	// not the person. After a re-draw, "Contest speech 1" is whoever now holds
	// slot 0. A deck that keyed its numbering off the assignee — or that cached an
	// earlier order — would put the old numbers on the new order, and the room
	// would call the wrong contestant to the lectern.
	it("renumbers when the draw is re-recorded, rather than keeping the old order", () => {
		const drawn = deckFor([
			contestant(0, ada),
			contestant(1, grace),
			contestant(2, alan),
		]);
		// Same three people, re-drawn: Alan first, Ada last.
		const redrawn = deckFor([
			contestant(0, alan),
			contestant(1, ada),
			contestant(2, grace),
		]);

		const first = (deck: Slide[]) =>
			beatLabels(deck).find((l) => l.startsWith("Contest speech 1"));
		expect(first(drawn)).toBe(`Contest speech 1 · ${ada}`);
		expect(first(redrawn)).toBe(`Contest speech 1 · ${alan}`);
		// Ada is still in the contest, just not first — a re-draw reorders, it does
		// not drop anybody.
		expect(beatLabels(redrawn)).toContain(`Contest speech 2 · ${ada}`);
	});

	it("shrinks the deck when a contestant withdraws, without renumbering gaps", () => {
		const deck = deckFor([contestant(0, ada), contestant(1, grace)]);
		const speeches = beatLabels(deck).filter((l) =>
			l.startsWith("Contest speech"),
		);
		expect(speeches).toEqual([
			`Contest speech 1 · ${ada}`,
			`Contest speech 2 · ${grace}`,
		]);
	});

	// Non-consecutive `slot_index` values are what a withdrawal actually leaves
	// behind — the remaining slots keep their original indices. The draw order is
	// the SORT, never the raw index, so the room never sees "Contest speech 4"
	// with three contestants standing.
	it("numbers by position even when slot indices are not consecutive", () => {
		const deck = deckFor([contestant(0, ada), contestant(7, grace)]);
		const speeches = beatLabels(deck).filter((l) =>
			l.startsWith("Contest speech"),
		);
		expect(speeches).toEqual([
			`Contest speech 1 · ${ada}`,
			`Contest speech 2 · ${grace}`,
		]);
	});
});

describe("buildTemplateSlideDeck jump-grid labels", () => {
	// The jump grid (#360) labels its cells with `slideName`, and two ADJACENT
	// cells reading the same thing is the failure #446 was about. The cross-kind
	// check in slide-layout.test.ts samples one slide per kind, so it is blind to
	// this by construction: every beat on a contest shares one kind and takes its
	// name from content. The seed's two briefing beats were renamed apart for the
	// print sheet; this is the assertion that keeps them apart on the wall.
	it("gives no two adjacent slides the same name on the real contest deck", () => {
		const deck = deckFor([
			contestant(0, "Ada"),
			contestant(1, "Grace"),
			contestant(2, "Alan"),
			contestant(3, "Katherine"),
		]);
		const names = deck.map(slideName);
		const collisions = names.filter((n, i) => i > 0 && names[i - 1] === n);
		expect(collisions).toEqual([]);
	});

	it("gives every slide a non-empty name", () => {
		const deck = deckFor([contestant(0, "Ada")]);
		for (const name of deck.map(slideName)) expect(name.trim()).not.toBe("");
	});
});

// ---------------------------------------------------------------------------
// #443 — the templated deck states the club's disqualification rule.
//
// `beatTimingText` called `qualifyingWindowForMarks` with no filter of any
// kind, so the ±30s SPEECH grace was applied to the Table Topics segment. A
// club that set 1:00–2:30 then had two walls: a materialised meeting projecting
// "Qualifies: 0:30–3:00" and an unmaterialised one projecting "2:31+
// disqualified", differing only by whether anyone had opened the agenda editor.
//
// The whole matrix in this file passes `tableTopicsLimits: null`, which is why
// nothing here saw it. These cases combine a club window WITH a template.
// ---------------------------------------------------------------------------
describe("a club's own Table Topics window on the templated deck (#443)", () => {
	/** MCF's printed rule. */
	const CLUB = { minSeconds: 60, maxSeconds: 150 };

	/**
	 * The standard run of show, materialised and then rendered back through the
	 * real row derivation — the same round trip production takes, so the marks
	 * under test are the FROZEN ones rather than a fixture's.
	 */
	function tableTopicsBeat(
		limits: { minSeconds: number | null; maxSeconds: number | null } | null,
		/**
		 * The club's window NOW, when it differs from the one the template was
		 * materialised with (#679). Defaults to `limits`, which is the case every
		 * other test here wants — and is exactly why the refresh was invisible to
		 * all of them: passing the same window to both sides makes it a no-op.
		 */
		live: {
			minSeconds: number | null;
			maxSeconds: number | null;
		} | null = limits,
	) {
		const seeds = materialiseRunOfShow(false, limits);
		const roles: TemplateRoleRow[] = [
			...new Set(seeds.map((s) => s.roleKey).filter((k): k is string => !!k)),
		].map((key) => ({ key, name: key, isSpeakerRole: key === "speaker" }));
		const rows = resolveAgendaRows({
			geIntroducesFunctionaries: false,
			tableTopicsLimits: live,
			template: { beats: withBeatIds(seeds), roles },
			slots: [],
		});
		const deck = buildTemplateSlideDeck({
			meeting,
			club: {
				...club,
				tableTopicsMinSeconds: live?.minSeconds ?? null,
				tableTopicsMaxSeconds: live?.maxSeconds ?? null,
			},
			rows,
		});
		// Identified by the ROW's role key rather than by "first timed slide" —
		// CLAUDE.md's rename trap in the other direction: a beat added ahead of
		// this one would silently move the assertion onto a different segment.
		const label = rows.find(
			(r) => r.roleKey === "table_topics_master" && r.marks,
		)?.who;
		expect(label, "the materialised Table Topics row").toBeTruthy();
		// Through the DECK BUILDER, not `beatTimingText` directly: the bug was one
		// hop up from a correct function, and a test that calls the function is
		// blind to exactly that.
		return deck.find(
			(s): s is Extract<Slide, { kind: "templateBeat" }> =>
				s.kind === "templateBeat" && s.label === label,
		);
	}

	it("projects the club's own window, never the speech grace", () => {
		const beat = tableTopicsBeat(CLUB);
		expect(beat).toBeDefined();
		// ABSOLUTE strings. Stated as `formatTableTopicsWindow(marks)` this would
		// pass for every rule, including the graced one it replaced.
		expect(beat?.timing).toEqual({
			green: "1:00",
			yellow: "1:45",
			red: "2:30",
			qualifies: "1:00–3:00",
		});
		expect(beat?.timing?.qualifies).not.toBe("0:30–3:00");
	});

	it("projects the club's window as it stands NOW, not as it was materialised", () => {
		// The surface #679's whole story is about, and the one every other case in
		// this file is blind to: they pass the same window to materialisation and
		// to render, so the re-derivation is a no-op and deleting it changes
		// nothing here. Materialised at 1:00–2:30, projected while the club states
		// 0:30–3:00 — the two differ in EVERY mark, so neither can pass for the
		// other. ABSOLUTE strings, through `buildTemplateSlideDeck` rather than
		// through `beatTimingText`, because the wiring is what breaks.
		const beat = tableTopicsBeat(CLUB, { minSeconds: 30, maxSeconds: 180 });
		expect(beat?.timing).toEqual({
			green: "0:30",
			yellow: "1:45",
			red: "3:00",
			qualifies: "0:30–3:30",
		});
		// The pre-#679 projection, named so this cannot pass by coincidence.
		expect(beat?.timing?.red).not.toBe("2:30");
	});

	it("agrees with the sentence the UNTEMPLATED deck projects", () => {
		// The contradiction stated as one assertion: both decks are the same club
		// on two consecutive weeks, and the two numbers they name must be the two
		// numbers the club stated.
		const beat = tableTopicsBeat(CLUB);
		expect(formatTableTopicsTiming(CLUB)).toBe(
			"1:00 minimum · 2:30 maximum · 3:01+ disqualified",
		);
		expect(beat?.timing?.qualifies).toBe("1:00–3:00");
	});

	it("leaves a club that has stated nothing on the STANDARD window", () => {
		// The control. Without it, dropping the club's own cap unconditionally
		// would look identical to applying it only where a club has one.
		//
		// It said "the graced standard window", `0:30–2:30`, until #720: the marks
		// are still the standard ones and still derived rather than the club's hard
		// cap, but the derivation now floors at green for this segment, so the wall
		// and the Timer's blank role sheet (which moved with it) agree.
		const beat = tableTopicsBeat(null);
		expect(beat?.timing).toEqual({
			green: "1:00",
			yellow: "1:30",
			red: "2:00",
			qualifies: "1:00–2:30",
		});
	});

	it("RE-DERIVES after the club edits its rule, dropping the snapshot (#679)", () => {
		// This assertion is inverted from what it said at v1.31.0.0, where it
		// pinned the frozen marks as a documented limitation. #679 closed that:
		// the Timer's printed role sheet re-derived from the live club columns
		// while this row did not, so a club that edited its window was handed a
		// packet whose run sheet and Timer card named different numbers.
		//
		// Materialised at 1:00–2:30, then rendered with the club's CURRENT window
		// at 0:30–3:00 — so the two windows are distinguishable in EVERY mark and
		// neither can pass for the other. Absolute values on both sides: stated as
		// `resolveTableTopicsMarks(live)` this would pass for the frozen values too
		// if the re-derivation were deleted and the fixture happened to agree.
		const seeds = materialiseRunOfShow(false, CLUB);
		const roles: TemplateRoleRow[] = [
			...new Set(seeds.map((s) => s.roleKey).filter((k): k is string => !!k)),
		].map((key) => ({ key, name: key, isSpeakerRole: key === "speaker" }));
		const live = { minSeconds: 30, maxSeconds: 180 };
		const rows = resolveAgendaRows({
			geIntroducesFunctionaries: false,
			tableTopicsLimits: live,
			template: { beats: withBeatIds(seeds), roles },
			slots: [],
		});
		const row = rows.find(
			(r) => r.roleKey === "table_topics_master" && r.marks,
		);
		expect(row?.marks).toEqual({ green: 0.5, yellow: 1.75, red: 3 });
		// The SNAPSHOT is untouched — this is a render-time derivation, not a
		// rewrite of the stored row. Without this the assertion above would also
		// pass if materialisation had stopped freezing the club's window at all,
		// which is a different (and permanent) defect #443's own guard exists for.
		const seed = seeds.find(
			(s) => s.roleKey === "table_topics_master" && s.flex,
		);
		expect({ green: seed?.markGreen, red: seed?.markRed }).toEqual({
			green: 1,
			red: 2.5,
		});
	});

	it("still graces a contestant's speech at a club with a Table Topics rule", () => {
		// The filter must reach the Table Topics beat and nothing else. A contest
		// deck is where the qualifying window IS the disqualification rule, and
		// these rows carry `contestant_prepared`, not `speaker` — so a filter
		// written as "speakers only" would silently strip it.
		const deck = buildTemplateSlideDeck({
			meeting,
			club: {
				...club,
				tableTopicsMinSeconds: CLUB.minSeconds,
				tableTopicsMaxSeconds: CLUB.maxSeconds,
			},
			rows: contestRows([contestant(0, "Ada")]),
		});
		const timed = deck.filter(
			(s): s is Extract<Slide, { kind: "templateBeat" }> =>
				s.kind === "templateBeat" && s.timing != null,
		);
		expect(timed.length).toBeGreaterThan(0);
		expect(timed[0]?.timing?.qualifies).toBe("4:30–7:30");
	});
});

// #880, found by the Codex review. The first agenda edit materialises a standard
// meeting (#622), and from then on the deck is THIS builder — so notes the TTM
// saved vanished from the wall and the .pptx with the editor still offering them.
describe("Table Topics notes on a materialised meeting's deck (#880)", () => {
	type Seeds = ReturnType<typeof materialiseRunOfShow>;
	const NOTES = "1. 🏆 THE COMEBACK\nTell us your story.";

	function materialisedDeck(
		tableTopicsNotes: string | null,
		limits: { minSeconds: number; maxSeconds: number } | null,
		/** An officer's edit to the stored beats before render. */
		edit: (seeds: Seeds) => Seeds = (s) => s,
	) {
		// Unmarked: a vote beat with an award category is a vote slide, not a
		// `templateBeat` (#1635), and this pins where the NOTES land among beats.
		const fresh = materialiseRunOfShow(false, limits).map((s) => ({
			...s,
			awardCategory: null,
		}));
		const toRows = (seeds: Seeds) =>
			resolveAgendaRows({
				geIntroducesFunctionaries: false,
				tableTopicsLimits: limits,
				template: {
					beats: withBeatIds(seeds),
					roles: [
						...new Set(
							seeds.map((s) => s.roleKey).filter((k): k is string => !!k),
						),
					].map(
						(key): TemplateRoleRow => ({
							key,
							name: key,
							isSpeakerRole: key === "speaker",
						}),
					),
				},
				slots: [],
			});
		const rows = toRows(edit(fresh));
		const beats = buildTemplateSlideDeck({
			meeting: { ...meeting, tableTopicsNotes },
			club,
			rows,
		}).filter(
			(s): s is Extract<Slide, { kind: "templateBeat" }> =>
				s.kind === "templateBeat",
		);
		// Position of the segment the FRESH materialisation governs — its identity
		// before any officer edit, independent of the builder under test. The
		// edits below change flags, never the row order, so it stays comparable.
		const segmentIdx = toRows(fresh)
			.filter((r) => !r.section)
			.findIndex((r) => r.clubGoverned === true);
		return { beats, segmentIdx };
	}

	/** Indexes of the beats that carry notes. */
	const carrying = (beats: Extract<Slide, { kind: "templateBeat" }>[]) =>
		beats.flatMap((b, i) => (b.notes.length > 0 ? [i] : []));

	for (const limits of [null, { minSeconds: 60, maxSeconds: 150 }]) {
		it(`projects them on the Table Topics segment only (limits ${limits ? "set" : "unset"})`, () => {
			const { beats, segmentIdx } = materialisedDeck(NOTES, limits);
			expect(segmentIdx, "the governed Table Topics row").toBeGreaterThan(-1);
			// Exactly one: the run of show gives three beats to the TTM.
			expect(carrying(beats)).toEqual([segmentIdx]);
			expect(beats[segmentIdx]?.notes).toEqual([
				"1. 🏆 THE COMEBACK",
				"Tell us your story.",
			]);
		});
	}

	// Found by the Codex review of the first fix, which keyed on `clubGoverned`:
	// timer-window ownership is not the segment's identity, and the agenda editor
	// supports both of these edits.
	it("keeps them on the segment when its window is taken off the club's", () => {
		const { beats, segmentIdx } = materialisedDeck(NOTES, null, (seeds) =>
			seeds.map((s) => ({ ...s, clubGoverned: false })),
		);
		expect(carrying(beats)).toEqual([segmentIdx]);
	});

	it("keeps them on the segment when the club's window governs another row", () => {
		const { beats, segmentIdx } = materialisedDeck(NOTES, null, (seeds) => {
			const vote = seeds.find(
				(s) =>
					s.roleKey === "table_topics_master" && !s.clubGoverned && !s.handoff,
			);
			expect(vote, "the Best Table Topics vote beat").toBeDefined();
			return seeds.map((s) => ({ ...s, clubGoverned: s === vote }));
		});
		expect(carrying(beats)).toEqual([segmentIdx]);
	});

	it("blank notes leave every beat as it was", () => {
		const plain = materialisedDeck(null, null).beats;
		expect(materialisedDeck(" \n ", null).beats).toEqual(plain);
		for (const b of plain) expect(b.notes).toEqual([]);
	});
});

// #1773: the Word of the Day on the templated deck's Table Topics slide, riding
// where the notes ride (`notesRow`).
describe("Word of the Day on a materialised meeting's Table Topics slide (#1773)", () => {
	function beatsFor(over: Partial<MeetingForDeck>) {
		const seeds = materialiseRunOfShow(false, null).map((s) => ({
			...s,
			awardCategory: null,
		}));
		const rows = resolveAgendaRows({
			geIntroducesFunctionaries: false,
			tableTopicsLimits: null,
			template: {
				beats: withBeatIds(seeds),
				roles: [
					...new Set(
						seeds.map((s) => s.roleKey).filter((k): k is string => !!k),
					),
				].map(
					(key): TemplateRoleRow => ({
						key,
						name: key,
						isSpeakerRole: key === "speaker",
					}),
				),
			},
			slots: [],
		});
		const beats = buildTemplateSlideDeck({
			meeting: { ...meeting, ...over },
			club,
			rows,
		}).filter(
			(s): s is Extract<Slide, { kind: "templateBeat" }> =>
				s.kind === "templateBeat",
		);
		const segmentIdx = rows
			.filter((r) => !r.section)
			.findIndex((r) => r.clubGoverned === true);
		return { beats, segmentIdx };
	}
	const withWord = (beats: Extract<Slide, { kind: "templateBeat" }>[]) =>
		beats.flatMap((b, i) => (b.word !== null ? [i] : []));

	// protects=the word and definition show on the Table Topics segment beat and
	// on no other beat (incl. the vote-less hand-off beat of the same role);
	// fails_when=the word is set on every beat, or on the hand-off beat;
	// no_claim=an officer dragging rows (the notes tests above pin `notesRow`'s
	// selection); the fixture is the real materialised run of show, unmarked.
	it("sets word and definition on the notesRow beat only", () => {
		const { beats, segmentIdx } = beatsFor({
			wordOfTheDay: "Serendipity",
			wodDefinition: "a happy accident",
		});
		expect(segmentIdx).toBeGreaterThan(-1);
		expect(withWord(beats)).toEqual([segmentIdx]);
		expect(beats[segmentIdx]?.word).toBe("Serendipity");
		expect(beats[segmentIdx]?.definition).toBe("a happy accident");
		for (const [i, b] of beats.entries())
			if (i !== segmentIdx) expect(b.definition).toBeNull();
	});

	// protects=a whitespace-only word is no word, and its definition is dropped;
	// fails_when=the raw untrimmed field is used as the gate;
	// no_claim=none beyond protects.
	it("treats a whitespace word as none, and trims a real one", () => {
		const blank = beatsFor({
			wordOfTheDay: "   ",
			wodDefinition: "orphan definition",
		}).beats;
		expect(withWord(blank)).toEqual([]);
		for (const b of blank) expect(b.definition).toBeNull();
		for (const wodDefinition of ["  ", "", null]) {
			const padded = beatsFor({
				wordOfTheDay: "  Serendipity ",
				wodDefinition,
			});
			expect(padded.beats[padded.segmentIdx]?.word).toBe("Serendipity");
			expect(padded.beats[padded.segmentIdx]?.definition).toBeNull();
		}
	});

	// protects=a template with no Table Topics row (the contest) projects no word
	// on any beat; the standalone wordOfDay slide is the Grammarian's, separate;
	// fails_when=the word lands on some other beat when there is no notesRow;
	// no_claim=none beyond protects.
	it("gives no beat a word when the template has no Table Topics row", () => {
		const beats = deckFor([contestant(0, "Ada")], {
			wordOfTheDay: "Serendipity",
		}).filter((s) => s.kind === "templateBeat");
		expect(beats.length).toBeGreaterThan(0);
		for (const b of beats)
			if (b.kind === "templateBeat") expect(b.word).toBeNull();
	});
});

describe("What's on tap for next meeting on the templated deck (#932)", () => {
	const NEXT = {
		scheduledAt: new Date("2026-09-24T01:00:00Z"),
		location: "Hall A",
		theme: null,
		meetingNumber: null,
		urlKey: "2026-09-23",
		toastmaster: null,
		roles: [{ label: "Timer", names: [], openCount: 1 }],
	};
	const build = (over: Record<string, unknown> = {}) =>
		buildTemplateSlideDeck({
			meeting,
			club,
			rows: contestRows([contestant(0, "Ada")]),
			...over,
		});

	it("ends a contest on the same slide the standard deck does", () => {
		const deck = build({
			nextMeeting: NEXT,
			nextMeetingSignupUrl: "https://gavelup.test/club/mcf/meeting/2026-09-23",
		});
		expect(kinds(deck).slice(-2)).toEqual(["nextMeeting", "thankYou"]);
		expect(slideName(deck[deck.length - 2] as Slide)).toBe(
			"What’s on tap for next meeting",
		);
	});

	it("leaves the templated deck byte-for-byte unchanged with none", () => {
		expect(JSON.stringify(build({ nextMeeting: null }))).toBe(
			JSON.stringify(build()),
		);
		expect(kinds(build())).not.toContain("nextMeeting");
	});
});

// The (V) key on a templated deck (#1164): a template slide's holder sits in its
// HEADER ("Contestant 1 · Jane Doe (V)"), so the key is the ROW's flag, set from
// the slot by `toRow`, never read back off the text.
describe("the (V) key on a templated deck (#1164)", () => {
	const visiting = (i: number, name: string): AgendaSlot => ({
		...contestant(i, name),
		assigneeIsGuest: true,
		assigneeIsVisitingToastmaster: true,
	});
	const legends = (rows: AgendaRow[], tableTopicsNotes: string | null = null) =>
		buildTemplateSlideDeck({
			meeting: { ...meeting, tableTopicsNotes },
			club,
			rows,
		}).flatMap((slide) => {
			const l = slideLayout(slide, null);
			return l.chrome === "content" && slide.kind === "templateBeat"
				? [{ header: l.header, legend: l.body.legend }]
				: [];
		});

	// protects=a visiting Toastmaster holding a contest role gets the legend on
	// that role's slides, whose header names them, and a member, a Visitor or a
	// member whose own name ends " (V)" gets none;
	// fails_when=the legend is decided from the slide's body text (the header holds
	// the name), or from any " (V)" in the label;
	// no_claim=none beyond protects.
	it("shows the legend on the visiting contestant's slides, and only theirs", () => {
		const withVisitor = legends(
			contestRows([visiting(0, "Jane Doe"), contestant(1, "Ann Lee")]),
		);
		const visitorSlides = withVisitor.filter((l) =>
			l.header.includes("Jane Doe (V)"),
		);
		expect(visitorSlides.length).toBeGreaterThan(0);
		for (const l of visitorSlides) expect(l.legend, l.header).not.toBeNull();
		for (const l of withVisitor.filter((l) => !l.header.includes("(V)")))
			expect(l.legend, l.header).toBeNull();

		const lookalike = legends(
			contestRows([contestant(0, "Pat Lee (V)"), contestant(1, "Ann Lee")]),
		);
		expect(lookalike.some((l) => l.header.includes("Pat Lee (V)"))).toBe(true);
		expect(lookalike.every((l) => l.legend === null)).toBe(true);
	});

	// protects=a Table Topics note a club typed ("greet our guest (V)") never asks
	// for the key, while the same slide for a visiting master still does;
	// fails_when=the key is read from the note lines;
	// no_claim=none beyond protects.
	it("is not asked for by a note that contains (V), and is by a visiting master", () => {
		const ttRow = (who: string, visiting?: true): AgendaRow =>
			({
				who,
				roleLabel: "Table Topics",
				holder: who,
				roleKey: "table_topics_master",
				slotId: "t1",
				detail: "",
				minutes: 10,
				marks: null,
				...(visiting ? { visiting } : {}),
			}) as AgendaRow;
		const note = "Please greet our guest (V)";
		const noFlag = legends([ttRow("Table Topics · Ann Lee")], note);
		expect(noFlag).toHaveLength(1);
		expect(noFlag[0]?.legend).toBeNull();
		const flagged = legends([ttRow("Table Topics · Jane Doe (V)", true)], note);
		expect(flagged[0]?.legend).not.toBeNull();
	});
});

describe("buildTemplateSlideDeck Word of the Day slide (#1677)", () => {
	const INTRO_DETAIL =
		"Introduces the Timer, Ah-Counter, Grammarian & Vote Counter; each explains their role";
	const WOD_CLAUSE = " · the Grammarian gives the Word of the Day";
	const row = (who: string, detail: string): AgendaRow => ({
		who,
		roleKey: null,
		detail,
		minutes: 3,
		marks: null,
	});
	const grammarian: AgendaSlot = {
		...contestant(0, "Gina"),
		id: "g1",
		roleName: "Grammarian",
		roleKey: "grammarian",
		category: "functionary",
		isSpeakerRole: false,
	};
	const rows = [
		row("Toastmaster of the Day · Tom", "Opens meeting"),
		// The owner varies by club (#367): a Toastmaster here, not a GE.
		row("Toastmaster of the Day · Tom", INTRO_DETAIL + WOD_CLAUSE),
		row("Speaker 1 · Ada", "Prepared speech"),
	];
	const build = (over: Partial<MeetingForDeck>, slots: AgendaSlot[] = []) =>
		buildTemplateSlideDeck({
			meeting: { ...meeting, ...over },
			club,
			rows,
			slots,
		});

	it("follows the functionary-intro slide with the word, and trims its clause", () => {
		const deck = build({ wordOfTheDay: "Intrepid" }, [grammarian]);
		const i = deck.findIndex(
			(s) => s.kind === "templateBeat" && s.detail?.startsWith("Introduces"),
		);
		const intro = deck[i];
		if (intro?.kind !== "templateBeat") throw new Error("no intro slide");
		expect(intro.detail).toBe(INTRO_DETAIL);
		expect(deck[i + 1]).toMatchObject({
			kind: "wordOfDay",
			word: "Intrepid",
			definition: null,
			example: null,
			presenter: { role: "Grammarian", name: "Gina" },
		});
		expect(deck.filter((s) => s.kind === "wordOfDay")).toHaveLength(1);
	});

	it("carries the definition and example when on file", () => {
		const deck = build({
			wordOfTheDay: "Intrepid",
			wodDefinition: "fearless",
			wodExample: "An intrepid explorer",
		});
		expect(deck.find((s) => s.kind === "wordOfDay")).toMatchObject({
			definition: "fearless",
			example: "An intrepid explorer",
		});
	});

	it("builds no slide without a word, and leaves the printed row's clause alone", () => {
		const deck = build({ wordOfTheDay: "  ", wodDefinition: "fearless" });
		expect(kinds(deck)).not.toContain("wordOfDay");
		expect(rows[1].detail).toContain("gives the Word of the Day");
	});

	it("keeps the clause trimmed with no word on file", () => {
		const deck = build({ wordOfTheDay: null });
		const intro = deck.find(
			(s) => s.kind === "templateBeat" && s.detail?.startsWith("Introduces"),
		);
		if (intro?.kind !== "templateBeat") throw new Error("no intro slide");
		expect(intro.detail).toBe(INTRO_DETAIL);
		expect(kinds(deck)).not.toContain("wordOfDay");
	});

	// The rows come from the real run of show, the real materialisation and the
	// MCF fixture's own role names, so rewording the beat in agenda-runsheet.ts
	// reaches the clause matcher instead of a hand-typed copy of it.
	describe("on rows the real run of show produces (MCF fixture)", () => {
		const KEYS: Record<string, string> = {
			"Toastmaster of the Day": "toastmaster_of_the_day",
			Timer: "timer",
			"Ah-Counter": "ah_counter",
			Grammarian: "grammarian",
			"Vote Counter": "vote_counter",
		};
		const slots: AgendaSlot[] = MCF_ROLES.filter((r) => r.label in KEYS).map(
			(r, i) => ({
				...contestant(i, r.name ?? ""),
				id: `mcf${i}`,
				roleName: r.label,
				roleKey: KEYS[r.label],
				category: "functionary",
				isSpeakerRole: false,
			}),
		);
		const seeds = materialiseRunOfShow(false, null);
		const printedRows = () =>
			resolveAgendaRows({
				geIntroducesFunctionaries: false,
				tableTopicsLimits: null,
				template: {
					beats: withBeatIds(seeds),
					roles: [
						...new Set(
							seeds.map((s) => s.roleKey).filter((k): k is string => !!k),
						),
					].map(
						(key): TemplateRoleRow => ({
							key,
							name: MCF_ROLES.find((r) => KEYS[r.label] === key)?.label ?? key,
							isSpeakerRole: key === "speaker",
						}),
					),
				},
				slots,
			});

		it("trims the clause off the slide, follows it with the Grammarian's word, and keeps it on the printed row", () => {
			const rows = printedRows();
			const printedIntro = rows.find((r) =>
				r.detail.includes("each explains their role"),
			);
			expect(printedIntro, "the functionary-intro row").toBeDefined();
			expect(printedIntro?.detail).toContain("Word of the Day");
			const before = JSON.stringify(rows);

			const deck = buildTemplateSlideDeck({
				meeting: { ...meeting, wordOfTheDay: "Intrepid" },
				club,
				rows,
				slots,
			});
			const i = deck.findIndex(
				(s) =>
					s.kind === "templateBeat" &&
					s.detail?.includes("each explains their role"),
			);
			const intro = deck[i];
			if (intro?.kind !== "templateBeat") throw new Error("no intro slide");
			expect(intro.detail).not.toContain("Word of the Day");
			expect(deck[i + 1]).toMatchObject({
				kind: "wordOfDay",
				word: "Intrepid",
				presenter: { role: "Grammarian", name: "Diego Nuci" },
			});
			// The printed run sheet is the same rows, untouched by the deck builder.
			expect(JSON.stringify(rows)).toBe(before);
			expect(
				printedRows().find((r) => r.detail.includes("each explains"))?.detail,
			).toContain("gives the Word of the Day");
		});
	});

	it("adds nothing to a template without the functionary-intro beat", () => {
		const deck = buildTemplateSlideDeck({
			meeting: { ...meeting, wordOfTheDay: "Intrepid" },
			club,
			rows: [row("Speaker 1 · Ada", "Prepared speech")],
		});
		expect(kinds(deck)).not.toContain("wordOfDay");
	});
});

describe("the awards reveal slide on a templated deck", () => {
	const slot = (
		id: string,
		roleName: string,
		roleKey: string,
		over: Partial<AgendaSlot> = {},
	): AgendaSlot => ({
		...contestant(0, "Ann"),
		id,
		roleName,
		roleKey,
		category: "functionary",
		isSpeakerRole: false,
		...over,
	});
	const toastmaster = slot("tm", "Toastmaster of the Day", "toastmaster");
	const ttMaster = slot("tt", "Table Topics Master", "table_topics_master");
	const speaker = slot("sp", "Speaker", "speaker", {
		category: "speaker",
		isSpeakerRole: true,
		assigneeName: "Sam",
	});
	const evaluator = slot("ev", "Evaluator", "evaluator", {
		category: "evaluator",
		evaluatesSlotId: "sp",
	});

	// The real materialised run sheet (what a "stored" meeting renders), with
	// vote markers cleared so the only awards-related beat is the Awards row.
	function deckWith(slots: AgendaSlot[]) {
		const seeds = materialiseRunOfShow(false, null).map((s) => ({
			...s,
			awardCategory: null,
		}));
		const rows = resolveAgendaRows({
			geIntroducesFunctionaries: false,
			tableTopicsLimits: null,
			template: {
				beats: withBeatIds(seeds),
				roles: [
					...new Set(
						seeds.map((s) => s.roleKey).filter((k): k is string => !!k),
					),
				].map(
					(key): TemplateRoleRow => ({
						key,
						name: key,
						isSpeakerRole: key === "speaker",
					}),
				),
			},
			slots,
		});
		return {
			rows,
			deck: buildTemplateSlideDeck({ meeting, club, rows, slots }),
		};
	}
	const awardsOf = (deck: Slide[]) =>
		deck.filter(
			(s): s is Extract<Slide, { kind: "awards" }> => s.kind === "awards",
		);

	// A beat slide made from this row: the row's own label AND detail, since
	// several rows share the Toastmaster's label.
	const isBeatOf = (s: Slide, row: AgendaRow | undefined) =>
		s.kind === "templateBeat" &&
		s.label === row?.who &&
		s.detail === (row?.detail.trim() || null);

	it("marks the row whose raw detail carries {awards}", () => {
		const { rows } = deckWith([toastmaster, ttMaster, speaker, evaluator]);
		const marked = rows.filter((r) => r.awardsReveal);
		expect(marked).toHaveLength(1);
		expect(marked[0]?.detail).toContain("Awards ·");
	});

	it("projects one awards slide with gated categories in order", () => {
		const { rows, deck } = deckWith([
			toastmaster,
			ttMaster,
			speaker,
			evaluator,
		]);
		const awards = awardsOf(deck);
		expect(awards).toHaveLength(1);
		expect(awards[0]?.categories).toEqual([
			{ key: "best_table_topics", label: "Best Table Topics" },
			{ key: "best_evaluator", label: "Best Evaluator" },
			{ key: "best_speaker", label: "Best Speaker" },
		]);
		const marked = rows.find((r) => r.awardsReveal);
		expect(deck.some((s) => isBeatOf(s, marked))).toBe(false);
	});

	it("puts the slide exactly where the marked row's beat would have been", () => {
		const slots = [toastmaster, ttMaster, speaker, evaluator];
		const { rows, deck } = deckWith(slots);
		const marked = rows.find((r) => r.awardsReveal);
		// The same rows with every category gated out: the marked row falls back
		// to a plain beat, so its position is the reference for the awards slide.
		const plain = buildTemplateSlideDeck({
			meeting,
			club,
			rows,
			slots: [toastmaster],
		});
		const at = plain.findIndex((s) => isBeatOf(s, marked));
		expect(at).toBeGreaterThan(1);
		expect(deck).toHaveLength(plain.length);
		expect(deck[at]?.kind).toBe("awards");
		expect(deck[at - 1]).toEqual(plain[at - 1]);
		expect(deck[at + 1]).toEqual(plain[at + 1]);
	});

	it("projects exactly one awards slide when two rows are marked, at the first", () => {
		const base = { who: "Closing", minutes: 1, marks: null, detail: "x" };
		const rows: AgendaRow[] = [
			{ ...base, who: "Before", roleKey: "a" },
			{ ...base, who: "Awards one", roleKey: "b", awardsReveal: true },
			{ ...base, who: "Between", roleKey: "c" },
			{ ...base, who: "Awards two", roleKey: "d", awardsReveal: true },
		];
		const deck = buildTemplateSlideDeck({
			meeting,
			club,
			rows,
			slots: [toastmaster, ttMaster, speaker, evaluator],
		});
		expect(awardsOf(deck)).toHaveLength(1);
		const shape = deck.map((s) =>
			s.kind === "templateBeat" ? s.label : s.kind,
		);
		expect(shape.slice(1, 5)).toEqual([
			"Before",
			"awards",
			"Between",
			"Awards two",
		]);
	});

	it("omits Best Table Topics when no Table Topics Master holds the role", () => {
		const { deck } = deckWith([toastmaster, speaker, evaluator]);
		expect(awardsOf(deck)[0]?.categories.map((c) => c.key)).toEqual([
			"best_evaluator",
			"best_speaker",
		]);
	});

	it("unlocks Best Evaluator on its own from an evaluator", () => {
		const { deck } = deckWith([toastmaster, evaluator]);
		expect(awardsOf(deck)[0]?.categories.map((c) => c.key)).toEqual([
			"best_evaluator",
		]);
	});

	it("unlocks Best Speaker on its own from a speaker", () => {
		const { deck } = deckWith([toastmaster, speaker]);
		expect(awardsOf(deck)[0]?.categories.map((c) => c.key)).toEqual([
			"best_speaker",
		]);
	});

	it("does not unlock Best Speaker from an open speech slot", () => {
		const openSpeaker = slot("op", "Speaker", "speaker", {
			category: "speaker",
			isSpeakerRole: true,
			assigneeName: null,
		});
		const { deck } = deckWith([toastmaster, ttMaster, openSpeaker]);
		expect(awardsOf(deck)[0]?.categories.map((c) => c.key)).toEqual([
			"best_table_topics",
		]);
	});

	it("does not unlock Best Evaluator from an evaluator of an open speech slot", () => {
		const openSpeaker = slot("op", "Speaker", "speaker", {
			category: "speaker",
			isSpeakerRole: true,
			assigneeName: null,
		});
		const orphanEvaluator = slot("oe", "Evaluator", "evaluator", {
			category: "evaluator",
			evaluatesSlotId: "op",
		});
		const { deck } = deckWith([
			toastmaster,
			ttMaster,
			speaker,
			openSpeaker,
			orphanEvaluator,
		]);
		expect(awardsOf(deck)[0]?.categories.map((c) => c.key)).toEqual([
			"best_table_topics",
			"best_speaker",
		]);
	});

	it("falls back to the plain beat when every category is gated out", () => {
		const { rows, deck } = deckWith([toastmaster]);
		expect(awardsOf(deck)).toHaveLength(0);
		expect(
			deck.some((s) =>
				isBeatOf(
					s,
					rows.find((r) => r.awardsReveal),
				),
			),
		).toBe(true);
	});

	it("leaves a row without the token as a templateBeat", () => {
		const rows: AgendaRow[] = [
			{
				who: "Toastmaster of the Day · Tom",
				roleKey: "toastmaster",
				detail: "Awards are announced later",
				minutes: 2,
				marks: null,
			},
		];
		const deck = buildTemplateSlideDeck({
			meeting,
			club,
			rows,
			slots: [toastmaster, ttMaster, speaker, evaluator],
		});
		expect(awardsOf(deck)).toHaveLength(0);
		expect(kinds(deck)).toContain("templateBeat");
	});
});
