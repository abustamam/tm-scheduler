// @vitest-environment jsdom
/**
 * The assign sheet's toasts say a member's speech was kept (#1712).
 *
 * protects=a reassign off a member speaker, and a guest assigned onto a member
 *   speaker's slot, toast "<title> is saved in <name>'s unscheduled speeches."
 *   as the description, whether the write ran now or was queued; no description
 *   when there is nothing to keep, or when the slot goes to the same person;
 * fails_when=the description is missing, is shown for a guest holder or a slot
 *   with no speech, or is dropped on the queued arm;
 * no_claim=the server writes (stubs here), that the speech really is unlinked
 *   (link-saved-speech.integration.test.ts), sonner's rendering
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const { claimSlot, reassignSlot, assignGuestSlot, toastSuccess } = vi.hoisted(
	() => ({
		claimSlot: vi.fn(async () => ({ ok: true })),
		reassignSlot: vi.fn(async () => ({ ok: true })),
		assignGuestSlot: vi.fn(async () => ({ ok: true })),
		toastSuccess: vi.fn(),
	}),
);
vi.mock("#/server/slots", () => ({ claimSlot, reassignSlot }));
vi.mock("#/server/guests", () => ({ assignGuestSlot }));
vi.mock("sonner", () => ({
	toast: { success: toastSuccess, error: vi.fn() },
}));
vi.mock("#/hooks/use-online-status", () => ({ useOnlineStatus: () => true }));

import { AssignSlotSheet } from "#/components/club/assign-slot-sheet";
import type { OfflineMinutesHandle } from "#/components/club/offline-role-writes";

class ResizeObserverStub {
	observe() {}
	unobserve() {}
	disconnect() {}
}
globalThis.ResizeObserver =
	ResizeObserverStub as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView = () => {};

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const NOTE = `"Ice Breaker" is saved in Zed Holder's unscheduled speeches.`;

const heldSpeaker = {
	id: "slot-sp",
	roleDefinitionId: "speaker",
	status: "claimed" as const,
	isSpeakerRole: true,
	label: "Speaker 1",
	roleName: "Speaker",
	assigneeId: "m-zed",
	assigneeName: "Zed Holder",
	assigneeGuestId: null,
	speechTitle: "Ice Breaker",
};

const baseProps = {
	roster: [
		{ id: "m-ann", name: "Ann Able" },
		{ id: "m-zed", name: "Zed Holder" },
	],
	roleByMemberId: {},
	unavailableIds: [],
	roleRecency: {},
	actorMemberId: "me",
	canReassign: true,
	allowGuests: true,
	clubGuests: [{ id: "g-1", name: "Gina Guest" }],
	onOpenChange: vi.fn(),
	onAssigned: vi.fn(),
};

/** A handle that runs the write now (online) or queues it (`queue`). */
function handle(queue: boolean) {
	const mutate = vi.fn(async (direct: () => Promise<unknown>) => {
		if (!queue) await direct();
	});
	return {
		busy: false,
		draining: false,
		pendingCount: 0,
		opMeta: () => ({ opId: "op1", queuedAt: 1, queuedBy: "me" }),
		mutate,
	} as unknown as OfflineMinutesHandle;
}

describe("AssignSlotSheet kept-speech toast (#1712)", () => {
	it("a reassign to a different member says the speech was kept", async () => {
		// protects=the online reassign toast carries the description
		// fails_when=the description is missing
		// no_claim=none beyond protects
		render(<AssignSlotSheet {...baseProps} slot={heldSpeaker} />);
		await userEvent.click(screen.getByText("Ann Able"));
		await waitFor(() =>
			expect(toastSuccess).toHaveBeenCalledWith("Role reassigned.", {
				description: NOTE,
			}),
		);
	});

	it("a QUEUED reassign carries the description too, and the write has not run", async () => {
		// protects=the offline arm (offlineMinutes present) still names the kept
		//   speech, since the unlink is certain whenever the write lands
		// fails_when=the note is only built on the direct arm
		// no_claim=that the queued op later applies (use-offline-minutes tests)
		render(
			<AssignSlotSheet
				{...baseProps}
				slot={heldSpeaker}
				offlineMinutes={handle(true)}
			/>,
		);
		await userEvent.click(screen.getByText("Ann Able"));
		await waitFor(() =>
			expect(toastSuccess).toHaveBeenCalledWith("Role reassigned.", {
				description: NOTE,
			}),
		);
		expect(reassignSlot).not.toHaveBeenCalled();
	});

	it("a reassign with no speech on the slot has no description", async () => {
		// protects=nothing is claimed when no speech exists
		// fails_when=the note ignores speechTitle
		// no_claim=none beyond protects
		render(
			<AssignSlotSheet
				{...baseProps}
				slot={{ ...heldSpeaker, speechTitle: null }}
			/>,
		);
		await userEvent.click(screen.getByText("Ann Able"));
		await waitFor(() =>
			expect(toastSuccess).toHaveBeenCalledWith("Role reassigned."),
		);
		expect(toastSuccess.mock.calls[0]).toHaveLength(1);
	});

	it("a guest assigned onto a member speaker's slot carries the description", async () => {
		// protects=putting a guest on the slot also unlinks the member's speech,
		//   and says where it went
		// fails_when=the guest toast has no description
		// no_claim=none beyond protects
		render(<AssignSlotSheet {...baseProps} slot={heldSpeaker} />);
		await userEvent.click(screen.getByText("Gina Guest"));
		await waitFor(() =>
			expect(toastSuccess).toHaveBeenCalledWith("Guest assigned.", {
				description: NOTE,
			}),
		);
		expect(assignGuestSlot).toHaveBeenCalledTimes(1);
	});

	it("a guest assigned onto an open slot has no description", async () => {
		// protects=an open slot has no speech to keep
		// fails_when=the note is built without a member holder
		// no_claim=none beyond protects
		render(
			<AssignSlotSheet
				{...baseProps}
				slot={{
					...heldSpeaker,
					status: "open",
					assigneeId: null,
					assigneeName: null,
					speechTitle: null,
				}}
			/>,
		);
		await userEvent.click(screen.getByText("Gina Guest"));
		await waitFor(() =>
			expect(toastSuccess).toHaveBeenCalledWith("Guest assigned."),
		);
		expect(toastSuccess.mock.calls[0]).toHaveLength(1);
	});
});
