// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import type { ComponentProps } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Slide } from "#/lib/agenda-slides";
import { TOASTMASTERS_DISCLAIMER } from "#/lib/brand";
import { clearQueue, enqueue } from "#/lib/offline-minutes-queue";
import {
	SPLASH_LOGO_HEIGHT_PCT,
	SPLASH_LOGO_MAX_WIDTH_PCT,
} from "#/lib/slide-layout";
import {
	cqw,
	SLIDE_BODY_BOTTOM_PCT,
	SLIDE_FOOTER_HEIGHT_PCT,
	SLIDE_HEADER_GAP_PCT,
	SLIDE_INSET_PCT,
} from "#/lib/slide-spacing";
import { readSource } from "#/test/guard-source";
import { MeetingPresent } from "./meeting-present";

// `MeetingPresent` polls `getVoteParticipation` for the bare-count badge
// (#510). Stubbed rather than left to hit a real server fn: this suite is
// about slide navigation and content, not the participation query, and an
// unmocked call would hang every one of these renders on a network request
// jsdom cannot make.
//
// `getVoteParticipation` itself has to come from `vi.hoisted` (the factory
// below is hoisted above this file's own imports, same reason
// `club-switcher.test.tsx` uses the pattern) so the participation-badge tests
// can point it at their own fixture with `mockResolvedValue`, rather than
// every test in this file being stuck with one shared canned response.
const { getVoteParticipation, getAwardReveal, confetti } = vi.hoisted(() => ({
	getVoteParticipation: vi.fn(),
	getAwardReveal: vi.fn(),
	confetti: vi.fn(),
}));
vi.mock("canvas-confetti", () => ({ default: confetti }));
vi.mock("#/server/voting", () => ({ getVoteParticipation }));
// The awards reveal's session-gated read (#1654); same reason as above.
vi.mock("#/server/award-reveal", () => ({ getAwardReveal }));

/** The default every test gets unless it overrides — zero ballots, no
 *  attendance marked yet. Reset in `beforeEach` rather than set once, so a
 *  participation-badge test's override never leaks into the next test. */
function defaultParticipation() {
	getVoteParticipation.mockResolvedValue({
		categories: {
			best_speaker: { ballotsIn: 0 },
			best_evaluator: { ballotsIn: 0 },
			best_table_topics: { ballotsIn: 0 },
		},
		presentCount: null,
	});
}
beforeEach(() => defaultParticipation());

const CLUB_NAME = "MCF Toastmasters Club";
const MEETING_ID = "11111111-1111-4111-8111-111111111111";

const deck: Slide[] = [
	{
		kind: "title",
		clubName: CLUB_NAME,
		logoUrl: null,
		district: "District 39",
		clubNumber: "28677176",
		meetingNumber: null,
		scheduledAt: new Date("2026-06-25T23:45:00Z"),
		timezone: "America/Chicago",
	},
	{
		kind: "wordOfDay",
		word: "Serendipity",
		definition: "A fortunate happenstance.",
		example: "Meeting my mentor was pure serendipity.",
		presenter: { role: "Grammarian", name: "Mona" },
	},
	{
		kind: "voteSpeaker",
		names: ["Jane Doe"],
		hasTimer: true,
		caller: { role: "Toastmaster of the Day", name: "Faisal" },
		ballotUrl: "https://gavelup.test/club/mcf/meeting/2026-06-25/vote",
	},
	{
		kind: "thankYou",
		meetingSchedule: "2nd & 4th Thursday",
		nextMeetingAt: null,
		timezone: "America/Chicago",
	},
];

/** Ten slides — enough rows for ↑/↓ to have somewhere to go in a 4-wide grid. */
const longDeck: Slide[] = Array.from({ length: 10 }, (_, n) => ({
	kind: "speech",
	label: `Section ${n + 1}`,
	speaker: "Jane Doe",
	title: null,
	projectLevel: null,
	time: "5–7 min",
	link: null,
}));

/** Wraps `MeetingPresent` in the `QueryClientProvider` its participation
 *  query needs (#510) — absent before this feature, so no render in this
 *  file had one — and defaults `deck`/`clubName`/`meetingId` to the standard
 *  fixtures, matching `renderSearch` in `global-search.test.tsx`. */
function renderPresent(
	props: Partial<ComponentProps<typeof MeetingPresent>> = {},
) {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={qc}>
			<MeetingPresent
				deck={deck}
				clubName={CLUB_NAME}
				meetingId={MEETING_ID}
				{...props}
			/>
		</QueryClientProvider>,
	);
}

function clickNext() {
	fireEvent.click(screen.getByLabelText("Next slide"));
}

function press(key: string) {
	fireEvent.keyDown(window, { key });
}

/** The overview overlay, or null when it is closed. */
function overview() {
	return screen.queryByRole("dialog", { name: "Jump to a slide" });
}

describe("MeetingPresent", () => {
	afterEach(() => cleanup());

	it("renders the title slide's club name as the splash headline", () => {
		renderPresent();
		expect(screen.getByText(CLUB_NAME)).toBeTruthy();
	});

	it("shows a slide position indicator", () => {
		renderPresent();
		expect(screen.getByText("1 / 4")).toBeTruthy();
	});

	it("shows the section-title header on a content slide, unprefixed by the club name, while the club name still appears in the footer", () => {
		renderPresent();
		clickNext(); // -> wordOfDay

		// Exact match proves the header is just the section title, not
		// "<clubName>: Word of the Day" or similar.
		expect(screen.getByText("Word of the Day")).toBeTruthy();

		// The club name now lives in the footer, not a running per-slide header.
		expect(screen.getAllByText(CLUB_NAME).length).toBeGreaterThanOrEqual(1);
	});

	it("credits the Grammarian on the Word of the Day slide (#354)", () => {
		renderPresent();
		clickNext(); // -> wordOfDay

		expect(screen.getByText("Presented by the Grammarian · Mona")).toBeTruthy();
	});

	// #355. The word is announced up front and then a dozen slides go by before
	// Table Topics, which is where it is meant to be USED. Projecting it again
	// here is a reminder, not a second presentation — hence no Grammarian credit
	// and no example, both of which belong to the slide #354 moved up front.
	it("keeps the Word of the Day on screen through Table Topics (#355)", () => {
		renderPresent({
			deck: [
				{
					kind: "tableTopics",
					master: "Rasheed",
					timing: "1–2 minutes per speaker",
					word: "Momentum",
					definition: "impetus gained by a moving object",
					notes: [],
				},
			],
		});

		expect(screen.getByText("Word of the Day: “Momentum”")).toBeTruthy();
		expect(screen.getByText("impetus gained by a moving object")).toBeTruthy();
	});

	it("projects the Table Topics notes one line per element (#880)", () => {
		renderPresent({
			deck: [
				{
					kind: "tableTopics",
					master: "Rasheed",
					timing: "1–2 minutes per speaker",
					word: null,
					definition: null,
					notes: ["1. 🏆 THE COMEBACK", "", "Tell us your story."],
				},
			],
		});
		const first = screen.getByText("1. 🏆 THE COMEBACK");
		const second = screen.getByText("Tell us your story.");
		// Separate elements, so the typed line break survives rendering, with the
		// gap line between them as an empty spacer.
		expect(first).not.toBe(second);
		expect(first.nextElementSibling?.textContent).toBe("");
		expect(first.nextElementSibling?.nextElementSibling).toBe(second);
	});

	it("shows the Toastmasters non-affiliation disclaimer in the content-slide footer", () => {
		renderPresent();
		clickNext(); // -> wordOfDay (content slide with footer)

		expect(screen.getByText(TOASTMASTERS_DISCLAIMER)).toBeTruthy();
	});

	it("renders the vote prompt on a vote slide", () => {
		renderPresent();
		clickNext(); // -> wordOfDay
		clickNext(); // -> voteSpeaker

		expect(screen.getByText("Please Vote for Best Speaker:")).toBeTruthy();
	});

	// #510 review finding 1. The QR is the feature's entire entry point — the
	// room has no other way to reach the ballot — and a reviewer proved it had
	// no regression net at all: disabling BOTH QR renderings (this one and the
	// printed footer's) left the full 230-file suite green. These assertions,
	// and their print-surface counterpart in `print-page-count.test.tsx`, close
	// that gap.
	it("renders the vote slide's QR inside its white plate, with a scan-to-vote label", () => {
		const { container } = renderPresent();
		clickNext(); // -> wordOfDay
		clickNext(); // -> voteSpeaker

		// The fixture's `ballotUrl` is non-empty from the very first render (no
		// async origin-effect gap in this deck), so unlike the badge below this
		// needs no `findBy` wait.
		const plate = container.querySelector('[data-testid="vote-qr"]');
		expect(plate).toBeTruthy();
		expect(plate?.querySelector("svg")).toBeTruthy();
		expect(screen.getByText("Scan to vote")).toBeTruthy();
	});

	it("keeps the vote slide's nominees but shows no QR, no label and no count when digital voting is off (#770)", async () => {
		// Earlier tests in this file poll too, and nothing clears the mock between
		// them — without this the "never polled" assertion below reads their calls.
		getVoteParticipation.mockClear();
		const offDeck = deck.map((s) =>
			s.kind === "voteSpeaker" ? { ...s, ballotUrl: null } : s,
		);
		const { container } = renderPresent({ deck: offDeck });
		clickNext(); // -> wordOfDay
		clickNext(); // -> voteSpeaker

		expect(screen.getByText("Please Vote for Best Speaker:")).toBeTruthy();
		expect(screen.getAllByText(/Jane Doe/).length).toBeGreaterThan(0);
		expect(container.querySelector('[data-testid="vote-qr"]')).toBeNull();
		expect(screen.queryByText("Scan to vote")).toBeNull();
		expect(screen.queryByText(/votes? in/)).toBeNull();
		expect(screen.queryByTestId("vote-count")).toBeNull();
		// No vote slide carries a ballot, so nothing polls for a count.
		expect(getVoteParticipation).not.toHaveBeenCalled();
	});

	// protects=a vote slide with a ballot sets its body left-aligned in the narrower column beside the QR, and the same slide without a ballot stays centered;
	// fails_when=the voteColumn variant is no longer passed to BodyView, or is applied to a slide with no ballot;
	// no_claim=the geometry (see vote-slide-geometry.test.tsx)
	it("sets a vote slide's body left-aligned beside its QR, and a ballot-less one centered", () => {
		const column = () =>
			screen.getByText("Please Vote for Best Speaker:").parentElement;
		const withBallot = renderPresent();
		clickNext(); // -> wordOfDay
		clickNext(); // -> voteSpeaker
		expect(column()?.className).toContain("text-left");
		expect(column()?.className).not.toContain("text-center");
		withBallot.unmount();

		renderPresent({
			deck: deck.map((s) =>
				s.kind === "voteSpeaker" ? { ...s, ballotUrl: null } : s,
			),
		});
		clickNext(); // -> wordOfDay
		clickNext(); // -> voteSpeaker
		expect(column()?.className).toContain("text-center");
		expect(column()?.className).not.toContain("text-left");
	});

	it("renders no QR plate at all on a non-vote content slide", () => {
		const { container } = renderPresent();
		clickNext(); // -> wordOfDay: a content slide, but not a vote slide

		expect(container.querySelector('[data-testid="vote-qr"]')).toBeNull();
	});

	describe("the participation badge (#510 review finding 1)", () => {
		it('reads "N votes in" (singular) when attendance has not been marked', async () => {
			getVoteParticipation.mockResolvedValue({
				categories: {
					best_speaker: { ballotsIn: 1 },
					best_evaluator: { ballotsIn: 0 },
					best_table_topics: { ballotsIn: 0 },
				},
				presentCount: null,
			});
			renderPresent();
			clickNext(); // -> wordOfDay
			clickNext(); // -> voteSpeaker

			await waitFor(() =>
				expect(screen.getByTestId("vote-count").textContent).toBe("1 vote in"),
			);
		});

		it('reads "N votes in" (plural) for zero, never fabricating "0 of 0"', async () => {
			// `presentCount` stays null until attendance is marked — the server
			// cannot know who is in the room until someone votes. Zero ballots
			// with a null `presentCount` must read as "0 votes in", not
			// "0 of 0 present have voted".
			getVoteParticipation.mockResolvedValue({
				categories: {
					best_speaker: { ballotsIn: 0 },
					best_evaluator: { ballotsIn: 0 },
					best_table_topics: { ballotsIn: 0 },
				},
				presentCount: null,
			});
			renderPresent();
			clickNext();
			clickNext();

			await waitFor(() =>
				expect(screen.getByTestId("vote-count").textContent).toBe("0 votes in"),
			);
			expect(screen.queryByText(/of 0/)).toBeNull();
		});

		it('reads "N of M present have voted" once attendance IS marked', async () => {
			getVoteParticipation.mockResolvedValue({
				categories: {
					best_speaker: { ballotsIn: 7 },
					best_evaluator: { ballotsIn: 0 },
					best_table_topics: { ballotsIn: 0 },
				},
				presentCount: 12,
			});
			renderPresent();
			clickNext();
			clickNext();

			await waitFor(() =>
				expect(screen.getByTestId("vote-count").textContent).toBe(
					"7 of 12 present have voted",
				),
			);
		});
	});

	it("shows Thank You on the closing splash slide", () => {
		renderPresent();
		clickNext(); // -> wordOfDay
		clickNext(); // -> voteSpeaker
		clickNext(); // -> thankYou

		expect(screen.getByText("Thank You")).toBeTruthy();
	});

	// #360 — arrowing through twenty slides in front of the room is not a
	// navigation model. The overview must be invisible until asked for, so the
	// projection is unchanged during normal use.
	describe("slide overview (#360)", () => {
		it("is hidden until it is invoked", () => {
			renderPresent();

			expect(overview()).toBeNull();
			// Nothing from a later slide is on screen either.
			expect(screen.queryByText("Vote for Best Speaker")).toBeNull();
		});

		it("opens on `b` and lists every slide by its header", () => {
			renderPresent();
			press("b");

			const panel = overview();
			expect(panel).toBeTruthy();
			const items = within(panel as HTMLElement).getAllByRole("button", {
				name: /^Slide \d+:/,
			});
			expect(items.map((b) => b.getAttribute("aria-label"))).toEqual([
				`Slide 1: ${CLUB_NAME}`,
				"Slide 2: Word of the Day",
				"Slide 3: Vote for Best Speaker",
				"Slide 4: Thank You",
			]);
		});

		// #446, strengthened by #459. The test above pins the whole label list,
		// which looks like it covers this — but its four-slide deck has no
		// evaluation and no evaluator vote, so it passed while the bug was live.
		//
		// The comment here used to say three evaluators "legitimately produce three
		// identical Speech Evaluation cells", with #446 only stopping the vote
		// becoming a fourth. #459 removed that too: the header now comes from the
		// slide's own ordinal, so EVERY cell in this run is distinct and the
		// assertion below is a full-distinctness one rather than three-identical
		// plus one. Find-the-vote is no longer counting, and neither is
		// find-the-evaluation.
		it("gives every cell in the evaluation run a distinct label (#446 / #459)", () => {
			const evaluators = ["Ana", "Ben", "Cara"];
			renderPresent({
				deck: [
					...evaluators.map(
						(evaluator, n): Slide => ({
							kind: "evaluation",
							label: `Evaluation ${n + 1}`,
							evaluator,
							speaker: "Jane Doe",
							time: "2–3 min",
						}),
					),
					{
						kind: "voteEvaluator",
						names: evaluators,
						hasTimer: true,
						caller: { role: "General Evaluator", name: "Faisal" },
						ballotUrl: "https://gavelup.test/club/mcf/meeting/2026-06-25/vote",
					},
				],
			});
			press("b");

			const items = within(overview() as HTMLElement).getAllByRole("button", {
				name: /^Slide \d+:/,
			});
			const labels = items.map((b) => b.getAttribute("aria-label"));
			expect(labels).toEqual([
				"Slide 1: Evaluation 1",
				"Slide 2: Evaluation 2",
				"Slide 3: Evaluation 3",
				"Slide 4: Vote for Best Evaluator",
			]);
			// The property, stated separately from the literals: nothing in this run
			// shares a name with anything else in it. The list above would still pass
			// if two ordinals collided at the same index.
			const names = labels.map((l) => l?.replace(/^Slide \d+: /, ""));
			expect(new Set(names).size).toBe(names.length);
		});

		it("also opens on `o` and from the slide counter", () => {
			renderPresent();
			press("o");
			expect(overview()).toBeTruthy();
			press("Escape");
			expect(overview()).toBeNull();

			fireEvent.click(screen.getByText("1 / 4"));
			expect(overview()).toBeTruthy();
		});

		it("jumps straight to a chosen slide and closes", () => {
			renderPresent();
			press("b");
			fireEvent.click(
				screen.getByRole("button", { name: "Slide 3: Vote for Best Speaker" }),
			);

			expect(overview()).toBeNull();
			expect(screen.getByText("3 / 4")).toBeTruthy();
			expect(screen.getByText("Please Vote for Best Speaker:")).toBeTruthy();
		});

		it("closes on Escape without changing position or exiting present mode", () => {
			const onExit = vi.fn();
			renderPresent({ onExit });
			clickNext(); // -> wordOfDay
			press("b");
			// Move the highlight around; Escape must still discard it.
			press("ArrowRight");
			press("ArrowRight");
			press("Escape");

			expect(overview()).toBeNull();
			expect(screen.getByText("2 / 4")).toBeTruthy();
			expect(screen.getByText("Word of the Day")).toBeTruthy();
			// Escape closed the overview; it did not also leave the deck.
			expect(onExit).not.toHaveBeenCalled();
		});

		it("navigates the overview with the arrow keys and commits on Enter", () => {
			renderPresent();
			press("b");
			press("ArrowRight");
			press("ArrowRight");
			// The deck itself has not moved while the overview is open.
			expect(screen.getByText("1 / 4")).toBeTruthy();
			press("Enter");

			expect(overview()).toBeNull();
			expect(screen.getByText("3 / 4")).toBeTruthy();
		});

		it("still exits present mode on Escape when the overview is closed", () => {
			const onExit = vi.fn();
			renderPresent({ onExit });
			press("Escape");

			expect(onExit).toHaveBeenCalledTimes(1);
		});

		// The hardware this feature exists for: a Logitech R400/R800 and its clones
		// send PageDown/PageUp for forward/back and `b` for blank — no Enter, no
		// Space, no ↑/↓. If those three keys do the wrong thing in the overview, the
		// presenter at the back of the room walks to the laptop, which is the exact
		// failure #360 exists to eliminate.
		describe("driven from a presenter remote", () => {
			it("moves the highlight one slide on PageDown/PageUp, not one row", () => {
				renderPresent({ deck: longDeck });
				press("b");
				press("PageDown");
				press("PageDown");
				// Still parked on slide 1 — the remote moved the highlight, not the
				// projection.
				expect(screen.getByText("1 / 10")).toBeTruthy();
				press("Enter");

				// 1 + 1 + 1. A row-sized PageDown would have landed on slide 9 and
				// left slides 2–4 unreachable from the remote entirely.
				expect(screen.getByText("3 / 10")).toBeTruthy();
			});

			it("commits on `b` — the only button the remote has left", () => {
				renderPresent({ deck: longDeck });
				press("b");
				press("PageDown");
				press("PageDown");
				press("b");

				expect(overview()).toBeNull();
				expect(screen.getByText("3 / 10")).toBeTruthy();
			});

			it("is an unchanged close when `b` is pressed without moving the highlight", () => {
				renderPresent();
				clickNext(); // -> slide 2
				press("b");
				press("b");

				// The cursor is seeded to the current slide, so committing it is the
				// same thing as backing out — b-b is a safe peek.
				expect(overview()).toBeNull();
				expect(screen.getByText("2 / 4")).toBeTruthy();
			});

			it("keeps Space, PageDown and PageUp off the deck while the overview is open", () => {
				renderPresent();
				press("b");
				press("PageDown");
				press("PageUp"); // net zero on the cursor
				expect(screen.getByText("1 / 4")).toBeTruthy();
				expect(overview()).toBeTruthy();

				press(" "); // commits the (unmoved) cursor and closes

				// Space must not ALSO have reached the deck's next(); an early
				// `return` in the overview branch is the only thing stopping it.
				expect(overview()).toBeNull();
				expect(screen.getByText("1 / 4")).toBeTruthy();
			});

			it("never tells the presenter to press Escape — that drops the projector out of fullscreen", () => {
				renderPresent();
				press("b");

				const panel = overview() as HTMLElement;
				expect(panel.textContent).not.toMatch(/esc/i);
				expect(panel.textContent).toContain("B or Enter go");
			});
		});

		it("moves the highlight one whole row at a time on ↑/↓", () => {
			renderPresent({ deck: longDeck });
			press("b");
			press("ArrowDown");
			press("Enter");
			// One row down from slide 1 in the 4-wide grid. This is the only reason
			// OVERVIEW_COLUMNS exists — it cannot be changed with a green suite.
			expect(screen.getByText("5 / 10")).toBeTruthy();

			press("b");
			press("ArrowUp");
			press("Enter");
			expect(screen.getByText("1 / 10")).toBeTruthy();

			// And ↑ clamps at the top rather than wrapping to the end of the deck.
			press("b");
			press("ArrowUp");
			press("Enter");
			expect(screen.getByText("1 / 10")).toBeTruthy();
		});
	});
});

describe("club logo on the projected splash (#496, #725)", () => {
	afterEach(() => cleanup());

	const LOGO = "/api/club/abc/logo?v=1754000000000";
	const withLogo: Slide[] = deck.map((s) =>
		s.kind === "title" ? { ...s, logoUrl: LOGO } : s,
	);
	/** `deck` is [title, wordOfDay, voteSpeaker, thankYou]. */
	const CLOSING_SPLASH_CLICKS = 3;
	function goToClosingSplash() {
		for (let n = 0; n < CLOSING_SPLASH_CLICKS; n++) clickNext();
		// Not a comment: if the deck fixture gains a slide, every assertion below
		// would silently be about whatever slide landed here instead.
		expect(screen.getByText("Thank You")).toBeTruthy();
	}
	const logoImg = () =>
		document.querySelector<HTMLImageElement>(`img[src="${LOGO}"]`);
	const anyClubImg = () => document.querySelector(`img[src^="/api/club/"]`);
	/** The nominative word, as its own element — never the club name, which
	 *  contains it. `getByText` is exact by default; `queryByText` returns null
	 *  rather than throwing when the word is not rendered. */
	const word = () => screen.queryByText("Toastmasters");

	it("renders the logo on the opening splash when the club has one", () => {
		renderPresent({ deck: withLogo });
		const img = logoImg();
		expect(img).not.toBeNull();
		expect(img?.getAttribute("alt")).toBe("");
	});

	// Everything on a slide is sized in cqw so it scales to whatever the deck is
	// projected onto. A px height here would be a postage stamp on a projector,
	// which is the whole reason ClubLogo takes a size at all.
	it("sizes the projected logo in container units, not pixels", () => {
		renderPresent({ deck: withLogo });
		const img = logoImg();
		expect(img?.style.height).toContain("cqw");
		expect(img?.style.height).not.toContain("px");
	});

	// The wiring half of #725's sizing: that the splash renders the SHARED
	// proportions rather than its own literals, so the `.pptx` export cannot
	// drift from it. How big that actually lands on a 16:9 frame, and whether
	// the column still fits, is `splash-logo-geometry.test.ts` — jsdom does no
	// layout and would report any pair of numbers here as fine.
	it("sizes it from the proportions both renderers share", () => {
		renderPresent({ deck: withLogo });
		const img = logoImg();
		expect(img?.style.height).toBe(cqw(SPLASH_LOGO_HEIGHT_PCT));
		expect(img?.style.maxWidth).toBe(cqw(SPLASH_LOGO_MAX_WIDTH_PCT));
		// Bigger than the 9cqw it stood at before #725, stated as a literal: a
		// comparison against the constant itself would hold for any value.
		expect(SPLASH_LOGO_HEIGHT_PCT).toBeGreaterThan(9);
	});

	it("renders no image at all when the club has no logo", () => {
		renderPresent();
		expect(anyClubImg()).toBeNull();
	});

	it("still shows the club name as the splash headline beside the logo", () => {
		renderPresent({ deck: withLogo });
		expect(screen.getByText(CLUB_NAME)).toBeTruthy();
	});

	// #725: the closing splash carried neither logo nor anything club-specific,
	// and it is the slide on the wall while the room is standing up.
	it("carries the logo onto the closing splash too", () => {
		renderPresent({ deck: withLogo });
		goToClosingSplash();
		expect(logoImg()).not.toBeNull();
	});

	// The mark REPLACES the word; they never stack. Both bookends, because the
	// closing splash gets its URL by a different route (deck-level context).
	it("drops the word Toastmasters from a splash carrying the logo", () => {
		renderPresent({ deck: withLogo });
		expect(word()).toBeNull();
		goToClosingSplash();
		expect(word()).toBeNull();
	});

	it("keeps the word on both splashes when the club has no logo", () => {
		renderPresent();
		expect(word()).not.toBeNull();
		expect(anyClubImg()).toBeNull();
		goToClosingSplash();
		expect(word()).not.toBeNull();
		expect(anyClubImg()).toBeNull();
	});

	// The amendment on #725, screen half. `ClubLogo` is shared with the print
	// surfaces and has no error handling of its own, so without this the splash
	// of a club whose logo 404s shows neither a mark nor the word.
	it("falls back to the word when the logo image fails to load", () => {
		renderPresent({ deck: withLogo });
		const img = logoImg();
		if (!img) throw new Error("expected the logo to render before it failed");
		expect(word()).toBeNull();

		fireEvent.error(img);

		expect(word()).not.toBeNull();
		expect(anyClubImg()).toBeNull();
	});

	// A failure on the opening splash must not follow the presenter to the
	// closing one as a boolean would: both splashes render through the SAME
	// component instance, so the state is keyed on the URL that failed.
	it("re-tries the image on the next splash rather than staying failed", () => {
		renderPresent({ deck: withLogo });
		const img = logoImg();
		if (!img) throw new Error("expected the logo to render");
		fireEvent.error(img);
		goToClosingSplash();
		expect(logoImg()).not.toBeNull();
		expect(word()).toBeNull();
	});
});

/**
 * A templated meeting's deck through the SAME presenter (#agenda-templates PR 2).
 *
 * The two new slide kinds were put on the existing `Slide` union precisely so
 * this component, the jump grid and `deckToPptx` need no new dispatch. That is a
 * claim about the RENDERER, not about the builder, so it is asserted here rather
 * than in `agenda-template-slides.test.ts`: an unhandled kind falls through
 * `slideLayout` and renders an empty slide, which on a projector reads as a
 * broken app in front of the whole club.
 */
describe("a templated meeting's deck (#agenda-templates)", () => {
	afterEach(() => cleanup());

	const contestDeck: Slide[] = [
		{
			kind: "title",
			clubName: CLUB_NAME,
			logoUrl: null,
			district: null,
			clubNumber: null,
			meetingNumber: null,
			scheduledAt: new Date("2026-09-10T01:00:00Z"),
			timezone: "America/Chicago",
		},
		{ kind: "templateSection", title: "PREPARED SPEECH CONTEST" },
		{
			kind: "templateBeat",
			notes: [],
			word: null,
			definition: null,
			label: "Prepared speech 1 · Ada Lovelace",
			detail: "Judged. Chair calls the contestant.",
			minutes: 7,
			timing: {
				green: "5:00",
				yellow: "6:00",
				red: "7:00",
				qualifies: "4:30–7:30",
			},
		},
		{
			kind: "thankYou",
			meetingSchedule: null,
			nextMeetingAt: null,
			timezone: "America/Chicago",
		},
	];

	it("projects a section band as its own slide", () => {
		renderPresent({ deck: contestDeck });
		clickNext();
		expect(screen.getByText("PREPARED SPEECH CONTEST")).toBeTruthy();
	});

	it("projects a beat with its presenter, detail and contest timing", () => {
		renderPresent({ deck: contestDeck });
		clickNext();
		clickNext();
		expect(screen.getByText("Prepared speech 1 · Ada Lovelace")).toBeTruthy();
		expect(
			screen.getByText("Judged. Chair calls the contestant."),
		).toBeTruthy();
		// #1772: the grey `Signals: …` string is now a coloured line, asserted
		// in full by the test below.
		expect(screen.queryByText(/^Signals:/)).toBeNull();
		expect(screen.getByTestId("signals-line").textContent).toContain(
			"5:00 green",
		);
		// The disqualification window (#357) reaches the wall, not just the paper.
		expect(screen.getByText("Qualifies: 4:30–7:30")).toBeTruthy();
	});

	// protects=a timed beat's slide draws ONE signals line with exactly three aria-hidden dots in text-timer-green / -yellow / -red, the words in the slide's own ink, and a beat with no marks draws none;
	// fails_when=a dot loses its colour class or its aria-hidden, the line has other than three dots, the words are coloured instead of the dots, or an untimed beat shows a line;
	// no_claim=that the compiled stylesheet maps text-timer-* to the token hex (slide-palette.test.ts), or how the line wraps (template-beat-signals-fit-geometry.test.tsx)
	it("projects a timed beat's signals as three coloured dots (#1772)", () => {
		renderPresent({ deck: contestDeck });
		clickNext();
		clickNext();
		const line = screen.getByTestId("signals-line");
		const dots = within(line).getAllByTestId("signal-dot");
		expect(dots.map((d) => d.className)).toEqual([
			"text-timer-green",
			"text-timer-yellow",
			"text-timer-red",
		]);
		expect(dots.every((d) => d.getAttribute("aria-hidden") === "true")).toBe(
			true,
		);
		expect(line.textContent?.replace(/\s+/g, " ").trim()).toBe(
			"● 5:00 green ● 6:00 yellow ● 7:00 red",
		);
		// The words are not the coloured part.
		expect(line.className).not.toMatch(/text-timer/);
	});

	// protects=a template beat with no timing projects no signals line and no dot anywhere on its slide;
	// fails_when=an untimed beat grows a signals line or a stray dot, or the line is drawn from empty marks;
	// no_claim=what a timed beat's line looks like (the test above), or the slide's other bullets
	it("projects an untimed beat with no signals line (#1772)", () => {
		renderPresent({
			deck: contestDeck.map((s) =>
				s.kind === "templateBeat" ? { ...s, timing: null } : s,
			),
		});
		clickNext();
		clickNext();
		expect(screen.queryByTestId("signals-line")).toBeNull();
		expect(screen.queryAllByTestId("signal-dot")).toHaveLength(0);
	});

	// AC5 on #725. A round divider is a splash too, and on a deck whose bookends
	// now carry the club's mark it still shows the word and no logo: five of
	// these in one contest is wallpaper rather than identification.
	it("leaves a section band with the word and no logo", () => {
		const LOGO = "/api/club/abc/logo?v=1";
		renderPresent({
			deck: contestDeck.map((s) =>
				s.kind === "title" ? { ...s, logoUrl: LOGO } : s,
			),
		});
		// The opening splash has it…
		expect(document.querySelector(`img[src="${LOGO}"]`)).not.toBeNull();
		clickNext(); // -> the section band
		expect(screen.getByText("PREPARED SPEECH CONTEST")).toBeTruthy();
		expect(document.querySelector(`img[src="${LOGO}"]`)).toBeNull();
		expect(screen.queryByText("Toastmasters")).not.toBeNull();
	});

	it("lists both new kinds in the jump-to-slide grid", () => {
		renderPresent({ deck: contestDeck });
		fireEvent.click(screen.getByLabelText(/jump to a slide/i));
		const grid = overview();
		if (!grid) throw new Error("overview did not open");
		// Named off content, through the same `slideName` the standard kinds use, so
		// a contest is navigable mid-meeting rather than only steppable.
		expect(within(grid).getByText(/PREPARED SPEECH CONTEST/)).toBeTruthy();
		expect(
			within(grid).getByText(/Prepared speech 1 · Ada Lovelace/),
		).toBeTruthy();
	});
});

/**
 * Content-slide spacing on the PROJECTED deck (#359).
 *
 * The complaint was from a live projection: body text crowding the header rule
 * and sitting close to the frame edge, much more obvious on a wall than on a
 * laptop. The fix is a shared proportion (`#/lib/slide-spacing`), and what is
 * worth pinning is the RELATIONSHIP rather than the number — a test asserting
 * `8cqw` has to be edited every time the value is tuned, which trains people to
 * edit the test instead of reading it.
 *
 * The `.pptx` half of the same property lives in `deck-to-pptx.test.ts`. Both
 * exist because the two renderers use different units and drifted the same way
 * independently: each carried a 6% header inset and a 7-7.5% body inset, so the
 * body sat indented past its own rule on BOTH surfaces, and it never read as a
 * bug because the surfaces agreed with each other.
 *
 * #724 added the FOOTER, which #359 left out, and retuned the body's bottom
 * clearance. Same failure one band lower and for two more quarters: the navy
 * band carried `px-[5cqw]` and `h-[8.5cqw]` here and `x: 0.67` / `FOOT_H = 1.13`
 * there, four literals agreeing with each other and with nothing on their own
 * slide. What is asserted below is again the RELATIONSHIP — the footer's mark
 * stands on the same left edge as the rule and the body — plus one binding to
 * the constants, because the relationship alone cannot tell a shared derivation
 * from two literals that happen to match, which is the state this deck was in.
 */
/**
 * A `<name …>` opening tag, brace- and quote-aware.
 *
 * `src.indexOf(">", open)` is the obvious version and it is wrong: a JSX prop
 * can legitimately contain `>` — an arrow function, a comparison inside a `{…}`
 * expression, a `>` in a quoted string — and the scan then truncates inside the
 * prop. Today's `<footer>` happens to carry none, so the naive form works by
 * prop ORDER rather than by correctness, and the day someone adds an
 * `onClick={(e) => …}` it produces a false FAIL on an innocent edit. That is
 * the direction that gets a guard deleted by whoever hits it instead of fixed,
 * so this is the same depth-plus-quote scan `dialog-scroll.guard.test.ts` uses,
 * for the same reason.
 *
 * Lexical, not a parser — a brace inside a quoted string is skipped with the
 * string, but a template literal's `${…}` is not tracked. Throws rather than
 * returning "" so a missing or unclosed tag is a named failure instead of an
 * assertion about an empty slice.
 */
function openingTag(src: string, name: string): string {
	const OPEN = `<${name}`;
	for (let i = src.indexOf(OPEN); i !== -1; i = src.indexOf(OPEN, i + 1)) {
		// Reject `<footerbar` — require a JSX name boundary.
		if (/[A-Za-z0-9_-]/.test(src[i + OPEN.length] ?? "")) continue;
		let depth = 0;
		let quote: string | null = null;
		for (let j = i + OPEN.length; j < src.length; j++) {
			const c = src[j];
			if (quote) {
				if (c === quote && src[j - 1] !== "\\") quote = null;
				continue;
			}
			if (c === '"' || c === "'" || c === "`") quote = c;
			else if (c === "{") depth++;
			else if (c === "}") depth--;
			else if (c === ">" && depth === 0) return src.slice(i, j + 1);
		}
		throw new Error(`<${name}> opening tag is never closed`);
	}
	throw new Error(`no <${name}> found`);
}

describe("content-slide spacing (#359, #724)", () => {
	afterEach(() => cleanup());

	const contentDeck: Slide[] = [
		{
			kind: "wordOfDay",
			word: "Momentum",
			definition: "impetus gained by a moving object",
			example: null,
			presenter: null,
		},
	];

	/** The three bands of a content slide: the header element, the scaled body's
	 *  measuring box, and the navy footer. */
	function boxes() {
		const { container } = renderPresent({ deck: contentDeck });
		const header = container.querySelector("header");
		if (!header) throw new Error("no content-slide header rendered");
		// The measuring box is the header's next sibling — see `ContentSlide`.
		const body = header.nextElementSibling as HTMLElement | null;
		if (!body) throw new Error("no body box rendered");
		const footer = container.querySelector("footer");
		if (!footer) throw new Error("no content-slide footer rendered");
		return {
			header: header as HTMLElement,
			body,
			footer: footer as HTMLElement,
		};
	}

	it("gives the header and the body one shared left inset", () => {
		const { header, body } = boxes();
		expect(header.style.paddingLeft).toBeTruthy();
		// The assertion the pre-#359 spacing failed: header 6cqw, body 7cqw.
		expect(body.style.paddingLeft).toBe(header.style.paddingLeft);
		expect(body.style.paddingRight).toBe(header.style.paddingRight);
	});

	it("insets both sides by the same amount", () => {
		const { header } = boxes();
		expect(header.style.paddingRight).toBe(header.style.paddingLeft);
	});

	it("separates the body from the header rule by more than it insets it vertically", () => {
		// The gap under the rule is the body box's TOP padding, and the original
		// report was that the body crowded the rule — so the top gap must exceed
		// the bottom one rather than matching it, which is what `py-[2.5cqw]`
		// (symmetric) gave.
		const { body } = boxes();
		const num = (v: string) => Number.parseFloat(v);
		expect(num(body.style.paddingTop)).toBeGreaterThan(
			num(body.style.paddingBottom),
		);
	});

	it("reads its values from the shared spacing module, not literals", () => {
		// Binds the rendered output to the same constants the .pptx export derives
		// from. Without this the two could be tuned apart again — which is the
		// defect, not a hypothetical.
		const { header, body } = boxes();
		expect(header.style.paddingLeft).toBe(cqw(SLIDE_INSET_PCT));
		expect(body.style.paddingTop).toBe(cqw(SLIDE_HEADER_GAP_PCT));
	});

	it("stands the footer's mark on the same left edge as the header and body (#724)", () => {
		// The band itself is full-bleed, so its TEXT inset is the only thing that
		// can line up with the slide above it. At `px-[5cqw]` against an 8% body it
		// did not, by 3% of frame width — ~0.4in on the exported deck.
		const { header, body, footer } = boxes();
		expect(footer.style.paddingLeft).toBeTruthy();
		expect(footer.style.paddingLeft).toBe(header.style.paddingLeft);
		expect(footer.style.paddingLeft).toBe(body.style.paddingLeft);
		expect(footer.style.paddingRight).toBe(header.style.paddingRight);
	});

	it("sizes the footer band from the shared proportion (#724)", () => {
		// `h-[8.5cqw]` here and `FOOT_H = 1.13` (commented "~8.5% of width") there
		// were one proportion kept by hand in two files — and the copy was 0.003in
		// out. The .pptx half of this assertion is in `deck-to-pptx.test.ts`.
		const { footer } = boxes();
		expect(footer.style.height).toBe(cqw(SLIDE_FOOTER_HEIGHT_PCT));
		expect(footer.style.paddingLeft).toBe(cqw(SLIDE_INSET_PCT));
	});

	it("leaves the body real clearance above the navy band (#724)", () => {
		// The existing assertion above only says top > bottom, which `1.5` against
		// `4` satisfied while the body sat 2.7x closer to a solid block of navy
		// than to a hairline rule. This is the floor that value fails: the bottom
		// clearance is at least half the gap under the rule. It brackets the
		// constant from below the way `paddingTop > paddingBottom` brackets it from
		// above, so a retune in either direction has to stay between them.
		const { body } = boxes();
		const num = (v: string) => Number.parseFloat(v);
		expect(num(body.style.paddingBottom)).toBeGreaterThanOrEqual(
			num(body.style.paddingTop) / 2,
		);
		expect(body.style.paddingBottom).toBe(cqw(SLIDE_BODY_BOTTOM_PCT));
	});

	it("names the spacing constants in the footer's own markup (#724)", () => {
		// The one hole the assertions above cannot cover. A rendered `8.5cqw` is
		// indistinguishable from `cqw(SLIDE_FOOTER_HEIGHT_PCT)` once it reaches the
		// style attribute, so a hand-written literal that happens to match today's
		// value passes every one of them and drifts the moment the constant is
		// tuned — which is the whole history of this band.
		//
		// A must-BE-present grep, so it reads through `readSource`: a comment that
		// merely MENTIONS the constant would otherwise satisfy it (see
		// `src/test/guard-source.ts`). Scoped to the `<footer>` opening tag rather
		// than the file, so an unrelated use elsewhere cannot stand in for it.
		const source = readSource(
			resolve(dirname(fileURLToPath(import.meta.url)), "meeting-present.tsx"),
		);
		const tag = openingTag(source, "footer");
		expect(tag).toContain("SLIDE_FOOTER_HEIGHT_PCT");
		expect(tag).toContain("SLIDE_INSET_PCT");
	});

	it("finds the tag's real end, not the first `>` inside a prop (self-test)", () => {
		// Without this, `openingTag` could regress to `indexOf(">")` and the guard
		// above would still pass on TODAY's footer, which carries no `>` in any
		// prop. That is prop ORDER holding a guard up rather than correctness, and
		// what it eventually produces is a false FAIL on an innocent edit — how a
		// guard gets deleted by whoever hits it instead of fixed.
		expect(
			openingTag(
				"<footer onX={(e) => f(e)} style={{ h: cqw(K) }}>body",
				"footer",
			),
		).toBe("<footer onX={(e) => f(e)} style={{ h: cqw(K) }}>");
		// A `>` inside a quoted prop must not end it either.
		expect(openingTag('<footer title="a > b">x', "footer")).toBe(
			'<footer title="a > b">',
		);
		// And a JSX name boundary: `<footerbar>` is a different element.
		expect(openingTag("<footerbar k={9}/><footer k={1}>", "footer")).toBe(
			"<footer k={1}>",
		);
		// Absent and unclosed are named failures, not an empty slice that would
		// make the `toContain` assertions above fail for the wrong reason.
		expect(() => openingTag("<section/>", "footer")).toThrow(/no <footer>/);
		expect(() => openingTag("<footer style={{ a: 1 }}", "footer")).toThrow(
			/never closed/,
		);
	});
});

describe("the feedback invitation (#1282)", () => {
	afterEach(() => cleanup());
	const FB = "https://gavelup.test/club/mcf/meeting/2026-06-25/feedback";
	const geDeck = (feedbackUrl: string | null | undefined): Slide[] => [
		deck[0] as Slide,
		{
			kind: "generalEvaluation",
			owner: "General Evaluator",
			time: "5-7 min",
			feedbackUrl,
		},
		{
			kind: "thankYou",
			meetingSchedule: null,
			nextMeetingAt: null,
			timezone: "America/Chicago",
			feedbackUrl: null,
		},
	];

	// protects=the General Evaluation slide shows a scannable QR for the feedback
	// URL with the ask above and the reassurance below; fails_when=the plate, the
	// copy or the encoded value is missing; no_claim=jsdom does not scan the code,
	// so the value is read from the rendered QR's source, and projector layout
	// is not checked.
	it("shows the QR and copy on the General Evaluation slide", () => {
		renderPresent({ deck: geDeck(FB) });
		clickNext(); // -> generalEvaluation
		expect(
			screen.getByText("Leave a note for today's role-takers"),
		).toBeTruthy();
		expect(screen.getByText("Anonymous · takes 30 seconds")).toBeTruthy();
		const plate = screen.getByTestId("feedback-qr");
		expect(plate.querySelector("svg")).toBeTruthy();
		// Ask above the plate, reassurance below it.
		const ask = screen.getByText("Leave a note for today's role-takers");
		const reassurance = screen.getByText("Anonymous · takes 30 seconds");
		expect(
			ask.compareDocumentPosition(plate) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(
			plate.compareDocumentPosition(reassurance) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		// A different URL must render a different code, or the QR ignores its value.
		const first = plate.innerHTML;
		cleanup();
		renderPresent({ deck: geDeck(`${FB}?x=1`) });
		clickNext();
		expect(screen.getByTestId("feedback-qr").innerHTML).not.toBe(first);
	});

	// protects=no QR, plate or copy while the origin is unknown (""), and none on
	// a slide whose feedbackUrl is null; fails_when=an empty value renders a code
	// that scans to nothing; no_claim=none beyond protects.
	it("renders nothing while the URL is empty or null", () => {
		const { container } = renderPresent({ deck: geDeck("") });
		clickNext();
		expect(container.querySelector('[data-testid="feedback-qr"]')).toBeNull();
		expect(
			screen.queryByText("Leave a note for today's role-takers"),
		).toBeNull();
		clickNext(); // -> thankYou, feedbackUrl null
		expect(container.querySelector('[data-testid="feedback-qr"]')).toBeNull();
	});

	// protects=a deck with no General Evaluation shows the invitation on the
	// Thank-You splash; fails_when=the splash ignores feedbackUrl;
	// no_claim=position of the panel on the splash is not checked.
	it("shows it on the Thank-You splash when that slide carries the URL", () => {
		renderPresent({
			deck: [
				deck[0] as Slide,
				{
					kind: "thankYou",
					meetingSchedule: null,
					nextMeetingAt: null,
					timezone: "America/Chicago",
					feedbackUrl: FB,
				},
			],
		});
		clickNext();
		expect(screen.getByText("Thank You")).toBeTruthy();
		expect(screen.getByTestId("feedback-qr").querySelector("svg")).toBeTruthy();
	});
});

describe("the band for the call's controls (#1468)", () => {
	afterEach(() => {
		cleanup();
		window.localStorage.clear();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	const KEY = "gavelup:present-call-controls";
	const stage = () => screen.getByTestId("present-stage");
	const insets = () => ({
		top: stage().style.top,
		right: stage().style.right,
		bottom: stage().style.bottom,
		left: stage().style.left,
	});
	const label = (edge: string) => `Space for call controls: ${edge}`;

	// protects=no stored value means today's full-window layout, frame sized from
	// the stage; fails_when=the stage starts inset or the frame still reads 100vw;
	// no_claim=jsdom has no layout, so the frame width is read from the source
	// text, and the source is read RAW (an offender sweep: a comment mentioning
	// 100vw must fail it too, so it must not go through readSource).
	it("starts with no band and sizes the frame from the stage", () => {
		renderPresent();
		expect(insets()).toEqual({
			top: "0px",
			right: "0px",
			bottom: "0px",
			left: "0px",
		});
		const raw = readFileSync(
			resolve(dirname(fileURLToPath(import.meta.url)), "meeting-present.tsx"),
			"utf8",
		);
		expect(raw).toContain("min(100cqw, calc(100cqh * 16 / 9))");
		expect(raw).not.toContain("100vw");
	});

	// protects=Z and shift-Z walk none, top, right, bottom, left, none with the
	// fixed pixel insets; fails_when=an edge is skipped, a size is wrong or
	// shift-Z is ignored; no_claim=the slide clearing the band is not checked
	// (no layout in jsdom; manual pass covers it).
	it("Z cycles the edge through the fixed pixel insets, Z (shift) too", () => {
		renderPresent();
		const zero = { top: "0px", right: "0px", bottom: "0px", left: "0px" };
		press("z");
		expect(insets()).toEqual({ ...zero, top: "72px" });
		press("Z");
		expect(insets()).toEqual({ ...zero, right: "260px" });
		press("z");
		expect(insets()).toEqual({ ...zero, bottom: "72px" });
		press("Z");
		expect(insets()).toEqual({ ...zero, left: "260px" });
		press("z");
		expect(insets()).toEqual(zero);
	});

	// protects=Z is a deck key only: it prevents default there and does nothing
	// while the overview is open; fails_when=Z moves the band under the overview
	// or lets the browser see the key in the deck; no_claim=none beyond protects.
	it("Z does nothing while the overview is open, and prevents default on the deck", () => {
		renderPresent();
		press("b");
		expect(overview()).toBeTruthy();
		press("z");
		expect(insets().top).toBe("0px");
		press("Escape");
		expect(overview()).toBeNull();
		const ev = new KeyboardEvent("keydown", { key: "z", cancelable: true });
		act(() => {
			window.dispatchEvent(ev);
		});
		expect(ev.defaultPrevented).toBe(true);
		expect(insets().top).toBe("72px");
	});

	// protects=the button cycles like Z and names the current edge, off for none,
	// with the key in its title; fails_when=the click does nothing or the
	// name/title is stale or says "none"; no_claim=none beyond protects.
	it("the button cycles the edge and names it", () => {
		renderPresent();
		const btn = screen.getByLabelText(label("off"));
		expect(btn.getAttribute("title")).toBe(`${label("off")} (Z)`);
		fireEvent.click(btn);
		expect(insets().top).toBe("72px");
		const after = screen.getByLabelText(label("top"));
		expect(after.getAttribute("title")).toBe(`${label("top")} (Z)`);
	});

	// protects=every change is written under the spec's key, a stored edge
	// applies after mount, a junk value reads as none; fails_when=another key is
	// used, a stored edge is ignored or junk is applied; no_claim=jsdom's
	// localStorage stands in for the browser's.
	it("remembers the edge in this browser, restores it, ignores junk", () => {
		renderPresent();
		press("z");
		expect(window.localStorage.getItem(KEY)).toBe("top");
		cleanup();
		window.localStorage.setItem(KEY, "left");
		renderPresent();
		expect(insets().left).toBe("260px");
		cleanup();
		window.localStorage.setItem(KEY, "diagonal");
		renderPresent();
		expect(insets().left).toBe("0px");
		expect(insets().top).toBe("0px");
	});

	// protects=blocked storage neither throws nor logs and the band still moves;
	// fails_when=a storage error escapes or reaches the console, or Z stops
	// working; no_claim=a mocked Storage stands in for a private window.
	it("works, silently, when storage throws", () => {
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		expect(() => renderPresent()).not.toThrow();
		expect(() => press("z")).not.toThrow();
		expect(insets().top).toBe("72px");
		expect(err).not.toHaveBeenCalled();
		expect(warn).not.toHaveBeenCalled();
	});

	// protects=the confirmation shows for exactly 2s, a second change restarts
	// the 2s, and nothing shows on mount even when a stored value loads;
	// fails_when=it lingers past or vanishes before 2000ms, is not restarted, or
	// appears on mount; no_claim=fake timers stand in for the clock.
	it("shows the label for exactly 2s, restarts on a change, not on mount", () => {
		vi.useFakeTimers();
		window.localStorage.setItem(KEY, "left");
		renderPresent();
		expect(screen.queryByRole("status")).toBeNull();
		window.localStorage.clear();
		press("z");
		expect(screen.getByRole("status").textContent).toBe(label("off"));
		act(() => {
			vi.advanceTimersByTime(1500);
		});
		press("z");
		expect(screen.getByRole("status").textContent).toBe(label("top"));
		act(() => {
			vi.advanceTimersByTime(1999);
		});
		expect(screen.getByRole("status").textContent).toBe(label("top"));
		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(screen.queryByRole("status")).toBeNull();
	});

	// protects=the confirmation label is centered in the stage; fails_when=it
	// sits at an edge; no_claim=jsdom has no layout, so this reads the classes.
	it("centers the label in the slide area", () => {
		renderPresent();
		press("z");
		const cls = screen.getByRole("status").className;
		expect(cls).toContain("top-1/2");
		expect(cls).toContain("left-1/2");
		expect(cls).not.toContain("bottom-");
	});

	// protects=chrome cluster, counter, prev/next zones and the overview are
	// descendants of the inset stage; fails_when=any is a sibling, so it would
	// sit in the band; no_claim=DOM nesting only, not painted position.
	it("keeps the chrome, click zones and overview inside the stage", () => {
		renderPresent();
		const inStage = (el: HTMLElement) => stage().contains(el);
		expect(inStage(screen.getByLabelText(label("off")))).toBe(true);
		expect(inStage(screen.getByLabelText(/^Slide 1 of/))).toBe(true);
		expect(inStage(screen.getByLabelText("Previous slide"))).toBe(true);
		expect(inStage(screen.getByLabelText("Next slide"))).toBe(true);
		press("b");
		const dlg = overview();
		expect(dlg).toBeTruthy();
		expect(inStage(dlg as HTMLElement)).toBe(true);
	});
});

describe("the awards slide's drum-roll reveal (#1654)", () => {
	const TITLE = deck[0];
	const CATS = [
		{ key: "best_table_topics", label: "Best Table Topics" },
		{ key: "best_evaluator", label: "Best Evaluator" },
		{ key: "best_speaker", label: "Best Speaker" },
	] as const;
	const awardsSlide = (
		categories: readonly { key: string; label: string }[] = CATS,
	) => ({ kind: "awards", key: "awards", categories }) as Slide;
	const THANKS = deck[3];
	/** title, awards, thank-you: the awards slide is index 1. */
	const awardsDeck = (cats?: readonly { key: string; label: string }[]) => [
		TITLE,
		awardsSlide(cats),
		THANKS,
	];
	const TWO = {
		winners: [
			{ category: "best_speaker", name: "Sam Speaker" },
			{ category: "best_table_topics", name: "Tess Topics" },
		],
	};

	let qc: QueryClient;
	function mountDeck(d: Slide[]) {
		qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const ui = (deckNow: Slide[], id: string) => (
			<QueryClientProvider client={qc}>
				<MeetingPresent deck={deckNow} clubName={CLUB_NAME} meetingId={id} />
			</QueryClientProvider>
		);
		const view = render(ui(d, MEETING_ID));
		return {
			...view,
			rebuild: (n: Slide[], id = MEETING_ID) => view.rerender(ui(n, id)),
		};
	}
	const settle = () =>
		act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});
	const refetch = async () => {
		await act(async () => {
			await qc.refetchQueries({ queryKey: ["award-reveal", MEETING_ID] });
		});
		await settle();
	};
	const stepNext = async () => {
		press("ArrowRight");
		await settle();
	};
	const stepBackKey = async () => {
		press("ArrowLeft");
		await settle();
	};
	const text = () => screen.getByTestId("award-reveal").textContent ?? "";

	beforeEach(() => {
		confetti.mockReset();
		getAwardReveal.mockReset();
		getAwardReveal.mockResolvedValue(TWO);
	});
	afterEach(async () => {
		cleanup();
		await clearQueue(MEETING_ID);
	});

	// protects=AC1: 1 + 3N presses with N=2, categories without a winner never
	// appear, TT before Speaker, confetti only on the two name steps; fails_when=
	// the step count, order or confetti count changes; no_claim=real canvas
	// painting (the library is mocked).
	it("takes 7 Next presses for two winners, skipping Best Evaluator, with confetti on each name", async () => {
		mountDeck(awardsDeck());
		await settle();
		await stepNext(); // onto the awards slide, step 0
		expect(text()).toContain("And the winners are");
		await stepNext();
		expect(text()).toContain("Best Table Topics is…");
		expect(text()).not.toContain("Tess Topics");
		await stepNext();
		expect(text()).toContain("drum roll");
		expect(confetti).not.toHaveBeenCalled();
		await stepNext();
		expect(text()).toContain("Tess Topics");
		await settle();
		expect(confetti).toHaveBeenCalledTimes(1);
		await stepNext();
		expect(text()).toContain("Best Speaker is…");
		await stepNext();
		await stepNext();
		expect(text()).toContain("Sam Speaker");
		expect(confetti).toHaveBeenCalledTimes(2);
		expect(screen.queryByText(/Best Evaluator/)).toBeNull();
		// Still on the awards slide; the 7th press from step 0 leaves.
		expect(screen.getByText("2 / 3")).toBeTruthy();
		await stepNext();
		expect(screen.getByText("3 / 3")).toBeTruthy();
	});

	// protects=AC2/AC3: no winners, or a null (signed out / other club /
	// archived) answer shows today's numbered list and one Next advances;
	// fails_when=the reveal replaces the list without data; no_claim=the server
	// gate (integration suite).
	it.each([
		["no confirmed winners", { winners: [] }],
		["a null answer", null],
	])("shows the numbered list and one Next advances on %s", async (_n, answer) => {
		getAwardReveal.mockResolvedValue(answer);
		mountDeck(awardsDeck());
		await settle();
		await stepNext();
		expect(screen.queryByTestId("award-reveal")).toBeNull();
		expect(screen.getByText("Best Table Topics")).toBeTruthy();
		expect(screen.getByText("Best Speaker")).toBeTruthy();
		await stepNext();
		expect(screen.getByText("3 / 3")).toBeTruthy();
	});

	// protects=never-connected (the read rejects) is the static slide;
	// fails_when=an error blanks the slide or reveals nothing-named; no_claim=
	// retry cadence.
	it("shows the static slide when the read never answers", async () => {
		getAwardReveal.mockRejectedValue(new Error("offline"));
		mountDeck(awardsDeck());
		await settle();
		await stepNext();
		expect(screen.queryByTestId("award-reveal")).toBeNull();
		expect(screen.getByText("Best Speaker")).toBeTruthy();
	});

	// protects=SSR/hydration: the server render shows the static slide even when
	// the cache already holds winners (a client that navigated here), because the
	// reveal is gated behind the mount effect; fails_when=the winners reach the
	// first render, or the query runs during render; no_claim=hydration itself
	// (the hydration gate).
	it("server-renders the static numbered list even with winners in the cache", () => {
		const seeded = new QueryClient();
		seeded.setQueryData(["award-reveal", MEETING_ID], {
			token: 0,
			startSeq: 0,
			res: TWO,
		});
		const html = renderToString(
			<QueryClientProvider client={seeded}>
				<MeetingPresent
					deck={[awardsSlide(), THANKS]}
					clubName={CLUB_NAME}
					meetingId={MEETING_ID}
				/>
			</QueryClientProvider>,
		);
		expect(html).toContain("Award Presentation");
		expect(html).toContain("Best Evaluator");
		expect(html).not.toContain("award-reveal");
		expect(html).not.toContain("Tess Topics");
		expect(getAwardReveal).not.toHaveBeenCalled();
	});

	// protects=the first client render is the static slide too: a cache seeded
	// with a previous session's winners shows them only after this mount's own
	// fetch answers; fails_when=a stale entry is revealed, or never replaced;
	// no_claim=the fetch's timing.
	it("ignores winners cached by a previous session until this mount's fetch answers", async () => {
		let answer: (v: unknown) => void = () => {};
		getAwardReveal.mockReturnValue(
			new Promise((r) => {
				answer = r;
			}),
		);
		const seeded = new QueryClient();
		seeded.setQueryData(["award-reveal", MEETING_ID], {
			token: -1,
			startSeq: 0,
			res: { winners: [{ category: "best_speaker", name: "Stale Sam" }] },
		});
		render(
			<QueryClientProvider client={seeded}>
				<MeetingPresent
					deck={awardsDeck()}
					clubName={CLUB_NAME}
					meetingId={MEETING_ID}
				/>
			</QueryClientProvider>,
		);
		await settle();
		await stepNext();
		expect(screen.queryByTestId("award-reveal")).toBeNull();
		expect(screen.getByText("Best Evaluator")).toBeTruthy();
		await act(async () => {
			answer(TWO);
		});
		await settle();
		expect(text()).toContain("And the winners are");
		for (let n = 0; n < 6; n++) await stepNext();
		expect(text()).not.toContain("Stale Sam");
		expect(text()).toContain("Sam Speaker");
	});

	// protects=AC5/AC6: Back never fires confetti, and entering the slide
	// backwards lands on the last winner with none; fails_when=Back or a backward
	// entry fires, or lands on step 0; no_claim=forward confetti (first test).
	it("fires no confetti on Back and enters backwards on the last winner", async () => {
		mountDeck(awardsDeck());
		await settle();
		for (let n = 0; n < 8; n++) await stepNext(); // through the 7 steps, off the slide
		expect(screen.getByText("3 / 3")).toBeTruthy();
		confetti.mockClear();
		await stepBackKey(); // back onto awards, last step
		expect(text()).toContain("Sam Speaker");
		await stepBackKey();
		expect(text()).toContain("drum roll");
		await stepBackKey();
		expect(text()).toContain("Best Speaker is…");
		expect(confetti).not.toHaveBeenCalled();
		// Back on step 0 goes to the previous slide.
		for (let n = 0; n < 4; n++) await stepBackKey();
		expect(text()).toContain("And the winners are");
		await stepBackKey();
		expect(screen.getByText("1 / 3")).toBeTruthy();
	});

	// protects=backward entry with no data shows the static slide; fails_when=a
	// reveal is invented; no_claim=forward entry.
	it("backward entry without data shows the static slide", async () => {
		getAwardReveal.mockResolvedValue(null);
		mountDeck(awardsDeck());
		await settle();
		await stepNext();
		await stepNext();
		await stepBackKey();
		expect(screen.queryByTestId("award-reveal")).toBeNull();
		expect(screen.getByText("Best Speaker")).toBeTruthy();
	});

	// protects=AC7 + auth lost: the step count freezes at step 1, a winner
	// confirmed mid-reveal changes nothing, and a null answer keeps the snapshot
	// until the slide is left; fails_when=the live data re-shapes the steps;
	// no_claim=what a fresh entry shows (next test).
	it("freezes the winners at step 1 and keeps them when auth is lost", async () => {
		mountDeck(awardsDeck());
		await settle();
		await stepNext();
		await stepNext(); // step 1: frozen
		getAwardReveal.mockResolvedValue({
			winners: [
				...TWO.winners,
				{ category: "best_evaluator", name: "Eve Evaluator" },
			],
		});
		await refetch();
		for (let n = 0; n < 5; n++) await stepNext();
		expect(text()).toContain("Sam Speaker"); // step 6, still the last of 2
		getAwardReveal.mockResolvedValue(null);
		await refetch();
		expect(text()).toContain("Sam Speaker");
		await stepNext(); // 7th press leaves
		expect(screen.getByText("3 / 3")).toBeTruthy();
		// Re-entering with null data: the static slide.
		await stepBackKey();
		expect(screen.queryByTestId("award-reveal")).toBeNull();
	});

	// protects=a fresh forward entry takes a fresh snapshot (3 winners now);
	// fails_when=the old frozen list survives leaving the slide; no_claim=the
	// freeze itself.
	it("takes a fresh snapshot on re-entry", async () => {
		mountDeck(awardsDeck());
		await settle();
		await stepNext();
		await stepNext();
		getAwardReveal.mockResolvedValue({
			winners: [
				...TWO.winners,
				{ category: "best_evaluator", name: "Eve Evaluator" },
			],
		});
		await refetch();
		await stepBackKey(); // step 0
		await stepBackKey(); // title
		await stepNext(); // forward entry again
		for (let n = 0; n < 4; n++) await stepNext();
		expect(text()).toContain("Best Evaluator is…");
	});

	// protects=a live rebuild that shrinks the step count clamps to the new last
	// step with no confetti, and one that empties the slide shows the static
	// list; fails_when=a stale step indexes past the entries or fires confetti;
	// no_claim=keeping the presenter on the awards slide (remap tests).
	it("clamps on a rebuild that drops a category, without confetti", async () => {
		const view = mountDeck(awardsDeck());
		await settle();
		await stepNext();
		for (let n = 0; n < 6; n++) await stepNext(); // step 6, Sam
		confetti.mockClear();
		view.rebuild(awardsDeck([CATS[0]])); // only Table Topics remains: 4 steps
		await settle();
		expect(text()).toContain("Tess Topics");
		expect(confetti).not.toHaveBeenCalled();
		view.rebuild(awardsDeck([CATS[1]])); // Evaluator only: no winner
		await settle();
		expect(screen.queryByTestId("award-reveal")).toBeNull();
		expect(screen.getByText("Best Evaluator")).toBeTruthy();
	});

	// protects=AC14: offline and signed out, an award queued in this browser
	// makes a 4-step reveal naming the queued name; fails_when=the null answer
	// hides a queued award; no_claim=the drain.
	it("reveals an award queued in this browser even when the read is null", async () => {
		getAwardReveal.mockResolvedValue(null);
		await enqueue(MEETING_ID, {
			type: "setAward",
			opId: "q1",
			queuedAt: 1,
			category: "best_table_topics",
			name: "Quinn Queued",
			isGuest: false,
		});
		mountDeck(awardsDeck());
		await settle();
		await stepNext();
		for (let n = 0; n < 3; n++) await stepNext();
		expect(text()).toContain("Quinn Queued");
		await stepNext();
		expect(screen.getByText("3 / 3")).toBeTruthy();
	});

	/** Onto the awards slide and through to step 3 (Tess's name shown). */
	const toTessName = async () => {
		await settle();
		await stepNext();
		for (let n = 0; n < 3; n++) await stepNext();
		expect(text()).toContain("Tess Topics");
		await settle();
	};

	// protects=an overview jump AWAY and back starts the reveal at step 0 with a
	// fresh snapshot; fails_when=jumpTo is a bare setI and the reveal survives the
	// round trip; no_claim=closing without moving (next test).
	it("an overview jump back onto the awards slide starts at step 0", async () => {
		mountDeck(awardsDeck());
		await toTessName();
		press("b");
		fireEvent.click(screen.getByRole("button", { name: /^Slide 3:/ }));
		await settle();
		expect(screen.getByText("3 / 3")).toBeTruthy();
		press("b");
		fireEvent.click(screen.getByRole("button", { name: /^Slide 2:/ }));
		await settle();
		expect(text()).toContain("And the winners are");
	});

	// protects=item 2: closing the overview without moving (b, o, Enter) is not
	// an entry: same step, same frozen winners, no second burst; fails_when=
	// jumpTo to the current slide resets the reveal or re-fires confetti;
	// no_claim=a jump to another slide (previous test).
	it.each([
		"b",
		"o",
		"Enter",
	])("closing the overview with %s without moving keeps the reveal and fires no confetti", async (key) => {
		mountDeck(awardsDeck());
		await toTessName();
		expect(confetti).toHaveBeenCalledTimes(1);
		getAwardReveal.mockResolvedValue({
			winners: [{ category: "best_table_topics", name: "Someone Else" }],
		});
		await refetch();
		press("b");
		await settle();
		press(key);
		await settle();
		expect(screen.queryByRole("button", { name: /^Slide 2:/ })).toBeNull();
		expect(text()).toContain("Tess Topics"); // same step, same frozen winners
		expect(text()).not.toContain("Someone Else");
		expect(confetti).toHaveBeenCalledTimes(1);
	});

	// protects=AC15: queued clearAward ops remove every fetched winner, so the
	// numbered list shows and one Next advances; fails_when=a cleared winner
	// still reveals; no_claim=a partial clear.
	it("falls back to the numbered list when queued clearAward ops remove every winner", async () => {
		for (const [n, category] of [
			[1, "best_table_topics"],
			[2, "best_speaker"],
		] as const) {
			await enqueue(MEETING_ID, {
				type: "clearAward",
				opId: `c${n}`,
				queuedAt: n,
				category,
			});
		}
		mountDeck(awardsDeck());
		await settle();
		await stepNext();
		expect(screen.queryByTestId("award-reveal")).toBeNull();
		expect(screen.getByText("Best Table Topics")).toBeTruthy();
		await stepNext();
		expect(screen.getByText("3 / 3")).toBeTruthy();
	});

	// protects=AC13 offline after data: a fetch that succeeded and later rejects
	// keeps the deck on the winners it had; fails_when=an error blanks them;
	// no_claim=never-connected (its own test).
	it("keeps the old winners when a later fetch rejects", async () => {
		mountDeck(awardsDeck());
		await settle();
		getAwardReveal.mockRejectedValue(new Error("offline"));
		await refetch();
		await stepNext();
		expect(text()).toContain("And the winners are");
		for (let n = 0; n < 6; n++) await stepNext();
		expect(text()).toContain("Sam Speaker");
	});

	// protects=item 7: after a rebuild clamps the step, the clamped step is the
	// presenter's place, so regrowth does not jump to a name without input;
	// fails_when=the old step returns on regrowth; no_claim=confetti (the clamp
	// test).
	it("keeps the clamped step when a later rebuild regrows the categories", async () => {
		const view = mountDeck(awardsDeck());
		await settle();
		await stepNext();
		for (let n = 0; n < 6; n++) await stepNext(); // step 6, Sam
		confetti.mockClear();
		view.rebuild(awardsDeck([CATS[0]])); // clamped to Tess's name (step 3)
		await settle();
		expect(text()).toContain("Tess Topics");
		view.rebuild(awardsDeck()); // regrown
		await settle();
		expect(text()).toContain("Tess Topics");
		expect(text()).not.toContain("Sam Speaker");
		expect(confetti).not.toHaveBeenCalled();
	});

	// protects=item 5: a different meeting starts its reveal at step 0; fails_when=
	// the previous meeting's step and snapshot carry over; no_claim=the hook's own
	// reset (hook tests).
	it("resets the reveal when the meeting changes", async () => {
		const view = mountDeck(awardsDeck());
		await toTessName();
		view.rebuild(awardsDeck(), "other-meeting");
		await settle();
		expect(text()).toContain("And the winners are");
	});
});

describe("the slideshow keeps the screen awake (#1877)", () => {
	function stubWakeLock(requestImpl?: () => Promise<unknown>) {
		const release = vi.fn(async () => {});
		const request = vi.fn(requestImpl ?? (async () => ({ release })));
		vi.stubGlobal("navigator", { ...navigator, wakeLock: { request } });
		return { request, release };
	}

	function setVisibility(state: "visible" | "hidden") {
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => state,
		});
		document.dispatchEvent(new Event("visibilitychange"));
	}

	/** One QueryClient across rerenders, so a deck swap is a rerender and not a remount. */
	function mount() {
		const qc = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const tree = (d: Slide[]) => (
			<QueryClientProvider client={qc}>
				<MeetingPresent deck={d} clubName={CLUB_NAME} meetingId={MEETING_ID} />
			</QueryClientProvider>
		);
		const view = render(tree(deck));
		return { ...view, rebuild: (d: Slide[]) => view.rerender(tree(d)) };
	}

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		Reflect.deleteProperty(document, "visibilityState");
	});

	// protects=opening the slideshow takes one screen lock with no input; fails_when=MeetingPresent stops calling useWakeLock(true); no_claim=a real screen stays on (jsdom has no wake lock)
	it("requests one screen lock on open, with no key press or click", async () => {
		const { request } = stubWakeLock();
		mount();
		await act(async () => {});
		expect(request).toHaveBeenCalledTimes(1);
		expect(request).toHaveBeenCalledWith("screen");
	});

	// protects=slide changes, the overview and a live deck rebuild never re-take or drop the lock; fails_when=the hook's argument depends on the slide or the overview; no_claim=visibility returns (next test)
	it("makes no further request or release on navigation, overview or deck rebuild", async () => {
		const { request, release } = stubWakeLock();
		const view = mount();
		await act(async () => {});
		expect(screen.getByText("1 / 4")).toBeTruthy();
		clickNext();
		press("ArrowRight");
		expect(screen.getByText("3 / 4")).toBeTruthy();
		press("o");
		await act(async () => {});
		expect(overview()).not.toBeNull();
		press("Escape");
		expect(overview()).toBeNull();
		view.rebuild(longDeck);
		await act(async () => {});
		expect(screen.getByText("3 / 10")).toBeTruthy();
		clickNext();
		await act(async () => {});
		expect(screen.getByText("4 / 10")).toBeTruthy();
		expect(request).toHaveBeenCalledTimes(1);
		expect(release).not.toHaveBeenCalled();
	});

	// protects=the lock is taken again on return to a visible page; fails_when=the visibilitychange listener is dropped; no_claim=the browser actually dropped the lock while hidden
	it("requests again when the page becomes visible after being hidden", async () => {
		const { request } = stubWakeLock();
		mount();
		await act(async () => {});
		await act(async () => setVisibility("hidden"));
		expect(request).toHaveBeenCalledTimes(1);
		await act(async () => setVisibility("visible"));
		expect(request).toHaveBeenCalledTimes(2);
	});

	// protects=closing the slideshow releases the lock and stops listening; fails_when=cleanup skips release or leaves the listener; no_claim=release timing in a real browser
	it("releases on unmount and requests nothing on a later visible event", async () => {
		const { request, release } = stubWakeLock();
		const view = mount();
		await act(async () => {});
		expect(release).not.toHaveBeenCalled();
		view.unmount();
		await act(async () => {});
		expect(release).toHaveBeenCalledTimes(1);
		await act(async () => setVisibility("visible"));
		expect(request).toHaveBeenCalledTimes(1);
	});

	// protects=no wakeLock API, or a refused request, leaves the slideshow working and silent; fails_when=the missing API or a rejection throws or logs an error; no_claim=which browsers support the API
	it("still renders and navigates with no API or a rejecting request", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubGlobal("navigator", { ...navigator, wakeLock: undefined });
		const none = mount();
		await act(async () => {});
		expect(screen.getByText("1 / 4")).toBeTruthy();
		clickNext();
		expect(screen.getByText("2 / 4")).toBeTruthy();
		none.unmount();
		const { request } = stubWakeLock(async () => {
			throw new Error("NotAllowedError");
		});
		mount();
		await act(async () => {});
		expect(request).toHaveBeenCalledTimes(1);
		expect(screen.getByText("1 / 4")).toBeTruthy();
		clickNext();
		await act(async () => {});
		expect(screen.getByText("2 / 4")).toBeTruthy();
		expect(errors).not.toHaveBeenCalled();
		errors.mockRestore();
	});
});
