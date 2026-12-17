// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMeetingCover } from "./use-meeting-cover";

const invalidate = vi.fn(async () => {});
vi.mock("@tanstack/react-router", () => ({
	useRouter: () => ({ invalidate }),
}));
const toastSuccess = vi.fn();
vi.mock("sonner", () => ({
	toast: { success: (...a: unknown[]) => toastSuccess(...a) },
}));
const showWriteError = vi.fn();
vi.mock("#/components/write-error-toast", () => ({
	showWriteError: (...a: unknown[]) => showWriteError(...a),
}));
vi.mock("#/server/role-definitions", () => ({
	getPublicClubRoles: vi.fn(async () => []),
}));
vi.mock("#/server/meetings", () => ({}));
const s = {
	addSpeakerSlot: vi.fn(async (_a: unknown) => ({})),
	claimSlot: vi.fn(async (_a: unknown) => ({})),
	confirmSlot: vi.fn(async (_a: unknown) => ({})),
	moveEvaluatorSlot: vi.fn(async (_a: unknown) => ({})),
	moveSpeakerSlot: vi.fn(async (_a: unknown) => ({})),
	reassignSlot: vi.fn(async (_a: unknown) => ({})),
	releaseSlot: vi.fn(async (_a: unknown) => ({})),
	removeRoleSlot: vi.fn(async (_a: unknown) => ({})),
	removeSpeakerSlot: vi.fn(async (_a: unknown) => ({})),
	unconfirmSlot: vi.fn(async (_a: unknown) => ({})),
};
vi.mock("#/server/slots", () => ({
	addSpeakerSlot: (a: unknown) => s.addSpeakerSlot(a),
	claimSlot: (a: unknown) => s.claimSlot(a),
	confirmSlot: (a: unknown) => s.confirmSlot(a),
	moveEvaluatorSlot: (a: unknown) => s.moveEvaluatorSlot(a),
	moveSpeakerSlot: (a: unknown) => s.moveSpeakerSlot(a),
	reassignSlot: (a: unknown) => s.reassignSlot(a),
	releaseSlot: (a: unknown) => s.releaseSlot(a),
	removeRoleSlot: (a: unknown) => s.removeRoleSlot(a),
	removeSpeakerSlot: (a: unknown) => s.removeSpeakerSlot(a),
	unconfirmSlot: (a: unknown) => s.unconfirmSlot(a),
}));
const slotRef = { id: "slot1" };
vi.mock("./cover-landing-card", async (orig) => ({
	...(await orig<typeof import("./cover-landing-card")>()),
	coverLandingView: () => ({ slot: slotRef, roleLabel: "Timer" }),
}));
vi.mock("./cover-chip", () => ({
	coverMeetingOver: () => false,
	coverChipsFor: () => [{ request: { slotId: "slot1" } }],
}));

const requireIdentity = vi.fn(
	async (): Promise<{ id: string } | null> => ({
		id: "me",
	}),
);
const base = {
	clubUuid: "c1",
	clubSlug: "club",
	meeting: {
		id: "m1",
		status: "scheduled",
		scheduledAt: "2026-11-05T19:00:00Z",
	},
	slots: [],
	coverRequests: [],
	meetingNumber: 7,
	timezone: "UTC",
	urlKey: "uuid-1",
	search: {},
	now: new Date("2026-11-02T00:00:00Z"),
	over: false,
	roleCounts: {},
	canManage: false,
	effectiveCanManage: false,
	isSignedIn: true,
	myId: "me",
	managerActorId: "mgr" as string | null,
	requireIdentity,
};
function setup(over: Record<string, unknown> = {}) {
	const qc = new QueryClient();
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={qc}>{children}</QueryClientProvider>
	);
	return renderHook(() => useMeetingCover({ ...base, ...over } as never), {
		wrapper,
	});
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("useMeetingCover", () => {
	it("hands a manager the manager actions: claim acts as the session member", async () => {
		const { result } = setup({ effectiveCanManage: true });
		await result.current.actions.claim(slotRef as never, undefined);
		expect(s.claimSlot).toHaveBeenCalledWith({
			data: {
				slotId: "slot1",
				memberId: "mgr",
				actorMemberId: "mgr",
				speakerDetails: undefined,
			},
		});
		expect(requireIdentity).not.toHaveBeenCalled();
	});

	it("refuses a manager claim with no linked member rather than writing", async () => {
		const { result } = setup({
			effectiveCanManage: true,
			managerActorId: null,
		});
		await expect(
			result.current.actions.claim(slotRef as never, undefined),
		).rejects.toThrow(/isn't linked/);
		expect(s.claimSlot).not.toHaveBeenCalled();
	});

	it("hands everyone else the self actions: claim resolves the identity first and stops when there is none", async () => {
		const { result } = setup();
		await result.current.actions.claim(slotRef as never, undefined);
		expect(s.claimSlot).toHaveBeenCalledWith({
			data: {
				slotId: "slot1",
				memberId: "me",
				actorMemberId: "me",
				speakerDetails: undefined,
			},
		});
		requireIdentity.mockResolvedValueOnce(null);
		await result.current.actions.claim(slotRef as never, undefined);
		expect(s.claimSlot).toHaveBeenCalledTimes(1);
	});

	it("self takeover and addSpeaker use the resolved identity", async () => {
		const { result } = setup();
		await result.current.actions.takeover?.(slotRef as never);
		expect(s.reassignSlot).toHaveBeenCalledWith({
			data: { slotId: "slot1", memberId: "me" },
		});
		await result.current.actions.addSpeaker?.();
		expect(s.addSpeakerSlot).toHaveBeenCalledWith({
			data: { meetingId: "m1", selfMemberId: "me" },
		});
		expect(toastSuccess).toHaveBeenCalledWith("Speaker added.");
	});

	// Manager actions (#1476). The manager arm sends NO actor on release (the
	// server reads the session, #763) and `managerActorId` on takeover; the
	// agenda calls `onMutated` after each, which is the router refresh.
	it("manager release, confirm and unconfirm send only the slot id", async () => {
		const { result } = setup({ effectiveCanManage: true });
		await result.current.actions.release?.(slotRef as never);
		expect(s.releaseSlot).toHaveBeenCalledWith({ data: { slotId: "slot1" } });
		await result.current.actions.confirm?.(slotRef as never);
		expect(s.confirmSlot).toHaveBeenCalledWith({ data: { slotId: "slot1" } });
		await result.current.actions.unconfirm?.(slotRef as never);
		expect(s.unconfirmSlot).toHaveBeenCalledWith({ data: { slotId: "slot1" } });
		await result.current.actions.onMutated?.();
		expect(invalidate).toHaveBeenCalledTimes(1);
	});

	it("manager takeover reassigns to the session member and refuses with none linked", async () => {
		const { result } = setup({ effectiveCanManage: true });
		await result.current.actions.takeover?.(slotRef as never);
		expect(s.reassignSlot).toHaveBeenCalledWith({
			data: { slotId: "slot1", memberId: "mgr" },
		});
		const unlinked = setup({
			effectiveCanManage: true,
			managerActorId: null,
		});
		await expect(
			unlinked.result.current.actions.takeover?.(slotRef as never),
		).rejects.toThrow(/isn't linked/);
		expect(s.reassignSlot).toHaveBeenCalledTimes(1);
	});

	it("manager moveSpeaker, moveEvaluator and removeRole pass the slot and direction", async () => {
		const { result } = setup({ effectiveCanManage: true });
		await result.current.actions.moveSpeaker?.(slotRef as never, "up");
		expect(s.moveSpeakerSlot).toHaveBeenCalledWith({
			data: { slotId: "slot1", direction: "up" },
		});
		await result.current.actions.moveEvaluator?.(slotRef as never, "down");
		expect(s.moveEvaluatorSlot).toHaveBeenCalledWith({
			data: { slotId: "slot1", direction: "down" },
		});
		await result.current.actions.removeRole?.(slotRef as never);
		expect(s.removeRoleSlot).toHaveBeenCalledWith({
			data: { slotId: "slot1" },
		});
	});

	it("manager addSpeaker and removeSpeaker carry the session member, with no toast", async () => {
		const { result } = setup({ effectiveCanManage: true });
		await result.current.actions.addSpeaker?.();
		expect(s.addSpeakerSlot).toHaveBeenCalledWith({
			data: { meetingId: "m1", selfMemberId: "mgr" },
		});
		await result.current.actions.removeSpeaker?.();
		expect(s.removeSpeakerSlot).toHaveBeenCalledWith({
			data: { meetingId: "m1", selfMemberId: "mgr" },
		});
		expect(toastSuccess).not.toHaveBeenCalled();
	});

	it("self release needs no identity; self removeSpeaker resolves it, toasts, and stops when there is none", async () => {
		const { result } = setup();
		await result.current.actions.release?.(slotRef as never);
		expect(s.releaseSlot).toHaveBeenCalledWith({ data: { slotId: "slot1" } });
		expect(requireIdentity).not.toHaveBeenCalled();
		await result.current.actions.removeSpeaker?.();
		expect(s.removeSpeakerSlot).toHaveBeenCalledWith({
			data: { meetingId: "m1", selfMemberId: "me" },
		});
		expect(toastSuccess).toHaveBeenCalledWith("Speaker removed.");
		requireIdentity.mockResolvedValueOnce(null);
		await result.current.actions.removeSpeaker?.();
		expect(s.removeSpeakerSlot).toHaveBeenCalledTimes(1);
	});

	it("refreshes the loader after a mutation", async () => {
		const { result } = setup();
		await result.current.actions.onMutated?.();
		expect(invalidate).toHaveBeenCalledTimes(1);
	});

	it("predicts a decline frees roles for an officer or for the viewer's own row only", () => {
		const officer = setup({ canManage: true }).result.current;
		expect(officer.declineFreesRoles("other")).toBe(true);
		const member = setup().result.current;
		expect(member.declineFreesRoles("me")).toBe(true);
		expect(member.declineFreesRoles("other")).toBe(false);
		const anon = setup({ isSignedIn: false }).result.current;
		expect(anon.declineFreesRoles("me")).toBe(false);
	});

	it("a late release opens the cover sheet for that slot, and closing clears it", () => {
		const { result } = setup();
		act(() =>
			result.current.onOwnLateRelease({ id: "slot1", role: "Timer" } as never),
		);
		expect(result.current.coverSlots).toHaveLength(1);
		expect(result.current.coverSlots[0]).toMatchObject({
			slotId: "slot1",
			meetingId: "m1",
			clubSlug: "club",
			urlKey: "uuid-1",
			timeZone: "UTC",
		});
		act(() => result.current.closeCoverSheet());
		expect(result.current.coverSlots).toEqual([]);
	});

	it("taking a covered role claims it as the resolved member, toasts the role and refreshes", async () => {
		const { result } = setup({ search: { cover: "slot1" } });
		await act(() => result.current.takeCoveredRole());
		expect(s.claimSlot).toHaveBeenCalledWith({
			data: {
				slotId: "slot1",
				memberId: "me",
				actorMemberId: "me",
				speakerDetails: undefined,
			},
		});
		expect(toastSuccess).toHaveBeenCalledWith("You're on as Timer.");
		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(result.current.coverTakeBusy).toBe(false);
	});

	it("exposes the chip by slot id and dismisses the landing card", () => {
		const { result } = setup();
		expect(result.current.coverChipBySlotId.get("slot1")).toBeDefined();
		act(() => result.current.dismissCoverCard());
	});
	// #1863 AC2. protects=a refusal names the member the CLICK resolved: the
	//   pick is made inside `takeCoveredRole`, after the render that built the
	//   hook's own identity (undefined for a visitor with no pick yet).
	// fails_when=the catch reads the render-time identity, so a member picked
	//   during the click gets the plain /signin toast instead of the sheet.
	// no_claim=the toast's own wiring (write-error-toast tests).
	describe("a refused take names the member resolved during the click", () => {
		const refused = new Error("Sign in required");

		it("pick made during the click: the refusal carries that member", async () => {
			s.claimSlot.mockRejectedValueOnce(refused);
			requireIdentity.mockResolvedValueOnce({ id: "picked" });
			const { result } = setup({ search: { cover: "slot1" }, myId: null });
			await act(() => result.current.takeCoveredRole());
			expect(showWriteError).toHaveBeenCalledWith(
				refused,
				"Something went wrong.",
				{ clubId: "c1", memberId: "picked" },
			);
		});

		it("no pick (picker dismissed): nothing is written and nothing is refused", async () => {
			requireIdentity.mockResolvedValueOnce(null);
			const { result } = setup({ search: { cover: "slot1" }, myId: null });
			await act(() => result.current.takeCoveredRole());
			expect(s.claimSlot).not.toHaveBeenCalled();
			expect(showWriteError).not.toHaveBeenCalled();
		});

		it("a viewer already picked at render: the refusal carries them", async () => {
			s.claimSlot.mockRejectedValueOnce(refused);
			const { result } = setup({ search: { cover: "slot1" } });
			await act(() => result.current.takeCoveredRole());
			expect(showWriteError).toHaveBeenCalledWith(
				refused,
				"Something went wrong.",
				{ clubId: "c1", memberId: "me" },
			);
		});
	});
});
