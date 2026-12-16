import { describe, expect, it } from "vitest";
import { VISITING_TOASTMASTER_LEGEND } from "./agenda";
import type { HandoffTarget, Slide } from "./agenda-slides";
import { bulletRows, slideLayout, slideName } from "./slide-layout";

// `slideLayout` maps `ballotUrl` straight through without reading it — this
// suite is about the resulting header/body, never the QR (#510), so one
// fixture value stands in on every vote-slide literal `buildSlideDeck` now
// requires it to have.
const BALLOT_URL = "https://gavelup.test/club/mcf/meeting/2026-06-25/vote";

const contentHeader = (slide: Slide) => {
	const l = slideLayout(slide, null);
	return l.chrome === "content" ? l.header : `splash:${l.tone}`;
};

describe("slideLayout headers (no 'Session', title-only)", () => {
	it("maps section titles without the word Session", () => {
		expect(
			contentHeader({
				kind: "wordOfDay",
				word: "Synergy",
				definition: null,
				example: null,
				presenter: null,
			}),
		).toBe("Word of the Day");
		expect(
			contentHeader({
				kind: "evaluatorEvaluation",
				owner: "General Evaluator",
				name: "Riyaz",
				time: "2 minutes",
			}),
		).toBe("Evaluation of the Evaluators");
		expect(
			contentHeader({
				kind: "generalEvaluation",
				owner: "General Evaluator",
				time: "2 minutes",
			}),
		).toBe("General Evaluation");
		expect(
			contentHeader({
				kind: "awards",
				categories: [{ key: "best_speaker", label: "Best Speaker" }],
			}),
		).toBe("Award Presentation");
	});

	it("titles the reminders slide 'Announcements'", () => {
		expect(contentHeader({ kind: "reminders", text: "Bring a guest" })).toBe(
			"Announcements",
		);
	});

	it("speech header uses the slide's ordinal label", () => {
		expect(
			contentHeader({
				kind: "speech",
				label: "First Speech",
				speaker: "Jagpal",
				title: null,
				projectLevel: null,
				time: "5–7 minutes",
				link: null,
			}),
		).toBe("First Speech");
	});
});

describe("slideLayout bodies", () => {
	it("toastmaster body is the name only (header carries the role)", () => {
		const l = slideLayout({ kind: "toastmaster", name: "Faisal Ali" }, null);
		expect(l).toMatchObject({ chrome: "content", header: "Toastmaster" });
		if (l.chrome === "content" && l.body.form === "centered") {
			expect(l.body.lines).toEqual([{ role: "head", text: "Faisal Ali" }]);
		} else {
			throw new Error("expected centered body");
		}
	});

	it("speech is left bullets, project shown only when present", () => {
		const withProject = slideLayout(
			{
				kind: "speech",
				label: "First Speech",
				speaker: "Jagpal",
				title: "AI",
				projectLevel: "Level 3",
				time: "5–7 minutes",
				link: null,
			},
			null,
		);
		if (
			withProject.chrome === "content" &&
			withProject.body.form === "bullets"
		) {
			expect(withProject.body.items).toEqual([
				"Speaker: Jagpal",
				"Speech Title: “AI”",
				"Project: Level 3",
				"Time: 5–7 minutes",
			]);
		} else {
			throw new Error("expected bullets");
		}
		const noProject = slideLayout(
			{
				kind: "speech",
				label: "First Speech",
				speaker: "Jagpal",
				title: null,
				projectLevel: null,
				time: "5–7 minutes",
				link: null,
			},
			null,
		);
		if (noProject.chrome === "content" && noProject.body.form === "bullets") {
			expect(noProject.body.items).toEqual([
				"Speaker: Jagpal",
				"Time: 5–7 minutes",
			]);
		}
	});

	it("speech carries a link on the bullets body only when set (#175)", () => {
		const withLink = slideLayout(
			{
				kind: "speech",
				label: "First Speech",
				speaker: "Jagpal",
				title: "AI",
				projectLevel: null,
				time: "5–7 minutes",
				link: "https://acme.com/deck",
			},
			null,
		);
		if (withLink.chrome === "content" && withLink.body.form === "bullets") {
			expect(withLink.body.link).toBe("https://acme.com/deck");
			// The "Link: Presentation" line is rendered from body.link, not an item.
			expect(withLink.body.items).not.toContain("Link: Presentation");
		} else {
			throw new Error("expected bullets");
		}
		const noLink = slideLayout(
			{
				kind: "speech",
				label: "First Speech",
				speaker: "Jagpal",
				title: null,
				projectLevel: null,
				time: "5–7 minutes",
				link: null,
			},
			null,
		);
		if (noLink.chrome === "content" && noLink.body.form === "bullets") {
			expect(noLink.body.link).toBeNull();
		}
	});

	it("vote-speaker asks for speaking time only when the club runs a Timer (#367)", () => {
		const lines = (hasTimer: boolean) => {
			const l = slideLayout(
				{
					kind: "voteSpeaker",
					names: ["Jagpal", "Farhanaaz"],
					hasTimer,
					caller: null,
					ballotUrl: BALLOT_URL,
				},
				null,
			);
			if (l.chrome !== "content" || l.body.form !== "centered")
				throw new Error("expected centered");
			return l.body.lines;
		};
		expect(lines(true)).toEqual([
			{ role: "head", text: "Ask for speaking time." },
			{ role: "head", text: "Please Vote for Best Speaker:" },
			{ role: "name", text: "Jagpal" },
			{ role: "name", text: "Farhanaaz" },
		]);
		// The Best-Speaker vote beat's fallback drops the timer's-report clause on
		// the same signal; the vote itself still happens. Without this, a club with
		// no Timer prints "Toastmaster · Calls for votes for Best Speaker" while the
		// deck tells the presenter to call for a report from a role nobody holds.
		expect(lines(false)).toEqual([
			{ role: "head", text: "Please Vote for Best Speaker:" },
			{ role: "name", text: "Jagpal" },
			{ role: "name", text: "Farhanaaz" },
		]);
	});

	it("vote-table-topics asks for the times only when the club runs a Timer (#367)", () => {
		const lines = (hasTimer: boolean) => {
			const l = slideLayout(
				{
					kind: "voteTableTopics",
					hasTimer,
					caller: null,
					ballotUrl: BALLOT_URL,
				},
				null,
			);
			if (l.chrome !== "content" || l.body.form !== "centered")
				throw new Error("expected centered");
			return l.body.lines;
		};
		expect(lines(true)).toEqual([
			{ role: "head", text: "Ask for Table Topics times." },
			{ role: "head", text: "Please Vote for Best Table Topics Speaker:" },
		]);
		// The Best-Table-Topics vote beat's fallback drops the same clause when
		// there is no Timer.
		expect(lines(false)).toEqual([
			{ role: "head", text: "Please Vote for Best Table Topics Speaker:" },
		]);
	});

	it("vote-evaluator asks for the timer's report only when the club runs a Timer (#367)", () => {
		const lines = (hasTimer: boolean) => {
			const l = slideLayout(
				{
					kind: "voteEvaluator",
					names: ["Riyaz"],
					hasTimer,
					caller: null,
					ballotUrl: BALLOT_URL,
				},
				null,
			);
			if (l.chrome !== "content" || l.body.form !== "centered")
				throw new Error("expected centered");
			return l.body.lines.map((x) => x.text);
		};
		expect(lines(true)).toEqual([
			"Ask for timer’s report:",
			"Please Vote for Best Evaluator:",
			"Riyaz",
		]);
		// The run sheet drops the timer's-report clause the same way (#367); the
		// vote itself still happens.
		expect(lines(false)).toEqual(["Please Vote for Best Evaluator:", "Riyaz"]);
	});

	describe("slide headers name their own segment (#446)", () => {
		// Headers were already asserted for seven kinds via `contentHeader` above,
		// and for distinctness across hand-off targets (#363) — but never for a
		// vote slide, and never ACROSS kinds. The vote slides' BODIES were pinned
		// in full, down to the correct "Please Vote for Best Evaluator:" head line,
		// so the slide read as well covered while the one field nobody checked was
		// the one the grid uses: `slideName` returns `header` verbatim for the
		// jump-to-slide grid, so two kinds sharing one make that grid unusable for
		// the segment they collide on.
		it("gives each of the three votes its own header", () => {
			const headers = [
				contentHeader({
					kind: "voteSpeaker",
					names: ["Jagpal"],
					hasTimer: true,
					caller: null,
					ballotUrl: BALLOT_URL,
				}),
				contentHeader({
					kind: "voteTableTopics",
					hasTimer: true,
					caller: null,
					ballotUrl: BALLOT_URL,
				}),
				contentHeader({
					kind: "voteEvaluator",
					names: ["Riyaz"],
					hasTimer: true,
					caller: null,
					ballotUrl: BALLOT_URL,
				}),
			];
			expect(headers).toEqual([
				"Vote for Best Speaker",
				"Vote for Best Table Topics Speaker",
				"Vote for Best Evaluator",
			]);
			expect(new Set(headers).size).toBe(3);
		});

		it("does not let the Best-Evaluator vote borrow the evaluation's header", () => {
			const evaluation = contentHeader({
				kind: "evaluation",
				label: "Evaluation 1",
				evaluator: "Sudheer",
				speaker: "Jagpal",
				time: "3 minutes",
			});
			const vote = contentHeader({
				kind: "voteEvaluator",
				names: ["Riyaz"],
				hasTimer: true,
				caller: null,
				ballotUrl: BALLOT_URL,
			});
			// The DISTINCTNESS is #446's subject; the literal was only ever the
			// then-current value, and #459 moved it to `slide.label`. Asserting the
			// property rather than re-pinning the new string, so this case keeps
			// testing what it was written for.
			expect(evaluation).toBe("Evaluation 1");
			expect(vote).not.toBe(evaluation);
		});

		/**
		 * #459 — the WITHIN-segment collision #446 explicitly left open.
		 *
		 * A meeting with three evaluators rendered three ADJACENT jump-grid cells
		 * all reading "Speech Evaluation", so the grid could not answer "which
		 * evaluation is this" for the one run where a presenter actually asks. The
		 * cross-kind check further down samples ONE slide per kind and is blind to
		 * this by construction, which is why it needs its own case.
		 */
		it("gives each evaluation in a run its own header", () => {
			const headers = ["Evaluation 1", "Evaluation 2", "Evaluation 3"].map(
				(label, i) =>
					contentHeader({
						kind: "evaluation",
						label,
						evaluator: ["Sudheer", "Mona", "Diego"][i] ?? "",
						speaker: "Jagpal",
						time: "2–3 minutes",
					}),
			);
			expect(new Set(headers).size).toBe(3);
			// And they read as the ordinals the deck already computed, matching how
			// the sibling multi-instance kind (`speech`) has always behaved.
			expect(headers).toEqual(["Evaluation 1", "Evaluation 2", "Evaluation 3"]);
		});

		// The two tests above pin the one collision #446 was about. This one closes
		// the CROSS-KIND class: every kind gets the name the jump grid will show it
		// under, and no two KINDS may agree — read through `slideName`, the same
		// function the grid calls, so this binds to the real derivation and not a
		// copy of it. Keyed by `Slide["kind"]`, so a new slide kind does not compile
		// until it is listed here and its own name is checked against all the others
		// — the check that was missing when `voteEvaluator` was written.
		// `slide-layout.ts` already relied on this informally: `functionaryIntro`
		// carries a comment explaining its header avoids colliding with
		// "Toastmaster Intro", with nothing enforcing it until now.
		//
		// It samples ONE slide per kind, so it is deliberately blind to WITHIN-kind
		// repeats, of which the deck has two by design: one `evaluation` per
		// evaluator, and the two hand-offs into the General Evaluator, pinned at
		// agenda-slides.test.ts:683 as four distinct labels across five slides. The
		// property the grid really wants is that no two ADJACENT slides share a
		// name; that test is not here because it does not pass yet (see #458).
		it("gives every slide kind a name no other kind shares", () => {
			const team = [{ role: "Timer", name: "Riyaz" }];
			// Mapped rather than `Record<Slide["kind"], Slide>`: a Record only demands
			// the KEY exist, so a new kind could be satisfied with some other kind's
			// slide — listed, but with its real header never resolved or compared.
			// `Extract` pins each value to its own discriminant.
			const oneOfEach: { [K in Slide["kind"]]: Extract<Slide, { kind: K }> } = {
				title: {
					kind: "title",
					clubName: "MCF Toastmasters Club",
					logoUrl: null,
					district: "District 39",
					clubNumber: "28677176",
					meetingNumber: 55,
					scheduledAt: new Date("2026-07-09T02:00:00Z"),
					timezone: "America/Chicago",
				},
				toastmaster: { kind: "toastmaster", name: "Faisal" },
				handoff: {
					kind: "handoff",
					from: { role: "Toastmaster of the Day", name: "Faisal" },
					to: "the speakers",
					toLabel: "the speakers",
					toNames: [],
				},
				toastmasterIntro: {
					kind: "toastmasterIntro",
					theme: "Momentum",
					word: "Synergy",
				},
				wordOfDay: {
					kind: "wordOfDay",
					word: "Synergy",
					definition: "combined action",
					example: null,
					presenter: null,
				},
				functionaryIntro: {
					kind: "functionaryIntro",
					owner: "General Evaluator",
					name: "Sudheer",
					team,
				},
				functionaryReports: {
					kind: "functionaryReports",
					owner: "General Evaluator",
					name: "Sudheer",
					team,
				},
				speech: {
					kind: "speech",
					label: "First Speech",
					speaker: "Jagpal",
					title: "On Momentum",
					projectLevel: null,
					time: "5–7 minutes",
					link: null,
				},
				voteSpeaker: {
					kind: "voteSpeaker",
					names: ["Jagpal"],
					hasTimer: true,
					caller: null,
					ballotUrl: BALLOT_URL,
				},
				tableTopics: {
					kind: "tableTopics",
					master: "Mona",
					timing: "1–2 minutes per speaker",
					word: null,
					definition: null,
					notes: [],
				},
				voteTableTopics: {
					kind: "voteTableTopics",
					hasTimer: true,
					caller: null,
					ballotUrl: BALLOT_URL,
				},
				evaluation: {
					kind: "evaluation",
					label: "Evaluation 1",
					evaluator: "Sudheer",
					speaker: "Jagpal",
					time: "3 minutes",
				},
				voteEvaluator: {
					kind: "voteEvaluator",
					names: ["Riyaz"],
					hasTimer: true,
					caller: null,
					ballotUrl: BALLOT_URL,
				},
				evaluatorEvaluation: {
					kind: "evaluatorEvaluation",
					owner: "General Evaluator",
					name: "Sudheer",
					time: "3 minutes",
				},
				generalEvaluation: {
					kind: "generalEvaluation",
					owner: "General Evaluator",
					time: "5 minutes",
				},
				awards: {
					kind: "awards",
					categories: [{ key: "best_speaker", label: "Best Speaker" }],
				},
				guestComments: { kind: "guestComments" },
				reminders: { kind: "reminders", text: "Dues are due." },
				// The two templated-meeting kinds (#agenda-templates). Their headers
				// come from CONTENT — a band title and a beat's `who` — rather than
				// from a literal in `slideLayout`, so unlike every other kind here
				// they cannot collide by a developer picking the same word twice.
				// They are still listed because this fixture is the enrollment
				// mechanism: a new kind does not compile until it appears, and that
				// is the property worth keeping. What they CAN collide with is each
				// other, or a standard header, if a template names a band
				// "Announcements" — which is a template-authoring concern, checked on
				// the real contest deck in agenda-template-slides.test.ts as
				// no-two-ADJACENT-slides-agree.
				templateSection: {
					kind: "templateSection",
					title: "PREPARED SPEECH CONTEST",
				},
				templateBeat: {
					kind: "templateBeat",
					notes: [],
					word: null,
					definition: null,
					label: "Contestant 1 · Ada Lovelace",
					detail: "5–7 minutes",
					minutes: 7,
					timing: {
						green: "5:00",
						yellow: "6:00",
						red: "7:00",
						qualifies: "4:30–7:30",
					},
				},
				nextMeeting: {
					kind: "nextMeeting",
					scheduledAt: new Date("2026-07-09T23:45:00Z"),
					timezone: "America/Chicago",
					location: null,
					theme: null,
					meetingNumber: null,
					toastmaster: null,
					roles: [],
					signupUrl: null,
				},
				thankYou: {
					kind: "thankYou",
					meetingSchedule: "2nd & 4th Thursday",
					nextMeetingAt: null,
					timezone: "America/Chicago",
				},
			};

			const labels = Object.values(oneOfEach).map(slideName);
			// Report the offenders, not just a count — a bare size mismatch sends
			// the next person hunting through nineteen cases by hand.
			const duplicated = labels.filter((l, i) => labels.indexOf(l) !== i);
			expect(duplicated).toEqual([]);
			expect(new Set(labels).size).toBe(labels.length);
		});
	});

	describe("handoff layout (#363)", () => {
		const centered = (slide: Slide) => {
			const l = slideLayout(slide, null);
			if (l.chrome !== "content" || l.body.form !== "centered")
				throw new Error("expected a centered content body");
			return l.body;
		};

		/**
		 * The people on the PROJECTED line (#585), which is a different claim from
		 * the slide carrying them.
		 *
		 * Exactly the same trap #462 hit one field over: `agenda-parity.test.ts`
		 * compares the slide OBJECT (`s.toNames`) against the printed row, never
		 * the rendered text, and every other hand-off fixture in this file passes
		 * `toNames: []`. So `introducedSuffix(slide.toNames)` could be deleted from
		 * `slide-layout.ts` outright with the entire suite green — #585 fully
		 * tested on paper and untested on the wall, which is the surface the room
		 * is actually reading.
		 *
		 * One line, not two: the cue has to stay a single sentence the introducer
		 * can read straight off the wall.
		 */
		it("names the people on the projected cue, not just on the slide (#585)", () => {
			expect(
				centered({
					kind: "handoff",
					from: { role: "Toastmaster of the Day", name: "Faisal" },
					to: "the Table Topics Master",
					toLabel: "the Table Topics Master",
					toNames: ["Rasheed · Guest"],
				}),
			).toMatchObject({
				lines: [
					{ role: "head", text: "Toastmaster of the Day · Faisal" },
					{
						role: "head",
						text: "Introduces the Table Topics Master: Rasheed · Guest",
					},
				],
			});
		});

		it("drops back to the bare target when nobody holds it (#585)", () => {
			// The empty case is the one a club with an open slot gets every week,
			// and it must not leave a dangling separator on the wall. It is also
			// what BOTH group targets carry by design, since the slides that follow
			// name those people — so this is the common path, not the edge.
			expect(
				centered({
					kind: "handoff",
					from: { role: "Toastmaster of the Day", name: "Faisal" },
					to: "the speakers",
					toLabel: "the speakers",
					toNames: [],
				}),
			).toMatchObject({
				lines: [
					{ role: "head", text: "Toastmaster of the Day · Faisal" },
					{ role: "head", text: "Introduces the speakers" },
				],
			});
		});

		// #462 turns on `to` and `toLabel` being used for DIFFERENT things, and
		// nothing else pins it: the parity suite reads the slide OBJECT, so the
		// layout could render either field and stay green there. Both mutations —
		// rendering `to` in the body, and keying the grid off `toLabel` — survived
		// the whole suite until this test existed.
		it("renders the club's name in the body and the canonical one in the grid (#462)", () => {
			const renamed: Slide = {
				kind: "handoff",
				from: { role: "Master of Ceremonies", name: "Rasheed" },
				// identity stays canonical…
				to: "the General Evaluator",
				// …display follows the club
				toLabel: "the Chief Evaluator",
				toNames: [],
			};

			// The room reads the club's own name.
			expect(centered(renamed).lines).toContainEqual(
				expect.objectContaining({ text: "Introduces the Chief Evaluator" }),
			);
			// The jump grid still resolves through the canonical identity — keying it
			// off the label would miss `HANDOFF_HEADER` and fall back to a bare
			// "Hand-off", losing the cell's name for exactly the clubs this fixes.
			expect(contentHeader(renamed)).toBe("Hand-off — General Evaluator");
		});

		it("reads as a cue for the person handing over", () => {
			expect(
				slideLayout(
					{
						kind: "handoff",
						from: { role: "Table Topics Master", name: "Rasheed" },
						to: "the General Evaluator",
						toLabel: "the General Evaluator",
						toNames: [],
					},
					null,
				),
			).toEqual({
				chrome: "content",
				header: "Hand-off — General Evaluator",
				body: {
					form: "centered",
					lines: [
						{ role: "head", text: "Table Topics Master · Rasheed" },
						{ role: "head", text: "Introduces the General Evaluator" },
					],
					legend: null,
				},
			});
		});

		it("names the segment in the header — four targets covering five hand-offs", () => {
			// `slideLabel` (meeting-present.tsx) labels the overview grid with the
			// header verbatim. One shared "Hand-off" would put five identical rows in
			// the one place a jump grid exists to help. Four headers, not five: the
			// two hand-offs INTO the General Evaluator are deliberately
			// indistinguishable here — they are the same transition, and the run
			// sheet separates them by beat id instead (#363).
			const header = (to: HandoffTarget) =>
				contentHeader({
					kind: "handoff",
					from: { role: "Toastmaster of the Day", name: "Faisal" },
					to,
					toLabel: to,
					toNames: [],
				});
			expect([
				header("the speakers"),
				header("the Table Topics Master"),
				header("the General Evaluator"),
				header("the speech evaluators"),
			]).toEqual([
				"Hand-off — Speakers",
				"Hand-off — Table Topics",
				"Hand-off — General Evaluator",
				"Hand-off — Evaluators",
			]);
		});

		it("falls back to the bare header for an unmapped target", () => {
			// `HandoffTarget` makes an unmapped target unconstructible through the
			// type — adding one is now a compile error in `HANDOFF_HEADER` — so this
			// case is reachable only by casting past it. The cast IS the point: the
			// runtime `??` is a mid-meeting safety net for a target that arrives some
			// other way (stale serialized deck, a `to` widened in a later refactor).
			// A worse grid label must never take the deck down. Keep both.
			expect(
				contentHeader({
					kind: "handoff",
					from: { role: "Toastmaster of the Day", name: "Faisal" },
					to: "the Joke Master" as HandoffTarget,
					toLabel: "the Joke Master",
					toNames: [],
				}),
			).toBe("Hand-off");
		});

		it("reads the same for a group target — the target is prose, not a role", () => {
			expect(
				centered({
					kind: "handoff",
					from: { role: "Toastmaster of the Day", name: "Faisal" },
					to: "the speakers",
					toLabel: "the speakers",
					toNames: [],
				}),
			).toMatchObject({
				lines: [
					{ role: "head", text: "Toastmaster of the Day · Faisal" },
					{ role: "head", text: "Introduces the speakers" },
				],
			});
		});

		it("names the caller above the vote prompt", () => {
			const layout = centered({
				kind: "voteSpeaker",
				names: ["Jagpal"],
				hasTimer: true,
				caller: { role: "Toastmaster of the Day", name: "Faisal" },
				ballotUrl: BALLOT_URL,
			});
			// The attribution comes first, at `strong` — below the `head`
			// instructions it attributes, but never the smallest line on a slide
			// read off a projector. The instructions that follow are unchanged,
			// which the two lines below the slice pin.
			expect(layout.lines).toEqual([
				{ role: "strong", text: "Toastmaster of the Day · Faisal" },
				{ role: "head", text: "Ask for speaking time." },
				{ role: "head", text: "Please Vote for Best Speaker:" },
				{ role: "name", text: "Jagpal" },
			]);
		});

		it("names the caller on the other two vote slides too", () => {
			expect(
				centered({
					kind: "voteTableTopics",
					hasTimer: false,
					caller: { role: "Table Topics Master", name: "Rasheed" },
					ballotUrl: BALLOT_URL,
				}),
			).toMatchObject({
				lines: [
					{ role: "strong", text: "Table Topics Master · Rasheed" },
					{ role: "head", text: "Please Vote for Best Table Topics Speaker:" },
				],
			});
			expect(
				centered({
					kind: "voteEvaluator",
					names: ["Riyaz"],
					hasTimer: false,
					caller: { role: "General Evaluator", name: "Priya" },
					ballotUrl: BALLOT_URL,
				}),
			).toMatchObject({
				lines: [
					{ role: "strong", text: "General Evaluator · Priya" },
					{ role: "head", text: "Please Vote for Best Evaluator:" },
					{ role: "name", text: "Riyaz" },
				],
			});
		});
	});

	it("evaluation of the evaluators is the GE's evaluator-evaluation slide (#367)", () => {
		const l = slideLayout(
			{
				kind: "evaluatorEvaluation",
				owner: "General Evaluator",
				name: "Riyaz",
				time: "2 minutes",
			},
			null,
		);
		if (l.chrome === "content" && l.body.form === "centered") {
			expect(l.body.lines.map((x) => x.text)).toEqual([
				"General Evaluator:",
				"Riyaz",
				"Time: 2 minutes",
			]);
		} else throw new Error("expected centered");
	});

	/**
	 * The three slides that used to hardcode the literal "General Evaluator"
	 * (#363). At a club that runs no GE the Toastmaster of the Day covers the
	 * role, so every one of them has to announce the role that is ACTUALLY
	 * speaking — otherwise the wall credits somebody who does not exist.
	 */
	it("names the covering role on all three GE slides, never the literal 'General Evaluator'", () => {
		const owner = "Toastmaster of the Day";
		const texts = (slide: Slide) => {
			const l = slideLayout(slide, null);
			if (l.chrome !== "content" || l.body.form !== "centered")
				throw new Error("expected centered");
			return l.body.lines.map((x) => x.text);
		};

		expect(
			texts({
				kind: "evaluatorEvaluation",
				owner,
				name: "Schinthia",
				time: "2 minutes",
			}),
		).toEqual(["Toastmaster of the Day:", "Schinthia", "Time: 2 minutes"]);

		expect(
			texts({
				kind: "functionaryReports",
				owner,
				name: "Schinthia",
				team: [{ role: "Timer", name: "Bilal" }],
			}),
		).toEqual(["Toastmaster of the Day:", "Schinthia", "Timer: Bilal"]);

		// This one shows the role but not the holder, and always has — the header
		// names the segment, the first line names the role giving it. The slide
		// carries no holder at all, which is why there is no `name` to pass.
		expect(
			texts({
				kind: "generalEvaluation",
				owner,
				time: "2 minutes",
			}),
		).toEqual(["Toastmaster of the Day", "Closing Remarks", "Time: 2 minutes"]);
	});

	it("keeps naming the General Evaluator on the general-evaluation slide when there is one", () => {
		const l = slideLayout(
			{
				kind: "generalEvaluation",
				owner: "General Evaluator",
				time: "2 minutes",
			},
			null,
		);
		if (l.chrome === "content" && l.body.form === "centered") {
			expect(l.body.lines.map((x) => x.text)).toEqual([
				"General Evaluator",
				"Closing Remarks",
				"Time: 2 minutes",
			]);
		} else throw new Error("expected centered");
	});

	it("functionary intro team line lists filled roles only", () => {
		const l = slideLayout(
			{
				kind: "functionaryIntro",
				owner: "General Evaluator",
				name: "Riyaz",
				team: [
					{ role: "Grammarian", name: "Priya" },
					{ role: "Timer", name: "— open —" },
				],
			},
			null,
		);
		if (l.chrome === "content" && l.body.form === "centered") {
			const muted = l.body.lines
				.filter((x) => x.role === "muted")
				.map((x) => x.text);
			expect(muted.join("")).toContain("Grammarian: Priya");
			expect(muted.join("")).not.toContain("open");
		} else {
			throw new Error("expected centered");
		}
	});

	it("functionary intro names whichever role owns it (#367)", () => {
		const owned = (owner: string) =>
			slideLayout(
				{ kind: "functionaryIntro", owner, name: "Riyaz", team: [] },
				null,
			);
		for (const owner of ["Toastmaster of the Day", "General Evaluator"]) {
			const l = owned(owner);
			expect(l).toMatchObject({ chrome: "content", header: "Functionaries" });
			if (l.chrome === "content" && l.body.form === "centered") {
				expect(l.body.lines.map((x) => x.text)).toEqual([`${owner}:`, "Riyaz"]);
			} else {
				throw new Error("expected centered");
			}
		}
	});

	it("functionary reports lists each reporter, skipping open roles (#353)", () => {
		const l = slideLayout(
			{
				kind: "functionaryReports",
				owner: "General Evaluator",
				name: "Riyaz",
				team: [
					{ role: "Grammarian", name: "Priya" },
					{ role: "Ah-Counter", name: "— open —" },
					{ role: "Timer", name: "Bilal" },
				],
			},
			null,
		);
		expect(l).toMatchObject({
			chrome: "content",
			header: "Functionary Reports",
		});
		if (l.chrome === "content" && l.body.form === "centered") {
			expect(l.body.lines.map((x) => x.text)).toEqual([
				"General Evaluator:",
				"Riyaz",
				"Grammarian: Priya",
				"Timer: Bilal",
			]);
		} else {
			throw new Error("expected centered");
		}
	});

	it("title splash carries the club's meeting number when set (#358)", () => {
		const l = slideLayout(
			{
				kind: "title",
				clubName: "MCF",
				logoUrl: null,
				district: "District 39",
				clubNumber: "28677176",
				meetingNumber: 56,
				scheduledAt: new Date("2026-07-10T00:00:00Z"),
				timezone: "UTC",
			},
			null,
		);
		expect(l.chrome).toBe("splash");
		if (l.chrome === "splash") {
			expect(l.sub.map((s) => s.text ?? "")).toContain("Meeting #56");
		}
	});

	it("title splash omits the meeting number when the club has none", () => {
		const l = slideLayout(
			{
				kind: "title",
				clubName: "MCF",
				logoUrl: null,
				district: null,
				clubNumber: null,
				meetingNumber: null,
				scheduledAt: new Date("2026-07-10T00:00:00Z"),
				timezone: "UTC",
			},
			null,
		);
		expect(l.chrome).toBe("splash");
		if (l.chrome === "splash") {
			expect(l.sub.map((s) => s.text ?? "").join(" ")).not.toContain(
				"Meeting #",
			);
		}
	});

	it("title splash sub carries district, club #, date, start time", () => {
		const l = slideLayout(
			{
				kind: "title",
				clubName: "MCF",
				logoUrl: null,
				district: "District 39",
				clubNumber: "28677176",
				meetingNumber: null,
				scheduledAt: new Date("2026-07-10T00:00:00Z"),
				timezone: "UTC",
			},
			null,
		);
		expect(l.chrome).toBe("splash");
		if (l.chrome === "splash") {
			expect(l.tone).toBe("light");
			expect(l.headline).toBe("MCF");
			const texts = l.sub.map((s) => s.text ?? "");
			expect(texts).toContain("District 39");
			expect(texts).toContain("Club #28677176");
			expect(texts.some((t) => t.startsWith("Start time:"))).toBe(true);
		}
	});

	it("thankYou splash is dark, gold headline, real next-meeting date", () => {
		const l = slideLayout(
			{
				kind: "thankYou",
				meetingSchedule: "2nd Thu",
				nextMeetingAt: new Date("2026-07-23T18:00:00Z"),
				timezone: "UTC",
			},
			null,
		);
		expect(l.chrome).toBe("splash");
		if (l.chrome === "splash") {
			expect(l.tone).toBe("dark");
			expect(l.headline).toBe("Thank You");
			const texts = l.sub.map((s) => s.text ?? "");
			expect(texts).toContain("Next Meeting:");
		}
	});

	// #725. The closing splash carries no club fields of its own, so the logo
	// reaches it as the second argument — deck-level context, the way the
	// content footer's club name and date already do.
	describe("the closing splash's club logo (#725)", () => {
		const closing: Slide = {
			kind: "thankYou",
			meetingSchedule: "2nd & 4th Thu",
			nextMeetingAt: null,
			timezone: "UTC",
		};
		const LOGO = "/api/club/abc/logo?v=1754000000000";

		it("carries the club's logo when the club has uploaded one", () => {
			const l = slideLayout(closing, LOGO);
			if (l.chrome !== "splash") throw new Error("expected a splash");
			expect(l.logoUrl).toBe(LOGO);
		});

		it("carries null when the club has none", () => {
			const l = slideLayout(closing, null);
			if (l.chrome !== "splash") throw new Error("expected a splash");
			expect(l.logoUrl).toBeNull();
		});

		// The default is what `slideName` and every copy assertion in this file
		// call through. It has to mean "no logo", not "undefined".
		it("carries null when the caller passes nothing at all", () => {
			const l = slideLayout(closing, null);
			if (l.chrome !== "splash") throw new Error("expected a splash");
			expect(l.logoUrl).toBeNull();
		});

		// The opening splash reads the URL off its OWN slide, and must keep doing
		// so: it is the slide the builder puts the club's logo on.
		it("leaves the opening splash reading its own slide's logoUrl", () => {
			const title: Slide = {
				kind: "title",
				clubName: "MCF Toastmasters Club",
				logoUrl: LOGO,
				district: null,
				clubNumber: null,
				meetingNumber: null,
				scheduledAt: new Date("2026-06-25T23:45:00Z"),
				timezone: "UTC",
			};
			const l = slideLayout({ ...title, logoUrl: null }, LOGO);
			if (l.chrome !== "splash") throw new Error("expected a splash");
			expect(l.logoUrl).toBeNull();
			const withOwn = slideLayout(title, null);
			if (withOwn.chrome !== "splash") throw new Error("expected a splash");
			expect(withOwn.logoUrl).toBe(LOGO);
		});

		// AC5: a contest's round dividers are splashes too and stay bare, even
		// on a deck whose bookends now carry the mark.
		it("does not reach a contest's section bands", () => {
			const l = slideLayout(
				{ kind: "templateSection", title: "PREPARED SPEECH CONTEST" },
				LOGO,
			);
			if (l.chrome !== "splash") throw new Error("expected a splash");
			expect(l.logoUrl).toBeNull();
		});
	});

	it("thankYou falls back to meetingSchedule when there is no next meeting", () => {
		const l = slideLayout(
			{
				kind: "thankYou",
				meetingSchedule: "2nd & 4th Thu",
				nextMeetingAt: null,
				timezone: "UTC",
			},
			null,
		);
		if (l.chrome === "splash") {
			expect(l.sub.map((s) => s.text)).toContain("We meet 2nd & 4th Thu");
		}
	});

	it("toastmasterIntro shows only the parts present, spacer only when both", () => {
		const both = slideLayout(
			{
				kind: "toastmasterIntro",
				theme: "Unity",
				word: "Synergy",
			},
			null,
		);
		if (both.chrome === "content" && both.body.form === "centered") {
			expect(both.body.lines.map((l) => l.role)).toEqual([
				"head",
				"head",
				"spacer",
				"head",
				"head",
			]);
			expect(both.body.lines.map((l) => l.text)).toEqual([
				"Meeting Theme:",
				"“Unity”",
				undefined,
				"Word of the Day:",
				"“Synergy”",
			]);
		} else throw new Error("expected centered");

		const themeOnly = slideLayout(
			{
				kind: "toastmasterIntro",
				theme: "Unity",
				word: null,
			},
			null,
		);
		if (themeOnly.chrome === "content" && themeOnly.body.form === "centered") {
			expect(themeOnly.body.lines.some((l) => l.role === "spacer")).toBe(false);
			expect(themeOnly.body.lines.map((l) => l.text)).toEqual([
				"Meeting Theme:",
				"“Unity”",
			]);
		} else throw new Error("expected centered");
	});

	it("wordOfDay carries word/definition/example (nulls preserved)", () => {
		const l = slideLayout(
			{
				kind: "wordOfDay",
				word: "Synergy",
				definition: "cooperation",
				example: null,
				presenter: null,
			},
			null,
		);
		expect(l.chrome === "content" && l.body).toMatchObject({
			form: "word",
			word: "Synergy",
			definition: "cooperation",
			example: null,
			// No Grammarian on this club's roster ⇒ no attribution line at all.
			presenter: null,
		});
	});

	it("wordOfDay credits the Grammarian who presents it (#354)", () => {
		// The slide now sits inside the Toastmaster's opening, so the copy has to
		// say whose it is rather than letting its position imply the Toastmaster
		// (or, under MCF's variant, the General Evaluator) delivers it.
		const held = slideLayout(
			{
				kind: "wordOfDay",
				word: "Synergy",
				definition: "cooperation",
				example: null,
				presenter: { role: "Grammarian", name: "Mona" },
			},
			null,
		);
		expect(held.chrome === "content" && held.body).toMatchObject({
			form: "word",
			presenter: "Presented by the Grammarian · Mona",
		});

		// Unclaimed: still the Grammarian's, just nobody's yet — the role alone,
		// never "Presented by the Grammarian · — open —".
		const open = slideLayout(
			{
				kind: "wordOfDay",
				word: "Synergy",
				definition: "cooperation",
				example: null,
				presenter: { role: "Grammarian", name: "— open —" },
			},
			null,
		);
		expect(open.chrome === "content" && open.body).toMatchObject({
			presenter: "Presented by the Grammarian",
		});

		// The club's own name for the role, so a renamed Grammarian is credited
		// as the club calls them (#368).
		const renamed = slideLayout(
			{
				kind: "wordOfDay",
				word: "Synergy",
				definition: "cooperation",
				example: null,
				presenter: { role: "Wordsmith", name: "Mona" },
			},
			null,
		);
		expect(renamed.chrome === "content" && renamed.body).toMatchObject({
			presenter: "Presented by the Wordsmith · Mona",
		});
	});

	it("awards is a numbered list of the categories", () => {
		const l = slideLayout(
			{
				kind: "awards",
				categories: [
					{ key: "best_table_topics", label: "Best Table Topics" },
					{ key: "best_evaluator", label: "Best Evaluator" },
					{ key: "best_speaker", label: "Best Speaker" },
				],
			},
			null,
		);
		expect(l.chrome === "content" && l.body).toMatchObject({
			form: "numbered",
			items: ["Best Table Topics", "Best Evaluator", "Best Speaker"],
		});
	});

	// #355. #354 made the standalone `wordOfDay` slide the PRESENTATION of the
	// word — full size, definition and example, credited to the Grammarian who
	// delivers it. This is the other half: a REMINDER, kept in front of the room
	// for the ten minutes the word is actually being used. No example, and no
	// presenter credit, because nobody is presenting it here.
	it("table topics reminds the room of the Word of the Day (#355)", () => {
		const l = slideLayout(
			{
				kind: "tableTopics",
				master: "Rasheed",
				timing: "1–2 minutes per speaker",
				word: "Momentum",
				definition: "impetus gained by a moving object",
				notes: [],
			},
			null,
		);
		if (l.chrome === "content" && l.body.form === "bullets") {
			expect(l.body.items).toEqual([
				"Table Topic Master: Rasheed",
				"Impromptu Speeches",
				"Speaker time: 1–2 minutes per speaker",
				"Word of the Day: “Momentum”",
			]);
			// The definition rides under the word as a muted note rather than a
			// fourth 40pt bullet — it is context, not an instruction.
			expect(l.body.note).toBe("impetus gained by a moving object");
		} else throw new Error("expected bullets");
	});

	it("table topics shows the word with no definition, and neither when unset", () => {
		const wordOnly = slideLayout(
			{
				kind: "tableTopics",
				master: "Rasheed",
				timing: "1–2 minutes per speaker",
				word: "Momentum",
				definition: null,
				notes: [],
			},
			null,
		);
		if (wordOnly.chrome === "content" && wordOnly.body.form === "bullets") {
			expect(wordOnly.body.items).toContain("Word of the Day: “Momentum”");
			expect(wordOnly.body.note).toBeNull();
		} else throw new Error("expected bullets");

		const none = slideLayout(
			{
				kind: "tableTopics",
				master: "Rasheed",
				timing: "1–2 minutes per speaker",
				word: null,
				definition: null,
				notes: [],
			},
			null,
		);
		if (none.chrome === "content" && none.body.form === "bullets") {
			expect(none.body.items).toEqual([
				"Table Topic Master: Rasheed",
				"Impromptu Speeches",
				"Speaker time: 1–2 minutes per speaker",
			]);
			expect(none.body.note).toBeNull();
			expect(none.body.detail).toEqual([]);
		} else throw new Error("expected bullets");
	});

	it("table topics carries the master's notes under the bullets (#880)", () => {
		const base = {
			kind: "tableTopics",
			master: "Rasheed",
			timing: "1–2 minutes per speaker",
			word: "Momentum",
			definition: "impetus gained by a moving object",
		} as const;
		const notes = ["1. 🏆 THE COMEBACK", "Tell us your story.", "", "2. NEXT"];
		const withNotes = slideLayout({ ...base, notes }, null);
		const without = slideLayout({ ...base, notes: [] }, null);
		if (
			withNotes.chrome === "content" &&
			withNotes.body.form === "bullets" &&
			without.chrome === "content" &&
			without.body.form === "bullets"
		) {
			expect(withNotes.body.detail).toEqual(notes);
			// The notes are ADDED; nothing the slide said before moves.
			expect({ ...withNotes.body, detail: [] }).toEqual(without.body);
		} else throw new Error("expected bullets");
	});

	it("guest comments is a generic invitation, with no names on it (#352)", () => {
		// A first cut deliberately: the meeting's recorded guests could be named
		// here, but a guest who came without being booked in is the common case and
		// a slide that lists only the known ones reads as excluding the rest.
		const l = slideLayout({ kind: "guestComments" }, null);
		expect(l.chrome === "content" && l.header).toBe("Guest Comments");
		if (l.chrome === "content" && l.body.form === "centered") {
			expect(l.body.lines).toEqual([
				{ role: "head", text: "We’d love to hear from our guests." },
				{ role: "muted", text: "How did you find the meeting today?" },
			]);
		} else throw new Error("expected centered");
	});

	it("reminders maps non-blank lines to trimmed muted lines, blanks to spacers", () => {
		const l = slideLayout(
			{
				kind: "reminders",
				text: "  Bring a guest  \n\nRenew dues",
			},
			null,
		);
		if (l.chrome === "content" && l.body.form === "centered") {
			expect(l.body.lines).toEqual([
				{ role: "muted", text: "Bring a guest" },
				{ role: "spacer" },
				{ role: "muted", text: "Renew dues" },
			]);
		} else throw new Error("expected centered");
	});
});

/**
 * The two templated-meeting kinds (#agenda-templates PR 2).
 *
 * They exist so the whole template deck rides the ONE `slideLayout` switch every
 * consumer already reads — the HTML presenter, the jump grid and `deckToPptx`,
 * which needed no change at all because it only looks up the title slide and
 * routes everything else through here. That is the property these tests protect:
 * a template deck is a `Slide[]`, not a second rendering path.
 */
describe("templated-meeting layouts (#agenda-templates)", () => {
	const bulletsOf = (slide: Slide) => {
		const l = slideLayout(slide, null);
		if (l.chrome !== "content" || l.body.form !== "bullets")
			throw new Error("expected a bullets content body");
		return l.body;
	};

	it("a section band is a dark splash, so a round announces itself", () => {
		const l = slideLayout(
			{
				kind: "templateSection",
				title: "PREPARED SPEECH CONTEST",
			},
			null,
		);
		if (l.chrome !== "splash") throw new Error("expected a splash");
		expect(l.headline).toBe("PREPARED SPEECH CONTEST");
		expect(l.tone).toBe("dark");
		// #725 put the crest on the CLOSING splash as well as the opening one and
		// deliberately stopped there: a meeting has two bookends, a contest has
		// five round dividers, and five is wallpaper. The splash type forces the
		// choice to be explicit rather than defaulted.
		expect(l.logoUrl).toBeNull();
	});

	it("a beat leads with its own detail, then the timing", () => {
		const body = bulletsOf({
			kind: "templateBeat",
			notes: [],
			word: null,
			definition: null,
			label: "Prepared speech 1 · Ada Lovelace",
			detail: "5–7 minutes, judged",
			minutes: 7,
			timing: {
				green: "5:00",
				yellow: "6:00",
				red: "7:00",
				qualifies: "4:30–7:30",
			},
		});
		expect(body.items[0]).toBe("5–7 minutes, judged");
		// #1772: the signals are no longer a `Signals: …` string item. They ride
		// in `body.signals` and `bulletRows` draws them between the detail and
		// `Qualifies:`, the place the string sat.
		expect(body.items.some((i) => i.startsWith("Signals:"))).toBe(false);
		// The ±30s grace window (#357) spelled out, because in a contest it is the
		// disqualification rule rather than a courtesy — and the one number the
		// room and the Chief Judge must not learn differently.
		expect(body.items[1]).toBe("Qualifies: 4:30–7:30");
		expect(body.link).toBeNull();
	});

	const timedBeat = (word: string | null, detail: string | null): Slide => ({
		kind: "templateBeat",
		notes: [],
		word,
		definition: word ? "a happy accident" : null,
		label: "Prepared speech 1 · Ada Lovelace",
		detail,
		minutes: 7,
		timing: {
			green: "5:00",
			yellow: "6:00",
			red: "7:00",
			qualifies: "4:30–7:30",
		},
	});

	// protects=a timed beat's marks reach the renderers as `signals` (3 marks, positioned where the grey string sat) and as exactly ONE bullet row in `bulletRows`, ahead of Qualifies and the Word of the Day;
	// fails_when=the `Signals:` string comes back, the marks are dropped or reordered, the signals line is counted as zero or several bullets, or it moves after the Word of the Day (the note under the word would then attach to the signals);
	// no_claim=how the line is drawn (meeting-present.test.tsx, deck-to-pptx.test.ts)
	it("a timed beat carries its marks as signals, one bullet in its old place (#1772)", () => {
		const body = bulletsOf(timedBeat("Serendipity", "5–7 minutes, judged"));
		expect(body.signals).toEqual({
			green: "5:00",
			yellow: "6:00",
			red: "7:00",
			before: 1,
		});
		expect(bulletRows(body).map((r) => r.kind)).toEqual([
			"text",
			"signals",
			"text",
			"text",
		]);
		expect(
			bulletRows(body).map((r) => (r.kind === "text" ? r.text : "signals")),
		).toEqual([
			"5–7 minutes, judged",
			"signals",
			"Qualifies: 4:30–7:30",
			"Word of the Day: “Serendipity”",
		]);
	});

	// protects=a beat with no marks draws no signals line, and every other bullets slide sets `signals: null`;
	// fails_when=an untimed beat (or the speech / Table Topics bullets) gets a signals object, so the room is shown three dots for marks nobody set;
	// no_claim=the "Time: N min" line, asserted below
	it("an untimed beat and the standard bullets slides have no signals (#1772)", () => {
		const untimed: Slide = {
			...(timedBeat(null, null) as Extract<Slide, { kind: "templateBeat" }>),
			timing: null,
		};
		const body = bulletsOf(untimed);
		expect(body.signals).toBeNull();
		expect(bulletRows(body).every((r) => r.kind === "text")).toBe(true);
		const l = slideLayout(
			{
				kind: "tableTopics",
				master: "Ada",
				timing: "1:00–2:00",
				word: null,
				definition: null,
				notes: [],
			},
			null,
		);
		if (l.chrome !== "content" || l.body.form !== "bullets")
			throw new Error("expected bullets");
		expect(l.body.signals).toBeNull();
	});

	const ttBeat = (word: string | null, definition: string | null): Slide => ({
		kind: "templateBeat",
		notes: ["Topic: courage"],
		word,
		definition,
		label: "Table Topics · Ada Lovelace",
		detail: "Impromptu speeches",
		minutes: 20,
		timing: {
			green: "1:00",
			yellow: "1:30",
			red: "2:00",
			qualifies: "0:30–2:30",
		},
	});
	const noteOf = (slide: Slide) => {
		const l = slideLayout(slide, null);
		if (l.chrome !== "content" || l.body.form !== "bullets")
			throw new Error("expected bullets");
		return l.body;
	};

	// protects=the Word of the Day is the LAST bullet, after the timing bullets,
	// with the definition as the muted note (#355, as the standard slide);
	// fails_when=the word comes first/mid-list, or the definition is dropped;
	// no_claim=the builder choosing which beat carries the word.
	it("a beat with a word ends on it, and the definition is the note", () => {
		const body = noteOf(ttBeat("Serendipity", "a happy accident"));
		expect(body.items.at(-1)).toBe("Word of the Day: “Serendipity”");
		expect(body.items.slice(0, -1).at(-1)).toBe("Qualifies: 0:30–2:30");
		expect(body.note).toBe("a happy accident");
		expect(body.detail).toEqual(["Topic: courage"]);
	});

	// protects=a word with no definition still shows, with a null note;
	// fails_when=the note renders "null"/"" or the bullet is gated on the definition;
	// no_claim=none beyond protects.
	it("a word without a definition keeps the bullet and a null note", () => {
		const body = noteOf(ttBeat("Serendipity", null));
		expect(body.items.at(-1)).toBe("Word of the Day: “Serendipity”");
		expect(body.note).toBeNull();
	});

	// protects=no word leaves the beat as it was, even with an orphan definition;
	// fails_when=a stray definition becomes a note, or a bullet appears;
	// no_claim=none beyond protects.
	it("no word leaves the layout unchanged", () => {
		const body = noteOf(ttBeat(null, "orphan"));
		expect(body.items.some((i) => i.startsWith("Word of the Day"))).toBe(false);
		expect(body.items.at(-1)).toBe("Qualifies: 0:30–2:30");
		expect(body.note).toBeNull();
	});

	it("a multi-line note is one bullet per line, blank lines dropped", () => {
		// The Note field is a textarea: an officer who puts the scenario on its
		// own line meant a separate point, and one wrapped bullet would read as a
		// run-on sentence on the wall.
		const body = bulletsOf({
			kind: "templateBeat",
			notes: [],
			word: null,
			definition: null,
			label: "Activity 2 · Partner Conversation Practice",
			detail: "Partner practice\n\n  Scenario: a missed deadline  \n",
			minutes: 20,
			timing: null,
		});
		expect(body.items).toEqual([
			"Partner practice",
			"Scenario: a missed deadline",
			"Time: 20 min",
		]);
	});

	it("a timed beat never also prints the raw booked minutes", () => {
		// Two numbers for one duration is how a surface starts contradicting
		// itself: "Signals: 5:00 … 7:00" beside "Time: 7 min" invites the room to
		// pick. The marks win when there are marks.
		const body = bulletsOf({
			kind: "templateBeat",
			notes: [],
			word: null,
			definition: null,
			label: "Prepared speech",
			detail: null,
			minutes: 7,
			timing: {
				green: "5:00",
				yellow: "6:00",
				red: "7:00",
				qualifies: "4:30–7:30",
			},
		});
		expect(body.items.some((i) => i.startsWith("Time:"))).toBe(false);
	});

	it("an untimed beat still says how long it runs", () => {
		const body = bulletsOf({
			kind: "templateBeat",
			notes: [],
			word: null,
			definition: null,
			label: "Call to order",
			detail: null,
			minutes: 2,
			timing: null,
		});
		expect(body.items).toEqual(["Time: 2 min"]);
	});

	it("a zero-minute untimed beat prints no clock line at all", () => {
		// A 0-minute beat is a cue, not a segment — "Time: 0 min" reads as a
		// mistake rather than as information.
		const body = bulletsOf({
			kind: "templateBeat",
			notes: [],
			word: null,
			definition: null,
			label: "Chair introduces the judges",
			detail: null,
			minutes: 0,
			timing: null,
		});
		expect(body.items).toEqual([]);
	});

	it("names both kinds off their content, for the jump grid", () => {
		expect(
			slideName({ kind: "templateSection", title: "EVALUATION CONTEST" }),
		).toBe("EVALUATION CONTEST");
		expect(
			slideName({
				kind: "templateBeat",
				notes: [],
				word: null,
				definition: null,
				label: "Prepared speech 2 · Grace Hopper",
				detail: null,
				minutes: 7,
				timing: null,
			}),
		).toBe("Prepared speech 2 · Grace Hopper");
	});
});

describe("the (V) key on a deck slide (#1164)", () => {
	const legendOf = (slide: Slide): string | null => {
		const l = slideLayout(slide, null);
		if (l.chrome !== "content") throw new Error("expected a content slide");
		return l.body.legend;
	};
	const tableTopicsSlide = (master: string): Slide => ({
		kind: "tableTopics",
		master,
		timing: "1–2 minutes per speaker",
		word: "Momentum",
		definition: "impetus gained by a moving object",
		notes: [],
	});
	const speechSlide = (over: Partial<Slide & { kind: "speech" }>): Slide => ({
		kind: "speech",
		label: "First Speech",
		speaker: "Jane Doe",
		title: null,
		projectLevel: null,
		time: "5–7 minutes",
		link: null,
		...over,
	});
	const nextMeeting = (
		roles: { label: string; names: string[]; openCount: number }[],
		visiting?: true,
	): Slide => ({
		kind: "nextMeeting",
		scheduledAt: new Date("2026-07-09T23:45:00Z"),
		timezone: "America/Chicago",
		location: null,
		theme: null,
		meetingNumber: null,
		toastmaster: { label: "Toastmaster", names: ["Ann Lee"], openCount: 0 },
		roles,
		signupUrl: null,
		...(visiting ? { visiting } : {}),
	});

	// protects=the key is decided by the slide's own `visiting` flag, whichever body
	// form it is (centered, bullets, the roster) and however the name is laid out;
	// fails_when=the flag is ignored (no legend on a flagged slide) or a slide
	// without it (a member, a "· Guest" visitor) shows one;
	// no_claim=in-memory slide descriptors stand in for `buildSlideDeck`, which
	// sets the flag from the slots (agenda-parity.test.ts); the renderers drawing
	// the line are covered in deck-to-pptx.test.ts and the present-view test.
	it("is set on a flagged slide, and only then", () => {
		expect(
			legendOf({ kind: "toastmaster", name: "Jane Doe (V)", visiting: true }),
		).toBe(VISITING_TOASTMASTER_LEGEND);
		expect(legendOf({ kind: "toastmaster", name: "Jane Doe" })).toBeNull();
		expect(
			legendOf({ kind: "toastmaster", name: "Jane Doe · Guest" }),
		).toBeNull();
		expect(
			legendOf(speechSlide({ speaker: "Jane Doe (V)", visiting: true })),
		).toBe(VISITING_TOASTMASTER_LEGEND);
		expect(
			legendOf({
				kind: "handoff",
				from: { role: "Toastmaster", name: "Ann Lee" },
				to: "the speakers",
				toLabel: "the speakers",
				toNames: ["Bo Chen", "Jane Doe (V)"],
				visiting: true,
			}),
		).toBe(VISITING_TOASTMASTER_LEGEND);
		expect(
			legendOf(
				nextMeeting(
					[
						{
							label: "Speaker",
							names: ["Bo Chen", "Jane Doe (V)"],
							openCount: 0,
						},
					],
					true,
				),
			),
		).toBe(VISITING_TOASTMASTER_LEGEND);
		expect(
			legendOf(
				nextMeeting([{ label: "Speaker", names: ["Bo Chen"], openCount: 1 }]),
			),
		).toBeNull();
	});

	// protects=text a person typed never asks for the key: a name ending " (V)" with
	// no flag, a speech title, a Table Topics definition and a template note that
	// contain " (V)" all print no legend;
	// fails_when=the key is decided by scanning the slide's strings for " (V)",
	// which is what this replaced: "Vitamin (V), mineral" and a member named
	// "Pat Lee (V)" then print a legend for a visitor who is not there;
	// no_claim=none: the rendered marker is not read at all.
	it("is not asked for by a string that merely contains (V)", () => {
		expect(legendOf({ kind: "toastmaster", name: "Pat Lee (V)" })).toBeNull();
		expect(
			legendOf(
				speechSlide({
					speaker: "Pat Lee (V)",
					title: "Vitamin (V), mineral, or placebo?",
				}),
			),
		).toBeNull();
		expect(legendOf(speechSlide({ title: "Eat well (V)" }))).toBeNull();
		const tt = slideLayout(tableTopicsSlide("Ann Lee"), null);
		if (tt.chrome !== "content") throw new Error("expected content");
		expect(tt.body.legend).toBeNull();
		const withDefinition = slideLayout(
			{
				...tableTopicsSlide("Ann Lee"),
				definition: "a shorthand (V) for visiting",
			} as Slide,
			null,
		);
		if (withDefinition.chrome !== "content")
			throw new Error("expected content");
		expect(withDefinition.body.legend).toBeNull();
		expect(
			legendOf({
				kind: "templateBeat",
				notes: ["Please greet our guest (V)"],
				word: null,
				definition: null,
				label: "Welcome",
				detail: null,
				minutes: 2,
				timing: null,
			}),
		).toBeNull();
		expect(
			legendOf(
				nextMeeting([
					{ label: "Speaker", names: ["Pat Lee (V)"], openCount: 0 },
				]),
			),
		).toBeNull();
	});

	// protects=a template beat's holder sits in the slide HEADER ("Contestant 1 ·
	// Jane Doe (V)"), and the flag still earns the legend there;
	// fails_when=the legend is read from the body only;
	// no_claim=the template path building the flag: agenda-template-slides.test.ts.
	it("is set on a template beat whose header names the visitor", () => {
		const beat = {
			kind: "templateBeat" as const,
			notes: [],
			word: null,
			definition: null,
			label: "Contestant 1 · Jane Doe (V)",
			detail: null,
			minutes: 3,
			timing: null,
		};
		expect(legendOf(beat)).toBeNull();
		expect(legendOf({ ...beat, visiting: true })).toBe(
			VISITING_TOASTMASTER_LEGEND,
		);
	});

	// protects=the Table Topics slide keeps its definition note AND gains the key
	// when its master is flagged: the two lines are separate fields, neither
	// replacing the other;
	// fails_when=the legend overwrites `note`, or `note` is dropped to make room;
	// no_claim=whether the two fit one slide: slide-fit measures that in a browser.
	it("keeps the Table Topics note beside the key", () => {
		const l = slideLayout(
			{ ...tableTopicsSlide("Jane Doe (V)"), visiting: true },
			null,
		);
		if (l.chrome !== "content" || l.body.form !== "bullets")
			throw new Error("expected bullets");
		expect(l.body.items[0]).toBe("Table Topic Master: Jane Doe (V)");
		expect(l.body.note).toBe("impetus gained by a moving object");
		expect(l.body.legend).toBe(VISITING_TOASTMASTER_LEGEND);
	});
});

describe("the awards slide's numbered list (#1654)", () => {
	// protects=the static slide and the .pptx (one layout) list the LABELS, not
	// the {key, label} objects; fails_when=the list renders keys or objects;
	// no_claim=the reveal view, which does not go through slideLayout.
	it("maps each category to its label", () => {
		const l = slideLayout(
			{
				kind: "awards",
				categories: [
					{ key: "best_table_topics", label: "Best Table Topics" },
					{ key: "best_speaker", label: "Best Speaker" },
				],
			},
			null,
		);
		if (l.chrome !== "content" || l.body.form !== "numbered") {
			throw new Error("expected a numbered content layout");
		}
		expect(l.header).toBe("Award Presentation");
		expect(l.body.items).toEqual(["Best Table Topics", "Best Speaker"]);
	});
});
