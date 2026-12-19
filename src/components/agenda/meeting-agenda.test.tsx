// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAmberClaim } from "#/components/club/claim-class-assert";
import { MeetingAttendancePanel } from "#/components/club/meeting-attendance-panel";
import { buildRoleCounts, slotLabel } from "#/lib/agenda";
import { buildPanelRoleMap, type PlanStatus } from "#/lib/attendance-panel";
import { lockedViewer } from "#/lib/meeting-lifecycle";
import { meetingViewer } from "#/lib/meeting-viewer";
import {
	type AgendaSlot,
	canEditSpeech,
	MeetingAgenda,
	type MeetingAgendaActions,
	type MeetingAgendaProps,
} from "./meeting-agenda";

// The component imports the AssignSlot/EditSpeech sheets, which pull in the
// server-fn modules and their `#/db` import. Those handlers never run in this
// render-only test, so stub the db client to avoid the eager "DATABASE_URL is
// not set" throw at import time. `vi.mock` is hoisted above the imports.
vi.mock("#/db", () => ({ db: {} }));

// "View agenda" is a router <Link>; every render here is router-less. A stand-in
// that substitutes the params into `to` keeps the href assertable without
// mounting a router around 57 sync renders.
vi.mock("@tanstack/react-router", async (importOriginal) =>
	(await import("#/test/router-link-stub")).routerLinkMock(
		await importOriginal<typeof import("@tanstack/react-router")>(),
	),
);

const testQueryClient = new QueryClient({
	defaultOptions: { queries: { retry: false } },
});
const noop = async () => {};
const actions: MeetingAgendaActions = {
	claim: noop,
	release: noop,
	addSpeaker: noop,
	removeSpeaker: noop,
	confirm: noop,
	unconfirm: noop,
	moveSpeaker: noop,
	removeRole: noop,
	takeover: noop,
	onMutated: noop,
};

function slot(over: Partial<AgendaSlot>): AgendaSlot {
	return {
		id: "s1",
		roleName: "Timer",
		roleDefinitionId: "rd1",
		category: "functionary",
		isSpeakerRole: false,
		slotIndex: 0,
		status: "open",
		assigneeId: null,
		assigneeName: null,
		speechTitle: null,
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

const DAY_MS = 86_400_000;
/** Relative so the fixtures never rot: 30 days clears any tz day boundary. */
const daysFromNow = (n: number) =>
	new Date(Date.now() + n * DAY_MS).toISOString();

function meetingFixture(
	over: Partial<{ scheduledAt: string; status: string }> = {},
): MeetingAgendaProps["meeting"] {
	return {
		id: "m1",
		clubId: "c1",
		scheduledAt: daysFromNow(30),
		status: "scheduled",
		lengthMinutes: 90,
		theme: null,
		location: null,
		wordOfTheDay: null,
		wodDefinition: null,
		wodExample: null,
		notes: null,
		...over,
	} as unknown as MeetingAgendaProps["meeting"];
}

function agendaTree(
	viewer: ReturnType<typeof meetingViewer>,
	slots: AgendaSlot[],
	pairedRoleIds?: Set<string>,
	requireIdentity?: () => Promise<{ id: string; name: string } | null>,
	extra?: Partial<MeetingAgendaProps>,
) {
	const meeting = extra?.meeting ?? meetingFixture();
	// Mirrors the route's own lift (#396 PR 2): derived from the same slots the
	// test renders, so a fixture's assignee actually shows up under a role.
	const roleCounts = buildRoleCounts(slots);
	const roleByMemberId: Record<string, string> = {};
	for (const s of slots) {
		if (s.assigneeId) roleByMemberId[s.assigneeId] = slotLabel(s, roleCounts);
	}
	return (
		<QueryClientProvider client={testQueryClient}>
			<MeetingAgenda
				slots={slots}
				viewer={viewer}
				actions={actions}
				roster={[]}
				roleRecency={{}}
				roleByMemberId={roleByMemberId}
				unavailableMemberIds={[]}
				pairedRoleIds={pairedRoleIds}
				shareUrl="https://gavelup.app/club/test/meeting/m1"
				meetingDate="Jan 1, 2026"
				meeting={meeting}
				// The route hands its own frozen answer in; the fixtures are 30 days
				// out, so "not over" unless a test says otherwise via `extra`.
				meetingOver={false}
				requireIdentity={requireIdentity}
				contactedMemberIds={[]}
				{...extra}
			/>
		</QueryClientProvider>
	);
}

function renderAgenda(...args: Parameters<typeof agendaTree>) {
	return render(agendaTree(...args));
}

describe("MeetingAgenda capability gating", () => {
	afterEach(() => cleanup());

	it("shows admin controls (stats, confirm) for a manager", () => {
		const filled = slot({
			id: "s1",
			status: "claimed",
			assigneeId: "other",
			assigneeName: "Other Person",
			category: "leadership",
			roleName: "Toastmaster",
		});
		renderAgenda(
			meetingViewer({
				currentMemberId: "me",
				canManage: true,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
			}),
			[filled],
		);
		expect(screen.getByText("Open roles:")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy();
		expect(screen.getByRole("button", { name: /Reassign/ })).toBeTruthy();
	});

	it("keeps the manager stats strip free of the removed 'Remind unfilled' placeholder (#542, F-010)", () => {
		renderAgenda(
			meetingViewer({
				currentMemberId: "me",
				canManage: true,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
			}),
			[slot({})],
		);
		// Anchor first: the SECTION the placeholder lived in is rendered — an
		// absence assertion against an unrendered section passes vacuously.
		expect(screen.getByText("Roles filled")).toBeTruthy();
		// The disabled "(soon)" button (#7) was removed by #542/F-010; this fails
		// if it — or any premature "Remind" control — comes back before reminder
		// sending actually exists.
		expect(screen.queryByRole("button", { name: /remind/i })).toBeNull();
		expect(screen.queryByText(/remind unfilled/i)).toBeNull();
	});

	it("shows a guest speaker's name (not 'Open') on a claimed slot", () => {
		// A guest (e.g. a club mentor) is assigned to a speaker slot: the slot
		// carries assigneeGuestId/assigneeName but no member id. Regression:
		// the name gate keyed off the MEMBER id, so the slot rendered "Open".
		const guestSlot = slot({
			id: "s1",
			status: "claimed",
			roleName: "Speaker",
			category: "speaker",
			isSpeakerRole: true,
			assigneeId: null,
			assigneeGuestId: "g1",
			assigneeName: "Mentor Mike",
			assigneeIsGuest: true,
		});
		renderAgenda(
			meetingViewer({
				currentMemberId: "me",
				canManage: true,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
			}),
			[guestSlot],
		);
		// The name and its guest marker are one string, "Name · Guest", the same
		// one print and the deck carry (#1164) — not a name plus a badge.
		expect(screen.getByText("Mentor Mike · Guest")).toBeTruthy();
	});

	it("hides manager-only controls for a signed-in non-manager", () => {
		const filled = slot({
			status: "claimed",
			assigneeId: "other",
			assigneeName: "Other Person",
		});
		renderAgenda(
			meetingViewer({
				currentMemberId: "me",
				canManage: false,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
				isSignedIn: true,
			}),
			[filled],
		);
		expect(screen.queryByText("Open roles:")).toBeNull();
		expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
		expect(screen.queryByRole("button", { name: /Reassign/ })).toBeNull();
		// A signed-in non-manager keeps self-serve take-over; only the
		// manager-only controls above stay hidden. (Take-over is now
		// signed-in-only — see the self-asserted-member case below.)
		expect(screen.getByText("take over")).toBeTruthy();
		expect(screen.getByText("Filled")).toBeTruthy();
	});

	it("hides takeover for a self-asserted (name-pick) member", () => {
		const filled = slot({
			status: "claimed",
			assigneeId: "other",
			assigneeName: "Other Person",
		});
		renderAgenda(
			meetingViewer({
				currentMemberId: "me",
				canManage: false,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
			}),
			[filled],
		);
		expect(screen.queryByText("take over")).toBeNull();
		expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
		expect(screen.queryByText("Open roles:")).toBeNull();
		// Not TMOD → no assign picker.
		expect(screen.queryByRole("button", { name: /Reassign/ })).toBeNull();
	});

	// #1003 / ADR-0026: `releaseSlot` and `updateSpeakerDetails` need a session
	// since #763, so a name-pick sees their own slot and not the controls the
	// server would refuse. The STATE stays: the holder's name still renders.
	describe("own-slot controls follow the session (#1003)", () => {
		const mySpeech = slot({
			id: "sp-mine",
			roleName: "Speaker",
			category: "speaker",
			isSpeakerRole: true,
			status: "claimed",
			assigneeId: "me",
			assigneeName: "Mia Pick",
		});
		const viewerFor = (over: Partial<Parameters<typeof meetingViewer>[0]>) =>
			meetingViewer({
				currentMemberId: "me",
				canManage: false,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
				...over,
			});

		it("a name-pick gets no Release and no Edit speech on their own slot, and still sees their name", () => {
			renderAgenda(viewerFor({ isSignedIn: false }), [mySpeech]);
			expect(screen.queryByRole("button", { name: "Release" })).toBeNull();
			expect(screen.queryByRole("button", { name: "Edit speech" })).toBeNull();
			expect(screen.getAllByText(/Mia Pick/).length).toBeGreaterThan(0);
		});

		it("a signed-in holder gets Release and Edit speech on their own slot", () => {
			renderAgenda(viewerFor({ isSignedIn: true }), [mySpeech]);
			expect(screen.getByRole("button", { name: "Release" })).toBeTruthy();
			expect(screen.getByRole("button", { name: "Edit speech" })).toBeTruthy();
		});

		it("canManage alone (an impersonating superadmin: no member id, no session flag) keeps Release and Edit speech", () => {
			const theirs = { ...mySpeech, assigneeId: "other" } as AgendaSlot;
			renderAgenda(
				viewerFor({
					currentMemberId: null,
					canManage: true,
					isSignedIn: false,
				}),
				[theirs],
			);
			expect(screen.getByRole("button", { name: "Release" })).toBeTruthy();
			expect(screen.getByRole("button", { name: "Edit speech" })).toBeTruthy();
		});

		const held = slot({
			id: "held",
			status: "claimed",
			assigneeId: "other",
			assigneeName: "Other Person",
		});
		const open = slot({ id: "open", roleName: "Grammarian", status: "open" });

		it("a name-pick TMOD is offered Assign on an OPEN slot and no Reassign on a HELD one", () => {
			renderAgenda(viewerFor({ isTmod: true, isSignedIn: false }), [
				held,
				open,
			]);
			expect(screen.getByRole("button", { name: "Assign…" })).toBeTruthy();
			expect(screen.queryByRole("button", { name: "Reassign…" })).toBeNull();
			expect(screen.getAllByText(/Other Person/).length).toBeGreaterThan(0);
		});

		it("a signed-in TMOD is offered both Assign and Reassign", () => {
			renderAgenda(viewerFor({ isTmod: true, isSignedIn: true }), [held, open]);
			expect(screen.getByRole("button", { name: "Assign…" })).toBeTruthy();
			expect(screen.getByRole("button", { name: "Reassign…" })).toBeTruthy();
		});

		// The call-site half of the rule: the sheet's own tests pass `canReassign`
		// in directly, so they cannot see the agenda handing it the WRONG value.
		// Opening the sheet from the agenda and finding the picker is what fails
		// if the prop is dropped or hard-coded (CODING_STANDARDS "Test coverage").
		it("Reassign… opens a sheet whose picker a signed-in TMOD can use", async () => {
			// cmdk uses layout APIs that jsdom does not implement.
			globalThis.ResizeObserver ??= class {
				observe() {}
				unobserve() {}
				disconnect() {}
			} as unknown as typeof ResizeObserver;
			Element.prototype.scrollIntoView ??= () => {};
			renderAgenda(
				viewerFor({ isTmod: true, isSignedIn: true }),
				[held],
				undefined,
				undefined,
				{ roster: [{ id: "m-ann", name: "Ann Able" }] },
			);
			await userEvent.click(screen.getByRole("button", { name: "Reassign…" }));
			expect(await screen.findByText("Ann Able")).toBeTruthy();
			expect(screen.queryByText(/Sign in to reassign it/)).toBeNull();
		});

		it("a manager with no session flag (impersonation) is still offered Reassign", () => {
			renderAgenda(
				viewerFor({
					currentMemberId: null,
					canManage: true,
					isSignedIn: false,
				}),
				[held],
			);
			expect(screen.getByRole("button", { name: "Reassign…" })).toBeTruthy();
		});
	});

	it("gives a visitor with no name an enabled Claim that resolves identity on click", async () => {
		const requireIdentity = vi.fn(async () => null); // dismissed → aborts
		renderAgenda(
			meetingViewer({
				currentMemberId: null,
				canManage: false,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
			}),
			[slot({ status: "open" })],
			undefined,
			requireIdentity,
		);
		const claim = screen.getByRole("button", { name: /^Claim / });
		expect((claim as HTMLButtonElement).disabled).toBe(false);
		await userEvent.click(claim);
		expect(requireIdentity).toHaveBeenCalled();
		// Still no manager assign picker for an anonymous visitor.
		expect(screen.queryByRole("button", { name: /Assign/ })).toBeNull();
	});

	// protects: the Claim button is amber like every open-role surface; fails_when:
	// it reverts to the green outline; no_claim: classes do not prove contrast.
	it("renders the Claim button with the amber open-role classes, none green", () => {
		renderAgenda(
			meetingViewer({
				currentMemberId: null,
				canManage: false,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
			}),
			[slot({ status: "open" })],
		);
		const c = screen.getByRole("button", { name: /^Claim / }).className;
		expectAmberClaim(c);
	});

	it("keeps Claim disabled for a memberless viewer with no requireIdentity (authed impersonation)", () => {
		renderAgenda(
			meetingViewer({
				currentMemberId: null,
				canManage: true,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
			}),
			[slot({ status: "open" })],
		);
		const claim = screen.getByRole("button", { name: /^Claim / });
		expect((claim as HTMLButtonElement).disabled).toBe(true);
	});

	it("is read-only under a locked viewer: no release on your own slot", () => {
		const mine = slot({
			status: "claimed",
			assigneeId: "me",
			assigneeName: "Me",
		});
		renderAgenda(
			lockedViewer(
				meetingViewer({
					currentMemberId: "me",
					canManage: false,
					isTmod: false,
					isGrammarian: false,
					isEditableWindow: true,
					// Signed in, so the missing Release is the LOCK's doing and not
					// the session gate's (#1003).
					isSignedIn: true,
				}),
			),
			[mine],
		);
		// Own filled slot renders read-only — "Filled", no Release button.
		expect(screen.getByText("Filled")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Release" })).toBeNull();
		expect(screen.queryByText("take over")).toBeNull();
	});

	it("is read-only under a locked viewer: open slots can't be claimed", () => {
		renderAgenda(
			lockedViewer(
				meetingViewer({
					currentMemberId: "me",
					canManage: false,
					isTmod: false,
					isGrammarian: false,
					isEditableWindow: true,
				}),
			),
			[slot({ status: "open" })],
		);
		const claim = screen.getByRole("button", { name: /^Claim / });
		expect((claim as HTMLButtonElement).disabled).toBe(true);
	});

	describe("Claim is not rendered on a closed meeting (#1090)", () => {
		const memberViewer = (over: { signedIn: boolean; me: boolean }) =>
			meetingViewer({
				currentMemberId: over.me ? "me" : null,
				canManage: false,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
				isSignedIn: over.signedIn,
			});

		it.each([
			"cancelled",
			"completed",
		])("renders no Claim on a %s meeting, for a manager viewer too", (status) => {
			renderAgenda(
				lockedViewer(memberViewer({ signedIn: true, me: true })),
				[slot({ status: "open" })],
				undefined,
				undefined,
				{ meeting: meetingFixture({ status }) },
			);
			expect(screen.queryByRole("button", { name: /^Claim / })).toBeNull();
		});

		it.each([
			"cancelled",
			"completed",
		])("renders no Claim and a disabled card even for an UNLOCKED viewer on a %s meeting", (status) => {
			renderAgenda(
				memberViewer({ signedIn: true, me: true }),
				[slot({ status: "open" })],
				undefined,
				undefined,
				{ meeting: meetingFixture({ status }) },
			);
			expect(screen.queryByRole("button", { name: /^Claim / })).toBeNull();
			const card = screen.getByRole("button", { name: /Timer/ });
			expect((card as HTMLButtonElement).disabled).toBe(true);
		});

		it("renders an enabled Claim on a scheduled meeting", () => {
			renderAgenda(memberViewer({ signedIn: true, me: true }), [
				slot({ status: "open" }),
			]);
			const claim = screen.getByRole("button", { name: /^Claim / });
			expect((claim as HTMLButtonElement).disabled).toBe(false);
		});

		it("still renders Claim for a signed-out viewer on a scheduled meeting", () => {
			renderAgenda(
				memberViewer({ signedIn: false, me: false }),
				[slot({ status: "open" })],
				undefined,
				async () => null,
			);
			expect(screen.getByRole("button", { name: /^Claim / })).toBeTruthy();
		});
	});

	it("grants the TMOD assign + speaker management on the public surface", () => {
		const openSpeaker = slot({
			id: "sp1",
			roleName: "Speaker",
			category: "speaker",
			isSpeakerRole: true,
			status: "open",
		});
		renderAgenda(
			meetingViewer({
				currentMemberId: "me",
				canManage: false,
				isTmod: true,
				isGrammarian: false,
				isEditableWindow: true,
			}),
			[openSpeaker],
		);
		expect(screen.getByRole("button", { name: /Assign/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: "+ Add speaker" })).toBeTruthy();
	});
});

describe("MeetingAgenda remove-role control (#225)", () => {
	afterEach(() => cleanup());
	const manager = () =>
		meetingViewer({
			currentMemberId: "me",
			canManage: true,
			isTmod: false,
			isGrammarian: false,
			isEditableWindow: true,
		});

	it("keeps the enabled trash on an open, unassigned, non-paired slot", () => {
		renderAgenda(manager(), [slot({ status: "open" })]);
		const trash = screen.getByRole("button", {
			name: "Remove Timer",
		}) as HTMLButtonElement;
		expect(trash.disabled).toBe(false);
	});

	it("shows a disabled trash with 'Unassign first' on an assigned slot", () => {
		renderAgenda(manager(), [
			slot({ status: "claimed", assigneeId: "other", assigneeName: "Other" }),
		]);
		const trash = screen.getByRole("button", {
			name: "Remove Timer — unavailable: Unassign first",
		}) as HTMLButtonElement;
		expect(trash.disabled).toBe(true);
		// Pointer users get the same reason as a tooltip.
		expect(trash.title).toBe("Unassign first");
	});

	it("shows a disabled trash with the pairing reason on a paired evaluator slot", () => {
		renderAgenda(
			manager(),
			[
				slot({
					id: "ev1",
					roleName: "Evaluator",
					roleDefinitionId: "rdE",
					category: "evaluator",
					status: "open",
				}),
			],
			new Set(["rdE"]),
		);
		const trash = screen.getByRole("button", {
			name: "Remove Evaluator — unavailable: Remove the paired speaker role instead",
		}) as HTMLButtonElement;
		expect(trash.disabled).toBe(true);
		expect(trash.title).toBe("Remove the paired speaker role instead");
	});

	it("omits the trash on speaker cards — '− Remove speaker' is the affordance", () => {
		renderAgenda(
			manager(),
			[
				slot({
					id: "sp1",
					roleName: "Speaker",
					roleDefinitionId: "rdS",
					category: "speaker",
					isSpeakerRole: true,
					status: "open",
				}),
			],
			new Set(["rdS"]),
		);
		expect(
			screen.queryByRole("button", { name: /^Remove Speaker/ }),
		).toBeNull();
		expect(
			screen.getByRole("button", { name: "− Remove speaker" }),
		).toBeTruthy();
	});

	it("renders no trash at all for a non-manager", () => {
		renderAgenda(
			meetingViewer({
				currentMemberId: "me",
				canManage: false,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
			}),
			[slot({ status: "open" })],
		);
		expect(screen.queryByRole("button", { name: /^Remove Timer/ })).toBeNull();
	});
});

describe("first-time marker (#1679)", () => {
	afterEach(() => cleanup());
	const viewerOf = (canManage: boolean, isTmod = false) =>
		meetingViewer({
			currentMemberId: "me",
			canManage,
			isTmod,
			isGrammarian: false,
			isEditableWindow: true,
		});
	const held = () =>
		slot({
			id: "s-first",
			status: "claimed",
			assigneeId: "other",
			assigneeName: "Other Person",
		});
	const marks = new Set(["s-first"]);

	// protects=an officer sees "1st time" on exactly the flagged slot; fails_when=the prop is not wired to the row, or marks every slot; no_claim=who is flagged (the logic tests)
	it("shows for an officer on the flagged slot only", () => {
		renderAgenda(
			viewerOf(true),
			[
				held(),
				slot({
					id: "s-other",
					status: "claimed",
					assigneeId: "x",
					assigneeName: "Xavier",
				}),
			],
			undefined,
			undefined,
			{ firstTimeSlotIds: marks },
		);
		expect(screen.getAllByTestId("first-time-marker")).toHaveLength(1);
		expect(screen.getByText("1st time")).toBeTruthy();
	});

	// protects=this meeting's Toastmaster, not an officer, sees the marker; fails_when=the marker is still gated on canAssign; no_claim=who the route passes marks to
	it("shows for the Toastmaster who is not an officer", () => {
		renderAgenda(viewerOf(false, true), [held()], undefined, undefined, {
			firstTimeSlotIds: marks,
		});
		expect(screen.getAllByTestId("first-time-marker")).toHaveLength(1);
	});

	// protects=a plain member, and a viewer with no marks, never see it even if the prop is passed; fails_when=the canManage re-check is dropped; no_claim=the route's own gate
	it("never shows for a plain member or without marks", () => {
		renderAgenda(viewerOf(false), [held()], undefined, undefined, {
			firstTimeSlotIds: marks,
		});
		expect(screen.queryByTestId("first-time-marker")).toBeNull();
		cleanup();
		renderAgenda(viewerOf(true), [held()]);
		expect(screen.queryByTestId("first-time-marker")).toBeNull();
	});
});

describe("tap-to-nudge confirm gate (#37)", () => {
	afterEach(() => cleanup());
	const manager = () =>
		meetingViewer({
			currentMemberId: "me",
			canManage: true,
			isTmod: false,
			isGrammarian: false,
			isEditableWindow: true,
		});
	const member = () =>
		meetingViewer({
			currentMemberId: "me",
			canManage: false,
			isTmod: false,
			isGrammarian: false,
			isEditableWindow: true,
		});
	const filled = () =>
		slot({
			status: "claimed",
			assigneeId: "other",
			assigneeName: "Other Person",
		});

	it("renders the confirm nudge for a manager on a filled slot", () => {
		renderAgenda(manager(), [filled()]);
		// The factory leaves holderPhone/holderEmail unset, so NudgeButtons
		// renders its no-contact fallback — proof the component rendered at all
		// under a manager viewer on a filled slot.
		expect(screen.getByText(/no contact on file/i)).toBeTruthy();
	});

	it("leads with the holder's preferred contact (#1094)", () => {
		// Wiring: `slot.holderPreferredContact` reaches `NudgeButtons`. Severing it
		// makes SMS render without the "Preferred" badge (and not first), so the
		// "SMSPreferred" entry below no longer matches.
		renderAgenda(manager(), [
			{
				...filled(),
				holderPhone: "+14155552671",
				holderEmail: "o@x.io",
				holderPreferredContact: "sms",
			},
		]);
		const links = screen
			.getAllByRole("link")
			.filter((l) => /^(SMS|WhatsApp|Email)/.test(l.textContent ?? ""));
		expect(links.map((l) => l.textContent)).toEqual([
			"SMSPreferred",
			"WhatsApp",
			"Email",
		]);
	});

	it("does not render the confirm nudge for a manager on an open slot", () => {
		renderAgenda(manager(), [slot({ status: "open" })]);
		expect(screen.queryByText(/no contact on file/i)).toBeNull();
		expect(screen.queryByRole("link", { name: /whatsapp/i })).toBeNull();
		expect(screen.queryByRole("link", { name: /email/i })).toBeNull();
	});

	it("does not render the confirm nudge for a non-manager on a filled slot", () => {
		renderAgenda(member(), [filled()]);
		expect(screen.queryByText(/no contact on file/i)).toBeNull();
		expect(screen.queryByRole("link", { name: /whatsapp/i })).toBeNull();
		expect(screen.queryByRole("link", { name: /email/i })).toBeNull();
	});

	it("renders a real Email nudge link when the holder has contact info", () => {
		renderAgenda(manager(), [
			slot({
				status: "claimed",
				assigneeId: "other",
				assigneeName: "Other Person",
				holderEmail: "other@example.com",
			}),
		]);
		expect(screen.queryByText(/no contact on file/i)).toBeNull();
		const emailLink = screen.getByRole("link", {
			name: /email/i,
		}) as HTMLAnchorElement;
		expect(emailLink.href.startsWith("mailto:other@example.com")).toBe(true);
	});

	it("passes the holder's goes-by name into the nudge draft", () => {
		// Guards the agenda→NudgeButtons wiring (#486): without this, dropping
		// `preferredName={slot.holderPreferredName}` leaves every other test green.
		renderAgenda(manager(), [
			slot({
				status: "claimed",
				assigneeId: "other",
				assigneeName: "Abdul-Rasheed Bustamam",
				holderPreferredName: "Rasheed",
				holderEmail: "r@example.com",
			}),
		]);
		const emailLink = screen.getByRole("link", {
			name: /email/i,
		}) as HTMLAnchorElement;
		const body = decodeURIComponent(emailLink.href.split("&body=")[1] ?? "");
		expect(body).toContain("Hi Rasheed,");
		expect(body).not.toContain("Abdul-Rasheed");
	});

	it("renders the recruit picker for a manager on an open slot", () => {
		renderAgenda(manager(), [slot({ status: "open" })]);
		expect(screen.getByRole("button", { name: /nudge someone/i })).toBeTruthy();
	});

	it("does not render the recruit picker on a filled slot", () => {
		renderAgenda(manager(), [filled()]);
		expect(screen.queryByRole("button", { name: /nudge someone/i })).toBeNull();
	});

	it("does not render the recruit picker for a non-manager", () => {
		renderAgenda(member(), [slot({ status: "open" })]);
		expect(screen.queryByRole("button", { name: /nudge someone/i })).toBeNull();
	});
});

describe("MeetingAgenda evaluator reorder arrows", () => {
	afterEach(() => cleanup());
	const manager = () =>
		meetingViewer({
			currentMemberId: "me",
			canManage: true,
			isTmod: false,
			isGrammarian: false,
			isEditableWindow: true,
		});
	const evaluatorSlots = () => [
		slot({
			id: "ev1",
			roleName: "Evaluator",
			roleDefinitionId: "rdE",
			category: "evaluator",
			slotIndex: 0,
			status: "open",
		}),
		slot({
			id: "ev2",
			roleName: "Evaluator",
			roleDefinitionId: "rdE",
			category: "evaluator",
			slotIndex: 1,
			status: "open",
		}),
	];
	const paired = () => new Set(["rdS", "rdE"]);

	it("renders ↑↓ on paired evaluator cards for a manager, ends disabled", () => {
		renderAgenda(manager(), evaluatorSlots(), paired());
		const ups = screen.getAllByRole("button", {
			name: /Move Evaluator .* up/,
		}) as HTMLButtonElement[];
		const downs = screen.getAllByRole("button", {
			name: /Move Evaluator .* down/,
		}) as HTMLButtonElement[];
		expect(ups).toHaveLength(2);
		expect(downs).toHaveLength(2);
		// First card can't move up; last can't move down.
		expect(ups[0].disabled).toBe(true);
		expect(ups[1].disabled).toBe(false);
		expect(downs[0].disabled).toBe(false);
		expect(downs[1].disabled).toBe(true);
	});

	/**
	 * The accessible name must identify the ROW, not just the lineup: two cards
	 * render identical-looking arrows, and a screen-reader user browsing by
	 * control hears only the label. A regression to a bare "Move evaluator up"
	 * fails here (both names would collide) while every other test in this
	 * describe keeps passing.
	 */
	it("gives each evaluator card's arrows a row-identifying name", () => {
		renderAgenda(manager(), evaluatorSlots(), paired());
		expect(
			screen.getByRole("button", { name: "Move Evaluator 1 up" }),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Move Evaluator 2 up" }),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Move Evaluator 1 down" }),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Move Evaluator 2 down" }),
		).toBeTruthy();
	});

	it("names the SPEAKER arrows by row too", () => {
		const speakers = [
			slot({
				id: "sp1",
				roleName: "Speaker",
				roleDefinitionId: "rdS",
				category: "speaker",
				isSpeakerRole: true,
				slotIndex: 0,
			}),
			slot({
				id: "sp2",
				roleName: "Speaker",
				roleDefinitionId: "rdS",
				category: "speaker",
				isSpeakerRole: true,
				slotIndex: 1,
			}),
		];
		renderAgenda(manager(), speakers, paired());
		expect(
			screen.getByRole("button", { name: "Move Speaker 1 up" }),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Move Speaker 2 down" }),
		).toBeTruthy();
	});

	it("names an UNORDERED role's arrows by holder, since the number is gone (#624)", () => {
		// A contest's contestants: the card title is the bare role name on every
		// card, so two "Move Contestant up" buttons would be indistinguishable to
		// someone browsing by control. The holder's name takes over the job the
		// number did for speakers above.
		const contestant = (
			id: string,
			slotIndex: number,
			assigneeId: string,
			assigneeName: string,
		) =>
			slot({
				id,
				roleName: "Contestant",
				roleDefinitionId: "rdC",
				category: "speaker",
				isSpeakerRole: true,
				slotsUnordered: true,
				slotIndex,
				status: "claimed",
				assigneeId,
				assigneeName,
			});
		renderAgenda(
			manager(),
			[
				contestant("c1", 0, "m1", "Faisal Ali"),
				contestant("c2", 1, "m2", "Rehanna Khan"),
			],
			paired(),
		);
		expect(
			screen.getByRole("button", { name: "Move Contestant (Faisal Ali) up" }),
		).toBeTruthy();
		expect(
			screen.getByRole("button", {
				name: "Move Contestant (Rehanna Khan) down",
			}),
		).toBeTruthy();
		// And the card titles assert no rank either.
		expect(screen.queryByText(/Contestant \d/)).toBeNull();
		expect(screen.getAllByText("Contestant")).toHaveLength(2);
	});

	it("clicking ↑ calls moveEvaluator with the slot and direction", async () => {
		const moveEvaluator = vi.fn(
			async (_slot: AgendaSlot, _direction: "up" | "down") => {},
		);
		renderAgenda(manager(), evaluatorSlots(), paired(), undefined, {
			actions: { ...actions, moveEvaluator },
		});
		const ups = screen.getAllByRole("button", { name: /Move Evaluator .* up/ });
		await userEvent.click(ups[1]);
		expect(moveEvaluator).toHaveBeenCalledTimes(1);
		expect(moveEvaluator.mock.calls[0][0]).toMatchObject({ id: "ev2" });
		expect(moveEvaluator.mock.calls[0][1]).toBe("up");
	});

	/** The ↓ button is a near-copy of the ↑ one; without this a transposed
	 *  direction argument passes every other assertion in this describe. */
	it("clicking ↓ calls moveEvaluator with direction down", async () => {
		const moveEvaluator = vi.fn(
			async (_slot: AgendaSlot, _direction: "up" | "down") => {},
		);
		renderAgenda(manager(), evaluatorSlots(), paired(), undefined, {
			actions: { ...actions, moveEvaluator },
		});
		const downs = screen.getAllByRole("button", {
			name: /Move Evaluator .* down/,
		});
		await userEvent.click(downs[0]);
		expect(moveEvaluator).toHaveBeenCalledTimes(1);
		expect(moveEvaluator.mock.calls[0][0]).toMatchObject({ id: "ev1" });
		expect(moveEvaluator.mock.calls[0][1]).toBe("down");
	});

	it("renders no evaluator arrows for a non-manager", () => {
		renderAgenda(
			meetingViewer({
				currentMemberId: "me",
				canManage: false,
				isTmod: false,
				isGrammarian: false,
				isEditableWindow: true,
			}),
			evaluatorSlots(),
			paired(),
		);
		expect(
			screen.queryByRole("button", { name: /Move Evaluator .* up/ }),
		).toBeNull();
	});

	it("renders no arrows on a non-paired evaluator role (General Evaluator)", () => {
		renderAgenda(
			manager(),
			[
				slot({
					id: "ge1",
					roleName: "General Evaluator",
					roleDefinitionId: "rdGE",
					category: "evaluator",
					status: "open",
				}),
			],
			paired(),
		);
		expect(
			screen.queryByRole("button", { name: /Move Evaluator .* up/ }),
		).toBeNull();
	});
});

/**
 * #662 — the agenda's confirm nudge records outreach.
 *
 * What the bug actually was: an officer chased the person who already HOLDS a
 * role, from the slot card they were looking at, and the attendance rail beside
 * it still read "Ask". The identical `mode="confirm"` draft in the rail recorded
 * it, so whether an ask counted depended on which of two surfaces they used.
 *
 * So the assertion is that LABEL, not the callback. A spy-only test
 * (`expect(onContacted).toHaveBeenCalledWith("m1", "nudge")`) is green for a
 * wiring that reaches a seam writing nothing, and it is the recorded trap for
 * this shape — CODING_STANDARDS.md, "Test coverage": a component tested through
 * its props cannot see a wrong prop, and a handler assertion IS the prop.
 *
 * Both surfaces are therefore mounted over ONE plan array, wired the way
 * `club.$clubId.meeting.$meetingId.tsx` wires them: `contactedMemberIds` is
 * derived from the plan by that route's own filter, the rail's role map comes
 * from the real `buildPanelRoleMap`, and `recordOutreach` stands in for
 * `setContacted` + `router.invalidate()`. The stand-in keeps that server fn's
 * `demoteFrom: ["reached_out"]` floor so the harness cannot claim a write
 * production would refuse; the floor itself belongs to the server and is
 * asserted in `outreach.integration.test.ts`.
 */
describe("MeetingAgenda confirm nudge records outreach (#662)", () => {
	afterEach(() => cleanup());

	const HOLDER = {
		id: "m-holder",
		name: "Priya Raman",
		preferredName: null,
		phone: "+15551230000",
		email: "priya@club.example",
	};
	const GUEST_SLOT_ID = "g-visitor";

	const manager = () =>
		meetingViewer({
			currentMemberId: "me",
			canManage: true,
			isTmod: false,
			isGrammarian: false,
			isEditableWindow: true,
		});

	/** One filled leadership slot. `status: "claimed"`, deliberately NOT
	 *  "confirmed": a confirmed slot makes the rail INFER "Coming · assumed" for
	 *  its holder, and that row never reads "Ask" whether outreach was recorded or
	 *  not — the fixture would then pass with the fix reverted. */
	function heldSlot(over: Partial<AgendaSlot> = {}): AgendaSlot[] {
		return [
			slot({
				id: "s-tmod",
				roleName: "Toastmaster",
				roleDefinitionId: "rd-tmod",
				category: "leadership",
				status: "claimed",
				assigneeId: HOLDER.id,
				assigneeName: HOLDER.name,
				assigneeIsGuest: false,
				assigneeGuestId: null,
				holderPhone: HOLDER.phone,
				holderEmail: HOLDER.email,
				holderPreferredName: HOLDER.preferredName,
				...over,
			}),
		];
	}

	/** The same slot held by a GUEST: `assigneeName` is populated exactly as it is
	 *  for a member — which is why `assigneeName` cannot be the gate — while
	 *  `assigneeId` is null and the id lives on `assigneeGuestId` instead. */
	const guestHeldSlot = () =>
		heldSlot({
			assigneeId: null,
			assigneeGuestId: GUEST_SLOT_ID,
			assigneeName: "Visiting Vera",
			assigneeIsGuest: true,
		});

	function Surfaces({
		slots,
		onWrite,
	}: {
		slots: AgendaSlot[];
		/** Counts REQUESTS, not resulting rows — the duplicate-tap case is about
		 *  the number of calls that leave the component, which the floor below
		 *  deliberately hides. */
		onWrite?: (memberId: string) => void;
	}) {
		const [plan, setPlan] = useState<
			{ memberId: string; status: PlanStatus }[]
		>([]);
		// `setContacted` + `router.invalidate()`, compressed. Floor-only: a row that
		// already carries a rung is left alone, so this can never report a write the
		// server would have refused.
		const recordOutreach = (memberId: string) => {
			onWrite?.(memberId);
			setPlan((rows) =>
				rows.some((r) => r.memberId === memberId)
					? rows
					: [...rows, { memberId, status: "reached_out" }],
			);
		};
		// The route's own derivation, verbatim.
		const contactedMemberIds = plan
			.filter((p) => p.status === "reached_out")
			.map((p) => p.memberId);
		const roleCounts = buildRoleCounts(slots);
		const roleByMemberId: Record<string, string> = {};
		for (const s of slots) {
			if (s.assigneeId) roleByMemberId[s.assigneeId] = slotLabel(s, roleCounts);
		}
		return (
			<>
				<div data-testid="agenda">
					<MeetingAgenda
						slots={slots}
						viewer={manager()}
						actions={actions}
						roster={[HOLDER]}
						roleRecency={{}}
						roleByMemberId={roleByMemberId}
						unavailableMemberIds={[]}
						shareUrl="https://gavelup.app/club/test/meeting/m1"
						meetingDate="Jan 1, 2026"
						meeting={meetingFixture()}
						contactedMemberIds={contactedMemberIds}
						onContacted={(memberId) => recordOutreach(memberId)}
					/>
				</div>
				<div data-testid="rail">
					<MeetingAttendancePanel
						mode="plan"
						roster={[HOLDER]}
						plan={plan}
						rungOverride={{}}
						roleByMemberId={buildPanelRoleMap(slots)}
						meetingDate="Jan 1, 2026"
						shareUrl="https://gavelup.app/club/test/meeting/m1"
						locked={false}
						onWriteRung={() => {}}
						onContacted={recordOutreach}
					/>
				</div>
				{/* The SHARED state both surfaces are driven by, rendered so the
				    guest case below can assert that no write was attempted at all —
				    a guest has no rail row of their own to read it off. */}
				<output data-testid="plan">{JSON.stringify(plan)}</output>
			</>
		);
	}

	const agenda = () => within(screen.getByTestId("agenda"));
	const rail = () => within(screen.getByTestId("rail"));
	const planState = () => screen.getByTestId("plan").textContent;

	// BOTH channels, because `NudgeButtons` wires `onClick={onContacted}` on each
	// anchor separately — covering one leaves the other severable in silence. The
	// rail renders the same two links `iconOnly`, so their accessible names are
	// the long "Message … on WhatsApp, opens in a new tab" form and cannot collide
	// with these exact-string queries; the `within(agenda())` scope is belt and
	// braces on top of that.
	it.each([
		"WhatsApp",
		"Email",
	])('the %s draft takes the role holder off "Ask"', async (channel) => {
		render(<Surfaces slots={heldSlot()} />);

		// The bug, before the click: the holder of a role, unasked.
		expect(
			rail().getByRole("button", { name: "Priya Raman status: Ask" }),
		).toBeTruthy();

		await userEvent.click(agenda().getByRole("link", { name: channel }));

		// The fix, stated as the user sees it.
		expect(
			rail().getByRole("button", { name: "Priya Raman status: Asked" }),
		).toBeTruthy();
		expect(
			rail().queryByRole("button", { name: "Priya Raman status: Ask" }),
		).toBeNull();
		// And the rung that produced it, so a label that changed for some other
		// reason cannot stand in for the write.
		expect(planState()).toBe(
			JSON.stringify([{ memberId: HOLDER.id, status: "reached_out" }]),
		);
	});

	/**
	 * The rail already carries this guard (`meeting-attendance-panel.tsx`), and it
	 * documents a MEASURED defect: a bare `<a>` takes no `disabled`, so four taps
	 * produced four calls. Wiring `onContacted` straight onto the agenda's draft
	 * links re-opens it here.
	 *
	 * Asserting `planState()` would NOT catch it — the floor-preserving stand-in
	 * (and the server's real `demoteFrom`) collapse duplicates into one row, so the
	 * rung looks identical either way. The observable is the number of REQUESTS,
	 * which is what lands N `plan_set` rows in `activity_log` and fires N router
	 * invalidations. Hence `onWrite`.
	 */
	it("records ONE write when the same draft is tapped repeatedly", async () => {
		const writes: string[] = [];
		render(<Surfaces slots={heldSlot()} onWrite={(id) => writes.push(id)} />);

		const link = agenda().getByRole("link", { name: "WhatsApp" });
		await userEvent.click(link);
		await userEvent.click(link);
		await userEvent.click(link);

		expect(writes).toEqual([HOLDER.id]);
		expect(planState()).toBe(
			JSON.stringify([{ memberId: HOLDER.id, status: "reached_out" }]),
		);
	});

	it("records ONE write across the two channels for the same holder", async () => {
		// The second channel is a different anchor with its own `onClick`, so the
		// already-contacted half of the guard is what has to stop it — not the
		// in-flight half.
		const writes: string[] = [];
		render(<Surfaces slots={heldSlot()} onWrite={(id) => writes.push(id)} />);

		await userEvent.click(agenda().getByRole("link", { name: "WhatsApp" }));
		await userEvent.click(agenda().getByRole("link", { name: "Email" }));

		expect(writes).toEqual([HOLDER.id]);
	});

	it("writes nothing for a GUEST-held slot, and keeps the drafts", async () => {
		render(<Surfaces slots={guestHeldSlot()} />);

		// The affordance is unchanged — an absent `onContacted` must not take the
		// draft links with it.
		const link = agenda().getByRole("link", { name: "WhatsApp" });
		expect(link.getAttribute("href")).toContain("15551230000");

		await userEvent.click(link);

		// A guest has no `members` row, so the plan write has no foreign key to land
		// on. Nothing is attempted. Asserted on the shared state rather than on a
		// spy: the failure this prevents is a throw at the seam, and the seam is
		// only reached if something was written.
		expect(planState()).toBe("[]");
	});
});

describe("MeetingAgenda: a holder who said they can't make it (#764)", () => {
	afterEach(() => cleanup());

	// "Timer" is the fixture's role; one Timer card, so the label is unnumbered.
	const FLAG = "Held Holder can't make it. Timer needs a new holder.";
	const held = (over: Partial<AgendaSlot> = {}) =>
		slot({
			status: "claimed",
			assigneeId: "m-held",
			assigneeName: "Held Holder",
			assigneeIsGuest: false,
			...over,
		});

	/** Name-pick identity: the unverified path, which never gets take-over. */
	const unverified = (currentMemberId = "me") =>
		meetingViewer({
			currentMemberId,
			canManage: false,
			isTmod: false,
			isGrammarian: false,
			isEditableWindow: true,
		});
	const anonymous = () =>
		meetingViewer({
			currentMemberId: null,
			canManage: false,
			isTmod: false,
			isGrammarian: false,
			isEditableWindow: true,
		});
	const signedInMember = (currentMemberId = "me") =>
		meetingViewer({
			currentMemberId,
			canManage: false,
			isTmod: false,
			isGrammarian: false,
			isEditableWindow: true,
			isSignedIn: true,
		});
	const officer = () =>
		meetingViewer({
			currentMemberId: "me",
			canManage: true,
			isTmod: false,
			isGrammarian: false,
			isEditableWindow: true,
			isSignedIn: true,
		});

	it("flags the held role as a status below the card's claim button", () => {
		renderAgenda(unverified(), [held()], undefined, undefined, {
			unavailableMemberIds: ["m-held"],
		});
		// Exact text: names the holder AND the role.
		expect(screen.getByRole("status").textContent).toBe(FLAG);
		// Outside the claim button — a button's children are presentational.
		expect(screen.getByRole("status").closest("button")).toBeNull();
		// The TEXT warning step (≥4.5:1 on white), not the 3.15:1 fill token.
		const cls = screen.getByRole("status").className;
		expect(cls).toContain("text-warning-foreground");
		expect(cls).not.toContain("--warning-strong");
	});

	it("names the role, so two cards held by one person say different things", () => {
		renderAgenda(
			unverified(),
			[
				held({ id: "s1", roleName: "Timer", roleDefinitionId: "rd1" }),
				held({ id: "s2", roleName: "Grammarian", roleDefinitionId: "rd2" }),
			],
			undefined,
			undefined,
			{ unavailableMemberIds: ["m-held"] },
		);
		expect(screen.getAllByRole("status").map((s) => s.textContent)).toEqual([
			"Held Holder can't make it. Timer needs a new holder.",
			"Held Holder can't make it. Grammarian needs a new holder.",
		]);
	});

	it("speaks in the second person on the viewer's own card", () => {
		renderAgenda(unverified("m-held"), [held()], undefined, undefined, {
			unavailableMemberIds: ["m-held"],
		});
		// Anchor: this IS the viewer's card.
		expect(screen.getByText("(you)")).toBeTruthy();
		expect(screen.getByRole("status").textContent).toBe(
			"You said you can't make it. Timer needs a new holder.",
		);
	});

	it("does not flag a holder who is not in the unavailable list", () => {
		renderAgenda(unverified(), [held()], undefined, undefined, {
			unavailableMemberIds: ["someone-else"],
		});
		// Anchor: the card rendered, so the absence below is not vacuous.
		expect(screen.getByText("Held Holder")).toBeTruthy();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("does not flag a GUEST holder, even if the id is in the list", () => {
		renderAgenda(
			unverified(),
			[held({ assigneeIsGuest: true, assigneeName: "Guest Gail" })],
			undefined,
			undefined,
			{ unavailableMemberIds: ["m-held"] },
		);
		expect(screen.getByText("Guest Gail · Guest")).toBeTruthy();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("does not flag an open slot", () => {
		renderAgenda(
			unverified(),
			[slot({ status: "open", assigneeId: null })],
			undefined,
			undefined,
			{ unavailableMemberIds: ["m-held"] },
		);
		expect(screen.getByRole("button", { name: /^Claim / })).toBeTruthy();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("does not flag under a locked viewer, even when the route says not over", () => {
		// Pins the `viewer.canClaim` term: `meetingOver` is false here, so only
		// the lock can be what hides the flag.
		renderAgenda(lockedViewer(officer()), [held()], undefined, undefined, {
			unavailableMemberIds: ["m-held"],
			meetingOver: false,
		});
		expect(screen.getByText("Held Holder")).toBeTruthy();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it.each([
		["completed", meetingFixture({ status: "completed" })],
		["past its day", meetingFixture({ scheduledAt: daysFromNow(-30) })],
	])("does not flag a meeting that is over (%s), even for an unlocked viewer", (_label, meeting) => {
		// The viewer's OWN card, so Release is present: proof the viewer is not
		// locked and only `meetingOver` can be what hides the flag. Signed in,
		// because a name-pick is not offered Release at all (#1003).
		renderAgenda(signedInMember("m-held"), [held()], undefined, undefined, {
			unavailableMemberIds: ["m-held"],
			meeting,
			meetingOver: true,
		});
		expect(screen.getByRole("button", { name: /Release/ })).toBeTruthy();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("does not flag a cancelled meeting", () => {
		renderAgenda(signedInMember("m-held"), [held()], undefined, undefined, {
			unavailableMemberIds: ["m-held"],
			meeting: meetingFixture({ status: "cancelled" }),
			meetingOver: false,
		});
		expect(screen.getByRole("button", { name: /Release/ })).toBeTruthy();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("fails closed when a caller omits meetingOver", () => {
		const { rerender } = renderAgenda(
			unverified(),
			[held()],
			undefined,
			undefined,
			{ unavailableMemberIds: ["m-held"] },
		);
		expect(screen.getByRole("status")).toBeTruthy();
		// Same props minus `meetingOver`: the component's default takes over.
		const props: MeetingAgendaProps = {
			slots: [held()],
			viewer: unverified(),
			actions,
			roster: [],
			roleRecency: {},
			roleByMemberId: {},
			unavailableMemberIds: ["m-held"],
			shareUrl: "https://gavelup.app/club/test/meeting/m1",
			meetingDate: "Jan 1, 2026",
			meeting: meetingFixture(),
			contactedMemberIds: [],
		};
		rerender(
			<QueryClientProvider client={testQueryClient}>
				<MeetingAgenda {...props} />
			</QueryClientProvider>,
		);
		expect(screen.getByText("Held Holder")).toBeTruthy();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("the meeting route hands its frozen `over` in as meetingOver", () => {
		// The component cannot see which clock its caller used; this pins that
		// the one route rendering it passes the value it computed from its `now`.
		const src = readFileSync(
			resolve(process.cwd(), "src/routes/club.$clubId.meeting.$meetingId.tsx"),
			"utf8",
		);
		expect(src).toMatch(/meetingOver=\{over\}/);
	});

	it.each([
		["an anonymous viewer", anonymous],
		["a signed-in member", signedInMember],
		["an officer", officer],
	])("renders the same flag for %s", (_label, makeViewer) => {
		renderAgenda(makeViewer(), [held()], undefined, async () => null, {
			unavailableMemberIds: ["m-held"],
		});
		expect(screen.getByRole("status").textContent).toBe(FLAG);
	});

	it("leaves the flagged slot without a Claim button for an unverified viewer", () => {
		renderAgenda(unverified(), [held()], undefined, undefined, {
			unavailableMemberIds: ["m-held"],
		});
		expect(screen.getByRole("status").textContent).toBe(FLAG);
		// Not `open`, so the flag does not make it claimable.
		expect(screen.queryByRole("button", { name: /^Claim / })).toBeNull();
		expect(screen.getByText("Filled")).toBeTruthy();
	});
});

// The Edit speech sheet's introduction comes from the members-only
// `speechIntroductions` map; the lookup has three outcomes.
describe("Edit speech sheet introduction lookup", () => {
	const mine = slot({
		id: "sp-intro",
		roleName: "Speaker",
		category: "speaker",
		isSpeakerRole: true,
		status: "claimed",
		assigneeId: "me",
		assigneeName: "Mia Pick",
	});
	const viewer = meetingViewer({
		currentMemberId: "me",
		canManage: false,
		isTmod: false,
		isGrammarian: false,
		isEditableWindow: true,
		isSignedIn: true,
	});
	// A sheet left open holds `pointer-events: none` on the body (Radix), which
	// would block the next test's click.
	afterEach(() => {
		cleanup();
		document.body.style.pointerEvents = "";
		document.body.removeAttribute("data-scroll-locked");
	});
	async function openSheet(speechIntroductions: Record<string, string> | null) {
		renderAgenda(viewer, [mine], undefined, undefined, {
			speechIntroductions,
		});
		await userEvent.click(screen.getByRole("button", { name: "Edit speech" }));
	}

	it("no map (a non-member): the field is not drawn", async () => {
		await openSheet(null);
		expect(screen.queryByLabelText("Introduction")).toBeNull();
	});

	it("a map without the slot: an empty field is shown", async () => {
		await openSheet({ other: "Not mine" });
		const box = (await screen.findByLabelText(
			"Introduction",
		)) as HTMLTextAreaElement;
		expect(box.value).toBe("");
	});

	it("a map with the slot: the field is prefilled", async () => {
		await openSheet({ "sp-intro": "Introduce Mia" });
		const box = (await screen.findByLabelText(
			"Introduction",
		)) as HTMLTextAreaElement;
		expect(box.value).toBe("Introduce Mia");
	});
});

// #1843: below `sm`, a member's or guest's actions are full-width 44px rows
// under the role text; an officer keeps today's right-aligned column (#1797).
describe("MeetingAgenda action rows below sm (#1843)", () => {
	afterEach(() => cleanup());
	const viewerOf = (over: Partial<Parameters<typeof meetingViewer>[0]>) =>
		meetingViewer({
			currentMemberId: null,
			canManage: false,
			isTmod: false,
			isGrammarian: false,
			isEditableWindow: true,
			...over,
		});
	const open = slot({ id: "o1", status: "open" });
	const mine = slot({
		id: "m1",
		status: "claimed",
		assigneeId: "me",
		assigneeName: "Mia Pick",
	});
	const classes = (el: HTMLElement) => el.className.split(/\s+/);

	// protects: a phone guest's Claim is a full-width 44px row; fails_when: w-full or min-h-11 is dropped; no_claim: real layout at 375px (measured in the PR)
	it("gives a signed-out guest's Claim w-full, min-h-11 and their sm: resets", () => {
		renderAgenda(viewerOf({}), [open], undefined, async () => null);
		const c = classes(screen.getByRole("button", { name: /^Claim / }));
		expect(c).toContain("w-full");
		expect(c).toContain("min-h-11");
		expect(c).toContain("sm:w-auto");
		expect(c).toContain("sm:min-h-0");
		const column = screen.getByRole("button", { name: /^Claim / })
			.parentElement as HTMLElement;
		expect(classes(column)).toContain("items-stretch");
		expect(classes(column)).toContain("sm:items-end");
	});

	it("gives a member's own-role Release and Edit speech the same rows", () => {
		const speech = {
			...mine,
			roleName: "Speaker",
			category: "speaker",
			isSpeakerRole: true,
		} as AgendaSlot;
		renderAgenda(viewerOf({ currentMemberId: "me", isSignedIn: true }), [
			speech,
		]);
		for (const name of ["Release", "Edit speech"]) {
			const c = classes(screen.getByRole("button", { name }));
			expect(c).toContain("min-h-11");
			expect(c).toContain("sm:min-h-0");
		}
		expect(classes(screen.getByRole("button", { name: "Release" }))).toContain(
			"w-full",
		);
		// The same row on both sides: the `sm:` resets put them back at `sm`+.
		for (const name of ["Release", "Edit speech"]) {
			const c = classes(screen.getByRole("button", { name }));
			expect(c).toContain("sm:w-auto");
		}
		expect(
			classes(screen.getByRole("button", { name: "Edit speech" })),
		).toContain("w-full");
	});

	const heldByOther = slot({
		id: "h1",
		status: "claimed",
		assigneeId: "other",
		assigneeName: "Omar Other",
	});

	// protects: a signed-in member's "take over" link is a full-width 44px row and the Filled badge sits left; fails_when: memberLinkClass or the badge's self-start is dropped
	it("gives a member's take-over link the phone row and the Filled badge self-start", () => {
		renderAgenda(viewerOf({ currentMemberId: "me", isSignedIn: true }), [
			heldByOther,
		]);
		const link = classes(screen.getByRole("button", { name: /^Take over / }));
		for (const k of [
			"flex",
			"min-h-11",
			"w-full",
			"items-center",
			"justify-center",
			"sm:inline",
			"sm:min-h-0",
			"sm:w-auto",
		]) {
			expect(link).toContain(k);
		}
		const badge = classes(screen.getByText("Filled"));
		expect(badge).toContain("self-start");
		expect(badge).toContain("sm:self-auto");
	});

	// protects: the TMOD (canAssign without canManage) keeps today's column; fails_when: the `|| viewer.canAssign` half of officerView is dropped
	it("treats a Toastmaster (canAssign, not canManage) as an officer view", () => {
		renderAgenda(
			viewerOf({ currentMemberId: "tm", isTmod: true, isSignedIn: true }),
			[heldByOther, { ...open, id: "o2" } as AgendaSlot],
			undefined,
			async () => null,
		);
		const link = classes(screen.getByRole("button", { name: /^Take over / }));
		const badge = classes(screen.getByText("Filled"));
		const claim = classes(screen.getByRole("button", { name: /^Claim / }));
		for (const c of [link, badge, claim]) {
			expect(c).not.toContain("w-full");
			expect(c).not.toContain("min-h-11");
			expect(c).not.toContain("self-start");
			expect(c).not.toContain("sm:inline");
		}
		const column = screen.getByRole("button", { name: /^Take over / })
			.parentElement as HTMLElement;
		expect(classes(column)).toContain("items-end");
		expect(classes(column)).not.toContain("items-stretch");
	});

	it("leaves an officer's Edit speech link without the phone row classes", () => {
		const speech = {
			...mine,
			roleName: "Speaker",
			category: "speaker",
			isSpeakerRole: true,
		} as AgendaSlot;
		renderAgenda(viewerOf({ currentMemberId: "adm", canManage: true }), [
			speech,
		]);
		const c = classes(screen.getByRole("button", { name: "Edit speech" }));
		for (const k of ["w-full", "min-h-11", "sm:inline", "items-center"]) {
			expect(c).not.toContain(k);
		}
	});

	// protects: a locked meeting's officer is read-only (lockedViewer clears canManage and canAssign), so it gets the member layout; fails_when: that is silently changed
	it("gives a locked meeting's officer the member layout (lockedViewer clears both capabilities)", () => {
		renderAgenda(
			lockedViewer(viewerOf({ currentMemberId: "adm", canManage: true })),
			[heldByOther],
		);
		const badge = classes(screen.getByText("Filled"));
		expect(badge).toContain("self-start");
		expect(badge).toContain("sm:self-auto");
	});

	// protects: an officer's column is untouched; fails_when: officerView stops gating the classes
	it("leaves an officer's column and Release as they were", () => {
		renderAgenda(viewerOf({ currentMemberId: "adm", canManage: true }), [mine]);
		const release = screen.getByRole("button", { name: "Release" });
		const c = classes(release);
		expect(c).not.toContain("w-full");
		expect(c).not.toContain("min-h-11");
		const column = release.parentElement as HTMLElement;
		expect(classes(column)).toContain("items-end");
		expect(classes(column)).not.toContain("items-stretch");
	});

	it("leaves an officer's open-role Claim without the phone row classes", () => {
		renderAgenda(
			viewerOf({ currentMemberId: "adm", canManage: true }),
			[open],
			undefined,
			async () => null,
		);
		const c = classes(screen.getByRole("button", { name: /^Claim / }));
		expect(c).not.toContain("w-full");
		expect(c).not.toContain("min-h-11");
	});
});

// `?speech=<slotId>` opens the Edit speech sheet for the viewer who may edit
// that speech (the "add your speech details" link), and does nothing otherwise.
describe("MeetingAgenda opens the speech sheet from ?speech= (openSpeechSlotId)", () => {
	const mine = slot({
		id: "sp-open",
		roleName: "Speaker",
		category: "speaker",
		isSpeakerRole: true,
		status: "claimed",
		assigneeId: "me",
		assigneeName: "Mia Pick",
	});
	const toastmaster = slot({
		id: "tm-open",
		roleName: "Toastmaster of the Day",
		category: "leadership",
		isSpeakerRole: false,
		status: "claimed",
		assigneeId: "me",
		assigneeName: "Mia Pick",
	});
	const viewerFor = (over: Partial<Parameters<typeof meetingViewer>[0]>) =>
		meetingViewer({
			currentMemberId: "me",
			canManage: false,
			isTmod: false,
			isGrammarian: false,
			isEditableWindow: true,
			...over,
		});
	afterEach(() => {
		cleanup();
		document.body.style.pointerEvents = "";
		document.body.removeAttribute("data-scroll-locked");
	});
	const open = (
		viewer: ReturnType<typeof meetingViewer>,
		slotId: string,
		onOpenSpeechHandled = vi.fn(),
	) => {
		renderAgenda(viewer, [mine, toastmaster], undefined, undefined, {
			speechIntroductions: {},
			openSpeechSlotId: slotId,
			onOpenSpeechHandled,
		});
		return onOpenSpeechHandled;
	};

	it("a signed-in holder arrives with the sheet open, and the route is told once", async () => {
		const handled = open(viewerFor({ isSignedIn: true }), "sp-open");
		expect(await screen.findByLabelText("Introduction")).toBeTruthy();
		expect(handled).toHaveBeenCalledTimes(1);
	});

	it("a name-picked viewer (no session) gets no sheet, and the param is still consumed", () => {
		const handled = open(viewerFor({ isSignedIn: false }), "sp-open");
		expect(screen.queryByLabelText("Introduction")).toBeNull();
		expect(handled).toHaveBeenCalledTimes(1);
	});

	it("a slot that is not a speaker role never opens the sheet", () => {
		const handled = open(viewerFor({ isSignedIn: true }), "tm-open");
		expect(screen.queryByLabelText("Introduction")).toBeNull();
		expect(handled).toHaveBeenCalledTimes(1);
	});

	it("someone else's speech does not open for a signed-in non-manager", () => {
		const theirs = { ...mine, assigneeId: "other" } as AgendaSlot;
		renderAgenda(
			viewerFor({ isSignedIn: true }),
			[theirs],
			undefined,
			undefined,
			{
				speechIntroductions: {},
				openSpeechSlotId: "sp-open",
			},
		);
		expect(screen.queryByLabelText("Introduction")).toBeNull();
	});

	it("a manager's ?speech= for an OPEN slot opens nothing (the page offers no Edit speech there)", () => {
		const openSlot = {
			...mine,
			status: "open",
			assigneeId: null,
			assigneeName: null,
		} as AgendaSlot;
		const handled = vi.fn();
		renderAgenda(
			viewerFor({ isSignedIn: true, canManage: true }),
			[openSlot],
			undefined,
			undefined,
			{
				speechIntroductions: {},
				openSpeechSlotId: "sp-open",
				onOpenSpeechHandled: handled,
			},
		);
		expect(screen.queryByLabelText("Introduction")).toBeNull();
		expect(handled).toHaveBeenCalledTimes(1);
	});

	it("an id naming no slot opens nothing and is still consumed", () => {
		const handled = open(viewerFor({ isSignedIn: true }), "gone");
		expect(screen.queryByLabelText("Introduction")).toBeNull();
		expect(handled).toHaveBeenCalledTimes(1);
	});

	it("a second request for the same slot opens the sheet again after it was closed", async () => {
		const handled = vi.fn();
		const viewer = viewerFor({ isSignedIn: true });
		const tree = (id: string | undefined) =>
			agendaTree(viewer, [mine], undefined, undefined, {
				speechIntroductions: {},
				openSpeechSlotId: id,
				onOpenSpeechHandled: handled,
			});
		const { rerender } = render(tree("sp-open"));
		expect(await screen.findByLabelText("Introduction")).toBeTruthy();
		// The route strips the param, and she closes the sheet.
		rerender(tree(undefined));
		await userEvent.keyboard("{Escape}");
		await waitFor(() =>
			expect(screen.queryByLabelText("Introduction")).toBeNull(),
		);
		// She taps the link again.
		rerender(tree("sp-open"));
		expect(await screen.findByLabelText("Introduction")).toBeTruthy();
		expect(handled).toHaveBeenCalledTimes(2);
	});
});

describe("canEditSpeech", () => {
	const v = (over: object = {}) => ({
		currentMemberId: "me",
		canManage: false,
		canReleaseOwn: true,
		canEditOwnSpeech: true,
		...over,
	});
	const sp = (over: object = {}) =>
		({
			isSpeakerRole: true,
			status: "claimed",
			assigneeId: "me",
			...over,
		}) as Pick<AgendaSlot, "isSpeakerRole" | "status" | "assigneeId">;
	it("matches the Edit speech button", () => {
		expect(canEditSpeech(sp(), v())).toBe(true);
		expect(canEditSpeech(sp({ assigneeId: "x" }), v())).toBe(false);
		expect(canEditSpeech(sp({ assigneeId: "x" }), v({ canManage: true }))).toBe(
			true,
		);
		expect(canEditSpeech(sp({ status: "open" }), v({ canManage: true }))).toBe(
			false,
		);
		expect(
			canEditSpeech(sp({ isSpeakerRole: false }), v({ canManage: true })),
		).toBe(false);
		expect(canEditSpeech(sp(), v({ canEditOwnSpeech: false }))).toBe(false);
		expect(canEditSpeech(sp(), v({ canReleaseOwn: false }))).toBe(false);
	});
});
