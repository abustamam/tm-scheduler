// @vitest-environment jsdom
//
// The status controls on the member profile (#1326). Each test fails when its
// change is reverted:
//   - "Mark inactive instead" is offered for an ACTIVE member only;
//   - Mark inactive and End membership are offered whether or not the member has
//     an account (#1806; a membership is the club's, the account the person's);
//     Remove stays hidden for a linked account;
//   - editing a FORMER member sends no `officerPositions` (the server reads an
//     omitted key as "leave terms alone", and `[]` as "close every office").
// Harness follows `members.$id.test.tsx` (server-fn modules mocked, route
// component rendered directly); that file is not imported, it would run its tests.
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pastAgendaRemoveRefusal } from "#/lib/member-remove";
import { editMember, removeMember, setMemberStatus } from "#/server/members";
import { renderUnderMemoryRouter } from "#/test/router-harness";

vi.mock("#/server/club", () => ({ getMemberProfile: vi.fn() }));
vi.mock("#/server/members", () => ({
	editMember: vi.fn(),
	removeMember: vi.fn(),
	setMemberRole: vi.fn(),
	setMemberStatus: vi.fn(),
}));
vi.mock("#/server/path-enrollment", () => ({
	addMemberPath: vi.fn(),
	getMemberEnrollments: vi.fn(),
	listPathwayOptions: vi.fn(),
	removeMemberPath: vi.fn(),
}));
vi.mock("#/server/mentorship", () => ({
	createMentorship: vi.fn(),
	endMentorship: vi.fn(),
	getMemberMentorships: vi.fn(),
	setMentorshipFocus: vi.fn(),
}));
vi.mock("#/server/orientation", () => ({
	getMemberOrientation: vi.fn(),
	startOrientation: vi.fn(),
}));
vi.mock("#/server/pathways-read", () => ({ getMemberPathways: vi.fn() }));
vi.mock("#/server/progress-marks", () => ({
	markMemberProject: vi.fn(),
	unmarkMemberProject: vi.fn(),
}));
vi.mock("#/server/speeches", () => ({
	archiveSpeech: vi.fn(),
	editSpeechFromLog: vi.fn(),
	rescheduleSpeech: vi.fn(),
}));
vi.mock("#/server/project-picker", () => ({ getProjectOptions: vi.fn() }));
vi.mock("#/server/slots", () => ({ updateSpeakerDetails: vi.fn() }));
vi.mock("sonner", () => ({
	toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import { Route } from "./members.$id";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

const CLUB_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "22222222-2222-4222-8222-222222222222";

async function renderRoute(over: Record<string, unknown> = {}) {
	vi.spyOn(Route, "useRouteContext").mockReturnValue({
		clubs: [
			{
				clubId: CLUB_ID,
				name: "Downtown Club",
				clubNumber: "123456",
				clubRole: "admin",
			},
		],
		activeClubId: CLUB_ID,
		officerPositions: [],
		authUser: { id: "viewer-user" },
		impersonating: null,
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);
	vi.spyOn(Route, "useLoaderData").mockReturnValue({
		member: {
			id: MEMBER_ID,
			name: "Ada Member",
			preferredName: null,
			phone: "+14155552671",
			phoneRaw: "415-555-2671",
			email: "ada@example.com",
			officerPositions: [] as string[],
			userId: null,
			status: "active" as const,
			clubRole: "member" as const,
			createdAt: new Date("2024-01-15T00:00:00Z"),
			joinedAt: new Date("2024-01-15T00:00:00Z"),
			originalJoinDate: null,
			...over,
		},
		speechLog: [],
		rolesServed: [],
		speeches: 0,
		pathways: [],
		unscheduledSpeeches: [],
		openSpeakerSlots: [],
		pathOptions: [],
		enrollments: [],
		speechLogTruncated: false,
		allSpeeches: false,
		now: new Date("2026-09-24T12:00:00Z").getTime(),
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);
	const Component = Route.options.component as () => React.ReactElement;
	await renderUnderMemoryRouter(<Component />);
}

/** Open Remove and let the server refuse it, which is what offers the alternative. */
async function refuseRemove() {
	vi.mocked(removeMember).mockRejectedValue(
		new Error(pastAgendaRemoveRefusal("Ada Member")),
	);
	fireEvent.click(screen.getByRole("button", { name: "Remove" }));
	await screen.findByRole("heading", { name: "Remove Ada Member?" });
	fireEvent.click(screen.getByRole("button", { name: "Remove member" }));
	await screen.findByRole("alert");
}

describe("member profile status controls (#1326)", () => {
	it("offers Mark inactive instead for an active member", async () => {
		await renderRoute({ status: "active" });
		await refuseRemove();
		expect(
			screen.getByRole("button", { name: "Mark inactive instead" }),
		).toBeTruthy();
	});

	it("does not offer Mark inactive instead for an inactive member", async () => {
		await renderRoute({ status: "inactive" });
		await refuseRemove();
		expect(
			screen.queryByRole("button", { name: "Mark inactive instead" }),
		).toBeNull();
	});

	it("does not offer Mark inactive instead for a former member", async () => {
		await renderRoute({ status: "former" });
		await refuseRemove();
		expect(
			screen.queryByRole("button", { name: "Mark inactive instead" }),
		).toBeNull();
	});

	it("shows End membership for an unlinked roster member", async () => {
		await renderRoute({ status: "active", userId: null });
		expect(screen.getByRole("button", { name: "End membership" })).toBeTruthy();
	});

	// protects=an officer can Mark inactive / End a signed-in member from the page, Remove stays hidden;
	// fails_when=either button is hidden again for ANOTHER member's linked account (the viewer is "viewer-user", the member "user-1"), or Remove appears;
	// no_claim=server authorization (members-former / member-status integration tests).
	it("offers Mark inactive and End membership, not Remove, for another member's linked account", async () => {
		await renderRoute({ status: "active", userId: "user-1" });
		expect(screen.getByRole("button", { name: "Mark inactive" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "End membership" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
	});

	// protects=an inactive linked member can be reactivated or ended;
	// fails_when=Reactivate or End is hidden for another member's linked inactive row (viewer "viewer-user", member "user-1");
	// no_claim=the status change itself.
	it("offers Reactivate and End membership for an inactive linked account", async () => {
		await renderRoute({ status: "inactive", userId: "user-1" });
		expect(screen.getByRole("button", { name: "Reactivate" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "End membership" })).toBeTruthy();
	});

	// protects=a former linked member offers Reactivate and no End;
	// fails_when=the End gate is widened to a former member (a former row offers End again), or Reactivate is hidden for the linked row;
	// no_claim=reactivation behaviour; not a revert guard, main also hid End here.
	it("offers Reactivate but not End membership for a former linked account", async () => {
		await renderRoute({ status: "former", userId: "user-1" });
		expect(screen.getByRole("button", { name: "Reactivate" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "End membership" })).toBeNull();
	});

	// protects=Mark inactive on a linked member sends status "inactive";
	// fails_when=the click is not wired or sends another status;
	// no_claim=the server accepting it (mocked).
	it("Mark inactive for a linked account calls setMemberStatus inactive", async () => {
		vi.mocked(setMemberStatus).mockResolvedValue(undefined as never);
		await renderRoute({ status: "active", userId: "user-1" });
		fireEvent.click(screen.getByRole("button", { name: "Mark inactive" }));
		await vi.waitFor(() => expect(setMemberStatus).toHaveBeenCalled());
		const arg = vi.mocked(setMemberStatus).mock.calls[0]?.[0] as {
			data: Record<string, unknown>;
		};
		expect(arg.data.status).toBe("inactive");
	});

	// protects=confirming End for a linked member sends "former" and the dialog says they keep their account;
	// fails_when=the sentence is dropped for a linked member or the status differs;
	// no_claim=the server accepting it (mocked).
	it("End for a linked account says they keep their account and sends former", async () => {
		vi.mocked(setMemberStatus).mockResolvedValue(undefined as never);
		await renderRoute({ status: "active", userId: "user-1" });
		fireEvent.click(screen.getByRole("button", { name: "End membership" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent ?? "").toContain(
			"They keep their GavelUp account and can still sign in.",
		);
		fireEvent.click(
			within(dialog).getByRole("button", { name: "End membership" }),
		);
		await vi.waitFor(() => expect(setMemberStatus).toHaveBeenCalled());
		const arg = vi.mocked(setMemberStatus).mock.calls[0]?.[0] as {
			data: Record<string, unknown>;
		};
		expect(arg.data.status).toBe("former");
	});

	// protects=an officer viewing their OWN member row is not offered Mark inactive or End membership (leaving the club is out of scope, #1806), and Remove stays hidden;
	// fails_when=the self check is false or constant, or compares the wrong ids (the member's userId equals the viewer's authUser.id here);
	// no_claim=the server's last-admin refusal.
	it("hides Mark inactive and End membership on the viewer's own active row", async () => {
		await renderRoute({ status: "active", userId: "viewer-user" });
		expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Mark inactive" })).toBeNull();
		expect(screen.queryByRole("button", { name: "End membership" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
	});

	// protects=the viewer's own INACTIVE row offers nothing main did not (no Reactivate, no End);
	// fails_when=the self check is false or constant, or the own-row gate is dropped from the status button;
	// no_claim=reactivation of someone else.
	it("offers nothing to change status on the viewer's own inactive row", async () => {
		await renderRoute({ status: "inactive", userId: "viewer-user" });
		expect(screen.queryByRole("button", { name: "Reactivate" })).toBeNull();
		expect(screen.queryByRole("button", { name: "End membership" })).toBeNull();
	});

	// protects=the viewer's own FORMER row keeps Reactivate, as main offered it;
	// fails_when=the own-row gate hides Reactivate for a former row, or End appears;
	// no_claim=reactivation behaviour.
	it("keeps Reactivate, not End, on the viewer's own former row", async () => {
		await renderRoute({ status: "former", userId: "viewer-user" });
		expect(screen.getByRole("button", { name: "Reactivate" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "End membership" })).toBeNull();
	});

	async function saveEdit() {
		vi.mocked(editMember).mockResolvedValue({
			ok: true,
			rosterConflict: null,
			emailRefused: null,
			// biome-ignore lint/suspicious/noExplicitAny: server-fn return stub
		} as any);
		fireEvent.click(screen.getByRole("button", { name: "Edit" }));
		await screen.findByLabelText("Phone");
		fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
		await vi.waitFor(() => expect(editMember).toHaveBeenCalled());
		return (
			vi.mocked(editMember).mock.calls[0]?.[0] as {
				data: Record<string, unknown>;
			}
		).data;
	}

	it("editing a former member sends no officerPositions", async () => {
		await renderRoute({ status: "former" });
		const data = await saveEdit();
		expect(Object.hasOwn(data, "officerPositions")).toBe(false);
	});

	it("editing an active member sends the full office set", async () => {
		await renderRoute({ status: "active" });
		const data = await saveEdit();
		expect(data.officerPositions).toEqual([]);
	});
});
