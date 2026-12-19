import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vitest";
import {
	isInRoom,
	type MeetingRoomSearch,
	type MeetingTab,
	meetingFeedbackUrlFor,
	meetingHubUrlFor,
	meetingTabFrom,
	meetingTabsFor,
	speechSlotFrom,
	validateMeetingRoomSearch,
} from "./meeting-hub";

const meeting = { clubKey: "mcf", meetingKey: "2026-06-25" };

describe("meetingHubUrlFor (#913)", () => {
	it("answers the absolute in-room meeting URL once the origin is known", () => {
		expect(meetingHubUrlFor(meeting, "https://gavelup.app")).toBe(
			"https://gavelup.app/club/mcf/meeting/2026-06-25?room=1",
		);
	});

	it('answers "" before the origin is known, so no QR renders yet', () => {
		expect(meetingHubUrlFor(meeting, null)).toBe("");
	});

	it('answers the bare path for a deliberately relative origin ("")', () => {
		expect(meetingHubUrlFor(meeting, "")).toBe(
			"/club/mcf/meeting/2026-06-25?room=1",
		);
	});
});

describe("meetingFeedbackUrlFor (#1282)", () => {
	// protects=the presenter QR encodes the public feedback page, not the room
	// page; fails_when=the path drops /feedback or carries ?room=1;
	// no_claim=URL shape only, not that the route exists (the feedback route's own
	// tests own that).
	it("answers the absolute feedback page URL once the origin is known", () => {
		expect(meetingFeedbackUrlFor(meeting, "https://gavelup.app")).toBe(
			"https://gavelup.app/club/mcf/meeting/2026-06-25/feedback",
		);
	});

	// protects=no QR before the origin is known; fails_when=null maps to a
	// relative path a camera cannot resolve; no_claim=none beyond protects.
	it('answers "" before the origin is known, so no QR renders yet', () => {
		expect(meetingFeedbackUrlFor(meeting, null)).toBe("");
	});

	// protects=the documented relative form: "" origin answers the bare path;
	// fails_when="" is treated like null (no URL) or the path is mangled;
	// no_claim=none beyond protects.
	it('answers the bare path for a deliberately relative ("") origin', () => {
		expect(meetingFeedbackUrlFor(meeting, "")).toBe(
			"/club/mcf/meeting/2026-06-25/feedback",
		);
	});
});

describe("isInRoom", () => {
	it("reads the number the default search parser produces, and the string", () => {
		expect(isInRoom({ room: 1 })).toBe(true);
		expect(isInRoom({ room: "1" })).toBe(true);
	});

	it("is false for anything else", () => {
		expect(isInRoom({})).toBe(false);
		expect(isInRoom({ room: 0 })).toBe(false);
		expect(isInRoom({ room: "yes" })).toBe(false);
	});
});

describe("validateMeetingRoomSearch — the SSR no-redirect contract", () => {
	it("returns the parsed search unchanged: same reference, other keys kept", () => {
		const parsed = { room: 1, from: "share" };
		expect(validateMeetingRoomSearch(parsed)).toBe(parsed);
		// Strict: `{ room: undefined }` would be a search that differs from `{}`.
		expect(validateMeetingRoomSearch({})).toStrictEqual({});
	});

	/**
	 * The redirect itself. On the server, `router.beforeLoad` rebuilds the
	 * location WITH `validateSearch` applied (`_includeValidateSearch: true`) and
	 * throws a 307 to it whenever its `publicHref` differs from the request's.
	 * This makes that exact comparison against a real router, so it fails for
	 * the reason production would — including a validator that "helpfully"
	 * keeps `room` as the string "1", which the control below shows re-serialises
	 * as `%221%22` because the default parser hands over the NUMBER 1.
	 */
	function rebuiltHref(
		validateSearch: (s: Record<string, unknown>) => MeetingRoomSearch,
		href: string,
	) {
		const rootRoute = createRootRoute();
		const meetingRoute = createRoute({
			getParentRoute: () => rootRoute,
			path: "/club/$clubId/meeting/$meetingId",
			validateSearch,
		});
		const router = createRouter({
			routeTree: rootRoute.addChildren([meetingRoute]),
			history: createMemoryHistory({ initialEntries: [href] }),
		});
		const next = router.buildLocation({
			to: router.latestLocation.pathname,
			search: true,
			params: true,
			hash: true,
			state: true,
			_includeValidateSearch: true,
		} as Parameters<typeof router.buildLocation>[0]);
		return {
			request: router.latestLocation.publicHref,
			rebuilt: next.publicHref,
		};
	}

	it("?room=1 rebuilds to the identical href, with other params intact", () => {
		const href = "/club/mcf/meeting/2026-06-25?room=1&from=share";
		const { request, rebuilt } = rebuiltHref(validateMeetingRoomSearch, href);
		expect(request).toBe(href);
		expect(rebuilt).toBe(href);
	});

	it("control: coercing room to the string '1' WOULD redirect", () => {
		const coerce = (s: Record<string, unknown>): MeetingRoomSearch => ({
			...s,
			room: "1",
		});
		const href = "/club/mcf/meeting/2026-06-25?room=1&from=share";
		const { request, rebuilt } = rebuiltHref(coerce, href);
		expect(rebuilt).not.toBe(request);
		expect(rebuilt).toContain("%221%22");
	});
});

describe("meetingTabsFor (#1582)", () => {
	// protects=the fixed tab order and Roles always present; fails_when=a gate is
	// swapped, an order differs, or Roles is dropped; no_claim=says nothing about
	// which conditions the route feeds in (meeting-tabs-wiring.guard.test.ts).
	const cases: [boolean, boolean, boolean, MeetingTab[]][] = [
		[false, false, false, ["roles"]],
		[true, false, false, ["roles", "attendance"]],
		[false, true, false, ["roles", "ballots"]],
		[false, false, true, ["roles", "minutes"]],
		[true, true, false, ["roles", "attendance", "ballots"]],
		[true, false, true, ["roles", "attendance", "minutes"]],
		[false, true, true, ["roles", "ballots", "minutes"]],
		[true, true, true, ["roles", "attendance", "ballots", "minutes"]],
	];
	it.each(
		cases,
	)("attendance=%s ballots=%s minutes=%s", (attendance, ballots, minutes, expected) => {
		expect(meetingTabsFor({ attendance, ballots, minutes })).toEqual(expected);
	});
});

describe("meetingTabFrom (#1582)", () => {
	// protects=an unusable ?tab= shows Roles; fails_when=it throws, returns the
	// raw value, or names a tab the viewer is not offered; no_claim=does not
	// touch the URL.
	const all = meetingTabsFor({
		attendance: true,
		ballots: true,
		minutes: true,
	});
	it("is Roles when absent", () => {
		expect(meetingTabFrom({}, all)).toBe("roles");
	});
	it("is Roles for an unknown string", () => {
		expect(meetingTabFrom({ tab: "nope" }, all)).toBe("roles");
	});
	it("is Roles for a number", () => {
		expect(meetingTabFrom({ tab: 1 }, all)).toBe("roles");
	});
	it("is Roles for a tab offered elsewhere but not here", () => {
		expect(meetingTabFrom({ tab: "ballots" }, ["roles", "minutes"])).toBe(
			"roles",
		);
	});
	it("is the named tab when offered", () => {
		expect(meetingTabFrom({ tab: "ballots" }, all)).toBe("ballots");
	});
});

describe("validateMeetingRoomSearch with tab (#1582)", () => {
	it("still returns the same reference", () => {
		const parsed = { room: 1, tab: "minutes", from: "share" };
		expect(validateMeetingRoomSearch(parsed)).toBe(parsed);
	});
});

describe("speechSlotFrom", () => {
	it("reads a string slot id and nothing else", () => {
		expect(speechSlotFrom({ speech: "abc" })).toBe("abc");
		expect(speechSlotFrom({ speech: "" })).toBeUndefined();
		expect(speechSlotFrom({ speech: 7 })).toBeUndefined();
		expect(speechSlotFrom({})).toBeUndefined();
	});
});
