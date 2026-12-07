/**
 * Transport tests for `submitMeetingGuestBook` (#1690): the handler's own
 * branches, which the integration suite cannot reach because a `createServerFn`
 * handler needs the Start runtime. Executed through the minimal adapter
 * `slots.transport.test.ts` introduced, with the logic layer mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_ARCHIVED_MESSAGE } from "#/lib/club-archive";

vi.mock("@tanstack/react-start", () => ({
	createServerFn: () => ({
		validator: (parse: (input: unknown) => unknown) => ({
			handler:
				(handle: (input: { data: unknown }) => unknown) =>
				({ data }: { data: unknown }) =>
					handle({ data: parse(data) }),
		}),
	}),
}));

const m = vi.hoisted(() => {
	class GuestBookClosedError extends Error {
		phase: "early" | "ended" | "cancelled";
		constructor(phase: "early" | "ended" | "cancelled", message: string) {
			super(message);
			this.phase = phase;
		}
	}
	return {
		GuestBookClosedError,
		assertClubNotArchived: vi.fn(),
		isDemoClub: vi.fn(),
		captureMeetingGuestVisit: vi.fn(),
	};
});

vi.mock("#/db", () => ({ db: {} }));
vi.mock("./demo-club-flag", () => ({ isDemoClub: m.isDemoClub }));
vi.mock("./guards", async (importOriginal) => ({
	...(await importOriginal<typeof import("./guards")>()),
	assertClubNotArchived: m.assertClubNotArchived,
}));
vi.mock("./guest-pipeline-logic", async (importOriginal) => ({
	// The REAL error mapper: the handler's branch is "route through it", and a
	// stub here would make the leak test below a test of the stub.
	publicGuestBookError: (
		await importOriginal<typeof import("./guest-pipeline-logic")>()
	).publicGuestBookError,
	GuestBookClosedError: m.GuestBookClosedError,
	captureMeetingGuestVisit: m.captureMeetingGuestVisit,
}));

const { submitMeetingGuestBook } = await import("./guest-pipeline");

const CLUB = "11111111-1111-4111-8111-111111111111";
const MEETING = "22222222-2222-4222-8222-222222222222";
const call = (extra: Record<string, string> = {}) =>
	(
		submitMeetingGuestBook as unknown as (a: {
			data: unknown;
		}) => Promise<Record<string, unknown>>
	)({
		data: {
			clubId: CLUB,
			meetingId: MEETING,
			name: "Lovelace, Ada",
			email: "",
			phone: "",
			...extra,
		},
	});

beforeEach(() => {
	vi.resetAllMocks();
	m.assertClubNotArchived.mockResolvedValue(undefined);
	m.isDemoClub.mockResolvedValue(false);
});

describe("submitMeetingGuestBook handler (#1690)", () => {
	it("returns success and writes nothing for the demo club", async () => {
		// protects=AC5 (demo half): the demo club answers success-shaped and never reaches the write
		// fails_when=the demo branch is dropped or moved after captureMeetingGuestVisit
		// no_claim=isDemoClub is mocked; its SQL is demo-club-flag's own concern
		m.isDemoClub.mockResolvedValue(true);
		expect(await call()).toEqual({ ok: true, created: true });
		expect(m.captureMeetingGuestVisit).not.toHaveBeenCalled();
	});

	it("checks the archive before anything else and lets the refusal through", async () => {
		// protects=AC5 (archived half) at the handler: the refusal reaches the caller and no write follows
		// fails_when=the archive check is removed, swallowed, or runs after the demo/capture branches
		// no_claim=assertClubNotArchived is mocked here; the real refusal is in the integration suite
		m.assertClubNotArchived.mockRejectedValue(new Error(CLUB_ARCHIVED_MESSAGE));
		await expect(call()).rejects.toThrow(CLUB_ARCHIVED_MESSAGE);
		expect(m.isDemoClub).not.toHaveBeenCalled();
		expect(m.captureMeetingGuestVisit).not.toHaveBeenCalled();
	});

	it("passes the club, meeting and contact through and returns created", async () => {
		// protects=an open book returns {ok:true, created} and blank email/phone become null
		// fails_when=the meeting id is dropped (the club-wide guess comes back) or blanks reach the write as ""
		// no_claim=captureMeetingGuestVisit is mocked
		m.captureMeetingGuestVisit.mockResolvedValue({
			guestId: "g",
			created: false,
		});
		expect(await call()).toEqual({ ok: true, created: false });
		expect(m.captureMeetingGuestVisit).toHaveBeenCalledWith({
			clubId: CLUB,
			meetingId: MEETING,
			name: "Lovelace, Ada",
			email: null,
			phone: null,
		});
	});

	it("turns a closed book into a value with its phase and message", async () => {
		// protects=a closed book is {ok:false, phase, message}, not a thrown 500, so the page can switch state
		// fails_when=the GuestBookClosedError is rethrown or the phase is lost
		// no_claim=other errors still throw (next case)
		m.captureMeetingGuestVisit.mockRejectedValue(
			new m.GuestBookClosedError("ended", "This meeting has ended."),
		);
		expect(await call()).toEqual({
			ok: false,
			phase: "ended",
			message: "This meeting has ended.",
		});
	});

	it("rethrows the refusals the path throws on purpose, unchanged", async () => {
		// protects=not-found (and the throttle and busy messages, which share the allow-list) reach the caller as thrown errors with their own text
		// fails_when=the catch swallows everything into {ok:false}, or the allow-list drops a known message
		// no_claim=only "Meeting not found." is exercised; the other allow-listed texts are not enumerated here
		m.captureMeetingGuestVisit.mockRejectedValue(
			new Error("Meeting not found."),
		);
		await expect(call()).rejects.toThrow("Meeting not found.");
	});

	it("answers an unexpected error generically and logs the real one", async () => {
		// protects=R3: a driver message that echoes bound values ("Failed query ... params: <name>") never reaches the anonymous caller; the server log keeps it
		// fails_when=the catch rethrows verbatim (the echoed name reaches the caller) or logs nothing (the real cause is lost)
		// no_claim=the driver error is a plain Error carrying the shape of Drizzle's message, not a real Postgres failure; the NUL input rejection is the integration suite's
		const real = new Error(
			'Failed query: insert into "guests" params: Lovelace\u0000, Ada',
		);
		m.captureMeetingGuestVisit.mockRejectedValue(real);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const err = await call().then(
			() => null,
			(e: unknown) => e as Error,
		);
		expect(err?.message).toBe("Something went wrong. Please try again.");
		expect(err?.message).not.toContain("Lovelace");
		expect(log).toHaveBeenCalledWith(expect.any(String), real);
		log.mockRestore();
	});
});
