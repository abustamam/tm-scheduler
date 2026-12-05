// @vitest-environment jsdom
//
// `useDutyPageAsSeed` (#1688): a `?as=` link on a one-field task page seeds the
// browser's identity exactly as the personal page does, and strips the param.
//
// Stand-ins: `getPublicPersonalMeetingView` is a mock answering with the
// server's verdict (`{ member }` or `{ member: null }`), `useNavigate` is a spy
// and the identity gate is a mock providing `sessionMember`. localStorage and
// `useCurrentMember` are REAL, so a seed is observed where the route reads it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

let sessionMember: { id: string; name: string } | null = null;
vi.mock("#/components/club/identity-gate", () => ({
	useRequireIdentity: () => ({ sessionMember }),
}));

const getView = vi.fn();
vi.mock("#/server/personal-meeting", () => ({
	getPublicPersonalMeetingView: (...a: unknown[]) => getView(...a),
}));

const { useDutyPageAsSeed } = await import("./use-duty-page-as-seed");
const { readStoredMember, storeMember } = await import("#/lib/member-identity");

const ME = { id: "m-me", name: "Me" };
const OTHER = { id: "m-other", name: "Other" };
const ARGS = {
	clubId: "slug",
	clubUuid: "club-uuid",
	meetingId: "2026-12-05",
	as: ME.id as string | undefined,
};

function mount(args = ARGS) {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={qc}>{children}</QueryClientProvider>
	);
	return { qc, ...renderHook(() => useDutyPageAsSeed(args), { wrapper }) };
}

// More than one is fine: the test's `as` prop never leaves the URL, so a seed
// landing re-runs the effect; in the app the first replace removes `as`.
const stripped = () =>
	navigate.mock.calls.filter(
		([o]) => o.replace === true && o.search?.as === undefined,
	);

beforeEach(() => {
	localStorage.clear();
	sessionMember = null;
	vi.clearAllMocks();
});
afterEach(cleanup);

describe("useDutyPageAsSeed", () => {
	// protects=a valid link leaving the browser holding the member and the URL
	// clean; fails_when=no seed, or the strip is a push (back re-applies `as`);
	// no_claim=that the id is validated: the mock IS the server's verdict.
	it("seeds a valid id and strips `as` with a replace navigation", async () => {
		getView.mockResolvedValue({ member: ME });
		mount();
		await waitFor(() => expect(readStoredMember("slug")).toEqual(ME));
		await waitFor(() => expect(stripped().length).toBeGreaterThan(0));
		expect(navigate).toHaveBeenCalledWith({
			to: ".",
			search: { as: undefined },
			replace: true,
		});
	});

	// protects=a bad id never becoming an identity; fails_when=a null candidate is
	// stored or the param is left in the URL; no_claim=none beyond protects.
	it("strips a rejected id and seeds nothing", async () => {
		getView.mockResolvedValue({ member: null });
		mount();
		await waitFor(() => expect(stripped().length).toBeGreaterThan(0));
		expect(readStoredMember("slug")).toBeNull();
	});

	// protects=a flaky request not dropping a valid `as`; fails_when=an error
	// strips the param; no_claim=retry behaviour (retry is off here).
	it("does not strip when the request fails", async () => {
		getView.mockRejectedValue(new Error("network"));
		const { result } = mount();
		await waitFor(() => expect(getView).toHaveBeenCalled());
		await waitFor(() => expect(result.current.pending).toBe(false));
		expect(navigate).not.toHaveBeenCalled();
		expect(readStoredMember("slug")).toBeNull();
	});

	// protects=a session outranking the link (a signed-in officer must not act as
	// another member); fails_when=a seed is written or a lookup is made;
	// no_claim=none beyond protects.
	it("lets a session win: no lookup, no seed, param stripped", async () => {
		sessionMember = OTHER;
		const { result } = mount();
		await waitFor(() => expect(stripped().length).toBeGreaterThan(0));
		expect(getView).not.toHaveBeenCalled();
		expect(readStoredMember("slug")).toBeNull();
		expect(result.current.pending).toBe(false);
	});

	// protects=ADR-0026: another member's existing pick surviving a link; fails_when=
	// the pick is overwritten, or `as` is stripped (which would flip the page to
	// the other member); no_claim=none beyond protects.
	it("never overwrites an existing different pick, and keeps `as`", async () => {
		storeMember("slug", OTHER);
		getView.mockResolvedValue({ member: ME });
		const { result } = mount();
		await waitFor(() => expect(getView).toHaveBeenCalled());
		await waitFor(() => expect(result.current.pending).toBe(false));
		expect(readStoredMember("slug")).toEqual(OTHER);
		expect(navigate).not.toHaveBeenCalled();
	});

	// protects=no "We couldn't tell who you are" flash on a valid link; fails_when=
	// pending is false while the lookup is in flight, or before the seed has
	// landed; no_claim=none beyond protects.
	it("is pending while loading, and not after the seed lands", async () => {
		let resolve: (v: unknown) => void = () => {};
		getView.mockReturnValue(new Promise((r) => (resolve = r)));
		const { result } = mount();
		expect(result.current.pending).toBe(true);
		await act(async () => resolve({ member: ME }));
		await waitFor(() => expect(result.current.pending).toBe(false));
		expect(readStoredMember("slug")).toEqual(ME);
	});

	// protects=blocked/full storage not leaving the page spinning forever;
	// fails_when=pending waits for a pick that can never land; no_claim=that the
	// member is identified (nothing is stored: the normal identity flow takes over).
	it("ends pending when the seed cannot be stored", async () => {
		const spy = vi
			.spyOn(Storage.prototype, "setItem")
			.mockImplementation(() => {
				throw new DOMException("blocked", "SecurityError");
			});
		try {
			getView.mockResolvedValue({ member: ME });
			const { result } = mount();
			await waitFor(() => expect(getView).toHaveBeenCalled());
			await waitFor(() => expect(result.current.pending).toBe(false));
			expect(readStoredMember("slug")).toBeNull();
		} finally {
			spy.mockRestore();
		}
	});

	// protects=a link with no `as` costing nothing; fails_when=a lookup is made
	// or pending is true; no_claim=none beyond protects.
	it("does nothing without an `as`", () => {
		const { result } = mount({ ...ARGS, as: undefined });
		expect(result.current.pending).toBe(false);
		expect(getView).not.toHaveBeenCalled();
		expect(navigate).not.toHaveBeenCalled();
	});
});
