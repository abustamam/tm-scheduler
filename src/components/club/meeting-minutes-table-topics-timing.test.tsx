// @vitest-environment jsdom
//
// A Table Topics speaker's time on the minutes card (#1696).
//
// Its own file beside `meeting-minutes-timing.test.tsx` for the same reason that
// one is: the timing correction is a plain server fn, mocked at its boundary.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MinutesResult } from "#/server/minutes";

vi.mock("#/db", () => ({ db: {} }));
vi.mock("#/server/timings", () => ({ recordTiming: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { recordTiming } = await import("#/server/timings");
const { MeetingMinutes } = await import("./meeting-minutes");

type MinutesData = NonNullable<MinutesResult["data"]>;
type MinutesTiming = NonNullable<MinutesData["timings"]>[number];

/** A Table Topics speaker's row, judged against a 1:00-2:00 club window. */
function ttTiming(over: Partial<MinutesTiming> = {}): MinutesTiming {
	return {
		slotId: null,
		tableTopicsSpeakerId: "speaker-1",
		roleName: "Table Topics",
		assigneeName: "Ann Speaker",
		isGuest: false,
		elapsedSeconds: 90,
		markGreen: null,
		markRed: null,
		windowMinSeconds: 60,
		windowMaxSeconds: 120,
		...over,
	};
}

function renderCard(timings: MinutesTiming[], canEdit = false): void {
	const minutes: MinutesData = {
		actionItems: { open: [], resolved: [], openTotal: 0, resolvedTotal: 0 },
		meetingId: "m1",
		clubId: "c1",
		members: [],
		guests: [],
		tableTopicsSpeakers: [],
		awards: [],
		awardEligible: {
			best_speaker: { memberIds: [], guestIds: [] },
			best_evaluator: { memberIds: [], guestIds: [] },
			best_table_topics: { memberIds: [], guestIds: [] },
		},
		timings,
		counts: { present: 0, absent: 0, excused: 0, unmarked: 0, guests: 0 },
	};
	render(
		<MeetingMinutes
			meetingId="11111111-1111-4111-8111-111111111111"
			minutes={minutes}
			program={[]}
			meetingPast={true}
			meetingDayReached={true}
			canEdit={canEdit}
			clubGuests={[]}
			onMutated={() => {}}
		/>,
	);
}

beforeEach(() => {
	vi.mocked(recordTiming).mockReset();
	vi.mocked(recordTiming).mockResolvedValue({
		slotId: null,
		tableTopicsSpeakerId: "speaker-1",
		roleName: "Table Topics",
		elapsedSeconds: 100,
		markGreen: null,
		markYellow: null,
		markRed: null,
		windowMinSeconds: 60,
		windowMaxSeconds: 120,
		grantedVia: "officer" as const,
		recordedByMemberId: "member-1",
	});
});
afterEach(() => cleanup());

describe("Table Topics rows in the Timing section", () => {
	it("labels the row with the speaker and judges it by the stored window", () => {
		// protects=the screen reads "Table Topics: <name>" and the verdict from the row's window at 59/60/150/151s (no lower grace, 30 s upper grace); fails_when=the row is judged as a speech (no marks -> "No window set"); no_claim=the PDF (minutes-pdf-logic.test.ts)
		renderCard([
			ttTiming({ tableTopicsSpeakerId: "a", elapsedSeconds: 59 }),
			ttTiming({ tableTopicsSpeakerId: "b", elapsedSeconds: 60 }),
			ttTiming({ tableTopicsSpeakerId: "c", elapsedSeconds: 150 }),
			ttTiming({ tableTopicsSpeakerId: "d", elapsedSeconds: 151 }),
		]);
		expect(screen.getAllByText("Table Topics:")).toHaveLength(4);
		expect(screen.getAllByText("Ann Speaker")).toHaveLength(4);
		expect(screen.getAllByText("Qualified")).toHaveLength(2);
		expect(screen.getByText("Under time")).toBeTruthy();
		expect(screen.getByText("Over time")).toBeTruthy();
		expect(screen.queryByText("No window set")).toBeNull();
	});

	it("an officer's correction names the SPEAKER, not a slot", async () => {
		// protects=correcting a speaker's time sends exactly one subject, the speaker id, and no marks; fails_when=the correction sends a null slotId or omits the speaker; no_claim=server authz
		renderCard([ttTiming()], true);
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Correct" }));
		});
		await act(async () => {
			fireEvent.change(screen.getByLabelText("Time for Table Topics"), {
				target: { value: "1:40" },
			});
		});
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Save" }));
		});
		expect(recordTiming).toHaveBeenCalledTimes(1);
		expect(vi.mocked(recordTiming).mock.calls[0][0]).toEqual({
			data: {
				meetingId: "11111111-1111-4111-8111-111111111111",
				tableTopicsSpeakerId: "speaker-1",
				elapsedSeconds: 100,
			},
		});
	});
});
