// @vitest-environment jsdom

// The release toast says a member speaker's speech was kept (#1712).

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { meetingViewer } from "#/lib/meeting-viewer";
import {
	type AgendaSlot,
	MeetingAgenda,
	type MeetingAgendaActions,
	type MeetingAgendaProps,
} from "./meeting-agenda";

vi.mock("#/db", () => ({ db: {} }));
vi.mock("@tanstack/react-router", async (importOriginal) =>
	(await import("#/test/router-link-stub")).routerLinkMock(
		await importOriginal<typeof import("@tanstack/react-router")>(),
	),
);
const { toastSuccess, toastError } = vi.hoisted(() => ({
	toastSuccess: vi.fn(),
	toastError: vi.fn(),
}));
vi.mock("sonner", () => ({
	toast: Object.assign(vi.fn(), { success: toastSuccess, error: toastError }),
}));

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

function slot(over: Partial<AgendaSlot> = {}): AgendaSlot {
	return {
		id: "s1",
		roleName: "Speaker",
		roleDefinitionId: "rd1",
		category: "speaker",
		isSpeakerRole: true,
		slotIndex: 0,
		status: "claimed",
		assigneeId: "m-holder",
		assigneeName: "Holder",
		assigneeGuestId: null,
		assigneeIsGuest: false,
		speechTitle: "Ice Breaker",
		pathwayPath: null,
		projectName: null,
		projectLevel: null,
		minMinutes: null,
		maxMinutes: null,
		description: null,
		evaluates: null,
		...over,
	} as unknown as AgendaSlot;
}

function mount(opts: {
	viewerId: string;
	canManage: boolean;
	claim?: MeetingAgendaActions["claim"];
	slot?: Partial<AgendaSlot>;
	/** Hours from now to the meeting; default 30 days. */
	hoursOut?: number;
	onOwnLateRelease?: MeetingAgendaProps["onOwnLateRelease"];
	slotExtra?: MeetingAgendaProps["slotExtra"];
}) {
	const claim = vi.fn(opts.claim ?? (async () => {}));
	const release = vi.fn(async () => {});
	const onMutated = vi.fn(async () => {});
	const actions: MeetingAgendaActions = {
		claim,
		release,
		addSpeaker: async () => {},
		removeSpeaker: async () => {},
		confirm: async () => {},
		unconfirm: async () => {},
		moveSpeaker: async () => {},
		removeRole: async () => {},
		takeover: async () => {},
		onMutated,
	};
	render(
		<MeetingAgenda
			slots={[slot(opts.slot)]}
			viewer={meetingViewer({
				currentMemberId: opts.viewerId,
				canManage: opts.canManage,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
				isSignedIn: true,
			})}
			actions={actions}
			roster={[]}
			roleRecency={{}}
			roleByMemberId={{ "m-holder": "Timer" }}
			unavailableMemberIds={[]}
			shareUrl="https://gavelup.app/club/test/meeting/m1"
			meetingDate="Jan 1, 2026"
			meeting={
				{
					id: "m1",
					scheduledAt: new Date(
						Date.now() + (opts.hoursOut ?? 30 * 24) * 3_600_000,
					).toISOString(),
					status: "scheduled",
					lengthMinutes: 90,
					theme: null,
					location: null,
					wordOfTheDay: null,
					wodDefinition: null,
					wodExample: null,
					notes: null,
				} as unknown as MeetingAgendaProps["meeting"]
			}
			meetingOver={false}
			contactedMemberIds={[]}
			onOwnLateRelease={opts.onOwnLateRelease}
			slotExtra={opts.slotExtra}
		/>,
	);
	return { claim, release, onMutated };
}

type ToastOpts = { description?: string };
const lastOpts = () => toastSuccess.mock.calls[0][1] as ToastOpts | undefined;

describe("MeetingAgenda: kept-speech note on release (#1712)", () => {
	it("an officer's release describes where the speech went", async () => {
		// protects=releasing a member speaker tells the officer the speech was
		//   kept, under that member's name
		// fails_when=the officer branch drops the description
		// no_claim=that the speech is really kept (link-saved-speech.integration.test.ts)
		const { release } = mount({ viewerId: "m-officer", canManage: true });
		await userEvent.click(screen.getByRole("button", { name: "Release" }));
		await waitFor(() => expect(release).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
		expect(toastSuccess.mock.calls[0][0]).toBe("Role released.");
		expect(lastOpts()).toEqual({
			description: `"Ice Breaker" is saved in Holder's unscheduled speeches.`,
		});
	});

	it("your own release says 'your', and keeps the no-Undo rule for a slot with a speech", async () => {
		// protects=the own-role branch carries the description in the first person
		//   and still withholds Undo (a re-claim would not bring the speech back)
		// fails_when=the own branch drops the description, or Undo appears
		// no_claim=none beyond protects
		const { release } = mount({ viewerId: "m-holder", canManage: false });
		await userEvent.click(screen.getByRole("button", { name: "Release" }));
		await waitFor(() => expect(release).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
		const opts = toastSuccess.mock.calls[0][1] as ToastOpts & {
			action?: unknown;
		};
		expect(opts.description).toBe(
			`"Ice Breaker" is saved in your unscheduled speeches.`,
		);
		expect(opts.action).toBeUndefined();
	});

	it("releasing a guest speaker shows no description", async () => {
		// protects=a guest's speech is deleted on unlink, so nothing is "kept"
		// fails_when=the guest arm is dropped
		// no_claim=none beyond protects
		const { release } = mount({
			viewerId: "m-officer",
			canManage: true,
			slot: {
				assigneeId: null,
				assigneeGuestId: "g1",
				assigneeIsGuest: true,
			} as Partial<AgendaSlot>,
		});
		await userEvent.click(screen.getByRole("button", { name: "Release" }));
		await waitFor(() => expect(release).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
		expect(toastSuccess.mock.calls[0]).toEqual(["Role released."]);
	});

	it("releasing a non-speaker role shows no description", async () => {
		// protects=only speaker roles carry a speech
		// fails_when=isSpeakerRole is ignored
		// no_claim=none beyond protects
		const { release } = mount({
			viewerId: "m-officer",
			canManage: true,
			slot: { isSpeakerRole: false, roleName: "Timer" },
		});
		await userEvent.click(screen.getByRole("button", { name: "Release" }));
		await waitFor(() => expect(release).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
		expect(toastSuccess.mock.calls[0]).toEqual(["Role released."]);
	});

	it("releasing a speaker slot with no speech shows no description", async () => {
		// protects=speechTitle null means no speech row, so no claim is made
		// fails_when=the note is built without the speechTitle check
		// no_claim=none beyond protects
		const { release } = mount({
			viewerId: "m-officer",
			canManage: true,
			slot: { speechTitle: null },
		});
		await userEvent.click(screen.getByRole("button", { name: "Release" }));
		await waitFor(() => expect(release).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
		expect(toastSuccess.mock.calls[0]).toEqual(["Role released."]);
	});
});
