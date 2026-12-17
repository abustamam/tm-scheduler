// @vitest-environment jsdom
//
// The "Sign in to …" dead ends that became the one-tap control (#1863), and the
// toast wiring behind a refused write. The server functions and Better Auth's
// session hook are mocked at the module edge, as in `one-tap-sign-in.test.tsx`:
// what is asserted is what each site SHOWS; who may be mailed is the server's.
import {
	act,
	cleanup,
	fireEvent,
	render,
	renderHook,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#/lib/auth-client", () => ({
	authClient: { useSession: vi.fn() },
}));
vi.mock("#/lib/browser-location", () => ({
	assignLocation: vi.fn(),
	replaceLocation: vi.fn(),
	reloadLocation: vi.fn(),
}));
vi.mock("#/server/picked-member-sign-in", () => ({
	getPickedMemberSignInTarget: vi.fn(),
	sendPickedMemberSignIn: vi.fn(),
}));
vi.mock("#/server/sign-in-request", () => ({ requestSignIn: vi.fn() }));
vi.mock("#/server/slots", () => ({
	confirmSlot: vi.fn(),
	claimSlot: vi.fn(),
	reassignSlot: vi.fn(),
}));
vi.mock("#/server/guests", () => ({ assignGuestSlot: vi.fn() }));
vi.mock("sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));

import { AssignSlotSheet } from "#/components/club/assign-slot-sheet";
import { MeetingPersonalStrip } from "#/components/club/meeting-personal-strip";
import { SignInSheetHost } from "#/components/club/one-tap-sign-in";
import { SignInPrompt } from "#/components/club/sign-in-prompt";
import { useConfirmOwnRole } from "#/components/club/use-confirm-own-role";
import { authClient } from "#/lib/auth-client";
import { assignLocation } from "#/lib/browser-location";
import { SIGN_IN_REQUIRED_MESSAGE } from "#/lib/write-proof";
import {
	getPickedMemberSignInTarget,
	sendPickedMemberSignIn,
} from "#/server/picked-member-sign-in";
import { confirmSlot } from "#/server/slots";
import { returnPathFrom } from "./sign-in-identity";

const useSession = vi.mocked(authClient.useSession);
const getTarget = vi.mocked(getPickedMemberSignInTarget);
const BUTTON = /Email a sign-in link to/;

const session = (user: object | null) =>
	({ data: user ? { user } : null, isPending: false }) as unknown as ReturnType<
		typeof authClient.useSession
	>;

async function mount(ui: React.ReactElement) {
	await act(async () => {
		render(ui);
	});
}

// cmdk (the assign sheet's picker) uses layout APIs jsdom does not implement.
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
} as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView = () => {};

beforeEach(() => {
	useSession.mockReturnValue(session(null));
	getTarget.mockResolvedValue({ kind: "ready", masked: "a•••@example.com" });
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const PICKED = { clubId: "club-1", memberId: "member-1" };
const SENTENCE = "Sign in to change your answer.";

describe("returnPathFrom", () => {
	it("keeps the query but drops the keys that name a person or carry a credential", () => {
		expect(returnPathFrom("/club/c", "?view=members&count=4")).toBe(
			"/club/c?view=members&count=4",
		);
		expect(returnPathFrom("/club/c", "?as=m1&token=x&t=y&view=roles")).toBe(
			"/club/c?view=roles",
		);
		expect(returnPathFrom("/club/c", "?as=m1")).toBe("/club/c");
		expect(returnPathFrom("/club/c", "")).toBe("/club/c");
	});
});

describe("SignInPrompt", () => {
	// protects=a picked, signed-out member sees the site's own sentence as the
	//   lead above the one-tap button, and not the fallback beside it.
	// fails_when=the fallback still renders next to the button, or the lead is
	//   not the site's sentence.
	// no_claim=the send itself (one-tap-sign-in.test.tsx); the server answer is
	//   mocked.
	it("a picked member gets the button with the site's sentence as the lead", async () => {
		await mount(
			<SignInPrompt
				{...PICKED}
				returnTo="/club/c"
				lead={SENTENCE}
				fallback={(t) => <p data-testid="fallback">{t}</p>}
			/>,
		);
		expect(await screen.findByRole("button", { name: BUTTON })).toBeTruthy();
		expect(screen.getAllByText(SENTENCE)).toHaveLength(1);
		expect(screen.queryByTestId("fallback")).toBeNull();
	});

	// protects=the parent's `space-y-*` margin lands on the prompt: its host is a
	//   real box while the control is there (a `contents` element has no margin
	//   box), and box-less while empty so a viewer without the control sees the
	//   layout they always did.
	// fails_when=the host is `contents` while the button shows, or a box while
	//   nothing shows.
	// no_claim=measured pixels (jsdom does no layout; the page check reads them).
	it("its host is a box with the button and `contents` without", async () => {
		const { container } = render(
			<SignInPrompt
				{...PICKED}
				returnTo="/club/c"
				lead={SENTENCE}
				fallback={(t) => <p>{t}</p>}
			/>,
		);
		await screen.findByRole("button", { name: BUTTON });
		expect(container.firstElementChild?.className ?? "").not.toContain(
			"contents",
		);
		cleanup();
		getTarget.mockResolvedValue({ kind: "ineligible" });
		const empty = render(
			<SignInPrompt
				{...PICKED}
				returnTo="/club/c"
				lead={SENTENCE}
				fallback={(t) => <p>{t}</p>}
			/>,
		);
		await waitFor(() => expect(empty.queryByText(SENTENCE)).toBeTruthy());
		expect(empty.container.firstElementChild?.className).toContain("contents");
	});

	// protects=a guest, no-pick visitor sees exactly today's text.
	// fails_when=a button renders with no pick, or the text goes missing.
	// no_claim=none beyond protects.
	it("with no pick it renders the fallback and asks the server nothing", async () => {
		await mount(
			<SignInPrompt
				clubId="club-1"
				memberId={null}
				returnTo="/club/c"
				lead={SENTENCE}
				fallback={(t) => <p data-testid="fallback">{t}</p>}
			/>,
		);
		expect(screen.getByTestId("fallback").textContent).toBe(SENTENCE);
		expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
		expect(getTarget).not.toHaveBeenCalled();
	});

	// protects=a signed-in user and an ineligible member keep today's text.
	// fails_when=the fallback disappears when the control renders nothing.
	// no_claim=none beyond protects.
	it.each([
		["signed in", () => useSession.mockReturnValue(session({ id: "u" }))],
		["ineligible", () => getTarget.mockResolvedValue({ kind: "ineligible" })],
	])("%s: the fallback stays", async (_label, arrange) => {
		arrange();
		await mount(
			<SignInPrompt
				{...PICKED}
				returnTo="/club/c"
				lead={SENTENCE}
				fallback={(t) => <p data-testid="fallback">{t}</p>}
			/>,
		);
		await waitFor(() =>
			expect(screen.getByTestId("fallback").textContent).toBe(SENTENCE),
		);
		expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
	});
});

describe("meeting-personal-strip site", () => {
	const strip = (clubId: string | undefined, cancelled?: boolean) => (
		<MeetingPersonalStrip
			cancelled={cancelled}
			source="anon"
			member={{ id: "member-1", name: "Nina" }}
			promptIdentity={vi.fn()}
			over={false}
			myStatus="coming"
			availBusy={false}
			canToggleAvailability
			onSetStatus={vi.fn()}
			primary={false}
			clubId={clubId}
			meetingPath="/club/c/meeting/m"
		/>
	);

	// protects=the answered anon strip offers the one-tap button with its sentence.
	// fails_when=the strip still shows only the bare sentence for a picked member.
	// no_claim=the route's wiring of clubId/meetingPath (a route test would).
	it("picked: the button, with the sentence as its lead", async () => {
		await mount(strip("club-1"));
		expect(await screen.findByRole("button", { name: BUTTON })).toBeTruthy();
		expect(screen.getByText(SENTENCE)).toBeTruthy();
	});

	// protects=a strip the route gave no club id: exactly today's sentence.
	// fails_when=a button appears with nothing to send for.
	// no_claim=none beyond protects.
	it("no club id to arm it with: today's sentence only", async () => {
		await mount(strip(undefined));
		expect(screen.getByText(SENTENCE).tagName).toBe("P");
		expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
	});
});

describe("meeting-personal-strip site: when the sentence stays a sentence (#1863)", () => {
	const strip = (cancelled?: boolean) => (
		<MeetingPersonalStrip
			source="anon"
			member={{ id: "member-1", name: "Nina" }}
			promptIdentity={vi.fn()}
			over={false}
			myStatus="coming"
			availBusy={false}
			canToggleAvailability
			onSetStatus={vi.fn()}
			primary={false}
			clubId="club-1"
			meetingPath="/club/c/meeting/m"
			cancelled={cancelled}
		/>
	);

	// protects=a cancelled meeting's answer is read-only even after sign-in, so
	//   the strip offers no send for it, picked member or not.
	// fails_when=a button appears on a cancelled meeting, or the server is asked
	//   who to mail for it.
	// no_claim=that the route passes `cancelled` (sign-in-wiring.guard.test.ts).
	it("cancelled: the plain sentence, no button, no lookup", async () => {
		await mount(strip(true));
		await new Promise((r) => setTimeout(r, 20));
		expect(screen.getByText(SENTENCE).tagName).toBe("P");
		expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
		expect(getTarget).not.toHaveBeenCalled();
	});

	// protects=the negative half with a club id present: an ineligible member
	//   keeps today's sentence.
	// fails_when=the sentence disappears when the control renders nothing.
	// no_claim=none beyond protects.
	it("a picked but ineligible member keeps the sentence", async () => {
		getTarget.mockResolvedValue({ kind: "ineligible" });
		await mount(strip(false));
		await waitFor(() => expect(getTarget).toHaveBeenCalled());
		await waitFor(() => expect(screen.getByText(SENTENCE).tagName).toBe("P"));
		expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
	});
});

describe("assign-slot-sheet site", () => {
	const held = {
		id: "slot-held",
		roleDefinitionId: "timer",
		status: "claimed" as const,
		isSpeakerRole: false,
		label: "Timer",
	};
	const sheet = (identity?: typeof PICKED) => (
		<AssignSlotSheet
			slot={held}
			roster={[{ id: "m-ann", name: "Ann Able" }]}
			roleByMemberId={{}}
			unavailableIds={[]}
			roleRecency={{}}
			actorMemberId="member-1"
			signInIdentity={identity}
			onOpenChange={vi.fn()}
			onAssigned={vi.fn()}
		/>
	);
	const LEAD = "Someone already holds this role. Sign in to reassign it.";

	// protects=the held-slot prompt returns to this page with its query, without
	//   `?as=`, and `currentPath()` is no longer read in render.
	// fails_when=returnTo is `/` after mount, keeps `as`, or drops `view`.
	// no_claim=the SSR value (`/`) is the first render's only; not asserted.
	it("returns to the current path and query, minus ?as=", async () => {
		window.history.replaceState({}, "", "/club/c?as=secret&view=members");
		vi.mocked(sendPickedMemberSignIn).mockResolvedValue({
			kind: "sent",
			masked: "a•••@example.com",
		});
		await mount(sheet(PICKED));
		fireEvent.click(await screen.findByRole("button", { name: BUTTON }));
		await waitFor(() => expect(sendPickedMemberSignIn).toHaveBeenCalled());
		expect(
			(
				vi.mocked(sendPickedMemberSignIn).mock.calls[0][0] as {
					data: { returnTo: string };
				}
			).data.returnTo,
		).toBe("/club/c?view=members");
		window.history.replaceState({}, "", "/");
	});

	// protects=a picked member on a held slot gets the button, not a dead end.
	// fails_when=the sentence renders with no control for a picked member.
	// no_claim=the sheet's portal layout; jsdom does no layout.
	it("picked: the button with the sentence as its lead", async () => {
		await mount(sheet(PICKED));
		expect(await screen.findByRole("button", { name: BUTTON })).toBeTruthy();
		expect(screen.getByText(LEAD)).toBeTruthy();
	});

	// protects=no pick: today's sentence.
	// fails_when=a button appears with no pick.
	// no_claim=none beyond protects.
	it("no pick: today's sentence only", async () => {
		await mount(sheet());
		expect(screen.getByText(LEAD)).toBeTruthy();
		expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
	});
});

describe("use-confirm-own-role toast wiring", () => {
	const refuse = () =>
		vi
			.mocked(confirmSlot)
			.mockRejectedValue(new Error(SIGN_IN_REQUIRED_MESSAGE));

	async function refusedToastAction(
		identity: typeof PICKED | undefined,
	): Promise<() => void> {
		const { toast } = await import("sonner");
		refuse();
		const { result } = renderHook(() =>
			useConfirmOwnRole({
				memberId: "member-1",
				signInIdentity: identity,
				refetch: async () => undefined,
			}),
		);
		await act(async () => {
			await result.current.confirm("slot-1", "Timer");
		});
		const call = vi.mocked(toast.error).mock.calls[0] as unknown as [
			string,
			{ action: { onClick: () => void } },
		];
		return call[1].action.onClick;
	}

	// protects=for a picked member the toast's "Sign in" opens the one-tap sheet.
	// fails_when=the identity is dropped and "Sign in" navigates to /signin.
	// no_claim=the other 12 callers: they pass the same argument, which the
	//   `pickedIdentity` unit and the guard do not prove per call site.
	it("with a pick, Sign in opens the one-tap sheet", async () => {
		await mount(<SignInSheetHost />);
		const open = await refusedToastAction(PICKED);
		await act(async () => open());
		expect(await screen.findByRole("button", { name: BUTTON })).toBeTruthy();
		expect(assignLocation).not.toHaveBeenCalled();
	});

	// protects=no pick: Sign in navigates to /signin as before.
	// fails_when=a sheet opens for a visitor with no pick.
	// no_claim=the navigation itself is `window.location.assign`, stubbed.
	it("with no pick, Sign in navigates to /signin", async () => {
		const assign = vi.fn();
		vi.stubGlobal("location", {
			pathname: "/club/c",
			search: "",
			assign,
		});
		await mount(<SignInSheetHost />);
		const open = await refusedToastAction(undefined);
		await act(async () => open());
		expect(assign).toHaveBeenCalledWith(expect.stringContaining("/signin"));
		expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
		vi.unstubAllGlobals();
	});
});

describe("two inline controls on one page", () => {
	// protects=each inline control's email field is labelled by its OWN label,
	//   so on the meeting page (the strip and the jobs list, both open for a
	//   member with no address on file) a label never focuses the other's field.
	// fails_when=both fields share an id (the id was per variant, not per
	//   instance), so the second label's `for` resolves to the first input.
	// no_claim=real focus behaviour in a browser; this checks the label/input
	//   association jsdom computes.
	it("gives each open form its own field id", async () => {
		getTarget.mockResolvedValue({ kind: "no_email" });
		await mount(
			<>
				<SignInPrompt
					{...PICKED}
					returnTo="/club/c"
					lead="Sign in to one"
					fallback={() => null}
				/>
				<SignInPrompt
					{...PICKED}
					returnTo="/club/c"
					lead="Sign in to two"
					fallback={() => null}
				/>
			</>,
		);
		const fields = await screen.findAllByLabelText("Your email address");
		expect(fields).toHaveLength(2);
		expect(fields[0]).not.toBe(fields[1]);
		expect(fields[0].id).not.toBe(fields[1].id);
	});
});
