// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CancelRangeDialog } from "#/components/club/cancel-range-dialog";
import {
	RANGE_NO_RULE_MESSAGE,
	RANGE_STALE_MESSAGE,
	type RangeCancelPlan,
} from "#/lib/meeting-range-cancel";

afterEach(cleanup);

const PLAN: RangeCancelPlan = {
	startDate: "2027-02-08",
	endDate: "2027-03-08",
	noRule: false,
	toCreate: [
		{ date: "2027-02-25", scheduledAt: "2027-02-26T00:45:00.000Z" },
		{ date: "2027-03-04", scheduledAt: "2027-03-05T00:45:00.000Z" },
	],
	toCancel: [
		{
			meetingId: "m1",
			date: "2027-02-18",
			scheduledAt: "2027-02-19T00:45:00.000Z",
			holders: [{ roleName: "Timer", name: "Ana Ruiz" }],
		},
	],
	skipped: [
		{
			meetingId: "m2",
			date: "2027-02-11",
			scheduledAt: "2027-02-12T00:45:00.000Z",
			reason: "already_cancelled",
		},
	],
};

function mount(over: Partial<React.ComponentProps<typeof CancelRangeDialog>>) {
	const onConfirm = vi.fn();
	const onOpenChange = vi.fn();
	render(
		<CancelRangeDialog
			open
			onOpenChange={onOpenChange}
			plan={PLAN}
			stale={false}
			submitting={false}
			done={null}
			onConfirm={onConfirm}
			{...over}
		/>,
	);
	return { onConfirm, onOpenChange };
}

describe("CancelRangeDialog (#1855)", () => {
	// protects=the officer sees all three groups, with counts, holders and the
	// skip reason, and a confirm button that counts A + C;
	// fails_when=a group is missing, a count is wrong or the button counts
	// skipped meetings; no_claim=layout and wrapping at any width: nothing here measures geometry.
	it("renders the three groups and counts the confirm button as A + C", async () => {
		const { onConfirm } = mount({});
		expect(screen.getByText("Will be added as cancelled (2)")).toBeTruthy();
		expect(screen.getByText("Will be cancelled (1)")).toBeTruthy();
		expect(screen.getByText("Left as they are (1)")).toBeTruthy();
		expect(screen.getByText("Timer: Ana Ruiz")).toBeTruthy();
		// The weekday-and-year day label, with no timezone shift (2027-02-25 is a Thursday).
		expect(screen.getByText("Thu, Feb 25, 2027")).toBeTruthy();
		expect(screen.getByText(/Already cancelled/)).toBeTruthy();
		const button = screen.getByRole("button", { name: "Cancel 3 meetings" });
		await userEvent.click(button);
		expect(onConfirm).toHaveBeenCalledOnce();
	});

	// protects=a group with nothing in it is not shown at all;
	// fails_when=an empty heading "(0)" renders; no_claim=none beyond protects.
	it("hides empty groups", () => {
		mount({ plan: { ...PLAN, toCreate: [], skipped: [] } });
		expect(screen.queryByText(/Will be added as cancelled/)).toBeNull();
		expect(screen.queryByText(/Left as they are/)).toBeNull();
		expect(screen.getByText("Will be cancelled (1)")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Cancel 1 meeting" }),
		).toBeTruthy();
	});

	// protects=a club with no schedule is told no future dates are blocked, and a
	// stale plan says the list changed; fails_when=either sentence is missing;
	// no_claim=none beyond protects.
	it("shows the no-schedule and stale sentences", () => {
		mount({ plan: { ...PLAN, noRule: true, toCreate: [] }, stale: true });
		expect(screen.getByText(RANGE_NO_RULE_MESSAGE)).toBeTruthy();
		expect(screen.getByText(RANGE_STALE_MESSAGE)).toBeTruthy();
	});

	// protects=nothing to do cannot be confirmed; fails_when=the button is
	// enabled at N = 0 (a click would apply an empty plan); no_claim=none.
	it("disables the button when nothing would change", () => {
		mount({ plan: { ...PLAN, toCreate: [], toCancel: [] } });
		expect(screen.getByText("Nothing to cancel in this range.")).toBeTruthy();
		const button = screen.getByRole("button", {
			name: "Cancel 0 meetings",
		}) as HTMLButtonElement;
		expect(button.disabled).toBe(true);
	});

	// protects=after the apply the drafted notices are listed, each with Copy, and
	// the no-holder case says so; fails_when=the notices are dropped or the empty
	// message is missing; no_claim=clipboard behaviour is not exercised.
	it("lists the drafted notices after success", () => {
		mount({
			done: {
				created: 2,
				cancelled: 1,
				notices: [
					{
						meetingId: "m1",
						date: "2027-02-18",
						text: "Our meeting on Feb 18 is cancelled.\n\nTimer: Ana Ruiz",
					},
				],
			},
		});
		const list = screen.getByTestId("range-notices");
		expect(within(list).getByText(/Timer: Ana Ruiz/)).toBeTruthy();
		expect(within(list).getByRole("button", { name: /Copy/ })).toBeTruthy();
	});

	// protects=with no role holders the dialog says there is no one to tell and
	// offers Close; fails_when=the sentence is missing, or the footer Close is
	// gone (only the corner X would be left); no_claim=none beyond protects.
	it("says there is no one to tell when no notices were drafted", () => {
		mount({ done: { created: 2, cancelled: 0, notices: [] } });
		expect(
			screen.getByText(
				"No one was assigned to these meetings, so there is no one to tell.",
			),
		).toBeTruthy();
		// The dialog's corner X is also named Close; the footer button is the second.
		expect(screen.getAllByRole("button", { name: "Close" }).length).toBe(2);
	});

	// protects=while the apply is in flight the officer sees progress on the
	// confirm button (spinner and text, not only disabled) and the dialog cannot
	// be dismissed by the corner X, Escape or a click outside, so the notices the
	// result carries are not lost; fails_when=any of the three closes it, the X is
	// offered, or the button reads as an idle "Cancel 3 meetings";
	// no_claim=the pointer-outside click is simulated on the overlay in jsdom.
	it("blocks every dismissal and shows progress while submitting", async () => {
		const { onOpenChange } = mount({ submitting: true });
		const button = screen.getByRole("button", {
			name: /Cancelling/,
		}) as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		expect(button.querySelector("svg.animate-spin")).not.toBeNull();
		expect(
			screen.queryByRole("button", { name: "Cancel 3 meetings" }),
		).toBeNull();
		// Footer Close is disabled and there is no corner X.
		const closes = screen.getAllByRole("button", { name: "Close" });
		expect(closes).toHaveLength(1);
		expect((closes[0] as HTMLButtonElement).disabled).toBe(true);

		await userEvent.keyboard("{Escape}");
		const overlay = document.querySelector('[data-slot="dialog-overlay"]');
		expect(overlay).not.toBeNull();
		await userEvent.click(overlay as Element);
		expect(onOpenChange).not.toHaveBeenCalled();
	});

	// protects=the same Escape and outside click still close the dialog when
	// nothing is in flight (the block is for the apply only); fails_when=the
	// dialog can never be dismissed; no_claim=none beyond protects.
	it("closes on Escape and on an outside click when not submitting", async () => {
		const { onOpenChange } = mount({});
		await userEvent.keyboard("{Escape}");
		expect(onOpenChange).toHaveBeenCalledWith(false);
		onOpenChange.mockClear();
		const overlay = document.querySelector('[data-slot="dialog-overlay"]');
		await userEvent.click(overlay as Element);
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	// protects=once the result is in, the notices are dismissable even while the
	// route is still refreshing (`submitting` can still be true then);
	// fails_when=the officer is locked out of closing the notices;
	// no_claim=none beyond protects.
	it("can be closed from the notices list even if submitting is still set", async () => {
		const { onOpenChange } = mount({
			submitting: true,
			done: { created: 1, cancelled: 0, notices: [] },
		});
		await userEvent.keyboard("{Escape}");
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
});
