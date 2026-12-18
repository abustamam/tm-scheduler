// @vitest-environment jsdom
//
// Render tests for the personal meeting page's body (#665) and its non-happy
// page states (#676).
//
// These exist because the coverage audit proved the whole component was
// unreachable while it lived inside the route file: ~260 lines of branching,
// including the confirm gate on the ONLY irreversible write on the page, with
// no test surface at all. Extracting it to `components/club/` is what makes
// this file possible; `meeting-nav-strip.test.tsx` supplies the memory-router
// harness and `season-grid.test.tsx` the `vi.mock` of the write seams. #676
// moved the shell, the four page states and the meeting-key label across the
// same boundary, and everything under "(#676)" below is what that bought.
//
// The two most important cases here are the stale-`holdsRole` pair. These links
// sit in a chat for hours, so the cached `view` can be wrong in BOTH directions,
// and the first cut got one of them wrong each way: the write once branched on
// `holdsRole` (declining would leave a member declined AND still holding a role
// assigned after load), and then the CONFIRM still did (a role assigned after
// load meant the button read "No, I can't" and one tap released it silently).
//
// ## What a class assertion in this file does and does not buy
//
// jsdom performs no layout — CODING_STANDARDS.md, "Test coverage" — so the
// tap-target block below asserts that `min-h-11` is ON the element, NOT that
// the element renders 44px tall. That is a deletion gate and nothing more: it
// fails if a call site drops the class, and it would pass on a `min-h-11` that
// some later ancestor clipped or that a competing utility beat. The block says
// so again in situ, because the trap this repo has been burned by is exactly a
// class grep read as a geometry proof. Every other assertion here is about the
// DOM (text, roles, headings, hrefs, aria state), where jsdom is authoritative.
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatMeetingDate, formatMeetingTime } from "#/lib/format";
import { parseMeetingKey } from "#/lib/meeting-url";
import {
	NOT_COMING_NO_ROLE_TEXT,
	ROLE_FREED_DUTY_TEXT,
	ROLE_KEPT_DUTY_TEXT,
	roleFreedDutyText,
} from "#/lib/role-duty-copy";

vi.mock("#/server/availability", () => ({
	markUnavailableReleasing: vi.fn(async () => ({ ok: true, released: 1 })),
}));
vi.mock("#/server/attendance-plan", () => ({
	setPlannedAttendance: vi.fn(async () => ({ ok: true, confirmedRoles: [] })),
}));
vi.mock("sonner", () => ({
	toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));
// The one-tap control (#1862/#1863) at the module edge. Default `ineligible`:
// it renders nothing, so every older case still sees today's sentence.
vi.mock("#/lib/auth-client", () => ({
	authClient: {
		useSession: vi.fn(() => ({ data: null, isPending: false })),
	},
}));
vi.mock("#/server/picked-member-sign-in", () => ({
	getPickedMemberSignInTarget: vi.fn(async () => ({ kind: "ineligible" })),
	sendPickedMemberSignIn: vi.fn(),
}));

const { markUnavailableReleasing } = await import("#/server/availability");
const { setPlannedAttendance } = await import("#/server/attendance-plan");
const { toast } = await import("sonner");
const { getPickedMemberSignInTarget } = await import(
	"#/server/picked-member-sign-in"
);
const {
	formatMeetingKeyLabel,
	FullMeetingLink,
	PersonalMeetingBody,
	PersonalMeetingLoading,
	PersonalMeetingNotice,
} = await import("./personal-meeting-body");
type PersonalMeetingView =
	import("#/server/personal-meeting").PersonalMeetingView;

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

/** A live, upcoming meeting where the member holds one duty-owning role. */
function makeView(
	over: Partial<PersonalMeetingView> = {},
): PersonalMeetingView {
	return {
		club: {
			id: "11111111-1111-4111-8111-111111111111",
			name: "Harbor City Speakers",
			timezone: "America/Chicago",
		},
		meeting: {
			id: "22222222-2222-4222-8222-222222222222",
			// Comfortably in the future so `isMeetingOver`'s day check is false
			// regardless of when the suite runs — no wall-clock time bomb.
			scheduledAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
			lengthMinutes: 90,
			theme: null,
			wordOfTheDay: null,
			tableTopicsNotes: null,
			status: "scheduled",
		},
		member: { id: "33333333-3333-4333-8333-333333333333", name: "Marcus Lee" },
		roles: [
			{
				slotId: "44444444-4444-4444-8444-444444444444",
				roleName: "Toastmaster of the Day",
				roleKey: "toastmaster_of_the_day",
				speechTitle: null,
				status: "claimed",
			},
		],
		planStatus: null,
		...over,
	};
}

/** Mounts anything that contains a router `<Link>`; `/club/$clubId/meeting/…`
 *  is registered so the duty rows and the forward link resolve real hrefs. */
async function renderInRouter(node: ReactNode) {
	const rootRoute = createRootRoute({ component: () => <>{node}</> });
	rootRoute.addChildren([
		createRoute({
			getParentRoute: () => rootRoute,
			path: "/club/$clubId/meeting/$meetingId",
			component: () => null,
		}),
	]);
	const router = createRouter({
		routeTree: rootRoute,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(<RouterProvider router={router} />);
	await waitFor(() => expect(router.state.status).toBe("idle"));
}

async function renderBody(view: PersonalMeetingView, canRepick = true) {
	const onChanged = vi.fn(async () => {});
	const onNotYou = vi.fn();
	await renderInRouter(
		<PersonalMeetingBody
			view={view}
			clubId="harbor-city"
			meetingId="2026-09-05"
			onChanged={onChanged}
			onNotYou={onNotYou}
			canRepick={canRepick}
			roleGuides={[]}
		/>,
	);
	return { onChanged, onNotYou };
}

/** A promise the test resolves by hand, so an in-flight write can be observed
 *  rather than raced. */
function deferred() {
	let settle!: () => void;
	const promise = new Promise<void>((resolve) => {
		settle = () => resolve();
	});
	return { promise, settle };
}

describe("PersonalMeetingBody — the confirm gate (#665)", () => {
	it("asks before releasing a role, and writes NOTHING until confirmed", async () => {
		// SIGNED IN (`canRepick: false`). Since #762 the releasing writer is the
		// signed-in caller's arm — `markUnavailableReleasing` refuses an asserted
		// one outright — so an anonymous fixture here would exercise the plain
		// write and this case would stop being about the confirm at all.
		await renderBody(makeView(), false);
		await userEvent.click(
			screen.getByRole("button", { name: "Can't make it" }),
		);

		// The whole point: the tap alone must not write. `markUnavailableReleasing`
		// nulls assigned_member_id and speech_id with no undo.
		expect(markUnavailableReleasing).not.toHaveBeenCalled();
		expect(await screen.findByText("Give up your role?")).toBeTruthy();

		await userEvent.click(
			screen.getByRole("button", { name: "Release & mark me away" }),
		);
		expect(markUnavailableReleasing).toHaveBeenCalledTimes(1);
	});

	it("confirms even when the cached view shows NO role", async () => {
		// The stale-state case. A role assigned after this page loaded is invisible
		// here, so a `holdsRole`-gated confirm would release it on one tap with no
		// warning. The dialog must appear whatever the cached roles say; only the
		// COPY changes.
		await renderBody(makeView({ roles: [] }));
		await userEvent.click(screen.getByRole("button", { name: "No, I can't" }));

		expect(markUnavailableReleasing).not.toHaveBeenCalled();
		expect(await screen.findByText("Tell us you can't make it?")).toBeTruthy();
	});

	it("keeps the role when the confirm is dismissed", async () => {
		await renderBody(makeView(), false);
		await userEvent.click(
			screen.getByRole("button", { name: "Can't make it" }),
		);
		await userEvent.click(screen.getByRole("button", { name: "Keep my role" }));
		expect(markUnavailableReleasing).not.toHaveBeenCalled();
	});

	it("declines through the RELEASING writer when the viewer is signed in", async () => {
		// `setPlannedAttendance({status:"not_coming"})` would leave the member
		// declined and still holding the role — the contradiction this page exists
		// to prevent, and still the wrong write for a caller who CAN release.
		await renderBody(makeView(), false);
		await userEvent.click(
			screen.getByRole("button", { name: "Can't make it" }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Release & mark me away" }),
		);
		expect(markUnavailableReleasing).toHaveBeenCalledTimes(1);
		expect(setPlannedAttendance).not.toHaveBeenCalled();
	});

	it("declines through the PLAIN writer when the viewer has no session (#762)", async () => {
		// The mirror, and the reason this page needed a client change at all.
		// `markUnavailableReleasing` now refuses an asserted caller rather than
		// downgrading, and this page is the nudge link's destination — its
		// audience is a name in a WhatsApp message, not an account. Left
		// unconditional, the one button the page exists for would throw for almost
		// everyone who taps it, losing the ANSWER as well as the release.
		//
		// `canRepick` defaults to true here, which is that viewer.
		await renderBody(makeView());
		await userEvent.click(
			screen.getByRole("button", { name: "Can't make it" }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Yes, I can't make it" }),
		);
		expect(markUnavailableReleasing).not.toHaveBeenCalled();
		expect(setPlannedAttendance).toHaveBeenCalledTimes(1);
		expect(setPlannedAttendance).toHaveBeenCalledWith({
			data: expect.objectContaining({ status: "not_coming" }),
		});
		// `releaseHeldRoles` is LEFT OFF rather than sent as false — byte-for-byte
		// the payload a pre-#663 client sends, which is what the server's zod
		// default exists to make safe.
		expect(setPlannedAttendance).not.toHaveBeenCalledWith({
			data: expect.objectContaining({ releaseHeldRoles: expect.anything() }),
		});
	});

	it("still ASKS a session-less viewer first, and still says what will happen", async () => {
		// The confirm is not the release's dialog, it is the decision's — so it
		// stays on the arm that frees nothing, where the decision is still "tell
		// the club you are out". What changes is the PROMISE: an anonymous viewer
		// must not be told a role is being freed when the write frees nothing.
		await renderBody(makeView());
		await userEvent.click(
			screen.getByRole("button", { name: "Can't make it" }),
		);
		expect(await screen.findByText("Tell us you can't make it?")).toBeTruthy();
		expect(screen.queryByText("Give up your role?")).toBeNull();
		expect(setPlannedAttendance).not.toHaveBeenCalled();
		expect(
			screen.getByText(/find a replacement or tell the Toastmaster or VPE/),
			"the copy must say the role stays theirs and the duty is theirs",
		).toBeTruthy();
	});
});

describe("PersonalMeetingBody — confirming attendance", () => {
	it("writes coming in ONE tap, with no dialog", async () => {
		await renderBody(makeView());
		await userEvent.click(
			screen.getByRole("button", { name: "I'll be there" }),
		);
		expect(setPlannedAttendance).toHaveBeenCalledTimes(1);
		expect(setPlannedAttendance).toHaveBeenCalledWith({
			data: expect.objectContaining({ status: "coming" }),
		});
		expect(screen.queryByText("Give up your role?")).toBeNull();
	});

	it("asks the server to confirm the member's roles, not bare setPlannedAttendance (#908)", async () => {
		// The confirm nudge sends the member here to say yes. Before #908 this tap
		// wrote the `coming` row and nothing else, so the slot stayed `claimed`
		// and the officer read the reply as silence.
		await renderBody(makeView());
		await userEvent.click(
			screen.getByRole("button", { name: "I'll be there" }),
		);
		expect(setPlannedAttendance).toHaveBeenCalledWith({
			data: expect.objectContaining({
				status: "coming",
				confirmHeldRoles: true,
			}),
		});
	});

	it("asks for the confirm even when the cached view shows NO role (#908)", async () => {
		// Rule 2 pointed at the yes: a role assigned after the page loaded must
		// still be confirmed, so the request never depends on `view.roles` — the
		// server resolves the claimed slots at write time.
		await renderBody(makeView({ roles: [] }));
		await userEvent.click(
			screen.getByRole("button", { name: "Yes, I'm coming" }),
		);
		expect(setPlannedAttendance).toHaveBeenCalledWith({
			data: expect.objectContaining({ confirmHeldRoles: true }),
		});
	});

	it("says the role is confirmed only when the server flipped one (#908)", async () => {
		vi.mocked(setPlannedAttendance).mockResolvedValueOnce({
			ok: true,
			changed: true,
			released: 0,
			confirmedRoles: ["Toastmaster"],
		} as never);
		await renderBody(makeView());
		await userEvent.click(
			screen.getByRole("button", { name: "I'll be there" }),
		);
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith(
				"Great — you're confirmed as Toastmaster. See you there.",
			),
		);
	});

	it("keeps the plain thanks when nothing was confirmed (#908)", async () => {
		// The control for the case above: the default mock confirms nothing, as
		// for a member with no role or with only `confirmed` slots.
		await renderBody(makeView());
		await userEvent.click(
			screen.getByRole("button", { name: "I'll be there" }),
		);
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith("Great — see you there."),
		);
	});

	it("still lets an anon member who already said coming confirm their role (#908)", async () => {
		// Every self-claim writes `coming`, and so did every "I'll be there"
		// before #908 — so the member the confirm nudge is FOR usually arrives
		// already answered. Re-sending the same answer is not a change under
		// ADR-0026, so the yes stays; the no, which would be one, does not.
		await renderBody(makeView({ planStatus: "coming" }));
		await userEvent.click(
			screen.getByRole("button", { name: "I'll be there" }),
		);
		expect(setPlannedAttendance).toHaveBeenCalledWith({
			data: expect.objectContaining({
				status: "coming",
				confirmHeldRoles: true,
			}),
		});
		expect(screen.queryByRole("button", { name: /Can't make it/ })).toBeNull();
		expect(screen.getByText(/sign in to change your answer/i)).toBeTruthy();
	});

	it("offers no lone confirm once every role is already confirmed (#908)", async () => {
		// The button would do nothing and say "see you there" forever.
		await renderBody(
			makeView({
				planStatus: "coming",
				roles: makeView().roles.map((r) => ({ ...r, status: "confirmed" })),
			}),
		);
		expect(screen.queryByRole("button", { name: /I'll be there/ })).toBeNull();
		expect(screen.getByText(/sign in to change your answer/i)).toBeTruthy();
	});

	it("offers no lone confirm to an anon member who said coming and holds nothing", async () => {
		// The control: with no role there is nothing to confirm, so the
		// already-answered page stays exactly as #762 left it.
		await renderBody(makeView({ planStatus: "coming", roles: [] }));
		expect(screen.queryByRole("button", { name: /coming/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /I'll be there/ })).toBeNull();
	});

	it("writes against the meeting UUID, not the URL segment", async () => {
		// Both writers validate `z.string().uuid()`; the `meetingId` prop here is
		// the date key "2026-09-05", which would be rejected at the write.
		await renderBody(makeView());
		await userEvent.click(
			screen.getByRole("button", { name: "I'll be there" }),
		);
		expect(setPlannedAttendance).toHaveBeenCalledWith({
			data: expect.objectContaining({
				meetingId: "22222222-2222-4222-8222-222222222222",
			}),
		});
	});
});

describe("PersonalMeetingBody — when the window is closed", () => {
	it("offers no answer buttons for a meeting whose DAY has passed", async () => {
		// The destructive case red-team found: clubs routinely never press
		// Complete, so a past meeting sits at "scheduled" forever while its link
		// stays in the chat. `isMeetingLocked` alone would leave the buttons live.
		await renderBody(
			makeView({
				meeting: {
					...makeView().meeting,
					scheduledAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
					status: "scheduled",
				},
			}),
		);
		expect(screen.getByText(/answers are closed/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "I'll be there" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Can't make it" })).toBeNull();
	});

	it("offers no answer buttons for a completed meeting", async () => {
		await renderBody(
			makeView({
				meeting: { ...makeView().meeting, status: "completed" },
			}),
		);
		expect(
			screen.getByText("This meeting is finished, so answers are closed."),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "I'll be there" })).toBeNull();
	});

	it("says cancelled, not finished, for a cancelled meeting", async () => {
		await renderBody(
			makeView({
				meeting: { ...makeView().meeting, status: "cancelled" },
			}),
		);
		expect(screen.getByText("This meeting was cancelled.")).toBeTruthy();
	});

	it("drops the call to action from a stored answer once writes are shut", async () => {
		// "Changed your mind? Tap below" with nothing below is the normal end
		// state of every link that outlived its meeting in a chat thread.
		await renderBody(
			makeView({
				planStatus: "coming",
				meeting: { ...makeView().meeting, status: "completed" },
			}),
		);
		expect(screen.getByText("You said you were coming.")).toBeTruthy();
		expect(screen.queryByText(/Tap below/)).toBeNull();
	});
});

describe("PersonalMeetingBody — what it renders", () => {
	it("names the roles the member holds", async () => {
		await renderBody(makeView());
		expect(
			screen.getByRole("heading", {
				name: /You're our Toastmaster of the Day for/,
			}),
		).toBeTruthy();
	});

	it("asks a plain coming question when the member holds nothing", async () => {
		await renderBody(makeView({ roles: [] }));
		expect(
			screen.getByRole("heading", { name: /Coming to the .* meeting\?/ }),
		).toBeTruthy();
	});

	it("shows a stored answer and still allows changing it, when signed in", async () => {
		// SIGNED IN. Changing an answer is an overwrite, which ADR-0026 puts
		// behind a session — so an anonymous fixture would render the statement
		// and no buttons, and this case would stop being about the control.
		await renderBody(makeView({ planStatus: "not_coming" }), false);
		expect(screen.getByText(/You've said you can't make it/)).toBeTruthy();
		expect(
			(
				screen.getByRole("button", {
					name: "I'll be there",
				}) as HTMLButtonElement
			).disabled,
		).toBe(false);
	});

	it("offers an anon viewer who ALREADY answered no buttons at all (#762)", async () => {
		// The surface P1 was about, one step further on. Changing `not_coming` to
		// `coming` is an overwrite and `setPlanStatus`'s read-back throws — and
		// the decline half would run a confirm dialog saying "we'll let the team
		// know" on the way to that refusal. Its sibling strip made this split
		// already; this page is where it matters most, because it is where the
		// nudge link lands.
		await renderBody(makeView({ planStatus: "not_coming" }));
		expect(screen.getByText(/You've said you can't make it/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: /I'll be there/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /Can't make it/ })).toBeNull();
		expect(screen.getByText(/sign in to change your answer/i)).toBeTruthy();
		// And the state line drops its "Tap below" — there is nothing below.
		expect(screen.queryByText(/Tap below/)).toBeNull();
	});

	// protects=an anon viewer who already answered gets the one-tap button, with
	//   the sentence as its lead, in the card and in the answer area (the card
	//   has its own lead, so the lead text is asserted by exact string).
	// fails_when=the answer area is still the bare sentence for a picked member.
	// no_claim=the send (one-tap-sign-in.test.tsx); the server answer is mocked,
	//   and the card's own button is counted, not inspected.
	it("answered + anon: the answer area is the one-tap button with its sentence", async () => {
		vi.mocked(getPickedMemberSignInTarget).mockResolvedValue({
			kind: "ready",
			masked: "a•••@example.com",
		});
		try {
			await renderBody(makeView({ planStatus: "not_coming" }));
			await waitFor(() =>
				expect(
					screen.getAllByRole("button", { name: /Email a sign-in link to/ }),
				).toHaveLength(2),
			);
			expect(screen.getByText("Sign in to change your answer.")).toBeTruthy();
		} finally {
			vi.mocked(getPickedMemberSignInTarget).mockResolvedValue({
				kind: "ineligible",
			});
		}
	});

	// protects=the same, for the holder-of-an-unconfirmed-role variant, which
	//   keeps its "I'll be there" button above the sentence.
	// fails_when=that variant keeps the bare sentence for a picked member.
	// no_claim=as above.
	it("coming + unconfirmed role + anon: the one-tap button, and I'll be there stays", async () => {
		vi.mocked(getPickedMemberSignInTarget).mockResolvedValue({
			kind: "ready",
			masked: "a•••@example.com",
		});
		try {
			await renderBody(makeView({ planStatus: "coming" }));
			await waitFor(() =>
				expect(
					screen.getAllByRole("button", { name: /Email a sign-in link to/ }),
				).toHaveLength(2),
			);
			expect(screen.getByText("Sign in to change your answer.")).toBeTruthy();
			expect(
				screen.getByRole("button", { name: /I'll be there/ }),
			).toBeTruthy();
		} finally {
			vi.mocked(getPickedMemberSignInTarget).mockResolvedValue({
				kind: "ineligible",
			});
		}
	});

	it("still answers for an anon viewer with NO answer yet — the control", async () => {
		// Also the NUDGE ROUND TRIP, and the type is what makes that automatic:
		// `PersonalMeetingView["planStatus"]` is `coming | not_coming | null`,
		// because `personal-meeting-logic.ts` maps the officer's `reached_out` to
		// null before this page ever sees it. So "has already answered" here
		// cannot accidentally include the ASK — the seam collapsed it, and `tsc`
		// rejects a fixture that tries to say otherwise (measured: a
		// `planStatus: "reached_out"` fixture is a type error, which is how this
		// case replaced one).
		await renderBody(makeView({ planStatus: null }));
		expect(screen.getByRole("button", { name: "I'll be there" })).toBeTruthy();
		expect(screen.queryByText(/sign in to change your answer/i)).toBeNull();
	});

	it("shows the duty checklist, with state readable without the icon", async () => {
		// The icons are aria-hidden, so the sr-only prefix is the only thing
		// carrying done/not-done to assistive tech.
		await renderBody(makeView());
		expect(
			// Anchored on the sr-only "To do:" so the next-step card's own link
			// ("Next: Set the meeting theme", #1689) is not a second match.
			screen.getByRole("link", { name: /^To do:.*Set the meeting theme/ }),
		).toBeTruthy();
		expect(screen.getByText("To do:")).toBeTruthy();
	});

	it("marks a duty done once the meeting carries the answer", async () => {
		await renderBody(
			makeView({ meeting: { ...makeView().meeting, theme: "New Beginnings" } }),
		);
		expect(screen.getByText("Done:")).toBeTruthy();
	});

	// protects=a finished task showing its saved value; fails_when=the row keeps
	// the generic label once done, or shows the value while still undone;
	// no_claim=layout wrapping (a browser check; jsdom has no layout).
	it("shows the saved theme in a done row, and the plain ask while unset", async () => {
		await renderBody(
			makeView({ meeting: { ...makeView().meeting, theme: "New Beginnings" } }),
		);
		const row = screen.getByRole("link", {
			name: /Theme: \u201cNew Beginnings\u201d/,
		});
		expect(row.textContent).toContain("Done:");
		expect(screen.queryByText("Set the meeting theme")).toBeNull();
		cleanup();
		await renderBody(makeView());
		expect(screen.getByText("Set the meeting theme")).toBeTruthy();
		expect(screen.queryByText(/Theme: \u201c/)).toBeNull();
	});

	// protects=a saved value is not crossed out on /me while a done duty with no doneLabel still is; fails_when=line-through lands on the theme, Word of the Day or Table Topics value, or leaves the speech-details label; no_claim=colour contrast and wrapping (browser checks)
	it("does not strike through a done row's saved value (#1693)", async () => {
		const meeting = {
			...makeView().meeting,
			theme: "Fresh starts",
			wordOfTheDay: "Gather",
			tableTopicsNotes: "Topics",
		};
		const roleBase = makeView().roles[0];
		const cases: [string, string, RegExp][] = [
			[
				"Toastmaster of the Day",
				"toastmaster_of_the_day",
				/Theme: \u201cFresh starts\u201d/,
			],
			["Grammarian", "grammarian", /Word of the Day: \u201cGather\u201d/],
			["Table Topics Master", "table_topics_master", /Table Topics: set/],
		];
		for (const [roleName, roleKey, text] of cases) {
			await renderBody(
				makeView({ meeting, roles: [{ ...roleBase, roleName, roleKey }] }),
			);
			const link = screen.getByRole("link", { name: text });
			expect(link.textContent).toContain("Done:");
			const valueEl = link.querySelector("span.min-w-0") as HTMLElement;
			expect(valueEl.textContent).toMatch(text);
			expect(valueEl.className).not.toContain("line-through");
			expect(valueEl.className).toContain("break-words");
			cleanup();
		}
		await renderBody(
			makeView({
				meeting,
				roles: [
					{
						...roleBase,
						roleName: "Speaker",
						roleKey: "speaker",
						speechTitle: "My Speech",
					},
				],
			}),
		);
		const label = screen.getByText("Add your speech details");
		expect(label.className).toContain("line-through");
	});

	it("offers the confirm prompt for a role that owns no recordable duty", async () => {
		await renderBody(
			makeView({
				roles: [
					{
						slotId: "s2",
						roleName: "Ah-Counter",
						roleKey: "ah_counter",
						speechTitle: null,
						status: "claimed",
					},
				],
			}),
		);
		expect(screen.getByRole("link", { name: /Confirm the role/ })).toBeTruthy();
	});

	it("offers 'Not you?' to an anonymous visitor and hides it from a session", async () => {
		const { onNotYou } = await renderBody(makeView(), true);
		await userEvent.click(screen.getByRole("button", { name: "Not you?" }));
		expect(onNotYou).toHaveBeenCalledTimes(1);

		cleanup();
		await renderBody(makeView(), false);
		expect(screen.queryByRole("button", { name: "Not you?" })).toBeNull();
	});
});

describe("PersonalMeetingBody — the meeting TIME (#676)", () => {
	/** ~7 days out (so the write window is never shut by the clock) and at
	 *  23:30 UTC, which is a DIFFERENT calendar hour in America/Chicago. */
	function atNightUtc() {
		const d = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
		d.setUTCHours(23, 30, 0, 0);
		return d;
	}

	it("shows the start time, in the CLUB's timezone", async () => {
		// The single job of this surface is a coming/not-coming decision, and
		// until #676 the only temporal string on it was `formatMeetingDate`'s
		// "Tue, Sep 9" — the start time, the fact the decision turns on, was
		// nowhere on the page.
		//
		// Asserted against the club zone AND against UTC because "no time at all"
		// is not the only failure: `formatMeetingTime(scheduledAt)` with the
		// timezone argument dropped typechecks, renders a plausible clock time,
		// and is wrong for every reader outside the club's zone. The fixture is
		// built to straddle midnight so the two strings cannot coincide, and the
		// first assertion fails loudly if that ever stops being true.
		const scheduledAt = atNightUtc();
		await renderBody(
			makeView({ meeting: { ...makeView().meeting, scheduledAt } }),
		);

		const inClub = formatMeetingTime(scheduledAt, "America/Chicago");
		const inUtc = formatMeetingTime(scheduledAt, "UTC");
		expect(inClub).not.toBe(inUtc);
		expect(inClub).toMatch(/\d{1,2}:\d{2}/);
		expect(screen.getByText(inClub)).toBeTruthy();
		expect(screen.queryByText(inUtc)).toBeNull();
	});

	it("no longer repeats the club name the shell header already prints", async () => {
		// The club shell renders `{clubName}` in a `text-[11px] … uppercase`
		// strip; this page's eyebrow printed it again ~50px below in near
		// identical styling. That band now carries the time instead.
		await renderBody(makeView());
		expect(screen.queryByText("Harbor City Speakers")).toBeNull();
	});
});

describe("PersonalMeetingBody — in-flight answers (#676)", () => {
	it("spins inside the answer that was tapped, and disables the other", async () => {
		// `busy` used to set `disabled` and nothing else, so both buttons faded
		// with no indication that anything was happening or which one was tapped.
		const d = deferred();
		vi.mocked(setPlannedAttendance).mockImplementationOnce((async () => {
			await d.promise;
			return { ok: true, confirmedRoles: [] };
		}) as never);
		await renderBody(makeView());
		await userEvent.click(
			screen.getByRole("button", { name: "I'll be there" }),
		);

		expect(await screen.findByText("Saving…")).toBeTruthy();
		const tapped = screen.getByRole("button", { name: /I'll be there/ });
		expect(tapped.getAttribute("aria-busy")).toBe("true");

		const other = screen.getByRole("button", {
			name: /Can't make it/,
		}) as HTMLButtonElement;
		expect(other.disabled).toBe(true);
		// The untapped answer must NOT claim to be working — that is the half of
		// the finding a plain boolean cannot express.
		expect(other.getAttribute("aria-busy")).not.toBe("true");

		await act(async () => {
			d.settle();
		});
		await waitFor(() => expect(screen.queryByText("Saving…")).toBeNull());
	});

	it("spins inside the dialog's destructive commit, not the button that opens it", async () => {
		// Opening the confirm writes nothing, so the spinner belongs on the
		// commit. Anything else would report work that has not started.
		const d = deferred();
		vi.mocked(markUnavailableReleasing).mockImplementationOnce((async () => {
			await d.promise;
			return { ok: true, released: 1 };
		}) as never);
		await renderBody(makeView(), false);
		await userEvent.click(
			screen.getByRole("button", { name: "Can't make it" }),
		);
		// Merely opening it is not "working".
		expect(screen.queryByText("Saving…")).toBeNull();

		await userEvent.click(
			screen.getByRole("button", { name: /Release & mark me away/ }),
		);
		expect(await screen.findByText("Saving…")).toBeTruthy();
		expect(
			screen
				.getByRole("button", { name: /Release & mark me away/ })
				.getAttribute("aria-busy"),
		).toBe("true");

		await act(async () => {
			d.settle();
		});
		await waitFor(() => expect(screen.queryByText("Saving…")).toBeNull());
	});
});

describe("PersonalMeetingBody — heading structure (#676)", () => {
	it("gives the role group a heading, and each role a heading of its own", async () => {
		// The page's only heading used to be the h1: the roles `<section>` had no
		// heading at all and the role NAME was a `<p>` at the same size as the
		// duty labels beneath it, so a heading-navigation pass saw one node.
		await renderBody(makeView());
		expect(
			screen.getByRole("heading", { level: 2, name: "Before the meeting" }),
		).toBeTruthy();
		expect(
			screen.getByRole("heading", { level: 3, name: "Toastmaster of the Day" }),
		).toBeTruthy();
	});

	it("gives one heading per role when the member holds two", async () => {
		const base = makeView();
		await renderBody(
			makeView({
				roles: [
					...base.roles,
					{
						slotId: "55555555-5555-4555-8555-555555555555",
						roleName: "Grammarian",
						roleKey: "grammarian",
						speechTitle: null,
						status: "claimed",
					},
				],
			}),
		);
		expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(2);
	});

	it("raises no group heading when the member holds nothing", async () => {
		await renderBody(makeView({ roles: [] }));
		expect(screen.queryByRole("heading", { level: 2 })).toBeNull();
		expect(screen.queryByRole("heading", { level: 3 })).toBeNull();
	});
});

describe("PersonalMeetingBody — tap targets (#676)", () => {
	// HONEST SCOPE, restated where it is easy to misread: every assertion in
	// this block is a CLASS assertion, not a geometry one. jsdom performs no
	// layout, so none of it can see that the element renders 44px tall — it
	// fails when a call site DROPS the class and it would pass on a `min-h-11`
	// that something else clipped or overrode. The repo's browser harnesses
	// (print sheets, pinned columns) are the only things here that can measure a
	// box, and standing a fifth one up for two buttons is not the trade.
	it("floors the two answer buttons above the 40px that `size=lg` gives", async () => {
		await renderBody(makeView());
		for (const name of ["I'll be there", "Can't make it"]) {
			expect(screen.getByRole("button", { name }).className).toContain(
				"min-h-11",
			);
		}
	});

	it("floors the destructive commit and its way out", async () => {
		await renderBody(makeView(), false);
		await userEvent.click(
			screen.getByRole("button", { name: "Can't make it" }),
		);
		for (const name of ["Keep my role", "Release & mark me away"]) {
			expect(screen.getByRole("button", { name }).className).toContain(
				"min-h-11",
			);
		}
	});

	it("floors every duty row — they were bare ~20px text links", async () => {
		await renderBody(makeView());
		const rows = screen.getAllByRole("link");
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) expect(row.className).toContain("min-h-11");
	});

	it("floors the confirm-prompt row a duty-less role gets instead", async () => {
		await renderBody(
			makeView({
				roles: [
					{
						slotId: "s2",
						roleName: "Ah-Counter",
						roleKey: "ah_counter",
						speechTitle: null,
						status: "claimed",
					},
				],
			}),
		);
		expect(
			screen.getByRole("link", { name: /Confirm the role/ }).className,
		).toContain("min-h-11");
	});

	it("gives 'Not you?' the page's own link colour and a real target", async () => {
		// It is the only correction affordance on a page designed to be
		// forwarded, and it was a muted ~20px run of underlined words whose only
		// other affordance was a hover state a phone cannot produce.
		await renderBody(makeView(), true);
		const btn = screen.getByRole("button", { name: "Not you?" });
		expect(btn.className).toContain("text-primary");
		expect(btn.className).toContain("min-h-11");
	});
});

describe("FullMeetingLink (#676)", () => {
	it("points FORWARD at the full meeting page", async () => {
		// This was a `BackLink` sitting above the h1. That component hard-codes an
		// `ArrowLeft` and is documented as the "Back to …" pattern for in-chrome
		// standalone pages — but arrival here is a chat link, so there is no
		// history behind the arrow, and it took the most prominent position on a
		// page whose job is to collect one answer.
		await renderInRouter(
			<FullMeetingLink clubId="harbor-city" meetingId="2026-09-05" />,
		);
		const link = screen.getByRole("link", { name: /full meeting page/i });
		expect(link.getAttribute("href")).toBe(
			"/club/harbor-city/meeting/2026-09-05",
		);
		expect(link.className).toContain("min-h-11");
	});
});

describe("the four non-happy page states (#676)", () => {
	it("gives a notice a real heading and names the meeting it is about", async () => {
		// All four rendered a bare grey `<p>`, so unless the happy path rendered
		// the page had no heading at all — and a failed load never told the
		// member which meeting they had landed on.
		render(
			<PersonalMeetingNotice
				title="We couldn't load this"
				meetingKey="2026-09-05"
			>
				Something went wrong on the way to us.
			</PersonalMeetingNotice>,
		);
		expect(
			screen.getByRole("heading", { level: 1, name: "We couldn't load this" }),
		).toBeTruthy();
		expect(
			screen.getByText(formatMeetingDate(new Date(2026, 8, 5))),
		).toBeTruthy();
		expect(
			screen.getByText("Something went wrong on the way to us."),
		).toBeTruthy();
	});

	it("says nothing about the date when the URL segment is a uuid", async () => {
		// The seam accepts a uuid segment too. Printing a guess there would be
		// worse than printing nothing.
		render(
			<PersonalMeetingNotice
				title="We couldn't find that meeting"
				meetingKey="22222222-2222-4222-8222-222222222222"
			>
				This link may be out of date.
			</PersonalMeetingNotice>,
		);
		expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
			"We couldn't find that meeting",
		);
		expect(
			screen.queryByText("22222222-2222-4222-8222-222222222222"),
		).toBeNull();
	});

	it("loads with the repo's spinner AND the meeting it is loading", async () => {
		// The finding: a member on a slow connection saw a page whose entire
		// content was the word "Loading…".
		render(<PersonalMeetingLoading meetingKey="2026-09-05" />);
		const label = formatMeetingDate(new Date(2026, 8, 5));
		expect(screen.getByText(`Loading your ${label} meeting…`)).toBeTruthy();
	});

	it("still loads readably when the segment carries no date", async () => {
		render(
			<PersonalMeetingLoading meetingKey="22222222-2222-4222-8222-222222222222" />,
		);
		expect(screen.getByText("Loading your meeting…")).toBeTruthy();
	});
});

describe("formatMeetingKeyLabel (#676)", () => {
	it("reads a date key as a LOCAL calendar date", () => {
		// The reason the implementation builds `new Date(y, m - 1, d)` rather than
		// `new Date("2026-09-05")`: the string form is parsed as UTC midnight, so
		// any reader west of Greenwich is shown the day BEFORE the one in their
		// own URL. This asserts the round trip; whether the naive form would
		// differ depends on the runner's zone (CI is UTC, where it would not), so
		// what is pinned here is the calendar contract, not the westward shift.
		expect(formatMeetingKeyLabel("2026-09-05")).toBe(
			formatMeetingDate(new Date(2026, 8, 5)),
		);
		// Boundaries, where an off-by-one crosses a month and a year.
		expect(formatMeetingKeyLabel("2026-01-01")).toBe(
			formatMeetingDate(new Date(2026, 0, 1)),
		);
		expect(formatMeetingKeyLabel("2025-12-31")).toBe(
			formatMeetingDate(new Date(2025, 11, 31)),
		);
	});

	it("accepts the date-HHmm collision key and drops its time", () => {
		// `meetingUrlKey`'s second shape. The time in the URL is a disambiguator,
		// not a fact about the meeting, so printing it here would be inventing one.
		expect(formatMeetingKeyLabel("2026-09-05-1845")).toBe(
			formatMeetingKeyLabel("2026-09-05"),
		);
	});

	it("returns null for anything that is not a date key", () => {
		expect(
			formatMeetingKeyLabel("22222222-2222-4222-8222-222222222222"),
		).toBeNull();
		expect(formatMeetingKeyLabel("")).toBeNull();
		expect(formatMeetingKeyLabel("next-week")).toBeNull();
		expect(formatMeetingKeyLabel("2026-9-5")).toBeNull();
	});

	it("returns null for a date the calendar does not have", () => {
		// `new Date(2026, 12, 40)` rolls over silently, so the shape check alone
		// would print a real-looking wrong date for a nonsense URL.
		expect(formatMeetingKeyLabel("2026-13-40")).toBeNull();
		expect(formatMeetingKeyLabel("2026-02-30")).toBeNull();
		expect(formatMeetingKeyLabel("2025-02-29")).toBeNull();
	});

	/**
	 * The label and the ROUTER must classify a key the same way. The first cut
	 * re-derived the parse here with `(?:-\d{4})?`, which accepts any four digits
	 * — so `-2599` labelled fine while `parseMeetingKey` rejects it, because 25:99
	 * gets rolled into the next day rather than refused. A page cannot honestly
	 * print "Tue, Sep 5" for a URL the router is about to call invalid.
	 *
	 * Asserted as AGREEMENT with `parseMeetingKey` rather than as a hard-coded
	 * null, so this cannot drift back apart: tightening or loosening the
	 * classifier moves both sides at once, and a second implementation appearing
	 * here fails the case rather than silently disagreeing again.
	 */
	it("agrees with parseMeetingKey on every key, including out-of-range times", () => {
		for (const key of [
			"2026-09-05",
			"2026-09-05-1845",
			"2026-09-05-2599", // shape-valid, time-invalid — the disagreement
			"2026-09-05-2400",
			"2026-09-31",
			"2026-02-30",
			"22222222-2222-4222-8222-222222222222",
			"next-week",
			"",
		]) {
			const routable = ["date", "instant"].includes(parseMeetingKey(key).kind);
			expect(
				formatMeetingKeyLabel(key) !== null,
				`label and router disagree on "${key}"`,
			).toBe(routable);
		}
	});
});

// #1280. protects=every decline surface tells the holder the duty is still theirs and claims no notification; fails_when=copy says "we've let the team know" / "an officer will find cover", drops the duty, or shows duty text to a member with no role; no_claim=mocked server writes and sonner, so toast duration is asserted but not how long a real toast stays on screen
describe("PersonalMeetingBody - role-duty copy (#1280)", () => {
	// protects=confirm names the duty and "GavelUp doesn't tell anyone", toast reads Role freed for 10s; fails_when=duty or the no-notify sentence is dropped, or the toast is the short default; no_claim=mocked writes and sonner
	it("signed-in holder: confirm says the duty is theirs and GavelUp tells no one; toast says Role freed", async () => {
		await renderBody(makeView(), false);
		await userEvent.click(
			screen.getByRole("button", { name: "Can't make it" }),
		);
		expect(
			screen.getByText(
				/it's still on you to find a replacement or tell the Toastmaster or VPE/,
			),
		).toBeTruthy();
		expect(screen.getByText(/GavelUp doesn't tell anyone/)).toBeTruthy();
		await userEvent.click(
			screen.getByRole("button", { name: "Release & mark me away" }),
		);
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith(ROLE_FREED_DUTY_TEXT, {
				duration: 10_000,
			}),
		);
	});

	// protects=plural freed text after releasing two roles; fails_when=two roles read "Role freed."; no_claim=released count comes from a mocked server response
	it("two released roles read Roles freed", async () => {
		vi.mocked(markUnavailableReleasing).mockResolvedValueOnce({
			ok: true,
			released: 2,
		} as never);
		await renderBody(makeView(), false);
		await userEvent.click(
			screen.getByRole("button", { name: "Can't make it" }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Release & mark me away" }),
		);
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith(roleFreedDutyText(2), {
				duration: 10_000,
			}),
		);
		expect(roleFreedDutyText(2)).toMatch(/^Roles freed\./);
	});

	// protects=a release that freed nothing shows the plain not-coming toast; fails_when=duty text shown to a member with no role; no_claim=released:0 is mocked
	it("signed-in, nothing freed: plain not-coming toast, no duty text", async () => {
		vi.mocked(markUnavailableReleasing).mockResolvedValueOnce({
			ok: true,
			released: 0,
		} as never);
		await renderBody(makeView({ roles: [] }), false);
		await userEvent.click(screen.getByRole("button", { name: "No, I can't" }));
		await userEvent.click(
			screen.getByRole("button", {
				name: /release|mark me away|can't make it/i,
			}),
		);
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith(NOT_COMING_NO_ROLE_TEXT, {
				duration: undefined,
			}),
		);
	});

	// protects=a signed-out holder who declines keeps the duty (role not freed) for 10s; fails_when=toast claims the role was freed or that anyone was told; no_claim=holdsRole comes from the fixture view
	it("signed-out holder: toast keeps the duty with them", async () => {
		await renderBody(makeView());
		await userEvent.click(
			screen.getByRole("button", { name: "Can't make it" }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Yes, I can't make it" }),
		);
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith(ROLE_KEPT_DUTY_TEXT, {
				duration: 10_000,
			}),
		);
	});

	// protects=no-role decline shows plain not-coming copy before and after; fails_when=duty text or a notify claim appears; no_claim=mocked writes and sonner
	it("signed-out member with no role: no duty text, no notify claim", async () => {
		await renderBody(makeView({ roles: [] }));
		await userEvent.click(screen.getByRole("button", { name: "No, I can't" }));
		expect(screen.queryByText(/still on you/)).toBeNull();
		expect(screen.getByText(/You'll be marked as not coming/)).toBeTruthy();
		await userEvent.click(
			screen.getByRole("button", { name: "Yes, I can't make it" }),
		);
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith(NOT_COMING_NO_ROLE_TEXT, {
				duration: undefined,
			}),
		);
	});
});

describe("PersonalMeetingBody - the Toastmaster's script link (#1480)", () => {
	const TIMER_ROLE = {
		slotId: "55555555-5555-4555-8555-555555555555",
		roleName: "Timer",
		roleKey: "timer",
		speechTitle: null,
		status: "claimed" as const,
	};

	// protects=AC8 and AC9: the Toastmaster's job card opens the script page,
	//   and its guide's sheet link no longer points at the PDF.
	// fails_when=the link is gated on the role NAME, or the sheet link keeps the
	//   PDF href.
	// no_claim=that the page renders (its own test).
	it("shows 'Open your script' for the Toastmaster, pointing at /me/script", async () => {
		// A RENAMED role: only the key says it is the Toastmaster's.
		await renderBody(
			makeView({
				roles: [
					{
						slotId: "44444444-4444-4444-8444-444444444444",
						roleName: "Master of Ceremonies",
						roleKey: "toastmaster_of_the_day",
						speechTitle: null,
						status: "claimed",
					},
				],
			}),
		);
		const link = screen.getByRole("link", { name: /open your script/i });
		expect(link.getAttribute("href")).toBe(
			"/club/harbor-city/meeting/2026-09-05/me/script",
		);
		expect(
			screen.getByText("Read it out loud once before the meeting."),
		).toBeTruthy();
		const sheet = screen.getByRole("link", {
			name: /^toastmaster's script: /i,
		});
		expect(sheet.getAttribute("href")).toBe(
			"/club/harbor-city/meeting/2026-09-05/me/script",
		);
	});

	// protects=AC8's negative and AC9's other sheets: the Timer sees no script
	//   link and keeps its PDF.
	// fails_when=the link shows for every role, or another sheet is repointed.
	// no_claim=that the script page itself renders or that its guide copy is right.
	it("does not show it for another role, whose sheet stays a PDF", async () => {
		// A Timer role carrying the Toastmaster's canonical NAME gets no link: the
		// gate is the key, not the name.
		await renderBody(
			makeView({
				roles: [{ ...TIMER_ROLE, roleName: "Toastmaster of the Day" }],
			}),
		);
		expect(
			screen.queryByRole("link", { name: /open your script/i }),
		).toBeNull();
		const sheet = screen.getByRole("link", { name: /full script \(pdf\)/i });
		expect(sheet.getAttribute("href")).toMatch(
			/^\/api\/meetings\/.+\/role-sheets\/timer\/pdf$/,
		);
	});
});

describe("PersonalMeetingBody — the next-step card (#1689)", () => {
	const TMOD = makeView().roles[0];
	const GRAMMARIAN = {
		...TMOD,
		slotId: "55555555-5555-4555-8555-555555555555",
		roleName: "Grammarian",
		roleKey: "grammarian",
	};
	const SPEAKER = {
		...TMOD,
		slotId: "66666666-6666-4666-8666-666666666666",
		roleName: "Speaker",
		roleKey: "speaker",
	};
	const nextLinks = () => screen.queryAllByRole("link", { name: /^Next: / });

	// protects=the owed task is the first interactive thing after "Not you?", linking to its page; fails_when=the card is missing, mislabelled, links elsewhere, or sits after another control; no_claim=on-screen position on a phone (a browser check); the router is a memory router with one registered route
	it("puts 'Next: Set the meeting theme' first after 'Not you?' for a TMOD with no theme", async () => {
		await renderBody(makeView());
		const card = screen.getByRole("link", {
			name: "Next: Set the meeting theme",
		});
		expect(card.getAttribute("href")).toMatch(/\/me\/theme$/);
		const notYou = screen.getByRole("button", { name: "Not you?" });
		const interactive = Array.from(document.querySelectorAll("a, button"));
		expect(interactive.indexOf(card)).toBe(interactive.indexOf(notYou) + 1);
		expect(screen.getByText("It takes about a minute.")).toBeTruthy();
	});

	// protects=the card skips a done duty and falls through to the next role's; fails_when=it stops at the first role or names a done duty; no_claim=none beyond protects
	it("names the Word of the Day when TMOD's theme is set and the Grammarian's word is not", async () => {
		const base = makeView();
		await renderBody(
			makeView({
				meeting: { ...base.meeting, theme: "New Beginnings" },
				roles: [TMOD, GRAMMARIAN],
			}),
		);
		expect(nextLinks().map((a) => a.textContent)).toEqual([
			"Next: Set the Word of the Day",
		]);
	});

	// protects=with two linked duties owed across two roles, exactly one card names the first role's duty, and reversing view.roles flips it; fails_when=the loop picks the last role, or renders one card per duty; no_claim=order within one role's duties (dutiesForRole's own list)
	it("picks the first role's duty in view.roles order, and only one", async () => {
		const base = makeView();
		await renderBody(makeView({ roles: [TMOD, GRAMMARIAN] }));
		expect(nextLinks().map((a) => a.textContent)).toEqual([
			"Next: Set the meeting theme",
		]);
		cleanup();
		await renderBody(
			makeView({ meeting: base.meeting, roles: [GRAMMARIAN, TMOD] }),
		);
		expect(nextLinks().map((a) => a.textContent)).toEqual([
			"Next: Set the Word of the Day",
		]);
	});

	// protects=the card is the quiet outline button, so "I'll be there" stays the one primary (DESIGN.md); fails_when=the card link renders the default variant, or the RSVP button stops being the default; no_claim=how the variant looks (colours are a browser check); reads Button's rendered data-variant
	it("renders the card as outline and 'I'll be there' as the primary", async () => {
		await renderBody(makeView());
		const card = screen.getByRole("link", {
			name: "Next: Set the meeting theme",
		});
		const rsvp = screen.getByRole("button", { name: "I'll be there" });
		expect(card.getAttribute("data-variant")).toBe("outline");
		expect(rsvp.getAttribute("data-variant")).toBe("default");
	});

	// protects=no card when nothing linkable is owed, the member holds no role, or the window is closed; fails_when=any of those three renders one; no_claim=the holdsRole term of the gate is not independently proven (with no roles nextLinkedDuty already returns null); cancelled and past are the two closed-window causes
	it("renders no card when all done, with no role, or on a cancelled or past meeting", async () => {
		const base = makeView();
		const done = { ...base.meeting, theme: "New Beginnings" };
		const cases: PersonalMeetingView[] = [
			makeView({ meeting: done }),
			makeView({ roles: [] }),
			makeView({ meeting: { ...base.meeting, status: "cancelled" } }),
			makeView({
				meeting: {
					...base.meeting,
					scheduledAt: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
				},
			}),
		];
		for (const view of cases) {
			await renderBody(view);
			expect(nextLinks()).toHaveLength(0);
			cleanup();
		}
		// The control: the same TMOD with the theme unset does get one.
		await renderBody(base);
		expect(nextLinks()).toHaveLength(1);
	});

	// protects=a Speaker's speech-details duty is not a linked duty, so no card; fails_when=the card widens past NUDGE_LINKED_DUTY_IDS; no_claim=none beyond protects
	it("renders no card for a Speaker who owes only speech details", async () => {
		await renderBody(makeView({ roles: [SPEAKER] }));
		expect(screen.getByText("Add your speech details")).toBeTruthy();
		expect(nextLinks()).toHaveLength(0);
	});

	// protects=the card sits before the RSVP buttons in the DOM; fails_when=it moves below them or into the checklist; no_claim=pixel position (jsdom has no layout)
	it("renders the card before the RSVP buttons", async () => {
		await renderBody(makeView());
		const card = screen.getByRole("link", {
			name: "Next: Set the meeting theme",
		});
		const rsvp = screen.getByRole("button", { name: "I'll be there" });
		expect(
			card.compareDocumentPosition(rsvp) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});
});

describe("PersonalMeetingBody — the speech-details deep link", () => {
	const SLOT = "66666666-6666-4666-8666-666666666666";
	const speakerView = (speechTitle: string | null) =>
		makeView({
			roles: [
				{
					slotId: SLOT,
					roleName: "Speaker",
					roleKey: "speaker",
					speechTitle,
					status: "claimed",
				},
			],
		});
	const SPEECH_HREF = `/club/harbor-city/meeting/2026-09-05?speech=${SLOT}#slot-${SLOT}`;
	const LEAD = "Sign in to add your speech details";
	beforeEach(() => {
		vi.mocked(getPickedMemberSignInTarget).mockResolvedValue({
			kind: "ineligible",
		});
	});

	// protects=a signed-in speaker's row opens the speech sheet, not the bare page; fails_when=the row links to duty.href; no_claim=the sheet opening (agenda test)
	it("links a signed-in speaker's row to the open speech sheet", async () => {
		await renderBody(speakerView(null), false);
		const row = screen.getByRole("link", { name: /Add your speech details/ });
		expect(row.getAttribute("href")).toBe(SPEECH_HREF);
	});

	// protects=a name-picked speaker is told a sign-in is needed, and the one-tap returns to the speech sheet; fails_when=the prompt is dropped or returns to the bare page; no_claim=the send
	it("offers a name-picked speaker the one-tap sign-in, returning to the speech sheet", async () => {
		vi.mocked(getPickedMemberSignInTarget).mockResolvedValue({
			kind: "ready",
			masked: "a•••@example.com",
		});
		await renderBody(speakerView(null), true);
		// The page also carries the RSVP's one-tap; take the one under THIS lead.
		const lead = await screen.findByText(LEAD);
		await userEvent.click(
			within(lead.parentElement as HTMLElement).getByRole("button", {
				name: /Email a sign-in link to/,
			}),
		);
		const { sendPickedMemberSignIn } = await import(
			"#/server/picked-member-sign-in"
		);
		expect(sendPickedMemberSignIn).toHaveBeenCalledWith({
			data: expect.objectContaining({ returnTo: SPEECH_HREF }),
		});
	});

	// protects=when the one-tap is unavailable the row is today's link, now pointing at the sheet; fails_when=the fallback keeps the bare page
	it("falls back to the plain row linking the speech sheet when the one-tap is ineligible", async () => {
		await renderBody(speakerView(null), true);
		const row = await screen.findByRole("link", {
			name: /Add your speech details/,
		});
		expect(row.getAttribute("href")).toBe(SPEECH_HREF);
	});

	// protects=a saved title shows its value with no sign-in prompt, and still opens the sheet to edit; fails_when=a done row prompts for sign-in
	it("shows a saved title with no sign-in prompt, linking to the sheet", async () => {
		vi.mocked(getPickedMemberSignInTarget).mockResolvedValue({
			kind: "ready",
			masked: "a•••@example.com",
		});
		await renderBody(speakerView("Ice Breaker"), true);
		await screen.findByRole("link", { name: /Add your speech details/ });
		expect(screen.queryByText(LEAD)).toBeNull();
		const row = screen.getByRole("link", { name: /Add your speech details/ });
		expect(row.getAttribute("href")).toBe(SPEECH_HREF);
	});

	// protects=other duties keep their own href; fails_when=the speech href leaks onto a different duty
	it("leaves other duties' links alone", async () => {
		await renderBody(
			makeView({
				roles: [
					{
						slotId: SLOT,
						roleName: "Grammarian",
						roleKey: "grammarian",
						speechTitle: null,
						status: "claimed",
					},
				],
			}),
			false,
		);
		const hrefs = screen
			.getAllByRole("link")
			.map((a) => a.getAttribute("href") ?? "");
		expect(hrefs.some((h) => h.endsWith("/me/word"))).toBe(true);
		expect(hrefs.some((h) => h.includes("speech="))).toBe(false);
	});
});
