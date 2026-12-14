// @vitest-environment jsdom
//
// After "Several at once" creates meetings (#1785): land on /schedule, where
// the new meetings are columns, and count them in the right number. Harness as
// in `roles-guide-fields.test.tsx`.
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#/server/batch-meetings", () => ({
	batchCreateMeetings: vi.fn(),
	getClubMeetingDates: vi.fn(),
	getMeetingFormDefaults: vi.fn(),
}));
vi.mock("#/server/venues", () => ({ listClubVenues: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from "sonner";
import { batchCreateMeetings } from "#/server/batch-meetings";
import { Route } from "./meetings.batch";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

type BatchResult = Awaited<ReturnType<typeof batchCreateMeetings>>;

function result(createdCount: number, skippedDates: string[]): BatchResult {
	return {
		createdCount,
		created: Array.from({ length: createdCount }, (_, i) => ({
			meetingId: `00000000-0000-4000-8000-00000000000${i}`,
			date: "2027-02-03",
		})),
		skippedDates,
	};
}

const CLUB_ID = "11111111-1111-4111-8111-111111111111";

async function renderAndCreate() {
	vi.spyOn(Route, "useRouteContext").mockReturnValue({
		adminClub: {
			clubId: CLUB_ID,
			name: "Downtown Club",
			clubNumber: "123456",
			clubRole: "admin",
		},
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);
	vi.spyOn(Route, "useLoaderData").mockReturnValue({
		existingDates: [],
		defaults: {
			mode: "interval",
			weekday: 3,
			intervalWeeks: 1,
			ordinals: [],
			startDate: "2027-01-06",
			timeOfDay: "19:00",
			venueId: null,
			room: null,
		},
		venues: [],
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);
	const Component = Route.options.component as () => React.ReactElement;
	const rootRoute = createRootRoute({ component: () => <Component /> });
	const router = createRouter({
		routeTree: rootRoute,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	const navigate = vi.spyOn(router, "navigate").mockResolvedValue(undefined);
	render(<RouterProvider router={router} />);
	await waitFor(() => expect(router.state.status).toBe("idle"));
	const user = userEvent.setup();
	await user.click(
		await screen.findByRole("button", { name: "Generate preview" }),
	);
	await user.click(await screen.findByRole("button", { name: /^Create \d+/ }));
	return navigate;
}

describe("/admin/meetings/batch create outcome (#1785)", () => {
	it("navigates to /schedule, not /roster", async () => {
		// protects=landing where new meetings appear; fails_when=navigate targets /roster; no_claim=server fn mocked, no meetings created
		vi.mocked(batchCreateMeetings).mockResolvedValue(result(3, []));
		const navigate = await renderAndCreate();
		await waitFor(() => expect(navigate).toHaveBeenCalled());
		expect(navigate).toHaveBeenCalledWith(
			expect.objectContaining({
				to: "/schedule",
				search: { view: "members", count: "all" },
			}),
		);
	});

	it("says '1 meeting' for one created", async () => {
		// protects=singular count; fails_when=toast reads 'Created 1 meetings'; no_claim=server fn mocked
		vi.mocked(batchCreateMeetings).mockResolvedValue(result(1, []));
		await renderAndCreate();
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith("Created 1 meeting."),
		);
	});

	it("appends the skipped count before the full stop", async () => {
		// protects=plural plus skip message; fails_when=skipMsg dropped or misplaced; no_claim=server fn mocked
		vi.mocked(batchCreateMeetings).mockResolvedValue(
			result(3, ["2027-01-06", "2027-01-13"]),
		);
		await renderAndCreate();
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith(
				"Created 3 meetings, skipped 2 already scheduled.",
			),
		);
	});

	it("does not navigate on a rejected create and shows the error", async () => {
		// protects=no redirect on failure; fails_when=navigates or swallows the message; no_claim=server fn mocked
		vi.mocked(batchCreateMeetings).mockRejectedValue(new Error("boom"));
		const navigate = await renderAndCreate();
		await waitFor(() => expect(toast.error).toHaveBeenCalledWith("boom"));
		expect(navigate).not.toHaveBeenCalled();
		expect(toast.success).not.toHaveBeenCalled();
	});
});
