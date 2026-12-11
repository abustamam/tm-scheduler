// @vitest-environment jsdom
//
// #1270: the `screen` variant's full-viewport height belongs to a started clock
// only. Idle, it is as tall as its contents so Start sits on a phone's first
// screen. The `card` variant is the meeting page's and does not change.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
	resolveTableTopicsMarks,
	type TableTopicsLimits,
} from "#/lib/table-topics-limits";
import { IDLE_TIMER, type TimerState } from "#/lib/timer-state";
import { SegmentClock, type TimerSegment } from "./timer-clock";

const SEGMENT: TimerSegment = {
	key: "s",
	slotId: null,
	roleLabel: "Speech",
	holder: null,
	marks: { green: 5, yellow: 6, red: 7 },
	kind: "speech",
	recordable: false,
	unrecordableReason: null,
} satisfies TimerSegment;

const STATES: Record<string, TimerState> = {
	idle: IDLE_TIMER,
	running: { phase: "running", accumulatedMs: 0, startedAt: 1000 },
	paused: { phase: "paused", accumulatedMs: 2000, startedAt: null },
	stopped: { phase: "stopped", accumulatedMs: 2000, startedAt: null },
};

function bandClassName(variant: "card" | "screen", state: TimerState) {
	const { container } = render(
		<SegmentClock
			segment={SEGMENT}
			state={state}
			now={3000}
			limits={null}
			outcome={undefined}
			canRecord={false}
			onAction={() => {}}
			variant={variant}
		/>,
	);
	return (container.querySelector("[data-band]") as HTMLElement).className;
}

afterEach(cleanup);

// #1723: the card's "Qualifies" range follows the segment's own grace rule.
// Table Topics has no grace below the minimum; a speech has 0:30.
describe("qualifying window on the card", () => {
	function cardText(segment: TimerSegment, limits: TableTopicsLimits | null) {
		const { container } = render(
			<SegmentClock
				segment={segment}
				state={IDLE_TIMER}
				now={0}
				limits={limits}
				outcome={undefined}
				canRecord={false}
				onAction={() => {}}
				variant="card"
			/>,
		);
		return container.textContent ?? "";
	}

	it("Table Topics 1:00-2:00 reads Qualifies 1:00–2:30", () => {
		const text = cardText(
			{
				...SEGMENT,
				kind: "tableTopics",
				marks: { green: 1, yellow: 1.5, red: 2 },
			},
			null,
		);
		expect(text).toContain("Qualifies 1:00–2:30");
	});

	it("a club's own Table Topics limits move both ends", () => {
		const limits = { minSeconds: 45, maxSeconds: 150 };
		const text = cardText(
			{
				...SEGMENT,
				kind: "tableTopics",
				marks: resolveTableTopicsMarks(limits),
			},
			limits,
		);
		expect(text).toContain("Qualifies 0:45–3:00");
	});

	it("a speech 1:00-2:00 keeps its 0:30 grace: Qualifies 0:30–2:30", () => {
		const text = cardText(
			{ ...SEGMENT, kind: "speech", marks: { green: 1, yellow: 1.5, red: 2 } },
			null,
		);
		expect(text).toContain("Qualifies 0:30–2:30");
	});
});

describe("screen variant height by phase", () => {
	it("idle has no full-viewport min-height", () => {
		expect(bandClassName("screen", STATES.idle)).not.toContain("min-h-svh");
	});
	it.each([
		"running",
		"paused",
		"stopped",
	])("%s fills the viewport", (phase) => {
		expect(bandClassName("screen", STATES[phase])).toContain("min-h-svh");
	});
});

describe("card variant", () => {
	it.each(Object.keys(STATES))("%s markup is unchanged", (phase) => {
		expect(bandClassName("card", STATES[phase])).toBe(
			"space-y-3 rounded-lg border border-border p-3",
		);
	});
});
