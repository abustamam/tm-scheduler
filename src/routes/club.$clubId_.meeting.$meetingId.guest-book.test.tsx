// @vitest-environment jsdom
//
// The per-meeting guest-book page's states (#1690): early (countdown, RSVP and
// agenda links), open (the form), ended and cancelled (a link out each), the
// early -> open flip as the clock passes opening time, and a server refusal
// switching the page to that phase.
//
// Same harness as `club.$clubId_.guest-book.test.tsx`: mock the route's server
// fn and club resolver, spy `Route.useLoaderData` / `useParams`, mount under a
// memory router. Only `Date` is faked, so the page's real once-a-second interval
// keeps firing and reads the moved clock.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderUnderMemoryRouter } from "#/test/router-harness";

vi.mock("#/server/guest-pipeline", () => ({
	getMeetingGuestBook: vi.fn(),
	submitMeetingGuestBook: vi.fn(),
}));
vi.mock("#/lib/club-route", () => ({ resolveClubOrRedirect: vi.fn() }));

import { submitMeetingGuestBook } from "#/server/guest-pipeline";
import { Route } from "./club.$clubId_.meeting.$meetingId.guest-book";

const CLUB_ID = "11111111-1111-4111-8111-111111111111";
const MEETING_ID = "22222222-2222-4222-8222-222222222222";
// 19:00Z, 60 minutes: opens 17:30Z, closes 20:00Z.
const START = "2026-09-10T19:00:00.000Z";

function loaderData(over: Record<string, unknown> = {}) {
	return {
		clubId: CLUB_ID,
		meetingId: MEETING_ID,
		urlKey: "2026-09-10",
		clubName: "Downtown Toastmasters",
		clubNumber: "1234",
		scheduledAt: START,
		lengthMinutes: 60,
		timezone: "UTC",
		status: "scheduled",
		phase: "open",
		...over,
	};
}

function setup(now: string, over: Record<string, unknown> = {}) {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(now));
	vi.spyOn(Route, "useLoaderData").mockReturnValue(
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
		loaderData(over) as any,
	);
	vi.spyOn(Route, "useParams").mockReturnValue({
		clubId: "downtown",
		meetingId: "2026-09-10",
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);
}

async function mount() {
	const Component = Route.options.component as () => React.ReactElement;
	await renderUnderMemoryRouter(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { mutations: { retry: false } } })
			}
		>
			<Component />
		</QueryClientProvider>,
	);
}

const hrefOf = (name: RegExp | string) =>
	screen.getByRole("link", { name }).getAttribute("href");

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

beforeEach(() => {
	vi.mocked(submitMeetingGuestBook).mockReset();
});

describe("the per-meeting guest-book page (#1690)", () => {
	it("early: a countdown to start - 90 min, RSVP and agenda links, no form", async () => {
		// protects=AC9 (early): "Sign-in opens in 30m" for a 17:00Z visit to a 19:00Z meeting, plus both links out
		// fails_when=the countdown targets the meeting start (2h) instead of the opening, or a link is missing, or the form shows
		// no_claim=hrefs are asserted as rendered by the memory router, not navigated to
		setup("2026-09-10T17:00:00Z", { phase: "early" });
		await mount();
		expect(
			(await screen.findByTestId("guest-book-countdown")).textContent,
		).toBe("Sign-in opens in 30m");
		expect(hrefOf(/RSVP for this meeting/)).toBe(
			"/club/downtown/meeting/2026-09-10/rsvp",
		);
		expect(hrefOf(/See the agenda/)).toBe(
			"/club/downtown/meeting/2026-09-10/agenda",
		);
		expect(screen.queryByLabelText("Your name")).toBeNull();
	});

	it("early -> open: the form appears when the clock passes opening time, without a reload", async () => {
		// protects=AC10: the real interval re-reads the moved clock and swaps the countdown for the form
		// fails_when=the phase is computed once from the loader (the guest has to reload), or the clock is not re-read
		// no_claim=only Date is faked; the 1s interval is real, so this waits up to ~1s
		setup("2026-09-10T17:00:00Z", { phase: "early" });
		await mount();
		await screen.findByTestId("guest-book-countdown");
		vi.setSystemTime(new Date("2026-09-10T17:30:01Z"));
		expect(
			await screen.findByLabelText("Your name", {}, { timeout: 3000 }),
		).toBeTruthy();
		expect(screen.queryByTestId("guest-book-countdown")).toBeNull();
	});

	it("open: the form, and a signed-in guest sees the list message with the agenda link", async () => {
		// protects=the open state posts the loader's club and meeting ids with a "Last, First" name, and the success card names the day
		// fails_when=the clubId or meetingId posted is wrong (the write would target another meeting), or no agenda link follows success
		// no_claim=submitMeetingGuestBook is mocked; what it writes is the integration suite's
		vi.mocked(submitMeetingGuestBook).mockResolvedValue({
			ok: true,
			created: true,
		});
		setup("2026-09-10T19:10:00Z");
		await mount();
		const user = userEvent.setup();
		await user.type(await screen.findByLabelText("Your name"), "Lovelace, Ada");
		await user.click(
			screen.getByRole("button", { name: "Sign the guest book" }),
		);
		expect(
			await screen.findByText(
				/You're on the guest list for .+\. Enjoy the meeting!/,
			),
		).toBeTruthy();
		expect(submitMeetingGuestBook).toHaveBeenCalledWith({
			data: expect.objectContaining({
				clubId: CLUB_ID,
				meetingId: MEETING_ID,
				name: "Lovelace, Ada",
			}),
		});
		expect(hrefOf(/See the agenda/)).toBe(
			"/club/downtown/meeting/2026-09-10/agenda",
		);
	});

	it("open: the form tells the guest who sees what they enter", async () => {
		// protects=the sentence a guest reads under the guest book form
		// fails_when=the sentence is missing or the words "never shared" return
		// no_claim=that the sentence is a complete privacy notice, or that any other page's wording is true
		setup("2026-09-10T19:10:00Z");
		await mount();
		await screen.findByLabelText("Your name");
		expect(
			screen.getByText(
				"The club's officers see what you enter, so they can welcome you back.",
			),
		).toBeTruthy();
		expect(screen.queryByText(/never shared/i)).toBeNull();
	});

	it("ended: the note with the agenda and club page links", async () => {
		// protects=AC9 (ended): never a dead end
		// fails_when=either link is missing, or the form shows after the window
		// no_claim=the club link's search params are the router's, not asserted
		setup("2026-09-10T21:30:00Z", { phase: "ended" });
		await mount();
		expect(
			await screen.findByText(/This meeting has ended\. Thanks for visiting!/),
		).toBeTruthy();
		expect(hrefOf(/See the agenda/)).toBe(
			"/club/downtown/meeting/2026-09-10/agenda",
		);
		expect(hrefOf(/Our next meeting/)).toContain("/club/downtown");
		expect(screen.queryByLabelText("Your name")).toBeNull();
	});

	it("cancelled: the cancelled notice with the club page link, whatever the clock says", async () => {
		// protects=AC9 (cancelled): a cancelled meeting inside its window shows no form
		// fails_when=the status is ignored and the form shows at meeting time
		// no_claim=the notice's own wording belongs to CancelledMeetingNotice's suite
		setup("2026-09-10T19:10:00Z", { phase: "cancelled", status: "cancelled" });
		await mount();
		expect(
			await screen.findByRole("link", { name: /Our next meeting/ }),
		).toBeTruthy();
		expect(screen.queryByLabelText("Your name")).toBeNull();
	});

	it("a refusal from the server switches the page to that phase and keeps its message", async () => {
		// protects=a submit answered {ok:false, phase:"early"} (clock skew) moves the page to the early state with the server's sentence
		// fails_when=the refusal is ignored (form stays, guest sees nothing) or thrown as a 500
		// no_claim=the server's decision is mocked
		vi.mocked(submitMeetingGuestBook).mockResolvedValue({
			ok: false,
			phase: "early",
			message: "Sign-in for this meeting opens at 5:30 PM.",
		});
		setup("2026-09-10T19:10:00Z");
		await mount();
		const user = userEvent.setup();
		await user.type(await screen.findByLabelText("Your name"), "Hopper, Grace");
		await user.click(
			screen.getByRole("button", { name: "Sign the guest book" }),
		);
		expect(
			await screen.findByText("Sign-in for this meeting opens at 5:30 PM."),
		).toBeTruthy();
		expect(screen.queryByLabelText("Your name")).toBeNull();
		expect(hrefOf(/RSVP for this meeting/)).toBe(
			"/club/downtown/meeting/2026-09-10/rsvp",
		);
	});

	it("an 'early' refusal lapses: the form returns without a reload and the guest can try again", async () => {
		// protects=R2: after the server says "early" (the guest's clock ran ahead) the page does not stay on the early state forever; ~20s later the form is back
		// fails_when=the refusal is never cleared (the guest needs a manual reload), or it clears at once (the refusal message flashes and is lost)
		// no_claim=only Date is faked, the real 1s interval re-reads it; the hold length (20s) is the page's own constant, and a reschedule's reload (router.invalidate) is not exercised
		vi.mocked(submitMeetingGuestBook).mockResolvedValue({
			ok: false,
			phase: "early",
			message: "Sign-in for this meeting opens at 5:30 PM.",
		});
		setup("2026-09-10T19:10:00Z");
		await mount();
		const user = userEvent.setup();
		await user.type(await screen.findByLabelText("Your name"), "Hopper, Grace");
		await user.click(
			screen.getByRole("button", { name: "Sign the guest book" }),
		);
		await screen.findByText("Sign-in for this meeting opens at 5:30 PM.");
		expect(screen.queryByLabelText("Your name")).toBeNull();
		vi.setSystemTime(new Date("2026-09-10T19:10:25Z"));
		expect(
			await screen.findByLabelText("Your name", {}, { timeout: 3000 }),
		).toBeTruthy();
		expect(
			screen.queryByText("Sign-in for this meeting opens at 5:30 PM."),
		).toBeNull();
	});

	it.each([
		["ended", "This meeting has ended.", /Our next meeting/],
		["cancelled", "This meeting was cancelled.", /Our next meeting/],
	] as const)("a refusal to %s shows the server's message in that state", async (phase, message, link) => {
		// protects=R2: the spec's "switches to that phase's state and shows message" holds for ended and cancelled, not only early
		// fails_when=the message is dropped in those two states (the guest sees a state change with no explanation), or the form stays
		// no_claim=the server's decision is mocked; the message copy is the server's (integration-tested), the two strings here are stand-ins
		vi.mocked(submitMeetingGuestBook).mockResolvedValue({
			ok: false,
			phase,
			message: `${message} (from the server)`,
		});
		setup("2026-09-10T19:10:00Z");
		await mount();
		const user = userEvent.setup();
		await user.type(await screen.findByLabelText("Your name"), "Hopper, Grace");
		await user.click(
			screen.getByRole("button", { name: "Sign the guest book" }),
		);
		expect((await screen.findByTestId("guest-book-refusal")).textContent).toBe(
			`${message} (from the server)`,
		);
		expect(screen.queryByLabelText("Your name")).toBeNull();
		expect(screen.getByRole("link", { name: link })).toBeTruthy();
	});
});
