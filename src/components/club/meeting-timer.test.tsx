// @vitest-environment jsdom
//
// Render tests for the Timer's stopwatch surface (#729).
//
// The reducer and the band rule are unit-tested next door
// (`src/lib/timer-state.test.ts`, `src/lib/timer-signal.test.ts`) against exact
// instants. What is only reachable HERE is the wiring between them and the
// DOM: which rows get a clock, that the printed marks are the run sheet's own
// strings, that each row's clock is independent of every other row's, and that
// the wake lock is taken and — the half that costs a Timer their battery for
// the evening — RELEASED.
//
// Time is driven with `vi.useFakeTimers()` and `vi.setSystemTime`, not with
// sleeps. `elapsedMs` reads `Date.now()` on every render, so moving the system
// clock and advancing the interval is a real measurement of a real duration,
// with none of the flake a wall-clock wait brings on a loaded CI box.
import {
	act,
	cleanup,
	fireEvent,
	screen,
	within,
} from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgendaRow, AgendaSlot } from "#/lib/agenda-runsheet";
import { renderUnderMemoryRouter } from "#/test/router-harness";

// `meeting-timer.tsx` imports the writer, which reaches `#/db` and throws
// `DATABASE_URL is not set` at module load. Mocked at the SERVER-FN boundary —
// what is faked is the RPC, so everything this file asserts about the payload,
// the refusals and the receipt is the component's own behaviour.
vi.mock("#/server/timings", () => ({
	recordTiming: vi.fn(),
	addTableTopicsSpeakerAsTimerFn: vi.fn(),
	listTableTopicsSpeakersForTimerFn: vi.fn(),
	removeTableTopicsSpeakerAsTimerFn: vi.fn(),
	moveTableTopicsSpeakerAsTimerFn: vi.fn(),
}));

// The toasts are asserted by what was asked of sonner, and Undo by calling the
// action it was given: no `Toaster` is mounted here.
vi.mock("sonner", () => ({
	toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));

const {
	recordTiming,
	addTableTopicsSpeakerAsTimerFn,
	listTableTopicsSpeakersForTimerFn,
	removeTableTopicsSpeakerAsTimerFn,
	moveTableTopicsSpeakerAsTimerFn,
} = await import("#/server/timings");
const { toast } = await import("sonner");
const { buildTimerSegments, MeetingTimer } = await import("./meeting-timer");

const T0 = new Date("2026-09-15T18:00:00.000Z").getTime();

/** A run-sheet row. Only the fields this surface reads are set. */
function row(over: Partial<AgendaRow> = {}): AgendaRow {
	return {
		who: "Speaker 1 · Rehanna Khan",
		roleLabel: "Speaker 1",
		holder: "Rehanna Khan",
		roleKey: "speaker",
		slotId: "slot-1",
		detail: "",
		minutes: 7,
		marks: { green: 5, yellow: 6, red: 7 },
		...over,
	};
}

const LIMITS = { minSeconds: 60, maxSeconds: 150 };

/** The two `role_definitions` columns `isTimeableRole` reads, per slot. */
function slot(
	over: Partial<Pick<AgendaSlot, "id" | "isSpeakerRole" | "category">> = {},
): Pick<AgendaSlot, "id" | "isSpeakerRole" | "category"> {
	return { id: "slot-1", isSpeakerRole: true, category: "speaker", ...over };
}

/** What the server hands back on a successful record. */
function saved(over: Record<string, unknown> = {}) {
	return {
		slotId: "slot-1",
		roleName: "Speaker 1",
		elapsedSeconds: 371,
		markGreen: 5,
		markYellow: 6,
		markRed: 7,
		grantedVia: "self" as const,
		recordedByMemberId: "member-1",
		...over,
	};
}

const RECORDING = {
	meetingId: "11111111-1111-4111-8111-111111111111",
	actorMemberId: "member-1",
	canRecord: true,
};

/**
 * Mount, then wind the clock.
 *
 * The ORDER is the whole trick, and it took a 60-second timeout to find:
 * `renderUnderMemoryRouter` ends in a `waitFor` on the router reaching idle,
 * and `waitFor` schedules its own polling timers — so under
 * `vi.useFakeTimers()` installed FIRST it waits forever on a clock nobody is
 * advancing. Installing them after the render leaves the harness on real
 * timers, where it belongs, and still puts every clock the component reads
 * onto the fake one: nothing is running at mount, so the only `Date.now()` that
 * has happened is the initial `now` of an idle clock, which is worth 0:00 at
 * any instant.
 */
async function mount(
	rows: AgendaRow[],
	limits = LIMITS,
	extra: {
		slots?: Pick<AgendaSlot, "id" | "isSpeakerRole" | "category">[];
		recording?: typeof RECORDING;
		/** Render under `<StrictMode>`, which double-invokes renders, state
		 *  updaters and effects. See the StrictMode case at the bottom. */
		strict?: boolean;
	} = {},
) {
	const wrap = (ui: React.ReactNode) =>
		extra.strict ? <StrictMode>{ui}</StrictMode> : ui;
	await renderUnderMemoryRouter(
		wrap(
			<MeetingTimer
				when="Tuesday, September 15, 2026"
				backHref="/club/harbor-city/meeting/2026-09-15/me"
				rows={rows}
				tableTopicsLimits={limits}
				slots={extra.slots}
				recording={extra.recording}
			/>,
		),
	);
	vi.useFakeTimers({ shouldAdvanceTime: false });
	clock = T0;
	vi.setSystemTime(new Date(T0));
}

/**
 * A tap. `fireEvent` rather than `userEvent`, deliberately: `userEvent` awaits
 * its own zero-delay timers, and under `vi.useFakeTimers()` that turns every
 * click into a negotiation between two clocks — the first cut of this file took
 * 150 seconds and failed fifteen ways. There is no pointer behaviour under test
 * here (no hover, no focus order, no typing), so the lower-level event is the
 * right tool and the deterministic one.
 */
async function tap(el: HTMLElement) {
	await act(async () => {
		fireEvent.click(el);
	});
}

/** The test's own wall clock, so `advance` composes across a whole speech. */
let clock = T0;

/**
 * Move the wall clock forward and let ONE repaint tick fire.
 *
 * Deliberately one tick and not `ms / 200` of them. The measurement comes from
 * the wall clock on every render, so a single render after the jump shows
 * exactly what the Timer would see — and running the full span instead costs
 * 1,500 renders for a seven-minute speech (150 seconds of suite time, measured)
 * while proving nothing extra. It is also the truer model of the conditions
 * this surface runs in: a backgrounded phone drops most of its ticks, and the
 * clock still has to be right when the next one lands.
 *
 * The 200ms rewind keeps the arithmetic exact, so an assertion can name the
 * instant it means rather than absorbing a per-call drift.
 */
async function advance(ms: number) {
	clock += ms;
	await act(async () => {
		vi.setSystemTime(new Date(clock - 200));
		await vi.advanceTimersByTimeAsync(200);
	});
}

/** The just-saved receipt line (#1771: the time and its coloured pill are
 *  separate elements inside one paragraph, so match the paragraph's text). */
const queryReceipt = (re: RegExp) =>
	screen.queryByText(
		(_, el) => el?.tagName === "P" && re.test(el.textContent ?? ""),
	);
const receipt = (re: RegExp) => {
	const el = queryReceipt(re);
	if (!el) throw new Error(`No receipt matching ${re}`);
	return el;
};

beforeEach(() => {
	vi.mocked(recordTiming).mockReset();
	vi.mocked(recordTiming).mockResolvedValue(saved());
	vi.mocked(addTableTopicsSpeakerAsTimerFn).mockReset();
	vi.mocked(listTableTopicsSpeakersForTimerFn).mockReset();
	vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue({
		speakers: [],
		candidates: { members: [], guests: [] },
	});
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("buildTimerSegments — which rows get a clock", () => {
	it("keeps only the rows with marks, in run-sheet order", () => {
		const segments = buildTimerSegments([
			row({ roleLabel: "Speaker 1", slotId: "a" }),
			row({ roleLabel: "Business", slotId: null, marks: null, roleKey: null }),
			row({ roleLabel: "Speaker 2", slotId: "b" }),
		]);
		expect(segments.map((s) => s.roleLabel)).toEqual([
			"Speaker 1",
			"Speaker 2",
		]);
	});

	it("clocks a marked row whose slotId is NULL", () => {
		// The rule #729 states and #730 depends on: a null `slotId` costs the
		// ability to RECORD, never the ability to measure. An officer who put
		// marks on an event beat still wants to time it.
		const segments = buildTimerSegments([
			row({ roleLabel: "Club business", slotId: null, roleKey: null }),
		]);
		expect(segments).toHaveLength(1);
		expect(segments[0].slotId).toBeNull();
		// Keyed by run-sheet position, because that is all a slot-less row has.
		expect(segments[0].key).toBe("row-0");
	});

	it("keys a slot-backed row by its slot id, not its position", () => {
		// A position key would move the moment anyone adds a row above, taking a
		// running clock's state with it.
		const segments = buildTimerSegments([row({ slotId: "slot-xyz" })]);
		expect(segments[0].key).toBe("slot-xyz");
	});

	it("marks a slot-backed timeable row recordable, and nothing else", () => {
		// The two questions are separate on purpose: every marked row gets a
		// CLOCK, only a slot-backed timeable one gets a RECORD.
		const segments = buildTimerSegments(
			[
				row({ slotId: "speaker", roleKey: "speaker" }),
				row({ slotId: "evaluator", roleKey: "evaluator" }),
				row({ slotId: "ttm", roleKey: "table_topics_master" }),
				row({ slotId: null, roleKey: null }),
				row({ slotId: "unknown-to-the-caller" }),
			],
			[
				slot({ id: "speaker", isSpeakerRole: true, category: "speaker" }),
				slot({ id: "evaluator", isSpeakerRole: false, category: "evaluator" }),
				// The Table Topics row binds the MASTER's slot, which is leadership —
				// so a stored number would be one time for a segment with four to
				// eight speakers, attributed to whoever asked the questions.
				slot({ id: "ttm", isSpeakerRole: false, category: "leadership" }),
			],
		);
		expect(segments.map((x) => x.recordable)).toEqual([
			true,
			true,
			false,
			false,
			false,
		]);
		// And WHY not, which is a different fact per row. The Table Topics row is
		// refused for its ROLE; the slot-less row for being about no one turn;
		// the row whose slot the caller did not describe gets no explanation at
		// all, because this surface has nothing to judge it by.
		expect(segments.map((x) => x.unrecordableReason)).toEqual([
			null,
			null,
			"not-timeable",
			"no-single-slot",
			null,
		]);
	});

	it("blames the ROW, not the role, on a Speaker row bound to no single slot", () => {
		// #732 leaves `slotId` null on a non-repeating role beat bound to two or
		// more slots, and that row is often a Speaker. Reusing the role message
		// there tells the Timer a speech "isn't a speech".
		const [seg] = buildTimerSegments(
			[row({ slotId: null, roleKey: "speaker", roleLabel: "Speakers" })],
			[slot()],
		);
		expect(seg.unrecordableReason).toBe("no-single-slot");
	});

	it("records nothing at all when the caller passes no slots", () => {
		// #729's shape. With no slot columns there is nothing to ask
		// `isTimeableRole`, and guessing would be the wrong default.
		const segments = buildTimerSegments([row()]);
		expect(segments[0].recordable).toBe(false);
	});

	it("marks the Table Topics row as the other DQ rule", () => {
		const segments = buildTimerSegments([
			row({ roleKey: "table_topics_master", roleLabel: "Table Topics" }),
			row({ roleKey: "speaker" }),
			row({ roleKey: "evaluator" }),
			row({ roleKey: null, slotId: null }),
		]);
		expect(segments.map((s) => s.kind)).toEqual([
			"tableTopics",
			"speech",
			"speech",
			"speech",
		]);
	});

	it("falls back to `who` when a row carries no split label", () => {
		// The template path sets `roleLabel`; older shapes only set `who`, and a
		// blank heading on the Timer's card is worse than the ambiguous string.
		const segments = buildTimerSegments([
			row({ roleLabel: undefined, holder: undefined, who: "Sergeant-at-Arms" }),
		]);
		expect(segments[0].roleLabel).toBe("Sergeant-at-Arms");
		expect(segments[0].holder).toBeNull();
	});
});

describe("rendering", () => {
	it("renders one clock per timed segment, with role and holder", async () => {
		await mount([
			row({ roleLabel: "Speaker 1", holder: "Rehanna Khan", slotId: "a" }),
			row({ roleLabel: "Speaker 2", holder: "Dan Oyelaran", slotId: "b" }),
		]);
		expect(screen.getByRole("heading", { name: "Speaker 1" })).toBeTruthy();
		expect(screen.getByText("Rehanna Khan")).toBeTruthy();
		expect(screen.getByRole("heading", { name: "Speaker 2" })).toBeTruthy();
		expect(screen.getAllByRole("button", { name: "Start" })).toHaveLength(2);
	});

	it("prints the marks as the SAME clock strings the agenda prints", async () => {
		// `formatTimingClock` is the one formatter the printed agenda, the Timer's
		// role sheet and this surface all go through — 6.5 minutes is "6:30"
		// everywhere or the phone and the paper disagree.
		await mount([row({ marks: { green: 5, yellow: 6.5, red: 7 } })]);
		expect(screen.getByText(/Green 5:00/)).toBeTruthy();
		expect(screen.getByText(/Yellow 6:30/)).toBeTruthy();
		expect(screen.getByText(/Red 7:00/)).toBeTruthy();
		// And the grace window the Timer is actually judging against.
		expect(screen.getByText(/Qualifies 4:30–7:30/)).toBeTruthy();
	});

	it("shows an explicit empty state, not a blank page", async () => {
		await mount([row({ marks: null })]);
		expect(
			screen.getByText(/Nothing on this agenda has timing marks/),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
	});

	it("offers a way back to the personal meeting page", async () => {
		await mount([row()]);
		expect(
			screen
				.getByRole("link", { name: "Back to your meeting page" })
				.getAttribute("href"),
		).toBe("/club/harbor-city/meeting/2026-09-15/me");
	});
});

describe("the clock", () => {
	it("counts up from 0:00 and changes band at the marks", async () => {
		await mount([row({ marks: { green: 5, yellow: 6, red: 7 } })]);
		expect(screen.getByText("0:00")).toBeTruthy();
		expect(screen.getByText("Before green")).toBeTruthy();

		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(5 * 60_000);
		expect(screen.getByText("5:00")).toBeTruthy();
		expect(screen.getByText("Green")).toBeTruthy();

		await advance(60_000);
		expect(screen.getByText("6:00")).toBeTruthy();
		expect(screen.getByText("Yellow")).toBeTruthy();

		await advance(60_000);
		expect(screen.getByText("7:00")).toBeTruthy();
		expect(screen.getByText("Red")).toBeTruthy();

		// Past the 30-second grace: over, which is NOT the red card.
		await advance(31_000);
		expect(screen.getByText("Over time")).toBeTruthy();
	});

	it("puts red at the club's Table Topics cap and over 30 seconds later", async () => {
		// 2:30 cap ⇒ red through 3:00, disqualified from 3:01: the speech rule
		// (#1258), one rule for every timed segment.
		await mount([
			row({
				roleKey: "table_topics_master",
				roleLabel: "Table Topics",
				marks: { green: 1, yellow: 1.75, red: 2.5 },
			}),
		]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(180_000);
		expect(screen.getByText("Red")).toBeTruthy();
		await advance(1000);
		expect(screen.getByText("Over time")).toBeTruthy();
	});

	it("pauses, resumes, and excludes the paused span from the measurement", async () => {
		await mount([row()]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(10_000);
		await tap(screen.getByRole("button", { name: "Pause" }));
		await advance(60_000);
		// Frozen through a minute of pause.
		expect(screen.getByText("0:10")).toBeTruthy();
		await tap(screen.getByRole("button", { name: "Resume" }));
		await advance(5_000);
		expect(screen.getByText("0:15")).toBeTruthy();
	});

	it("stops, holding the final reading", async () => {
		await mount([row()]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(9_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await advance(120_000);
		expect(screen.getByText("0:09")).toBeTruthy();
		// A stopped clock offers no Start — a finished measurement needs a reset.
		expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
		expect(screen.getByRole("button", { name: "Reset" })).toBeTruthy();
	});

	it("resets back to idle", async () => {
		await mount([row()]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(9_000);
		await tap(screen.getByRole("button", { name: "Reset" }));
		expect(screen.getByText("0:00")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Start" })).toBeTruthy();
	});

	it("runs each segment's clock independently", async () => {
		// One shared `now` drives every row, so a bug that shared STATE too would
		// start both clocks on one tap — and the Timer would record the same
		// number twice.
		await mount([
			row({ roleLabel: "Speaker 1", slotId: "a" }),
			row({ roleLabel: "Speaker 2", slotId: "b" }),
		]);
		const starts = screen.getAllByRole("button", { name: "Start" });
		await tap(starts[0]);
		await advance(12_000);
		expect(screen.getByText("0:12")).toBeTruthy();
		expect(screen.getByText("0:00")).toBeTruthy();
		expect(screen.getAllByRole("button", { name: "Start" })).toHaveLength(1);
	});
});

describe("the wake lock", () => {
	function stubWakeLock() {
		const release = vi.fn(async () => {});
		const request = vi.fn(async () => ({ release }));
		vi.stubGlobal("navigator", {
			...navigator,
			wakeLock: { request },
		});
		return { request, release };
	}

	it("is requested when a clock starts and released when it pauses", async () => {
		const { request, release } = stubWakeLock();
		await mount([row()]);
		expect(request).not.toHaveBeenCalled();

		await tap(screen.getByRole("button", { name: "Start" }));
		await act(async () => {});
		expect(request).toHaveBeenCalledWith("screen");

		await tap(screen.getByRole("button", { name: "Pause" }));
		await act(async () => {});
		expect(release).toHaveBeenCalled();
	});

	it("is released on stop", async () => {
		const { release } = stubWakeLock();
		await mount([row()]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await act(async () => {});
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		expect(release).toHaveBeenCalled();
	});

	it("is released on unmount", async () => {
		// The one that costs a battery: this page stays open all evening, and a
		// lock held past the last tap is never dropped by anything else.
		const { release } = stubWakeLock();
		await mount([row()]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await act(async () => {});
		expect(release).not.toHaveBeenCalled();
		cleanup();
		await act(async () => {});
		expect(release).toHaveBeenCalled();
	});

	it("works with no wakeLock API at all", async () => {
		// Safari's support is partial. A Timer whose browser has none must still
		// get a working stopwatch rather than a thrown render.
		vi.stubGlobal("navigator", { ...navigator, wakeLock: undefined });
		await mount([row()]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(3_000);
		expect(screen.getByText("0:03")).toBeTruthy();
	});

	function setVisibility(state: "visible" | "hidden") {
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => state,
		});
		document.dispatchEvent(new Event("visibilitychange"));
	}

	afterEach(() => {
		Reflect.deleteProperty(document, "visibilityState");
	});

	it("is taken again when the page comes back to visible", async () => {
		// protects=a Timer who switches apps mid-speech keeps the screen awake; fails_when=the visibilitychange listener is removed; no_claim=a real phone's screen stays on (jsdom has no wake lock)
		const { request } = stubWakeLock();
		await mount([row()]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await act(async () => {});
		expect(request).toHaveBeenCalledTimes(1);
		await act(async () => setVisibility("hidden"));
		expect(request).toHaveBeenCalledTimes(1);
		await act(async () => setVisibility("visible"));
		expect(request).toHaveBeenCalledTimes(2);
	});

	it("takes no lock on a visible event while the clock is idle or paused", async () => {
		// protects=an idle or paused clock does not hold the screen awake; fails_when=the listener is added regardless of active; no_claim=the lock is released on pause (own test above)
		const { request } = stubWakeLock();
		await mount([row()]);
		await act(async () => setVisibility("hidden"));
		await act(async () => setVisibility("visible"));
		expect(request).not.toHaveBeenCalled();
		await tap(screen.getByRole("button", { name: "Start" }));
		await act(async () => {});
		await tap(screen.getByRole("button", { name: "Pause" }));
		await act(async () => {});
		request.mockClear();
		await act(async () => setVisibility("hidden"));
		await act(async () => setVisibility("visible"));
		expect(request).not.toHaveBeenCalled();
	});

	it("takes no lock on a visible event after the clock stops, and releases the last one", async () => {
		// protects=a stopped clock does not re-lock the screen; fails_when=the listener is not removed on cleanup; no_claim=none beyond jsdom
		const { request, release } = stubWakeLock();
		await mount([row()]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await act(async () => {});
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		expect(release).toHaveBeenCalled();
		request.mockClear();
		await act(async () => setVisibility("visible"));
		expect(request).not.toHaveBeenCalled();
	});

	it("takes no lock on a visible event after unmount", async () => {
		// protects=an unmounted Timer leaves no listener behind; fails_when=cleanup does not remove the listener; no_claim=none beyond jsdom
		const { request } = stubWakeLock();
		await mount([row()]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await act(async () => {});
		cleanup();
		await act(async () => {});
		request.mockClear();
		await act(async () => setVisibility("visible"));
		expect(request).not.toHaveBeenCalled();
	});

	it("registers no visibility listener and reports no error with no wakeLock API", async () => {
		// protects=Safari without the API still gets a stopwatch and no stray listener; fails_when=a visibilitychange listener is registered before the wakeLock guard (it then dereferences navigator.wakeLock and throws, which jsdom reports on window "error" rather than rethrowing); no_claim=none beyond jsdom
		vi.stubGlobal("navigator", { ...navigator, wakeLock: undefined });
		const add = vi.spyOn(document, "addEventListener");
		const errors: unknown[] = [];
		const onError = (e: ErrorEvent) => {
			e.preventDefault();
			errors.push(e.error);
		};
		window.addEventListener("error", onError);
		try {
			await mount([row()]);
			await tap(screen.getByRole("button", { name: "Start" }));
			await act(async () => {});
			await act(async () => setVisibility("visible"));
			expect(
				add.mock.calls.filter(([type]) => type === "visibilitychange"),
			).toHaveLength(0);
			expect(errors).toEqual([]);
			await advance(3_000);
			expect(screen.getByText("0:03")).toBeTruthy();
		} finally {
			window.removeEventListener("error", onError);
			add.mockRestore();
		}
	});

	it("makes one request for two visible events before the first resolves, and releases every granted lock", async () => {
		// protects=no orphaned lock from a double visible event; fails_when=the pending guard is removed; no_claim=none beyond jsdom
		type Lock = { release: () => Promise<void> };
		const releases: ReturnType<typeof vi.fn>[] = [];
		const resolvers: Array<() => void> = [];
		const request = vi.fn(() => {
			const release = vi.fn(async () => {});
			releases.push(release);
			if (releases.length === 2) {
				return new Promise<Lock>((res) => {
					resolvers.push(() => res({ release }));
				});
			}
			return Promise.resolve<Lock>({ release });
		});
		vi.stubGlobal("navigator", { ...navigator, wakeLock: { request } });
		await mount([row()]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await act(async () => {});
		expect(request).toHaveBeenCalledTimes(1);
		await act(async () => setVisibility("visible"));
		await act(async () => setVisibility("visible"));
		expect(request).toHaveBeenCalledTimes(2);
		await act(async () => resolvers[0]());
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		expect(releases).toHaveLength(2);
		for (const r of releases) expect(r).toHaveBeenCalled();
	});

	it("survives a wakeLock request that rejects", async () => {
		// A denied lock (a hidden tab, a policy) must be silent and non-fatal.
		vi.stubGlobal("navigator", {
			...navigator,
			wakeLock: { request: vi.fn(async () => Promise.reject(new Error("no"))) },
		});
		await mount([row()]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(3_000);
		expect(screen.getByText("0:03")).toBeTruthy();
	});
});

describe("recording on stop (#730)", () => {
	it("posts the measurement, the marks and the asserted identity", async () => {
		await mount([row()], LIMITS, { slots: [slot()], recording: RECORDING });
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(371_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});

		expect(recordTiming).toHaveBeenCalledTimes(1);
		expect(vi.mocked(recordTiming).mock.calls[0][0]).toEqual({
			data: {
				meetingId: RECORDING.meetingId,
				slotId: "slot-1",
				elapsedSeconds: 371,
				// The marks the clock was JUDGED against travel with it, so the row
				// records the window in force at the time and a later agenda edit
				// cannot silently re-decide whether the speech qualified.
				marks: { green: 5, yellow: 6, red: 7 },
				actorMemberId: RECORDING.actorMemberId,
			},
		});
	});

	it("shows the recorded time and the verdict, from what the SERVER stored", async () => {
		// Not from what this render happens to hold: the mock returns a DIFFERENT
		// number from the one the clock measured, and the receipt must show the
		// server's — if the two ever differ, the stored row is the record.
		vi.mocked(recordTiming).mockResolvedValue(
			saved({ elapsedSeconds: 500, markGreen: 5, markRed: 7 }),
		);
		await mount([row()], LIMITS, { slots: [slot()], recording: RECORDING });
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(371_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		// 8:20 against a 4:30–7:30 window, and the clock said 6:11.
		expect(receipt(/^Recorded 8:20.*Over time/)).toBeTruthy();
	});

	// protects=the just-saved receipt renders the pill for the row the SERVER returned (330 s on 5/6/7 is green and Qualified); fails_when=the receipt is plain text, or is coloured from the render's marks instead of the stored row; no_claim=the verdict rule (timing-verdict tests)
	it("renders the receipt as a coloured pill from the stored row", async () => {
		vi.mocked(recordTiming).mockResolvedValue(saved({ elapsedSeconds: 330 }));
		await mount([row()], LIMITS, { slots: [slot()], recording: RECORDING });
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(371_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		const pill = receipt(/^Recorded 5:30/).querySelector("[data-timing-pill]");
		expect(pill?.className).toContain("bg-timer-green");
		expect(pill?.textContent).toContain("Qualified");
	});

	// protects=a speech-type time inside the grace (red to red+0:30) saved through the Recorded line shows the red pill, and the line is not text-success; fails_when=the line is coloured success, or the pill takes another card's colour; no_claim=the verdict rule or the thresholds (timing-band tests)
	it("shows a time within the grace as a red pill, never text-success", async () => {
		vi.mocked(recordTiming).mockResolvedValue(saved({ elapsedSeconds: 435 }));
		await mount([row()], LIMITS, { slots: [slot()], recording: RECORDING });
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(371_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		const line = receipt(/^Recorded 7:15/);
		expect(line.querySelector("[data-timing-pill]")?.className).toContain(
			"bg-timer-red",
		);
		expect(line.className).not.toContain("text-success");
		expect(line.querySelector(".text-success")).toBeNull();
	});

	// protects=a time past the grace saved through the Recorded line shows the over pill and no text-success; fails_when=the line is coloured success, or over reads as red; no_claim=the verdict rule or the thresholds (timing-band tests)
	it("shows a time past the grace as an over pill, never text-success", async () => {
		vi.mocked(recordTiming).mockResolvedValue(saved({ elapsedSeconds: 500 }));
		await mount([row()], LIMITS, { slots: [slot()], recording: RECORDING });
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(371_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		const line = receipt(/^Recorded 8:20/);
		expect(line.querySelector("[data-timing-pill]")?.className).toContain(
			"bg-timer-over",
		);
		expect(line.className).not.toContain("text-success");
		expect(line.querySelector(".text-success")).toBeNull();
	});

	it("records the STOP's reading, not a later render's", async () => {
		// The clock is stopped; time keeps passing. A record that re-measured on
		// the next tick would store whatever the render loop happened to see.
		await mount([row()], LIMITS, { slots: [slot()], recording: RECORDING });
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(9_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await advance(600_000);
		await act(async () => {});
		const payload = vi.mocked(recordTiming).mock.calls[0]?.[0] as {
			data: { elapsedSeconds: number };
		};
		expect(payload.data.elapsedSeconds).toBe(9);
	});

	it("records on STOP and on nothing else", async () => {
		// A pause is not a finished measurement.
		await mount([row()], LIMITS, { slots: [slot()], recording: RECORDING });
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(9_000);
		await tap(screen.getByRole("button", { name: "Pause" }));
		await act(async () => {});
		expect(recordTiming).not.toHaveBeenCalled();
		await tap(screen.getByRole("button", { name: "Resume" }));
		await advance(3_000);
		await act(async () => {});
		expect(recordTiming).not.toHaveBeenCalled();
	});

	it("writes nothing when the caller passed no recording context", async () => {
		// #729's ephemeral stopwatch, which is what an unidentified visitor gets.
		await mount([row()], LIMITS, { slots: [slot()] });
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(9_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		expect(recordTiming).not.toHaveBeenCalled();
		expect(screen.queryByText(/Recorded/)).toBeNull();
	});

	it("writes nothing, and explains nothing, for a viewer who may not record", async () => {
		// Silence is right here: a member who holds none of the three
		// capabilities is not being denied anything they were offered.
		await mount([row()], LIMITS, {
			slots: [slot()],
			recording: { ...RECORDING, canRecord: false },
		});
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(9_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		expect(recordTiming).not.toHaveBeenCalled();
		expect(screen.queryByText(/isn't a speech or an evaluation/)).toBeNull();
	});

	it("gives the Table Topics Master no clock at all, so nothing of theirs can be recorded", async () => {
		// protects=the Master's slot-backed row is never timed or recorded (one number for a segment of many speakers, #730); fails_when=a Start button or a recordTiming call exists for the Master's row; no_claim=the speakers' own clocks, covered under #1696
		await mount(
			[
				row({
					slotId: "ttm",
					roleKey: "table_topics_master",
					roleLabel: "Table Topics Master",
					holder: "Tomas",
				}),
			],
			LIMITS,
			{
				slots: [
					slot({ id: "ttm", isSpeakerRole: false, category: "leadership" }),
				],
				recording: RECORDING,
			},
		);
		await act(async () => {});
		expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
		expect(
			screen.queryByRole("heading", { name: "Table Topics Master" }),
		).toBeNull();
		expect(recordTiming).not.toHaveBeenCalled();
	});

	it("offers no recording for a row with no slot, and gives the ROW's reason", async () => {
		await mount(
			[row({ slotId: null, roleKey: "speaker", roleLabel: "Speakers" })],
			LIMITS,
			{
				slots: [slot()],
				recording: RECORDING,
			},
		);
		// The row's reason, NOT the role's: this one is a Speaker row, and
		// "isn't a speech or an evaluation" would be untrue as well as unhelpful.
		expect(screen.getByText(/isn't one person's turn/)).toBeTruthy();
		expect(screen.queryByText(/isn't a speech or an evaluation/)).toBeNull();
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(60_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		expect(recordTiming).not.toHaveBeenCalled();
	});

	it("shows a refusal VERBATIM and keeps the clock's reading", async () => {
		// The two server refusals mean different things — "no one speaker here"
		// and "not you" — so the surface must not flatten them into one sentence
		// of its own. And the measurement is not lost because the write was
		// refused: a Timer who thinks it is stops trusting the surface mid-meeting.
		vi.mocked(recordTiming).mockRejectedValue(
			new Error("Someone else already recorded a time for this segment."),
		);
		await mount([row()], LIMITS, { slots: [slot()], recording: RECORDING });
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(9_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		expect(
			screen.getByText(
				"Someone else already recorded a time for this segment.",
			),
		).toBeTruthy();
		expect(screen.getByText("0:09")).toBeTruthy();
	});

	it("clears the receipt on reset, so it never sits under a 0:00 clock", async () => {
		await mount([row()], LIMITS, { slots: [slot()], recording: RECORDING });
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(371_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		expect(receipt(/^Recorded /)).toBeTruthy();
		await tap(screen.getByRole("button", { name: "Reset" }));
		await act(async () => {});
		expect(queryReceipt(/^Recorded /)).toBeNull();
		expect(screen.getByText("0:00")).toBeTruthy();
	});
});

describe("Enter time (#1694)", () => {
	const OVERWRITE = "Someone else already recorded a time for this segment.";

	async function typeAndSave(text: string) {
		await tap(screen.getByRole("button", { name: "Enter time" }));
		await act(async () => {
			fireEvent.change(screen.getByRole("textbox", { name: /Time/ }), {
				target: { value: text },
			});
		});
		await tap(screen.getByRole("button", { name: "Save" }));
		await act(async () => {});
	}

	async function mountRecordable() {
		await mount([row()], LIMITS, { slots: [slot()], recording: RECORDING });
	}

	it("records a typed time from idle with the segment's marks and shows the receipt", async () => {
		// protects=a missed Start still yields a stored record; fails_when=Save does not call recordTiming once with 330 and the marks, or the receipt/clock reset is missing; no_claim=server permission floor (timings.integration.test.ts)
		vi.mocked(recordTiming).mockResolvedValue(saved({ elapsedSeconds: 330 }));
		await mountRecordable();
		await typeAndSave("5:30");
		expect(recordTiming).toHaveBeenCalledTimes(1);
		expect(recordTiming).toHaveBeenCalledWith({
			data: {
				meetingId: RECORDING.meetingId,
				slotId: "slot-1",
				elapsedSeconds: 330,
				marks: { green: 5, yellow: 6, red: 7 },
				actorMemberId: "member-1",
			},
		});
		expect(receipt(/^Recorded 5:30/)).toBeTruthy();
		expect(screen.queryByRole("textbox", { name: /Time/ })).toBeNull();
		expect(screen.getByText("0:00")).toBeTruthy();
	});

	it("records a typed time over a stopped clock's measured one", async () => {
		// protects=a Timer can correct a measured time by typing; fails_when=the control is hidden once the clock is stopped, or the typed value is not what is stored; no_claim=who may overwrite
		await mountRecordable();
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(371_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		vi.mocked(recordTiming).mockClear();
		vi.mocked(recordTiming).mockResolvedValue(saved({ elapsedSeconds: 330 }));
		await typeAndSave("5:30");
		expect(recordTiming).toHaveBeenCalledTimes(1);
		expect(recordTiming).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ elapsedSeconds: 330 }),
			}),
		);
		expect(receipt(/^Recorded 5:30/)).toBeTruthy();
		// The reset bites here: the stopped clock read 6:11 before the save.
		expect(screen.queryByText("6:11")).toBeNull();
		expect(screen.getByText("0:00")).toBeTruthy();
	});

	it("keeps the old receipt, with no Saving line, when a typed time is refused", async () => {
		// protects=a refused typed time leaves the card as it was; fails_when=the typed path shows Saving… (dropping the old receipt) or replaces it with an error; no_claim=the refusal rule itself
		await mountRecordable();
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(371_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		expect(receipt(/^Recorded 6:11/)).toBeTruthy();
		let reject: (e: Error) => void = () => {};
		vi.mocked(recordTiming).mockImplementation(
			() =>
				new Promise((_, r) => {
					reject = r;
				}),
		);
		await tap(screen.getByRole("button", { name: "Enter time" }));
		await act(async () => {
			fireEvent.change(screen.getByRole("textbox", { name: /Time/ }), {
				target: { value: "5:30" },
			});
		});
		await tap(screen.getByRole("button", { name: "Save" }));
		expect(screen.queryByText("Saving…")).toBeNull();
		await act(async () => {
			reject(new Error(OVERWRITE));
		});
		expect(screen.getByText(OVERWRITE)).toBeTruthy();
		expect(receipt(/^Recorded 6:11/)).toBeTruthy();
		expect(screen.queryByText("Saving…")).toBeNull();
	});

	it("gives a non-Error failure a message that does not claim the clock shows the time", async () => {
		// protects=the typed path's fallback copy is true; fails_when=the fallback mentions the clock; no_claim=Error messages
		vi.mocked(recordTiming).mockRejectedValue("boom");
		await mountRecordable();
		await typeAndSave("5:30");
		expect(
			screen.getByText("Couldn't save that time. Try again."),
		).toBeTruthy();
	});

	it.each([
		"75",
		"abc",
		"",
		"0:00",
	])("refuses %j with an inline error and sends nothing", async (text) => {
		// protects=no junk or zero time reaches the stored record; fails_when=any call to recordTiming, or no inline hint; no_claim=server-side validation
		await mountRecordable();
		await typeAndSave(text);
		expect(recordTiming).not.toHaveBeenCalled();
		expect(screen.getByText("Type a time like 5:30")).toBeTruthy();
	});

	it("renders no Enter time control on a row that is not recordable", async () => {
		// protects=the affordance never outruns what the server would accept; fails_when=a control shows on a Table Topics or slot-less row; no_claim=the explanatory copy for those rows
		await mount(
			[
				row(),
				row({
					slotId: "ttm",
					roleKey: "table_topics_master",
					roleLabel: "Table Topics",
				}),
				row({ slotId: null, roleLabel: "Speakers" }),
			],
			LIMITS,
			{
				slots: [
					slot(),
					slot({ id: "ttm", isSpeakerRole: false, category: "leadership" }),
				],
				recording: RECORDING,
			},
		);
		// Only the first row is recordable: exactly one control of three.
		expect(screen.getAllByRole("button", { name: "Enter time" })).toHaveLength(
			1,
		);
	});

	it("renders no Enter time control when the viewer may not record", async () => {
		// protects=a read-only viewer is offered nothing to write; fails_when=a control shows with canRecord false; no_claim=silence copy for such a viewer
		await mount([row()], LIMITS, {
			slots: [slot()],
			recording: { ...RECORDING, canRecord: false },
		});
		expect(screen.queryByRole("button", { name: "Enter time" })).toBeNull();
	});

	it("hides the control while the clock is running or paused", async () => {
		// protects=a typed time cannot race a live measurement; fails_when=the control shows in running or paused; no_claim=what happens on Stop
		await mountRecordable();
		expect(screen.getByRole("button", { name: "Enter time" })).toBeTruthy();
		await tap(screen.getByRole("button", { name: "Start" }));
		expect(screen.queryByRole("button", { name: "Enter time" })).toBeNull();
		await tap(screen.getByRole("button", { name: "Pause" }));
		expect(screen.queryByRole("button", { name: "Enter time" })).toBeNull();
	});

	it("Cancel closes the editor and sends nothing; Start closes it too", async () => {
		// protects=backing out never writes; fails_when=Cancel or Start leaves the editor open or calls recordTiming; no_claim=the typed text is remembered
		await mountRecordable();
		await tap(screen.getByRole("button", { name: "Enter time" }));
		await tap(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByRole("textbox", { name: /Time/ })).toBeNull();
		await tap(screen.getByRole("button", { name: "Enter time" }));
		await tap(screen.getByRole("button", { name: "Start" }));
		expect(screen.queryByRole("textbox", { name: /Time/ })).toBeNull();
		expect(recordTiming).not.toHaveBeenCalled();
	});

	it("keeps the editor open under the server's refusal, and a double tap sends one call", async () => {
		// protects=a refusal is shown verbatim without losing the typed time, and one tap is one POST; fails_when=the editor closes, the message is missing, or Save is enabled while the first call is pending; no_claim=the refusal rule itself
		let reject: (e: Error) => void = () => {};
		vi.mocked(recordTiming).mockImplementation(
			() =>
				new Promise((_, r) => {
					reject = r;
				}),
		);
		await mountRecordable();
		await tap(screen.getByRole("button", { name: "Enter time" }));
		await act(async () => {
			fireEvent.change(screen.getByRole("textbox", { name: /Time/ }), {
				target: { value: "5:30" },
			});
		});
		const save = screen.getByRole("button", { name: "Save" });
		await tap(save);
		expect((save as HTMLButtonElement).disabled).toBe(true);
		await tap(save);
		expect(recordTiming).toHaveBeenCalledTimes(1);
		await act(async () => {
			reject(new Error(OVERWRITE));
		});
		expect(screen.getByText(OVERWRITE)).toBeTruthy();
		expect(screen.getByRole("textbox", { name: /Time/ })).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
				.disabled,
		).toBe(false);
		expect(queryReceipt(/^Recorded /)).toBeNull();
	});
});

describe("StrictMode", () => {
	it("sends ONE POST per Stop, even when React double-invokes", async () => {
		// THE BUG THIS EXISTS FOR. The record used to be fired from inside
		// `setStates((prev) => …)`. A state updater must be pure: StrictMode
		// double-invokes them and a concurrent render can replay them, so one Stop
		// sent TWO `recordTiming` POSTs — a duplicated measurement of a real
		// speech, stored under the same slot and therefore invisible afterwards.
		//
		// Every other case in this file renders OUTSIDE StrictMode, so a
		// `toHaveBeenCalledTimes(1)` there passes on the broken code. This one is
		// the only assertion that can fail on it, which is why it renders the
		// whole surface a second way rather than asserting the fix's shape.
		await mount([row()], LIMITS, {
			slots: [slot()],
			recording: RECORDING,
			strict: true,
		});
		await tap(screen.getAllByRole("button", { name: "Start" })[0]);
		await advance(371_000);
		await tap(screen.getAllByRole("button", { name: "Stop" })[0]);
		await act(async () => {});
		expect(recordTiming).toHaveBeenCalledTimes(1);
	});

	it("keeps one clock per segment under a double-invoked render", async () => {
		// The other half: a reducer run from a doubled updater would advance the
		// clock twice per tap. The ref this now writes from is only touched by the
		// event handler, which React never doubles.
		await mount([row()], LIMITS, {
			slots: [slot()],
			recording: RECORDING,
			strict: true,
		});
		await tap(screen.getAllByRole("button", { name: "Start" })[0]);
		await advance(9_000);
		expect(screen.getAllByText("0:09").length).toBeGreaterThan(0);
	});
});

describe("Table Topics speakers on the Timer (#1696)", () => {
	const TT_ROW = row({
		roleLabel: "Table Topics Master",
		holder: "Tomas",
		roleKey: "table_topics_master",
		slotId: "ttm-slot",
		marks: { green: 1, yellow: 1.5, red: 2 },
	});
	const TT_SLOTS = [
		slot({ id: "ttm-slot", isSpeakerRole: false, category: "leadership" }),
	];
	const ANN = {
		id: "speaker-ann",
		name: "Ann Speaker",
		memberId: "member-ann",
		guestId: null,
		timing: null,
	};

	it("lists the speakers under the Table Topics card and records each against its own id", async () => {
		// protects=a speaker's clock records with the speaker id (no slotId) and the TT marks; fails_when=the speaker's clock posts a slotId, no subject, or another speaker's id; no_claim=the server's meeting scope
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue({
			speakers: [ANN],
			candidates: { members: [], guests: [] },
		});
		vi.mocked(recordTiming).mockResolvedValue(
			saved({
				slotId: null,
				tableTopicsSpeakerId: "speaker-ann",
				roleName: "Table Topics",
				elapsedSeconds: 151,
				markGreen: 1,
				markYellow: 1.5,
				markRed: 2,
				windowMinSeconds: 60,
				windowMaxSeconds: 120,
			}),
		);
		await mount([TT_ROW], LIMITS, { slots: TT_SLOTS, recording: RECORDING });
		await act(async () => {});
		const panel = screen.getByRole("region", { name: "Table Topics" });
		expect(within(panel).getByText("Ann Speaker")).toBeTruthy();

		await tap(within(panel).getByRole("button", { name: "Start" }));
		await advance(151_000);
		await tap(within(panel).getByRole("button", { name: "Stop" }));
		await act(async () => {});

		expect(recordTiming).toHaveBeenCalledTimes(1);
		expect(vi.mocked(recordTiming).mock.calls[0][0]).toEqual({
			data: {
				meetingId: RECORDING.meetingId,
				tableTopicsSpeakerId: "speaker-ann",
				elapsedSeconds: 151,
				marks: { green: 1, yellow: 1.5, red: 2 },
				actorMemberId: RECORDING.actorMemberId,
			},
		});
		// The receipt judges by the stored WINDOW: 151s on 1:00-2:00 is over (2:30 is the last qualifying second).
		const pill = receipt(/^Recorded 2:31/).querySelector("[data-timing-pill]");
		expect(pill?.className).toContain("bg-timer-over");
		expect(pill?.textContent).toContain("Over time");
	});

	// protects=the Timer's "Already recorded" line is coloured from the window STORED on the row (1:00-2:00: 2:15 is red and Qualified), not the club's current limits (1:00-2:30, where 2:15 would be yellow); fails_when=the line reads the club's limits, drops the window, or renders no pill; no_claim=the server read (timings.integration.test.ts)
	it("colours Already recorded from the stored window, not the club's limits", async () => {
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue({
			speakers: [
				{
					...ANN,
					timing: {
						elapsedSeconds: 135,
						windowMinSeconds: 60,
						windowMaxSeconds: 120,
					},
				},
			],
			candidates: { members: [], guests: [] },
		});
		await mount([TT_ROW], LIMITS, { slots: TT_SLOTS, recording: RECORDING });
		await act(async () => {});
		const panel = screen.getByRole("region", { name: "Table Topics" });
		const line = within(panel).getByText(/Already recorded/);
		const pill = line.querySelector("[data-timing-pill]");
		expect(pill?.className).toContain("bg-timer-red");
		expect(pill?.textContent).toContain("Qualified");
		expect(line.textContent).toContain("2:15");
	});

	// protects=an older cached speakers response with no window renders the outline "No window set" pill; fails_when=undefined windows throw or get coloured from the club's limits; no_claim=the server read
	it("reads an Already recorded row with no stored window as No window set", async () => {
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue({
			speakers: [{ ...ANN, timing: { elapsedSeconds: 135 } }],
			candidates: { members: [], guests: [] },
		});
		await mount([TT_ROW], LIMITS, { slots: TT_SLOTS, recording: RECORDING });
		await act(async () => {});
		const panel = screen.getByRole("region", { name: "Table Topics" });
		const pill = within(panel)
			.getByText(/Already recorded/)
			.querySelector("[data-timing-pill]");
		expect(pill?.getAttribute("data-timing-pill")).toBe("none");
		expect(pill?.textContent).toContain("No window set");
	});

	it("adds a club member from their chip, with a client id, then shows them", async () => {
		// protects=a member chip posts one member subject with a client-minted uuid and refreshes the list; fails_when=no id is sent (a retry would add twice) or the list is not refreshed; no_claim=the server's cap and gates
		vi.mocked(listTableTopicsSpeakersForTimerFn)
			.mockResolvedValueOnce({
				speakers: [],
				candidates: {
					members: [
						{ id: "member-ann", name: "Ann Speaker", roleTonight: null },
					],
					guests: [],
				},
			})
			.mockResolvedValue({
				speakers: [ANN],
				candidates: { members: [], guests: [] },
			});
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockResolvedValue({
			id: "speaker-ann",
		});
		await mount([TT_ROW], LIMITS, { slots: TT_SLOTS, recording: RECORDING });
		await act(async () => {});
		await tap(screen.getByRole("button", { name: "Ann Speaker" }));
		await act(async () => {});

		expect(addTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(1);
		expect(vi.mocked(addTableTopicsSpeakerAsTimerFn).mock.calls[0][0]).toEqual({
			data: {
				meetingId: RECORDING.meetingId,
				id: expect.stringMatching(/^[0-9a-f-]{36}$/),
				actorMemberId: RECORDING.actorMemberId,
				memberId: "member-ann",
			},
		});
		const panel = screen.getByRole("region", { name: "Table Topics" });
		expect(within(panel).getByText("Ann Speaker")).toBeTruthy();
	});

	it("adds a new guest by NAME ONLY, with both client ids", async () => {
		// protects=a new guest posts a trimmed name and newGuestId and nothing else; fails_when=an email/phone field appears or newGuestId is missing; no_claim=server-side strictness
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockResolvedValue({
			id: "speaker-new",
		});
		await mount([TT_ROW], LIMITS, { slots: TT_SLOTS, recording: RECORDING });
		await act(async () => {});
		expect(screen.queryByLabelText(/email|phone/i)).toBeNull();
		await act(async () => {
			fireEvent.change(screen.getByLabelText("New guest name"), {
				target: { value: "  Nia New " },
			});
		});
		await tap(screen.getByRole("button", { name: "Add" }));
		await act(async () => {});
		const data = (
			vi.mocked(addTableTopicsSpeakerAsTimerFn).mock.calls[0][0] as {
				data: Record<string, unknown>;
			}
		).data;
		expect(data.newGuest).toEqual({ name: "Nia New" });
		expect(data.newGuestId).toMatch(/^[0-9a-f-]{36}$/);
		expect(data.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(Object.keys(data).sort()).toEqual([
			"actorMemberId",
			"id",
			"meetingId",
			"newGuest",
			"newGuestId",
		]);
	});

	it("shows the server's refusal and keeps the form, retrying with the SAME ids", async () => {
		// protects=a refused add (the 21st) is shown and a retry replays the same ids; fails_when=the error is swallowed or fresh ids are minted per attempt; no_claim=the cap itself
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockRejectedValue(
			new Error("This meeting already has 20 Table Topics speakers."),
		);
		await mount([TT_ROW], LIMITS, { slots: TT_SLOTS, recording: RECORDING });
		await act(async () => {});
		await act(async () => {
			fireEvent.change(screen.getByLabelText("New guest name"), {
				target: { value: "Nia" },
			});
		});
		await tap(screen.getByRole("button", { name: "Add" }));
		await act(async () => {});
		expect(screen.getByText(/already has 20/)).toBeTruthy();
		await tap(screen.getByRole("button", { name: "Add" }));
		await act(async () => {});
		const [a, b] = vi
			.mocked(addTableTopicsSpeakerAsTimerFn)
			.mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data);
		expect(b.id).toBe(a.id);
		expect(b.newGuestId).toBe(a.newGuestId);
	});

	it("is hidden, and never fetched, when the viewer cannot record", async () => {
		// protects=a viewer with no capability sees no speakers list and triggers no list call; fails_when=the panel renders or the list fn is called for !canRecord; no_claim=server-side refusal for a hand-made call
		await mount([TT_ROW], LIMITS, {
			slots: TT_SLOTS,
			recording: { ...RECORDING, canRecord: false },
		});
		await act(async () => {});
		expect(screen.queryByLabelText("New guest name")).toBeNull();
		expect(listTableTopicsSpeakersForTimerFn).not.toHaveBeenCalled();
	});
});

// #1791: a failed save can be sent again, and a late response cannot land on a
// card that has moved on.
describe("retrying a failed save, and late responses (#1791)", () => {
	const REFUSED = "Couldn't reach the server.";

	/** A save the test settles by hand. */
	function deferred<T>() {
		let resolve: (v: T) => void = () => {};
		let reject: (e: unknown) => void = () => {};
		const promise = new Promise<T>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		return { promise, resolve, reject };
	}

	async function mountRecordable() {
		await mount([row()], LIMITS, { slots: [slot()], recording: RECORDING });
	}

	async function runAndStop(ms = 61_000) {
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(ms);
		await tap(screen.getByRole("button", { name: "Stop" }));
	}

	async function typeAndSave(text: string) {
		await tap(screen.getByRole("button", { name: "Enter time" }));
		await act(async () => {
			fireEvent.change(screen.getByRole("textbox", { name: /Time/ }), {
				target: { value: text },
			});
		});
		await tap(screen.getByRole("button", { name: "Save" }));
	}

	it("offers Try again after a failed save", async () => {
		// protects=a failed Stop save shows its message and a Try again button; fails_when=the button is missing or the message is dropped; no_claim=the stored row
		vi.mocked(recordTiming).mockRejectedValue(new Error(REFUSED));
		await mountRecordable();
		await runAndStop();
		await act(async () => {});
		expect(screen.getByText(REFUSED)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
	});

	it("resends the same time, subject and marks, even after the marks changed", async () => {
		// protects=a retry carries the first request's elapsedSeconds, subject and marks; fails_when=the retry reads the segment's current marks, re-measures, or omits the subject; no_claim=the server's overwrite rules
		vi.mocked(recordTiming).mockRejectedValueOnce(new Error(REFUSED));
		let setRows: (r: AgendaRow[]) => void = () => {};
		function Harness() {
			const [rows, set] = useState([row()]);
			setRows = set;
			return (
				<MeetingTimer
					when="Tuesday, September 15, 2026"
					backHref="/club/harbor-city/meeting/2026-09-15/me"
					rows={rows}
					tableTopicsLimits={LIMITS}
					slots={[slot()]}
					recording={RECORDING}
				/>
			);
		}
		await renderUnderMemoryRouter(<Harness />);
		vi.useFakeTimers({ shouldAdvanceTime: false });
		clock = T0;
		vi.setSystemTime(new Date(T0));
		await runAndStop();
		await act(async () => {});
		await act(async () => {
			setRows([row({ marks: { green: 1, yellow: 2, red: 3 } })]);
		});
		await tap(screen.getByRole("button", { name: "Try again" }));
		await act(async () => {});
		expect(recordTiming).toHaveBeenCalledTimes(2);
		const [first, second] = vi.mocked(recordTiming).mock.calls;
		expect(second?.[0]).toEqual(first?.[0]);
		expect(second?.[0]?.data).toMatchObject({
			slotId: "slot-1",
			elapsedSeconds: 61,
			marks: { green: 5, yellow: 6, red: 7 },
		});
	});

	it("shows Saving while the retry is in flight, then the receipt with no button", async () => {
		// protects=a resolved retry replaces the error with the saved line; fails_when=the error or button survives, or no Saving shows during the retry; no_claim=the stored row
		vi.mocked(recordTiming).mockRejectedValueOnce(new Error(REFUSED));
		await mountRecordable();
		await runAndStop();
		await act(async () => {});
		const retry = deferred<ReturnType<typeof saved>>();
		vi.mocked(recordTiming).mockReturnValueOnce(retry.promise);
		await tap(screen.getByRole("button", { name: "Try again" }));
		expect(screen.getByText("Saving…")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
		await act(async () => {
			retry.resolve(saved({ elapsedSeconds: 61 }));
		});
		expect(receipt(/^Recorded 1:01/)).toBeTruthy();
		expect(screen.queryByText(REFUSED)).toBeNull();
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
	});

	it("shows the error and the button again when the retry also fails", async () => {
		// protects=a second failure is retryable too; fails_when=the card sticks on Saving or loses the button after a failed retry; no_claim=backoff
		vi.mocked(recordTiming).mockRejectedValue(new Error(REFUSED));
		await mountRecordable();
		await runAndStop();
		await act(async () => {});
		await tap(screen.getByRole("button", { name: "Try again" }));
		await act(async () => {});
		expect(recordTiming).toHaveBeenCalledTimes(2);
		expect(screen.getByText(REFUSED)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
	});

	it("retries a Table Topics speaker against that speaker's subject", async () => {
		// protects=a speaker's failed save is retryable and resends the speaker id; fails_when=no button on the speaker's card or the retry posts a slotId; no_claim=the server's time window
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue({
			speakers: [
				{
					id: "speaker-ann",
					name: "Ann Speaker",
					memberId: "member-ann",
					guestId: null,
					timing: null,
				},
			],
			candidates: { members: [], guests: [] },
		});
		vi.mocked(recordTiming).mockRejectedValueOnce(new Error(REFUSED));
		await mount(
			[
				row({
					roleKey: "table_topics_master",
					slotId: "ttm-slot",
					marks: { green: 1, yellow: 1.5, red: 2 },
				}),
			],
			LIMITS,
			{
				slots: [
					slot({
						id: "ttm-slot",
						isSpeakerRole: false,
						category: "leadership",
					}),
				],
				recording: RECORDING,
			},
		);
		await act(async () => {});
		const panel = screen.getByRole("region", { name: "Table Topics" });
		await tap(within(panel).getByRole("button", { name: "Start" }));
		await advance(90_000);
		await tap(within(panel).getByRole("button", { name: "Stop" }));
		await act(async () => {});
		await tap(within(panel).getByRole("button", { name: "Try again" }));
		await act(async () => {});
		expect(recordTiming).toHaveBeenCalledTimes(2);
		const [first, second] = vi.mocked(recordTiming).mock.calls;
		expect(second?.[0]).toEqual(first?.[0]);
		expect(second?.[0]?.data).toMatchObject({
			tableTopicsSpeakerId: "speaker-ann",
			elapsedSeconds: 90,
		});
		expect(second?.[0]?.data).not.toHaveProperty("slotId");
	});

	it("shows a refused typed time in the editor with no Try again button", async () => {
		// protects=a typed refusal stays in the editor and adds no retry; fails_when=the refusal reaches the card as an error with a button; no_claim=the saved-receipt case (covered in the Enter time block)
		vi.mocked(recordTiming).mockRejectedValue(new Error(REFUSED));
		await mountRecordable();
		await typeAndSave("5:30");
		await act(async () => {});
		expect(screen.getByText(REFUSED)).toBeTruthy();
		expect(screen.getByRole("textbox", { name: /Time/ })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
	});

	it("ignores a save that resolves after Reset", async () => {
		// protects=a response for a reset card lands nowhere; fails_when=the saved line appears after Reset; no_claim=the stored row
		await mountRecordable();
		const pending = deferred<ReturnType<typeof saved>>();
		vi.mocked(recordTiming).mockReturnValueOnce(pending.promise);
		await runAndStop();
		await tap(screen.getByRole("button", { name: "Reset" }));
		await act(async () => {
			pending.resolve(saved({ elapsedSeconds: 61 }));
		});
		expect(queryReceipt(/^Recorded /)).toBeNull();
		expect(screen.queryByText("Saving…")).toBeNull();
	});

	it("ignores a first save's failure once the card was re-measured", async () => {
		// protects=an old rejection cannot put an error on a newer measurement; fails_when=the first request's error (or its retry) shows while the second save is pending; no_claim=which of the two saves the server keeps
		await mountRecordable();
		const first = deferred<ReturnType<typeof saved>>();
		const second = deferred<ReturnType<typeof saved>>();
		vi.mocked(recordTiming)
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);
		await runAndStop();
		await tap(screen.getByRole("button", { name: "Reset" }));
		await runAndStop();
		await act(async () => {
			first.reject(new Error(REFUSED));
		});
		expect(screen.queryByText(REFUSED)).toBeNull();
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
		expect(screen.getByText("Saving…")).toBeTruthy();
	});

	it("does not apply a typed save that resolves after Start", async () => {
		// protects=a typed time cannot reset a running clock or paint a receipt once the card moved on; fails_when=the clock stops running or the typed receipt appears; no_claim=whether the typed row was stored
		await mountRecordable();
		const pending = deferred<ReturnType<typeof saved>>();
		vi.mocked(recordTiming).mockReturnValueOnce(pending.promise);
		await typeAndSave("5:30");
		await tap(screen.getByRole("button", { name: "Start" }));
		await act(async () => {
			pending.resolve(saved({ elapsedSeconds: 330 }));
		});
		expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
		expect(queryReceipt(/^Recorded /)).toBeNull();
	});

	it("lets a Stop's save land after a typed time was refused", async () => {
		// protects=a refused typed time does not strand the Stop's pending save; fails_when=the card stays on Saving… or drops the Stop's receipt; no_claim=the typed refusal copy
		await mountRecordable();
		const stop = deferred<ReturnType<typeof saved>>();
		vi.mocked(recordTiming).mockReturnValueOnce(stop.promise);
		await runAndStop();
		vi.mocked(recordTiming).mockRejectedValueOnce(new Error(REFUSED));
		await typeAndSave("5:30");
		await act(async () => {});
		expect(screen.getByText(REFUSED)).toBeTruthy();
		await act(async () => {
			stop.resolve(saved({ elapsedSeconds: 61 }));
		});
		expect(receipt(/^Recorded 1:01/)).toBeTruthy();
		expect(screen.queryByText("Saving…")).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Sections (#1897)
// ---------------------------------------------------------------------------

const GSLOTS = [
	slot({ id: "sp1", isSpeakerRole: true, category: "speaker" }),
	slot({ id: "sp2", isSpeakerRole: true, category: "speaker" }),
	slot({ id: "ttm", isSpeakerRole: false, category: "leadership" }),
	slot({ id: "ev1", isSpeakerRole: false, category: "evaluator" }),
	slot({ id: "ev2", isSpeakerRole: false, category: "evaluator" }),
	slot({ id: "ge", isSpeakerRole: false, category: "leadership" }),
];
const TT_MARKS = { green: 1, yellow: 1.5, red: 2 };
const sp = (n: number) =>
	row({ slotId: `sp${n}`, roleLabel: `Speaker ${n}`, holder: `S${n}` });
const ev = (n: number) =>
	row({
		slotId: `ev${n}`,
		roleKey: "evaluator",
		roleLabel: `Evaluator ${n}`,
		holder: `E${n}`,
	});
const ttm = (over: Partial<AgendaRow> = {}) =>
	row({
		slotId: "ttm",
		roleKey: "table_topics_master",
		roleLabel: "Table Topics Master",
		holder: "Tomas",
		marks: TT_MARKS,
		...over,
	});
const sectionNames = () =>
	screen
		.getAllByRole("region")
		.map((r) => r.getAttribute("aria-labelledby"))
		.map((id) => document.getElementById(id ?? "")?.textContent);

describe("buildTimerSegments — group (#1897)", () => {
	const g = (rows: AgendaRow[]) =>
		buildTimerSegments(rows, GSLOTS).map((s) => s.group);

	it("groups a speaker slot, an evaluator slot and the Table Topics row", () => {
		// protects=each slot kind lands in its section; fails_when=a speech, evaluation or TT row gets another group; no_claim=rendering
		expect(g([sp(1), ev(1), ttm()])).toEqual([
			"speeches",
			"evaluations",
			"tableTopics",
		]);
	});

	it("groups a slot-less row and a leadership slot as other, and a slot-less TT row as tableTopics", () => {
		// protects=the fallback and rule 1 beating rule 4; fails_when=a slot-less TT row falls to other, or leadership gets a section of its own; no_claim=rendering
		expect(
			g([
				row({ slotId: null, roleKey: null, roleLabel: "Break" }),
				row({ slotId: "ge", roleKey: "general_evaluator", roleLabel: "GE" }),
				ttm({ slotId: null }),
			]),
		).toEqual(["other", "other", "tableTopics"]);
	});

	it("groups no slot as other when the caller passed no slots", () => {
		// protects=#729's slot-less call still yields a group; fails_when=group is undefined; no_claim=rendering
		expect(buildTimerSegments([sp(1)]).map((s) => s.group)).toEqual(["other"]);
	});

	it("groups a Speaker renamed Presenter by its column, not its label", () => {
		// protects=grouping reads isSpeakerRole; fails_when=it matches roleLabel Speaker; no_claim=other renamed roles
		expect(
			g([row({ slotId: "sp1", roleLabel: "Presenter", holder: "P" })]),
		).toEqual(["speeches"]);
	});

	it("groups an Evaluator renamed Feedback Giver by its column, not its label", () => {
		// protects=grouping reads category evaluator; fails_when=it matches roleLabel Evaluator; no_claim=other renamed roles
		expect(
			g([
				row({
					slotId: "ev1",
					roleKey: "evaluator",
					roleLabel: "Feedback Giver",
				}),
			]),
		).toEqual(["evaluations"]);
	});
});

describe("Timer sections (#1897)", () => {
	it("renders Prepared speeches, Table Topics and Evaluations, in that order", async () => {
		// protects=one section per group with a clock per speech/evaluation and none for the Master; fails_when=sections are missing, merged or misordered; no_claim=the speaker list
		await mount([sp(1), sp(2), ttm(), ev(1), ev(2)], LIMITS, {
			slots: GSLOTS,
			recording: RECORDING,
		});
		await act(async () => {});
		expect(sectionNames()).toEqual([
			"Prepared speeches",
			"Table Topics",
			"Evaluations",
		]);
		const speeches = screen.getByRole("region", { name: "Prepared speeches" });
		expect(
			within(speeches).getAllByRole("button", { name: "Start" }),
		).toHaveLength(2);
		const evals = screen.getByRole("region", { name: "Evaluations" });
		expect(
			within(evals).getAllByRole("button", { name: "Start" }),
		).toHaveLength(2);
		expect(screen.getByText("Run by Tomas")).toBeTruthy();
	});

	it("puts Table Topics first when the run sheet does", async () => {
		// protects=section order follows the run sheet; fails_when=sections use a fixed order; no_claim=order within a section
		await mount([ttm(), sp(1), ev(1)], LIMITS, { slots: GSLOTS });
		expect(sectionNames()).toEqual([
			"Table Topics",
			"Prepared speeches",
			"Evaluations",
		]);
	});

	it("renders no Table Topics section without a Table Topics row", async () => {
		// protects=no empty section; fails_when=a Table Topics heading shows with no TT row; no_claim=the empty-agenda message
		await mount([sp(1)], LIMITS, { slots: GSLOTS });
		expect(sectionNames()).toEqual(["Prepared speeches"]);
	});

	it("keeps the empty message when nothing has marks", async () => {
		// protects=the existing empty state; fails_when=sections replace it; no_claim=anything else
		await mount([row({ marks: null })], LIMITS, { slots: GSLOTS });
		expect(
			screen.getByText(/Nothing on this agenda has timing marks/),
		).toBeTruthy();
		expect(screen.queryAllByRole("region")).toHaveLength(0);
	});

	it("files a slot-less row and a leadership slot under Other timed segments", async () => {
		// protects=the fallback section; fails_when=these rows vanish or join speeches; no_claim=their ordering
		await mount(
			[
				row({ slotId: null, roleKey: null, roleLabel: "Break", holder: null }),
				row({ slotId: "ge", roleKey: "general_evaluator", roleLabel: "GE" }),
			],
			LIMITS,
			{ slots: GSLOTS },
		);
		expect(sectionNames()).toEqual(["Other timed segments"]);
		const other = screen.getByRole("region", { name: "Other timed segments" });
		expect(
			within(other).getAllByRole("button", { name: "Start" }),
		).toHaveLength(2);
	});

	it.each([
		["recording", RECORDING],
		["not recording", undefined],
	])("shows no Master clock with two marked Table Topics rows, %s", async (_label, recording) => {
		// protects=no clock titled with the Master's label or holder; fails_when=a second TT row gets a clock; no_claim=speaker clocks
		await mount([ttm(), ttm({ slotId: "ttm2", holder: "Zed" })], LIMITS, {
			slots: GSLOTS,
			recording,
		});
		await act(async () => {});
		expect(
			screen.queryByRole("heading", { name: "Table Topics Master" }),
		).toBeNull();
		expect(screen.queryByText("Zed")).toBeNull();
		// The section itself still renders, so the two nulls above are not
		// just a vanished section.
		expect(screen.getByRole("region", { name: "Table Topics" })).toBeTruthy();
	});

	it("shows one read-only clock and no add control when the viewer cannot record", async () => {
		// protects=a reader can still time someone, with nothing to save; fails_when=more than one clock, a different title or an Add control; no_claim=the marks
		await mount([ttm()], LIMITS, {
			slots: GSLOTS,
			recording: { ...RECORDING, canRecord: false },
		});
		const tt = screen.getByRole("region", { name: "Table Topics" });
		expect(
			within(tt).getAllByRole("heading", {
				name: "Table Topics speaker",
				level: 3,
			}),
		).toHaveLength(1);
		expect(within(tt).getAllByRole("button", { name: "Start" })).toHaveLength(
			1,
		);
		expect(within(tt).queryByLabelText("New guest name")).toBeNull();
		await tap(within(tt).getByRole("button", { name: "Start" }));
		await advance(60_000);
		await tap(within(tt).getByRole("button", { name: "Stop" }));
		await act(async () => {});
		expect(recordTiming).not.toHaveBeenCalled();
	});

	it("says there is no Master yet when the row has no holder", async () => {
		// protects=the null-holder line; fails_when=it reads Run by null; no_claim=the marks
		await mount([ttm({ holder: null })], LIMITS, { slots: GSLOTS });
		expect(screen.getByText("No Table Topics Master yet")).toBeTruthy();
	});

	it.each([
		["with the club's limits", LIMITS],
		// Limits that differ from the marks window (1:00-2:30): a marks line
		// recomputed from the limits would print 0:30-1:30 and fail.
		[
			"with limits that differ from the marks",
			{ minSeconds: 30, maxSeconds: 90 },
		],
		["without limits", { minSeconds: 0, maxSeconds: 0 }],
	])("prints the pre-change marks line, %s", async (_label, limits) => {
		// protects=the section's own marks line (before any clock) is the string the base card printed; fails_when=the line is dropped or the window recomputed from limits; no_claim=the clock's band. Verified against the base timer-clock.tsx card markup, whose window came from qualifyingWindowForMarks(marks, kind) alone.
		// Recording with no speakers: no clock in the section, so the only marks
		// text in the region is the section's own line.
		await mount([ttm()], limits, { slots: GSLOTS, recording: RECORDING });
		await act(async () => {});
		const tt = screen.getByRole("region", { name: "Table Topics" });
		const line = "Green 1:00 · Yellow 1:30 · Red 2:00 · Qualifies 1:00–2:30";
		expect(tt.textContent?.split(line).length).toBe(2);
	});

	it("titles each Table Topics speaker's clock with the name and Table Topics speaker as subtitle, under the section heading", async () => {
		// protects=speaker clock title, subtitle and heading level h3; fails_when=subtitle is the holder/blank or clocks are h2 siblings of the section; no_claim=recording
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue({
			speakers: [
				{
					id: "speaker-ann",
					name: "Ann Speaker",
					memberId: "member-ann",
					guestId: null,
					timing: null,
				},
			],
			candidates: { members: [], guests: [] },
		});
		await mount([ttm()], LIMITS, { slots: GSLOTS, recording: RECORDING });
		await act(async () => {});
		const tt = screen.getByRole("region", { name: "Table Topics" });
		expect(
			within(tt).getByRole("heading", { name: "Ann Speaker", level: 3 }),
		).toBeTruthy();
		expect(within(tt).getByText("Table Topics speaker")).toBeTruthy();
		expect(
			within(tt).getByRole("heading", { name: "Table Topics", level: 2 }),
		).toBeTruthy();
	});
});

describe("Table Topics speaker chips and the new-guest field (#1898)", () => {
	const TT_ROW = row({
		roleLabel: "Table Topics Master",
		holder: "Tomas",
		roleKey: "table_topics_master",
		slotId: "ttm-slot",
		marks: { green: 1, yellow: 1.5, red: 2 },
	});
	const TT_SLOTS = [
		slot({ id: "ttm-slot", isSpeakerRole: false, category: "leadership" }),
	];
	const speakerOf = (
		name: string,
		memberId: string | null = null,
		guestId: string | null = null,
	) => ({
		id: `sp-${name}`,
		name,
		memberId,
		guestId,
		timing: null,
	});
	const mem = (name: string, roleTonight: string | null = null) => ({
		id: `m-${name}`,
		name,
		roleTonight,
	});
	const list = (
		speakers: ReturnType<typeof speakerOf>[],
		members: ReturnType<typeof mem>[],
		guests: { id: string; name: string }[] = [],
	) => ({ speakers, candidates: { members, guests } });
	const deferred = <T,>() => {
		let resolve!: (v: T) => void;
		let reject!: (e: unknown) => void;
		const promise = new Promise<T>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		return { promise, resolve, reject };
	};
	const mountTT = async () => {
		await mount([TT_ROW], LIMITS, { slots: TT_SLOTS, recording: RECORDING });
		await act(async () => {});
		return screen.getByRole("region", { name: "Table Topics" });
	};
	const NAMES13 = [
		"Ana",
		"Dan",
		"Bo",
		"Cy",
		"Di",
		"Ed",
		"Flo",
		"Gil",
		"Hu",
		"Ivy",
		"Jo",
		"Kit",
		"Lee",
	];
	const chipNames = (panel: HTMLElement) =>
		within(panel)
			.getAllByRole("list", { name: "Add a speaker" })
			.flatMap((l) =>
				within(l)
					.getAllByRole("button")
					.map((b) => b.textContent?.trim()),
			);
	const callData = (n: number) =>
		(
			vi.mocked(addTableTopicsSpeakerAsTimerFn).mock.calls[n][0] as {
				data: Record<string, unknown>;
			}
		).data;

	it("orders chips guests, then members without a role, then members with a role", async () => {
		// protects=10 candidates read as 3 guests, 5 role-less members, then 2 members showing their role; fails_when=a group keeps the order it arrived in instead of sorting by name, the groups interleave, or a role is not shown; no_claim=which members the server offers (integration tests)
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			list(
				[],
				[
					mem("Zed", "Timer"),
					mem("Eve"),
					mem("Ann"),
					mem("Bo"),
					mem("Cy"),
					mem("Di"),
					mem("Yan", "Ah-Counter"),
				],
				[
					{ id: "g-2", name: "Gus" },
					{ id: "g-1", name: "Gia" },
					{ id: "g-3", name: "Hal" },
				],
			),
		);
		const panel = await mountTT();
		expect(chipNames(panel)).toEqual([
			"Gia",
			"Gus",
			"Hal",
			"Ann",
			"Bo",
			"Cy",
			"Di",
			"Eve",
			"Yan · Ah-Counter",
			"Zed · Timer",
		]);
		expect(
			within(panel).queryByRole("searchbox", { name: "Find someone" }),
		).toBeNull();
	});

	it("offers no chip for a member or guest who has already spoken", async () => {
		// protects=someone in speakers is not offered again, though the server keeps them in candidates; fails_when=a chip shows for a listed memberId or guestId; no_claim=the server's candidate filters
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			list(
				[speakerOf("Ann", "m-Ann"), speakerOf("Gus", null, "g-1")],
				[mem("Ann"), mem("Bo")],
				[
					{ id: "g-1", name: "Gus" },
					{ id: "g-2", name: "Hal" },
				],
			),
		);
		const panel = await mountTT();
		expect(chipNames(panel)).toEqual(["Hal", "Bo"]);
	});

	it("makes one call per tap naming that person, then shows their clock last and drops the chip", async () => {
		// protects=a chip tap is one addTableTopicsSpeakerAsTimerFn call with that member and no confirm; fails_when=two calls, another person named, or the chip stays after the refresh; no_claim=the server's gates
		vi.mocked(listTableTopicsSpeakersForTimerFn)
			.mockResolvedValueOnce(
				list([speakerOf("Ann", "m-Ann")], [mem("Ann"), mem("Bo"), mem("Cy")]),
			)
			.mockResolvedValue(
				list(
					[speakerOf("Ann", "m-Ann"), speakerOf("Bo", "m-Bo")],
					[mem("Ann"), mem("Bo"), mem("Cy")],
				),
			);
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockResolvedValue({ id: "x" });
		const panel = await mountTT();
		await tap(within(panel).getByRole("button", { name: "Bo" }));
		await act(async () => {});
		expect(addTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(1);
		expect(callData(0)).toMatchObject({ memberId: "m-Bo" });
		expect(within(panel).queryByRole("button", { name: "Bo" })).toBeNull();
		const heads = within(panel)
			.getAllByRole("heading", { level: 3 })
			.map((h) => h.textContent);
		expect(heads.slice(-2)).toEqual(["Ann", "Bo"]);
	});

	it("keeps a failed chip as Retry and resends the SAME id", async () => {
		// protects=a failed chip add shows the error and Retry {name} replays the first attempt's id; fails_when=the error is swallowed, the chip vanishes, or a new id is minted; no_claim=that the server dedupes on id (integration tests)
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			list([], [mem("Bo")]),
		);
		vi.mocked(addTableTopicsSpeakerAsTimerFn)
			.mockRejectedValueOnce(new Error("Network down."))
			.mockResolvedValue({ id: "x" });
		const panel = await mountTT();
		await tap(within(panel).getByRole("button", { name: "Bo" }));
		await act(async () => {});
		expect(within(panel).getByText("Network down.")).toBeTruthy();
		await tap(within(panel).getByRole("button", { name: "Retry Bo" }));
		await act(async () => {});
		expect(addTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(2);
		expect(callData(1).id).toBe(callData(0).id);
	});

	it("shows Find someone with 13 chips", async () => {
		// protects=the search box appears with 13 chips; fails_when=the threshold is above 13; no_claim=filtering
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			list(
				[],
				NAMES13.map((n) => mem(n)),
			),
		);
		const panel = await mountTT();
		expect(
			within(panel).getByRole("searchbox", { name: "Find someone" }),
		).toBeTruthy();
	});

	it("shows no Find someone with 12 chips", async () => {
		// protects=the search box is absent with exactly 12 chips; fails_when=the threshold is off by one (>= 12); no_claim=filtering
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			list(
				[],
				NAMES13.slice(0, 12).map((n) => mem(n)),
			),
		);
		const panel = await mountTT();
		expect(
			within(panel).queryByRole("searchbox", { name: "Find someone" }),
		).toBeNull();
	});

	it("filters the 13 chips case-insensitively, and the box and its query go when an add leaves 12", async () => {
		// protects=the query filters by name substring and an add that brings the unfiltered count to 12 removes box and query; fails_when=filtering is case-sensitive, the box depends on the filtered count, or the query survives; no_claim=ordering of filtered chips
		const names = NAMES13;
		vi.mocked(listTableTopicsSpeakersForTimerFn)
			.mockReset()
			.mockResolvedValueOnce(
				list(
					[],
					names.map((n) => mem(n)),
				),
			)
			.mockResolvedValue(
				list(
					[speakerOf("Ana", "m-Ana")],
					names.map((n) => mem(n)),
				),
			);
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockResolvedValue({ id: "x" });
		const panel13 = await mountTT();
		const box = within(panel13).getByRole("searchbox", {
			name: "Find someone",
		}) as HTMLInputElement;
		expect(box.type).toBe("search");
		await act(async () => {
			fireEvent.change(box, { target: { value: "AN" } });
		});
		expect(chipNames(panel13)).toEqual(["Ana", "Dan"]);
		// Adding one person (a chip that is still visible) leaves 12: the box
		// goes and the query with it.
		await tap(within(panel13).getByRole("button", { name: "Ana" }));
		await act(async () => {});
		expect(
			within(panel13).queryByRole("searchbox", { name: "Find someone" }),
		).toBeNull();
		expect(chipNames(panel13)).toHaveLength(12);
	});

	it("drops an older refresh that arrives after a newer one, and ignores a stale failure", async () => {
		// protects=three back-to-back adds whose refreshes land newest first all end up listed, a late older success is dropped and a late older failure shows no error; fails_when=the late older response overwrites the newer list or its failure shows an error; no_claim=real network ordering
		const r1 = deferred<ReturnType<typeof list>>();
		const r2 = deferred<ReturnType<typeof list>>();
		const r3 = deferred<ReturnType<typeof list>>();
		vi.mocked(listTableTopicsSpeakersForTimerFn)
			.mockResolvedValueOnce(list([], [mem("Ann"), mem("Bo"), mem("Cy")]))
			.mockReturnValueOnce(r1.promise)
			.mockReturnValueOnce(r2.promise)
			.mockReturnValueOnce(r3.promise);
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockResolvedValue({ id: "x" });
		const panel = await mountTT();
		await tap(within(panel).getByRole("button", { name: "Ann" }));
		await tap(within(panel).getByRole("button", { name: "Bo" }));
		await tap(within(panel).getByRole("button", { name: "Cy" }));
		const ann = speakerOf("Ann", "m-Ann");
		const bo = speakerOf("Bo", "m-Bo");
		const cy = speakerOf("Cy", "m-Cy");
		await act(async () => {
			r3.resolve(list([ann, bo, cy], []));
		});
		await act(async () => {
			r1.resolve(list([ann], [mem("Bo"), mem("Cy")]));
		});
		await act(async () => {
			r2.reject(new Error("stale failure"));
		});
		const heads = within(panel)
			.getAllByRole("heading", { level: 3 })
			.map((h) => h.textContent);
		expect(heads.slice(-3)).toEqual(["Ann", "Bo", "Cy"]);
		expect(within(panel).queryByText("stale failure")).toBeNull();
		expect(within(panel).queryByRole("button", { name: "Reload" })).toBeNull();
	});

	it("adds a typed new guest on Enter with one call, clears the field and keeps focus", async () => {
		// protects=Enter in the new-guest field is one call with newGuest {name} and then the field is empty and focused; fails_when=Enter does nothing, sends twice, leaves the text, or drops focus; no_claim=guest creation (integration tests)
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockResolvedValue({ id: "x" });
		const panel = await mountTT();
		const input = within(panel).getByLabelText(
			"New guest name",
		) as HTMLInputElement;
		await act(async () => {
			fireEvent.change(input, { target: { value: "  Nia New " } });
		});
		await act(async () => {
			fireEvent.submit(input.closest("form") as HTMLFormElement);
		});
		expect(addTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(1);
		expect(callData(0).newGuest).toEqual({ name: "Nia New" });
		expect(input.value).toBe("");
		expect(document.activeElement).toBe(input);
	});

	it("reuses id and newGuestId when the same text is resubmitted after a failure, and mints new ones for other text", async () => {
		// protects=a new-guest retry with unchanged text replays both ids, other text is a different guest; fails_when=ids change on an unchanged retry or survive a text change; no_claim=server idempotency
		vi.mocked(addTableTopicsSpeakerAsTimerFn)
			.mockRejectedValueOnce(new Error("Lost it."))
			.mockRejectedValueOnce(new Error("Lost it."))
			.mockResolvedValue({ id: "x" });
		const panel = await mountTT();
		const input = within(panel).getByLabelText("New guest name");
		const submit = async (text: string) => {
			await act(async () => {
				fireEvent.change(input, { target: { value: text } });
			});
			await act(async () => {
				fireEvent.submit(input.closest("form") as HTMLFormElement);
			});
		};
		await submit("Nia");
		expect(within(panel).getByText("Lost it.")).toBeTruthy();
		expect((input as HTMLInputElement).value).toBe("Nia");
		await submit("Nia");
		expect(callData(1).id).toBe(callData(0).id);
		expect(callData(1).newGuestId).toBe(callData(0).newGuestId);
		await submit("Noa");
		expect(callData(2).id).not.toBe(callData(0).id);
		expect(callData(2).newGuestId).not.toBe(callData(0).newGuestId);
	});

	it("hides the person and offers Reload when the add lands but the refresh fails, then shows their clock", async () => {
		// protects=after a landed add whose refresh fails the chip stays hidden, the load error shows with Reload and no add retry, and Reload brings the clock; fails_when=the chip returns (a second add of the same person), no Reload, or Reload does not refetch; no_claim=the add's server effect
		vi.mocked(listTableTopicsSpeakersForTimerFn)
			.mockResolvedValueOnce(list([], [mem("Bo"), mem("Cy")]))
			.mockRejectedValueOnce(new Error("Couldn't load the speakers."))
			.mockResolvedValue(
				list([speakerOf("Bo", "m-Bo")], [mem("Bo"), mem("Cy")]),
			);
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockResolvedValue({ id: "x" });
		const panel = await mountTT();
		await tap(within(panel).getByRole("button", { name: "Bo" }));
		await act(async () => {});
		expect(within(panel).getByText("Couldn't load the speakers.")).toBeTruthy();
		expect(within(panel).queryByRole("button", { name: "Bo" })).toBeNull();
		expect(
			within(panel).queryByRole("button", { name: "Retry Bo" }),
		).toBeNull();
		await tap(within(panel).getByRole("button", { name: "Reload" }));
		await act(async () => {});
		expect(
			within(panel).getByRole("heading", { name: "Bo", level: 3 }),
		).toBeTruthy();
		expect(addTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(1);
	});

	it("keeps Reload when an older refresh succeeds after a newer one failed", async () => {
		// protects=a late older success cannot clear the newest request's error, and Reload then brings the missing clock; fails_when=the older success clears the error, leaving the added speaker with no clock and no way to fetch it; no_claim=real network ordering
		const r2 = deferred<ReturnType<typeof list>>();
		const members = [mem("Ann"), mem("Bo")];
		const ann = speakerOf("Ann", "m-Ann");
		const bo = speakerOf("Bo", "m-Bo");
		vi.mocked(listTableTopicsSpeakersForTimerFn)
			.mockResolvedValueOnce(list([], members))
			.mockReturnValueOnce(r2.promise)
			.mockRejectedValueOnce(new Error("Newest failed."))
			.mockResolvedValue(list([ann, bo], members));
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockResolvedValue({ id: "x" });
		const panel = await mountTT();
		await tap(within(panel).getByRole("button", { name: "Ann" }));
		await tap(within(panel).getByRole("button", { name: "Bo" }));
		await act(async () => {
			r2.resolve(list([ann], members));
		});
		expect(within(panel).getByText("Newest failed.")).toBeTruthy();
		await tap(within(panel).getByRole("button", { name: "Reload" }));
		await act(async () => {});
		expect(
			within(panel).getByRole("heading", { name: "Bo", level: 3 }),
		).toBeTruthy();
		expect(within(panel).queryByText("Newest failed.")).toBeNull();
	});

	it("keeps a name typed while the previous new-guest add is in flight", async () => {
		// protects=a successful add clears only the text it sent; fails_when=the field is wiped whatever it holds; no_claim=guest creation
		const add = deferred<{ id: string }>();
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockReturnValue(add.promise);
		const panel = await mountTT();
		const input = within(panel).getByLabelText(
			"New guest name",
		) as HTMLInputElement;
		await act(async () => {
			fireEvent.change(input, { target: { value: "Nia" } });
		});
		await act(async () => {
			fireEvent.submit(input.closest("form") as HTMLFormElement);
		});
		await act(async () => {
			fireEvent.change(input, { target: { value: "Noa" } });
		});
		await act(async () => {
			add.resolve({ id: "x" });
		});
		expect(input.value).toBe("Noa");
	});

	it("drops a chip's add error once a refresh removes the chip", async () => {
		// protects=a lost acknowledgement that landed leaves no error with no Retry; fails_when=the error outlives its chip; no_claim=the server's idempotency
		const members = [mem("Bo"), mem("Cy")];
		vi.mocked(listTableTopicsSpeakersForTimerFn)
			.mockResolvedValueOnce(list([], members))
			.mockResolvedValue(
				list([speakerOf("Bo", "m-Bo"), speakerOf("Cy", "m-Cy")], members),
			);
		vi.mocked(addTableTopicsSpeakerAsTimerFn)
			.mockRejectedValueOnce(new Error("Ack lost."))
			.mockResolvedValue({ id: "x" });
		const panel = await mountTT();
		await tap(within(panel).getByRole("button", { name: "Bo" }));
		await act(async () => {});
		expect(within(panel).getByText("Ack lost.")).toBeTruthy();
		await tap(within(panel).getByRole("button", { name: "Cy" }));
		await act(async () => {});
		expect(
			within(panel).queryByRole("button", { name: "Retry Bo" }),
		).toBeNull();
		expect(within(panel).queryByText("Ack lost.")).toBeNull();
	});
});

describe("removing and reordering Table Topics speakers (#1899)", () => {
	const TT_ROW = row({
		roleLabel: "Table Topics Master",
		holder: "Tomas",
		roleKey: "table_topics_master",
		slotId: "ttm-slot",
		marks: { green: 1, yellow: 1.5, red: 2 },
	});
	const TT_SLOTS = [
		slot({ id: "ttm-slot", isSpeakerRole: false, category: "leadership" }),
	];
	type Sp = Awaited<
		ReturnType<typeof listTableTopicsSpeakersForTimerFn>
	>["speakers"][number];
	const sp = (name: string, over: Partial<Sp> = {}): Sp => ({
		id: `speaker-${name}`,
		name,
		memberId: `member-${name}`,
		guestId: null,
		timing: null,
		...over,
	});

	async function mountWith(
		speakers: Sp[],
		guests: { id: string; name: string }[] = [],
		members: { id: string; name: string; roleTonight: string | null }[] = [],
	) {
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue({
			speakers,
			candidates: { members, guests },
		});
		await mount([TT_ROW], LIMITS, { slots: TT_SLOTS, recording: RECORDING });
		await act(async () => {});
	}

	const button = (name: string) =>
		screen.getByRole("button", { name }) as HTMLButtonElement;

	/** Press a speaker's own Remove, then let the write and its refresh land. */
	async function pressRemove(name: string) {
		await tap(button(`Remove ${name}`));
		await act(async () => {});
	}

	/** The Undo action of the last toast, if it has one. */
	const undoAction = () =>
		(
			vi.mocked(toast).mock.lastCall?.[1] as {
				action?: { label: string; onClick: () => void };
			}
		).action;

	async function pressUndo() {
		const action = undoAction();
		expect(action?.label).toBe("Undo");
		await act(async () => {
			action?.onClick();
		});
		await act(async () => {});
	}

	/** The `data` of each call to a mocked server fn. */
	const sent = (fn: unknown) =>
		vi
			.mocked(fn as (arg: { data: Record<string, unknown> }) => unknown)
			.mock.calls.map((c) => c[0].data);

	beforeEach(() => {
		vi.mocked(removeTableTopicsSpeakerAsTimerFn).mockReset();
		vi.mocked(removeTableTopicsSpeakerAsTimerFn).mockResolvedValue({
			ok: true,
		});
		vi.mocked(moveTableTopicsSpeakerAsTimerFn).mockReset();
		vi.mocked(moveTableTopicsSpeakerAsTimerFn).mockResolvedValue({ ok: true });
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockResolvedValue({ id: "new" });
		vi.mocked(toast).mockReset();
		vi.mocked(toast.error).mockReset();
	});

	it("removes an untimed speaker at once, and Undo re-adds the same person at the same index", async () => {
		// protects=no dialog for an untimed speaker, a 6s toast, and Undo = one add with a new id then ONE move to the old index; fails_when=a dialog appears, the add reuses the old id or names another person, or the move is missing, repeated or aimed elsewhere; no_claim=the server's order afterwards
		await mountWith([sp("Ann"), sp("Bo"), sp("Cy")]);
		await pressRemove("Bo");
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(removeTableTopicsSpeakerAsTimerFn).toHaveBeenCalledWith({
			data: {
				meetingId: RECORDING.meetingId,
				id: "speaker-Bo",
				actorMemberId: RECORDING.actorMemberId,
			},
		});
		expect(vi.mocked(toast).mock.lastCall?.[0]).toBe("Removed Bo");
		expect(vi.mocked(toast).mock.lastCall?.[1]).toMatchObject({
			duration: 6000,
		});
		await pressUndo();
		expect(addTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(1);
		const added = sent(addTableTopicsSpeakerAsTimerFn)[0];
		expect(added.memberId).toBe("member-Bo");
		expect(added.id).not.toBe("speaker-Bo");
		expect(moveTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(1);
		expect(moveTableTopicsSpeakerAsTimerFn).toHaveBeenCalledWith({
			data: {
				meetingId: RECORDING.meetingId,
				id: added.id,
				toIndex: 1,
				actorMemberId: RECORDING.actorMemberId,
			},
		});
	});

	it("offers Undo for a guest on this meeting's list, by guest id", async () => {
		// protects=a listed guest can be restored; fails_when=Undo is missing or adds a member or a new guest; no_claim=the server's guest-list refusal
		await mountWith(
			[sp("Gil", { memberId: null, guestId: "guest-Gil" })],
			[{ id: "guest-Gil", name: "Gil" }],
		);
		await pressRemove("Gil");
		await pressUndo();
		expect(sent(addTableTopicsSpeakerAsTimerFn)[0]).toMatchObject({
			guestId: "guest-Gil",
		});
	});

	it.each([
		["neither a member nor a guest id", null],
		["a guest who is not on this meeting's list", "guest-elsewhere"],
	])("offers no Undo with %s", async (_name, guestId) => {
		// protects=no Undo that the add would refuse; fails_when=an action is offered; no_claim=a guest removed from the list after the toast
		await mountWith([sp("Gone", { memberId: null, guestId })]);
		await pressRemove("Gone");
		expect(vi.mocked(toast).mock.lastCall?.[0]).toBe("Removed Gone");
		expect(undoAction()).toBeUndefined();
	});

	it("says it couldn't restore when the add fails, and moves nothing", async () => {
		// protects=a failed restore is reported and not followed by a move; fails_when=the move is sent or nothing is said; no_claim=the toast's looks
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockRejectedValue(
			new Error("This meeting already has 20 Table Topics speakers."),
		);
		await mountWith([sp("Ann"), sp("Bo")]);
		await pressRemove("Ann");
		await pressUndo();
		expect(toast.error).toHaveBeenCalledWith("Couldn't restore Ann", {
			description: "This meeting already has 20 Table Topics speakers.",
		});
		expect(moveTableTopicsSpeakerAsTimerFn).not.toHaveBeenCalled();
	});

	it("says the speaker is at the end when the move back fails, without retrying", async () => {
		// protects=a half-done restore is stated and left alone; fails_when=it is silent or the move is retried; no_claim=where the server put them
		vi.mocked(moveTableTopicsSpeakerAsTimerFn).mockRejectedValue(
			new Error("That position is past the end of the list."),
		);
		await mountWith([sp("Ann"), sp("Bo")]);
		await pressRemove("Ann");
		await pressUndo();
		expect(vi.mocked(toast).mock.lastCall?.[0]).toBe(
			"Restored Ann at the end of the list",
		);
		expect(moveTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(1);
	});

	it("confirms a timed speaker with the time; Keep makes no call, Remove deletes with no Undo", async () => {
		// protects=a recorded time is never deleted without a yes; fails_when=the call precedes the dialog, Keep calls, or the text omits the time; no_claim=the server's cascade
		await mountWith([sp("Bo", { timing: { elapsedSeconds: 65 } })]);
		await pressRemove("Bo");
		const dialog = screen.getByRole("dialog");
		expect(dialog.textContent).toContain("Remove Bo?");
		expect(dialog.textContent).toContain(
			"Their recorded time of 1:05 is deleted too.",
		);
		await tap(within(dialog).getByRole("button", { name: "Keep" }));
		expect(removeTableTopicsSpeakerAsTimerFn).not.toHaveBeenCalled();
		await pressRemove("Bo");
		await tap(
			within(screen.getByRole("dialog")).getByRole("button", {
				name: "Remove",
			}),
		);
		await act(async () => {});
		expect(removeTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(1);
		expect(toast).not.toHaveBeenCalled();
	});

	it("still confirms after a save on this device and a Reset", async () => {
		// protects=Reset clears the clock, not the stored time; fails_when=a speaker saved here is removed without a dialog after Reset; no_claim=a time saved by another device since the last list
		vi.mocked(recordTiming).mockResolvedValue(
			saved({
				slotId: null,
				tableTopicsSpeakerId: "speaker-Bo",
				elapsedSeconds: 61,
				windowMinSeconds: 60,
				windowMaxSeconds: 120,
			}),
		);
		await mountWith([sp("Bo")]);
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(61_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		await tap(screen.getByRole("button", { name: "Reset" }));
		await pressRemove("Bo");
		expect(screen.getByRole("dialog").textContent).toContain("1:01");
		expect(removeTableTopicsSpeakerAsTimerFn).not.toHaveBeenCalled();
	});

	it("moves by absolute index, with the ends disabled, and refreshes", async () => {
		// protects=a tap sends the neighbouring index and the list is re-read; fails_when=an end button is enabled, the index is wrong or no refresh follows; no_claim=the server's renumbering
		await mountWith([sp("Ann"), sp("Bo"), sp("Cy")]);
		expect(button("Move up Ann").disabled).toBe(true);
		expect(button("Move down Cy").disabled).toBe(true);
		expect(button("Move down Ann").disabled).toBe(false);
		const before = vi.mocked(listTableTopicsSpeakersForTimerFn).mock.calls
			.length;
		await tap(button("Move up Cy"));
		await act(async () => {});
		await tap(button("Move down Ann"));
		await act(async () => {});
		expect(sent(moveTableTopicsSpeakerAsTimerFn)).toMatchObject([
			{ id: "speaker-Cy", toIndex: 1 },
			{ id: "speaker-Ann", toIndex: 1 },
		]);
		expect(vi.mocked(listTableTopicsSpeakersForTimerFn).mock.calls.length).toBe(
			before + 2,
		);
	});

	it.each([
		"remove",
		"move",
	] as const)("shows a failed %s under the card, refreshes, and keeps the list", async (kind) => {
		// protects=a failure is said on that speaker's card and nothing changes locally; fails_when=the error is swallowed, the row vanishes or there is an automatic retry; no_claim=the message wording
		const fn =
			kind === "remove"
				? removeTableTopicsSpeakerAsTimerFn
				: moveTableTopicsSpeakerAsTimerFn;
		vi.mocked(fn).mockRejectedValue(new Error("No signal."));
		await mountWith([sp("Ann"), sp("Bo")]);
		const before = vi.mocked(listTableTopicsSpeakersForTimerFn).mock.calls
			.length;
		await tap(button(kind === "remove" ? "Remove Ann" : "Move down Ann"));
		await act(async () => {});
		const card = button("Remove Ann").closest("li") as HTMLElement;
		expect(within(card).getByRole("alert").textContent).toBe("No signal.");
		expect(fn).toHaveBeenCalledTimes(1);
		expect(vi.mocked(listTableTopicsSpeakersForTimerFn).mock.calls.length).toBe(
			before + 1,
		);
		expect(button("Remove Ann").disabled).toBe(false);
		expect(toast).not.toHaveBeenCalled();
	});

	it("disables Remove while the clock runs", async () => {
		// protects=a speaker being timed cannot be removed; fails_when=Remove is enabled on a running clock; no_claim=a paused clock (left enabled by the spec)
		await mountWith([sp("Ann")]);
		await tap(screen.getByRole("button", { name: "Start" }));
		expect(button("Remove Ann").disabled).toBe(true);
		await tap(screen.getByRole("button", { name: "Reset" }));
		expect(button("Remove Ann").disabled).toBe(false);
	});

	it.each([
		"recorded",
		"typed",
	] as const)("disables Remove while a %s save is pending", async (kind) => {
		// protects=a save in flight blocks Remove, typed times included; fails_when=Remove is enabled before the call settles or stays off after it; no_claim=a save from a second device
		let settle: () => void = () => {};
		vi.mocked(recordTiming).mockReturnValue(
			new Promise((_resolve, reject) => {
				settle = () => reject(new Error("No signal."));
			}),
		);
		await mountWith([sp("Ann")]);
		if (kind === "recorded") {
			await tap(screen.getByRole("button", { name: "Start" }));
			await advance(61_000);
			await tap(screen.getByRole("button", { name: "Stop" }));
		} else {
			await tap(screen.getByRole("button", { name: "Enter time" }));
			await act(async () => {
				fireEvent.change(screen.getByRole("textbox", { name: /time/i }), {
					target: { value: "1:01" },
				});
			});
			await tap(screen.getByRole("button", { name: "Save" }));
		}
		expect(button("Remove Ann").disabled).toBe(true);
		await act(async () => settle());
		expect(button("Remove Ann").disabled).toBe(false);
	});

	type List = Awaited<ReturnType<typeof listTableTopicsSpeakersForTimerFn>>;
	const listOf = (
		speakers: Sp[],
		members: List["candidates"]["members"] = [],
	): List => ({ speakers, candidates: { members, guests: [] } });
	const listCalls = () =>
		vi.mocked(listTableTopicsSpeakersForTimerFn).mock.calls.length;

	/** A promise the test settles by hand. */
	function deferred<T>() {
		let resolve: (v: T) => void = () => {};
		let reject: (e: Error) => void = () => {};
		const promise = new Promise<T>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		return { promise, resolve, reject };
	}
	const savedBo = (elapsedSeconds: number) =>
		saved({
			slotId: null,
			tableTopicsSpeakerId: "speaker-Bo",
			elapsedSeconds,
			windowMinSeconds: 60,
			windowMaxSeconds: 120,
		});

	/** `matches(":disabled")` sees a disabled fieldset; `.disabled` does not. */
	const off = (name: string) =>
		screen.getByRole("button", { name }).matches(":disabled");

	/** Start and Stop the only speaker's clock after `seconds`. */
	async function timeFor(seconds: number) {
		await tap(screen.getByRole("button", { name: "Start" }));
		await advance(seconds * 1000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
	}

	async function typeTime(value: string) {
		await tap(screen.getByRole("button", { name: "Enter time" }));
		await act(async () => {
			fireEvent.change(screen.getByRole("textbox", { name: /time/i }), {
				target: { value },
			});
		});
	}
	async function saveTyped() {
		await tap(screen.getByRole("button", { name: "Save" }));
		await act(async () => {});
	}

	const dialogText = () => screen.getByRole("dialog").textContent;
	async function answer(name: "Keep" | "Remove") {
		await tap(within(screen.getByRole("dialog")).getByRole("button", { name }));
		await act(async () => {});
		// Radix returns focus on a zero-delay timer after the content unmounts.
		await advance(1);
	}

	it("makes the whole card inert while its remove is pending, and live again if it fails", async () => {
		// protects=nothing can be timed or typed on a speaker who is being removed; fails_when=Start, Save or a submitted time still works during the remove, or the card stays frozen after a failure; no_claim=a second device
		const gate = deferred<{ ok: true }>();
		vi.mocked(removeTableTopicsSpeakerAsTimerFn).mockReturnValue(gate.promise);
		await mountWith([sp("Bo")]);
		await typeTime("1:01");
		const form = screen.getByRole("form", { name: "Enter time" });
		await tap(button("Remove Bo"));
		expect(off("Start")).toBe(true);
		expect(off("Save")).toBe(true);
		expect(off("Remove Bo")).toBe(true);
		// A disabled fieldset does not stop a submit sent to the form itself.
		await act(async () => {
			fireEvent.submit(form);
		});
		expect(recordTiming).not.toHaveBeenCalled();
		await act(async () => gate.reject(new Error("No signal.")));
		expect(off("Start")).toBe(false);
		expect(off("Save")).toBe(false);
	});

	it("leaves the card live while a move is pending", async () => {
		// protects=a reorder never stops the Timer timing; fails_when=Start is disabled during a move; no_claim=what the move does to a running clock
		vi.mocked(moveTableTopicsSpeakerAsTimerFn).mockReturnValue(
			new Promise(() => {}),
		);
		await mountWith([sp("Ann"), sp("Bo")]);
		await tap(button("Move down Ann"));
		for (const start of screen.getAllByRole("button", { name: "Start" })) {
			expect(start.matches(":disabled")).toBe(false);
		}
	});

	it.each([
		"arrives",
		"fails",
	] as const)("keeps a removed row inert while the stale list shows it and the next refresh never %s cleanly", async (kind) => {
		// protects=a removed speaker cannot be timed, moved or removed again before the list catches up; fails_when=any of those controls is live after a successful remove; no_claim=the row's disappearance
		await mountWith([sp("Ann"), sp("Bo")]);
		const card = button("Remove Ann").closest("li") as HTMLElement;
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockImplementation(() =>
			kind === "fails"
				? Promise.reject(new Error("No signal."))
				: new Promise(() => {}),
		);
		await pressRemove("Ann");
		for (const b of within(card).getAllByRole("button")) {
			expect(b.matches(":disabled")).toBe(true);
		}
		expect(within(card).getAllByRole("button").length).toBeGreaterThan(3);
	});

	it.each([
		"recorded",
		"typed",
	] as const)("asks before removing when a %s save failed, with no Undo", async (kind) => {
		// protects=a time that may be stored is never deleted without a yes; fails_when=a failed save is followed by an instant remove, the wording claims it was recorded, or Undo is offered; no_claim=whether the save committed
		vi.mocked(recordTiming).mockRejectedValue(new Error("No signal."));
		await mountWith([sp("Bo")]);
		if (kind === "recorded") await timeFor(61);
		else {
			await typeTime("1:01");
			await saveTyped();
		}
		await pressRemove("Bo");
		expect(dialogText()).toContain(
			"Their time of 1:01 may not have been saved. Removing them deletes it.",
		);
		expect(removeTableTopicsSpeakerAsTimerFn).not.toHaveBeenCalled();
		await answer("Remove");
		expect(removeTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(1);
		expect(toast).not.toHaveBeenCalled();
	});

	it("forgets an unconfirmed time once a later save succeeds, and then believes the next list", async () => {
		// protects=a retry that lands clears the doubt, and a newer list outranks this device; fails_when=a dialog still appears after the list says there is no time; no_claim=who cleared it
		vi.mocked(recordTiming)
			.mockRejectedValueOnce(new Error("No signal."))
			.mockResolvedValue(savedBo(61));
		await mountWith([sp("Bo"), sp("Cy", { memberId: null })]);
		await tap(screen.getAllByRole("button", { name: "Start" })[0]);
		await advance(61_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		await tap(screen.getByRole("button", { name: "Try again" }));
		await act(async () => {});
		await tap(button("Move down Bo"));
		await act(async () => {});
		await pressRemove("Bo");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it.each([
		["saves", "Their recorded time of 1:01 is deleted too."],
		["fails", "Their time of 1:01 may not have been saved."],
	] as const)("still asks when a save that %s settles after Reset", async (kind, text) => {
		// protects=Reset during a slow save does not lose the fact that a time exists; fails_when=Remove deletes with no dialog; no_claim=the card's receipt
		const gate = deferred<ReturnType<typeof saved>>();
		vi.mocked(recordTiming).mockReturnValue(gate.promise);
		await mountWith([sp("Bo")]);
		await timeFor(61);
		await tap(screen.getByRole("button", { name: "Reset" }));
		await act(async () => {
			if (kind === "saves") gate.resolve(savedBo(61));
			else gate.reject(new Error("No signal."));
		});
		await pressRemove("Bo");
		expect(dialogText()).toContain(text);
	});

	it("keeps Remove off until EVERY save for that speaker has settled", async () => {
		// protects=overlapping saves are counted; fails_when=the first to settle re-enables Remove while the other is in flight; no_claim=a save from a second device
		const first = deferred<ReturnType<typeof saved>>();
		const second = deferred<ReturnType<typeof saved>>();
		vi.mocked(recordTiming)
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);
		await mountWith([sp("Bo")]);
		await timeFor(61);
		await typeTime("2:00");
		await saveTyped();
		expect(recordTiming).toHaveBeenCalledTimes(2);
		await act(async () => first.resolve(savedBo(61)));
		expect(button("Remove Bo").disabled).toBe(true);
		await act(async () => second.resolve(savedBo(120)));
		expect(button("Remove Bo").disabled).toBe(false);
	});

	/** Two saves for Bo in flight at once, the clock's (61s) sent first. */
	async function overlappingSaves() {
		const first = deferred<ReturnType<typeof saved>>();
		const second = deferred<ReturnType<typeof saved>>();
		vi.mocked(recordTiming)
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);
		await mountWith([sp("Bo")]);
		await timeFor(61);
		await typeTime("2:00");
		await saveTyped();
		return { first, second };
	}

	it("after overlapping saves, re-reads the list once and confirms with ITS time", async () => {
		// protects=neither send nor response order is taken for commit order; fails_when=no list call follows the last settle, one precedes it, Remove is live before it lands, or the confirm shows a response's time instead of the list's; no_claim=a second device
		const { first, second } = await overlappingSaves();
		const list = deferred<List>();
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockReturnValue(list.promise);
		const before = listCalls();
		await act(async () => second.resolve(savedBo(120)));
		expect(listCalls()).toBe(before);
		await act(async () => first.resolve(savedBo(61)));
		expect(listCalls()).toBe(before + 1);
		expect(button("Remove Bo").disabled).toBe(true);
		await act(async () =>
			list.resolve(listOf([sp("Bo", { timing: { elapsedSeconds: 90 } })])),
		);
		expect(button("Remove Bo").disabled).toBe(false);
		await pressRemove("Bo");
		expect(dialogText()).toContain("1:30");
	});

	it.each([
		["succeed", "Their recorded time of"],
		["fail", "may not have been saved"],
	] as const)("still confirms when both overlapping saves %s and the re-read fails", async (kind, text) => {
		// protects=a lost re-read never turns into a silent delete; fails_when=Remove stays off for good or deletes with no dialog; no_claim=which time was committed
		const { first, second } = await overlappingSaves();
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockRejectedValue(
			new Error("No signal."),
		);
		await act(async () => {
			if (kind === "succeed") {
				first.resolve(savedBo(61));
				second.resolve(savedBo(120));
			} else {
				first.reject(new Error("No signal."));
				second.reject(new Error("No signal."));
			}
		});
		expect(button("Remove Bo").disabled).toBe(false);
		await pressRemove("Bo");
		expect(dialogText()).toContain(text);
		expect(removeTableTopicsSpeakerAsTimerFn).not.toHaveBeenCalled();
	});

	it("reads no list after a single save", async () => {
		// protects=the common save costs no extra request; fails_when=a list call follows a save that overlapped nothing, including a second save made after the first settled; no_claim=other refresh triggers
		vi.mocked(recordTiming).mockResolvedValue(savedBo(61));
		await mountWith([sp("Bo")]);
		const before = listCalls();
		await timeFor(61);
		await typeTime("2:00");
		await saveTyped();
		expect(recordTiming).toHaveBeenCalledTimes(2);
		expect(listCalls()).toBe(before);
	});

	it("reads no list after overlapping saves on a speech clock", async () => {
		// protects=only a Table Topics speaker's time is re-read from the speakers list; fails_when=a speech clock's overlap calls the list; no_claim=the speech receipt's order
		const first = deferred<ReturnType<typeof saved>>();
		vi.mocked(recordTiming)
			.mockReturnValueOnce(first.promise)
			.mockResolvedValue(saved());
		await mount([row(), TT_ROW], LIMITS, {
			slots: [slot(), ...TT_SLOTS],
			recording: RECORDING,
		});
		await act(async () => {});
		const before = listCalls();
		await timeFor(61);
		await typeTime("2:00");
		await saveTyped();
		await act(async () => first.resolve(saved()));
		expect(recordTiming).toHaveBeenCalledTimes(2);
		expect(listCalls()).toBe(before);
	});

	it("shows the server's time from a list requested after this device's save", async () => {
		// protects=a correction made elsewhere reaches the confirm; fails_when=this device's older save still wins; no_claim=when the Timer next refreshes
		vi.mocked(recordTiming).mockResolvedValue(savedBo(61));
		await mountWith([sp("Bo"), sp("Cy", { memberId: null })]);
		await tap(screen.getAllByRole("button", { name: "Start" })[0]);
		await advance(61_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		await act(async () => {});
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			listOf([
				sp("Bo", { timing: { elapsedSeconds: 90 } }),
				sp("Cy", { memberId: null }),
			]),
		);
		await tap(button("Move down Bo"));
		await act(async () => {});
		await pressRemove("Bo");
		expect(dialogText()).toContain("1:30");
	});

	it("keeps this device's time when the list was requested before the save settled", async () => {
		// protects=an older list cannot erase a saved time; fails_when=Remove deletes with no dialog after such a list lands; no_claim=a list requested later
		const save = deferred<ReturnType<typeof saved>>();
		const lateList = deferred<List>();
		vi.mocked(recordTiming).mockReturnValue(save.promise);
		await mountWith([sp("Bo"), sp("Cy", { memberId: null })]);
		await tap(screen.getAllByRole("button", { name: "Start" })[0]);
		await advance(61_000);
		await tap(screen.getByRole("button", { name: "Stop" }));
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockReturnValue(
			lateList.promise,
		);
		await tap(button("Move down Bo"));
		await act(async () => {});
		await act(async () => save.resolve(savedBo(61)));
		await act(async () =>
			lateList.resolve(listOf([sp("Bo"), sp("Cy", { memberId: null })])),
		);
		await pressRemove("Bo");
		expect(dialogText()).toContain("1:01");
	});

	it("restores once however often Undo is tapped", async () => {
		// protects=a double tap adds the person once; fails_when=a second add is sent; no_claim=a replay the server receives twice
		await mountWith([sp("Ann"), sp("Bo")]);
		await pressRemove("Ann");
		const action = undoAction();
		await act(async () => {
			action?.onClick();
			action?.onClick();
		});
		await act(async () => {});
		await act(async () => {
			action?.onClick();
		});
		expect(addTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(1);
	});

	it.each([
		"succeeds",
		"fails",
	] as const)("withholds the person's add chip while a restore that %s runs", async (kind) => {
		// protects=Undo and the chip cannot both add the same person; fails_when=the chip is tappable while the restore runs or before the list catches up, or never returns after a failed add; no_claim=a chip tapped before Undo
		const add = deferred<{ id: string }>();
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockReturnValue(add.promise);
		const ann = { id: "member-Ann", name: "Ann", roleTonight: null };
		await mountWith([sp("Ann"), sp("Bo")], [], [ann]);
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			listOf([sp("Bo")], [ann]),
		);
		await pressRemove("Ann");
		const chip = () => screen.queryByRole("button", { name: "Ann" });
		expect(chip()).not.toBeNull();
		await pressUndo();
		expect(chip()).toBeNull();
		const after = deferred<List>();
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockReturnValue(after.promise);
		if (kind === "fails") {
			await act(async () => add.reject(new Error("Full.")));
			expect(chip()).not.toBeNull();
		} else {
			await act(async () => add.resolve({ id: "new" }));
			expect(chip()).toBeNull();
			await act(async () => after.resolve(listOf([sp("Bo")], [ann])));
			expect(chip()).not.toBeNull();
		}
	});

	it("keeps every Move off until the list catches up with the last one", async () => {
		// protects=a second move is never computed from a stale order; fails_when=a Move button is live while a move or its refresh is pending, or stays off afterwards; no_claim=a reorder made elsewhere
		const move = deferred<{ ok: true }>();
		const next = deferred<List>();
		vi.mocked(moveTableTopicsSpeakerAsTimerFn).mockReturnValue(move.promise);
		const rows = [sp("Ann"), sp("Bo"), sp("Cy")];
		await mountWith(rows);
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockReturnValue(next.promise);
		await tap(button("Move up Cy"));
		expect(button("Move down Ann").disabled).toBe(true);
		expect(button("Move up Bo").disabled).toBe(true);
		await act(async () => move.resolve({ ok: true }));
		expect(button("Move down Ann").disabled).toBe(true);
		await act(async () => next.resolve(listOf(rows)));
		expect(button("Move down Ann").disabled).toBe(false);
	});

	it.each([
		"move",
		"remove",
	] as const)("keeps Move off after a %s whose re-read fails, until Reload lands", async (kind) => {
		// protects=no index is ever read off an order that predates this device's write; fails_when=a failed re-read unlocks Move, Reload is missing or does not unlock, or the next move sends a stale index; no_claim=a reorder made elsewhere after the reload
		await mountWith([sp("Ann"), sp("Bo"), sp("Cy")]);
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockRejectedValue(
			new Error("No signal."),
		);
		await tap(button(kind === "move" ? "Move up Cy" : "Remove Ann"));
		await act(async () => {});
		expect(button("Move down Bo").disabled).toBe(true);
		expect(button("Move up Cy").disabled).toBe(true);
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			listOf(
				kind === "move"
					? [sp("Ann"), sp("Cy"), sp("Bo")]
					: [sp("Bo"), sp("Cy")],
			),
		);
		await tap(button("Reload"));
		await act(async () => {});
		await tap(button(kind === "move" ? "Move up Bo" : "Move up Cy"));
		expect(sent(moveTableTopicsSpeakerAsTimerFn).at(-1)).toMatchObject(
			kind === "move"
				? { id: "speaker-Bo", toIndex: 1 }
				: { id: "speaker-Cy", toIndex: 0 },
		);
	});

	it("keeps every Move off while a remove and its re-read are pending", async () => {
		// protects=a move is never computed over a row that is going; fails_when=a Move button is live during the remove or before its re-read is applied; no_claim=the server's order
		const gate = deferred<{ ok: true }>();
		const next = deferred<List>();
		vi.mocked(removeTableTopicsSpeakerAsTimerFn).mockReturnValue(gate.promise);
		await mountWith([sp("Ann"), sp("Bo"), sp("Cy")]);
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockReturnValue(next.promise);
		await tap(button("Remove Ann"));
		expect(button("Move up Cy").disabled).toBe(true);
		await act(async () => gate.resolve({ ok: true }));
		expect(button("Move up Cy").disabled).toBe(true);
		await act(async () => next.resolve(listOf([sp("Bo"), sp("Cy")])));
		expect(button("Move up Cy").disabled).toBe(false);
	});

	it("captures the Undo position without the rows already leaving", async () => {
		// protects=Undo puts the speaker back before the same neighbour; fails_when=a row still shown but removed is counted, so B returns after C; no_claim=the server's order
		await mountWith([sp("A"), sp("B"), sp("C"), sp("D")]);
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockReturnValue(
			new Promise(() => {}),
		);
		await pressRemove("A");
		await pressRemove("B");
		await pressUndo();
		expect(sent(moveTableTopicsSpeakerAsTimerFn)).toMatchObject([
			{ toIndex: 0 },
		]);
	});

	const ANN = { id: "member-Ann", name: "Ann", roleTonight: null };
	const annChip = () => screen.getByRole("button", { name: "Ann" });
	/** Ann removed, her Undo toast up and her add chip showing. */
	async function removedAnn() {
		await mountWith([sp("Ann"), sp("Bo")], [], [ANN]);
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			listOf([sp("Bo")], [ANN]),
		);
		await pressRemove("Ann");
	}

	it.each([
		"pending",
		"succeeded",
	] as const)("does not add again on Undo when the person's chip add is %s", async (kind) => {
		// protects=chip then Undo lists the person once; fails_when=Undo sends a second add while the chip's is running or after it succeeded and before a list shows it; no_claim=an add from another device not yet listed
		await removedAnn();
		if (kind === "pending") {
			vi.mocked(addTableTopicsSpeakerAsTimerFn).mockReturnValue(
				new Promise(() => {}),
			);
		} else {
			vi.mocked(listTableTopicsSpeakersForTimerFn).mockReturnValue(
				new Promise(() => {}),
			);
		}
		await tap(annChip());
		await pressUndo();
		expect(addTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(1);
		expect(moveTableTopicsSpeakerAsTimerFn).not.toHaveBeenCalled();
	});

	it("does not add again on Undo when the latest list already has the person", async () => {
		// protects=someone put back elsewhere is not doubled; fails_when=Undo trusts the list it was created with; no_claim=an add not yet listed
		await mountWith([sp("Ann"), sp("Bo")]);
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			listOf([sp("Bo"), sp("Ann", { id: "speaker-again" })]),
		);
		await pressRemove("Ann");
		await pressUndo();
		expect(addTableTopicsSpeakerAsTimerFn).not.toHaveBeenCalled();
	});

	it("still restores on Undo after the person's chip add failed", async () => {
		// protects=a failed chip does not disable Undo; fails_when=no second add is sent; no_claim=a chip add that committed and lost its response before any re-read
		await removedAnn();
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockRejectedValueOnce(
			new Error("No signal."),
		);
		await tap(annChip());
		await act(async () => {});
		await pressUndo();
		expect(addTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(2);
		expect(moveTableTopicsSpeakerAsTimerFn).toHaveBeenCalledTimes(1);
	});

	it("leaves a row re-created with a removed id live", async () => {
		// protects=a removed row's id coming back (another device replaying its add) gives a usable card; fails_when=the card stays disabled because the id is still marked as leaving; no_claim=the server accepting the replayed id
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockRejectedValueOnce(
			new Error("No signal."),
		);
		await mountWith([sp("Bo"), sp("Cy")], [], [ANN]);
		await tap(annChip());
		await act(async () => {});
		const id = sent(addTableTopicsSpeakerAsTimerFn)[0].id as string;
		const withAnn = listOf([sp("Ann", { id }), sp("Bo"), sp("Cy")], [ANN]);
		const without = listOf([sp("Bo"), sp("Cy")], [ANN]);
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(withAnn);
		await tap(button("Move down Bo"));
		await act(async () => {});
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(without);
		await pressRemove("Ann");
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(withAnn);
		await tap(button("Move down Bo"));
		await act(async () => {});
		expect(off("Remove Ann")).toBe(false);
	});

	it("sends the chip's id again on Undo after the chip add lost its response", async () => {
		// protects=a chip add that committed unheard and then Undo make one row; fails_when=Undo mints its own id; no_claim=the server's dedupe (integration tests)
		await removedAnn();
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockRejectedValueOnce(
			new Error("No signal."),
		);
		await tap(annChip());
		await act(async () => {});
		await pressUndo();
		const [first, second] = sent(addTableTopicsSpeakerAsTimerFn);
		expect(second.id).toBe(first.id);
	});

	it("gives a speaker re-added after removal a new id, with no old receipt or error", async () => {
		// protects=once the list has shown a person, a later add is a new row; fails_when=the lost add's id is reused, so the card shows the removed row's Recorded time, or the chip still says Retry; no_claim=the server's cascade
		vi.mocked(recordTiming).mockResolvedValue(
			saved({
				slotId: null,
				tableTopicsSpeakerId: "x",
				elapsedSeconds: 61,
				windowMinSeconds: 60,
				windowMaxSeconds: 120,
			}),
		);
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockRejectedValueOnce(
			new Error("No signal."),
		);
		await mountWith([sp("Bo"), sp("Cy")], [], [ANN]);
		await tap(annChip());
		await act(async () => {});
		const id = sent(addTableTopicsSpeakerAsTimerFn)[0].id as string;
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			listOf([sp("Ann", { id }), sp("Bo"), sp("Cy")], [ANN]),
		);
		await tap(button("Move down Bo"));
		await act(async () => {});
		const card = () =>
			screen.getByRole("button", { name: "Remove Ann" }).closest("li");
		await tap(
			within(card() as HTMLElement).getByRole("button", { name: "Start" }),
		);
		await advance(61_000);
		await tap(
			within(card() as HTMLElement).getByRole("button", { name: "Stop" }),
		);
		await act(async () => {});
		expect(card()?.textContent).toContain("Recorded");
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			listOf([sp("Bo"), sp("Cy")], [ANN]),
		);
		await pressRemove("Ann");
		await answer("Remove");
		expect(screen.queryByRole("button", { name: "Retry Ann" })).toBeNull();
		expect(screen.queryByText("No signal.")).toBeNull();
		// The add's own refresh lists the new row.
		vi.mocked(addTableTopicsSpeakerAsTimerFn).mockImplementationOnce(
			(async (arg: { data: { id: string } }) => {
				vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
					listOf([sp("Bo"), sp("Cy"), sp("Ann", { id: arg.data.id })], [ANN]),
				);
				return { id: arg.data.id };
			}) as never,
		);
		await tap(annChip());
		await act(async () => {});
		expect(sent(addTableTopicsSpeakerAsTimerFn)[1].id).not.toBe(id);
		expect(card()?.textContent).not.toContain("Recorded");
	});

	it.each([
		"a chip tap",
		"Undo",
	])("uses a new id once %s has succeeded, even if no list showed the row", async (how) => {
		// protects=a landed add's id is not reused after the row is removed elsewhere; fails_when=a success keeps the id; no_claim=the server's handling of a replayed id
		await removedAnn();
		if (how === "Undo") await pressUndo();
		else {
			await tap(annChip());
			await act(async () => {});
		}
		await tap(annChip());
		const [first, second] = sent(addTableTopicsSpeakerAsTimerFn);
		expect(second.id).not.toBe(first.id);
	});

	it("puts a speaker back below a row whose pending removal then failed", async () => {
		// protects=Undo's place is read at Undo time; fails_when=a row leaving at capture is left out, so B returns above A; no_claim=the server's order
		const gate = deferred<{ ok: true }>();
		vi.mocked(removeTableTopicsSpeakerAsTimerFn).mockReturnValueOnce(
			gate.promise,
		);
		await mountWith([sp("A"), sp("B"), sp("C")]);
		await tap(button("Remove A"));
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			listOf([sp("A"), sp("C")]),
		);
		await pressRemove("B");
		await act(async () => gate.reject(new Error("No signal.")));
		await act(async () => {});
		await pressUndo();
		expect(sent(moveTableTopicsSpeakerAsTimerFn)).toMatchObject([
			{ toIndex: 1 },
		]);
	});

	it("restores two speakers in their old order, the first removed first", async () => {
		// protects=Undo A then Undo B gives A, B, C; fails_when=B's place is an index fixed at removal, so B lands above A; no_claim=removals with a re-read between them
		await mountWith([sp("A"), sp("B"), sp("C")]);
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockReturnValue(
			new Promise(() => {}),
		);
		await pressRemove("A");
		const undoA = undoAction();
		await pressRemove("B");
		const undoB = undoAction();
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			listOf([sp("A", { id: "speaker-A2" }), sp("C")]),
		);
		await act(async () => undoA?.onClick());
		await act(async () => {});
		await act(async () => undoB?.onClick());
		await act(async () => {});
		expect(sent(moveTableTopicsSpeakerAsTimerFn)).toMatchObject([
			{ toIndex: 0 },
			{ toIndex: 1 },
		]);
	});

	it("keeps Remove off on a restored row until the whole Undo settles", async () => {
		// protects=the row cannot be removed between Undo's add and its move; fails_when=Remove is live on the revealed row while the move is pending, or stays off after; no_claim=a second device
		const gate = deferred<{ ok: true }>();
		vi.mocked(moveTableTopicsSpeakerAsTimerFn).mockReturnValue(gate.promise);
		const cy = { id: "member-Cy", name: "Cy", roleTonight: null };
		await mountWith([sp("Ann"), sp("Bo")], [], [cy]);
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			listOf([sp("Bo")], [cy]),
		);
		await pressRemove("Ann");
		await pressUndo();
		const id = sent(addTableTopicsSpeakerAsTimerFn)[0].id as string;
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockResolvedValue(
			listOf([sp("Bo"), sp("Ann", { id })]),
		);
		await tap(screen.getByRole("button", { name: "Cy" }));
		await act(async () => {});
		expect(button("Remove Ann").disabled).toBe(true);
		await act(async () => gate.resolve({ ok: true }));
		await act(async () => {});
		expect(button("Remove Ann").disabled).toBe(false);
	});

	/** Move `name` down from a focused button, with the re-read held back. */
	async function moveDownFocused(rows: Sp[], name: string) {
		const next = deferred<List>();
		await mountWith(rows);
		vi.mocked(listTableTopicsSpeakersForTimerFn).mockReturnValue(next.promise);
		button(`Move down ${name}`).focus();
		await tap(button(`Move down ${name}`));
		await act(async () => {});
		return next;
	}
	/** A field outside the list, focused. Removing it drops focus to body. */
	function focusElsewhere() {
		const input = document.body.appendChild(document.createElement("input"));
		input.focus();
		return input;
	}

	it("puts focus back on the same Move button once the list lands", async () => {
		// protects=a keyboard user keeps their place after a move; fails_when=focus stays on body; no_claim=a real browser's focus fix-up
		const next = await moveDownFocused([sp("Ann"), sp("Bo"), sp("Cy")], "Ann");
		focusElsewhere().remove();
		expect(document.activeElement).toBe(document.body);
		await act(async () =>
			next.resolve(listOf([sp("Bo"), sp("Ann"), sp("Cy")])),
		);
		expect(document.activeElement).toBe(button("Move down Ann"));
	});

	it("uses the other direction's button when the speaker reached an end", async () => {
		// protects=focus is not lost on a disabled end button; fails_when=focus is on body or the disabled button; no_claim=a real browser's focus fix-up
		const next = await moveDownFocused([sp("Ann"), sp("Bo")], "Ann");
		await act(async () => next.resolve(listOf([sp("Bo"), sp("Ann")])));
		expect(document.activeElement).toBe(button("Move up Ann"));
	});

	it("does not take focus from something focused since the move", async () => {
		// protects=the page never yanks focus; fails_when=the Move button is focused over the user's field; no_claim=a field inside the moved card
		const next = await moveDownFocused([sp("Ann"), sp("Bo"), sp("Cy")], "Ann");
		const input = focusElsewhere();
		await act(async () =>
			next.resolve(listOf([sp("Bo"), sp("Ann"), sp("Cy")])),
		);
		expect(document.activeElement).toBe(input);
		input.remove();
	});

	it.each([
		"Keep",
		"Escape",
	] as const)("returns focus to Remove after %s", async (how) => {
		// protects=a keyboard user stays where they were; fails_when=focus drops to body; no_claim=screen-reader announcements
		await mountWith([sp("Bo", { timing: { elapsedSeconds: 65 } })]);
		button("Remove Bo").focus();
		await pressRemove("Bo");
		if (how === "Keep") await answer("Keep");
		else {
			await act(async () => {
				fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
			});
			await advance(1);
		}
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(document.activeElement).toBe(button("Remove Bo"));
	});

	it("after a confirmed remove, moves focus to the Table Topics speakers and sends that speaker", async () => {
		// protects=focus lands somewhere stable and the confirmed row is the one deleted; fails_when=focus is on body or the id is another speaker's; no_claim=the server's cascade
		await mountWith([sp("Ann"), sp("Bo", { timing: { elapsedSeconds: 65 } })]);
		await pressRemove("Bo");
		await answer("Remove");
		expect(sent(removeTableTopicsSpeakerAsTimerFn)).toMatchObject([
			{ id: "speaker-Bo" },
		]);
		expect(document.activeElement).toBe(
			screen.getByRole("group", { name: "Table Topics speakers" }),
		);
	});

	it.each([
		"succeeds",
		"add fails",
		"move fails",
	] as const)("re-reads the list after an Undo that %s", async (kind) => {
		// protects=every Undo outcome ends with the server's list; fails_when=no list call follows; no_claim=what it returns
		if (kind === "add fails") {
			vi.mocked(addTableTopicsSpeakerAsTimerFn).mockRejectedValue(
				new Error("Full."),
			);
		}
		if (kind === "move fails") {
			vi.mocked(moveTableTopicsSpeakerAsTimerFn).mockRejectedValue(
				new Error("Past the end."),
			);
		}
		await mountWith([sp("Ann"), sp("Bo")]);
		await pressRemove("Ann");
		const before = listCalls();
		await pressUndo();
		expect(listCalls()).toBe(before + 1);
	});
});
