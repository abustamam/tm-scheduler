// @vitest-environment jsdom
//
// #1746: the "Show source ids" control sits in its own full-width row under
// the count, never in the Missing cell, where its nowrap width pushed the
// table past a 375px container.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The panel module imports server fns that open the DB; this test renders
// only the report table.
vi.mock("#/server/history-import", () => ({}));

import { ReportCounts } from "./import-history-panel";

const counts = [
	{
		key: "meetings",
		label: "Meetings",
		bundle: 5,
		gavelup: 3,
		missing: ["a-1", "a-2"],
	},
	{ key: "people", label: "People", bundle: 2, gavelup: 2, missing: [] },
] as unknown as Parameters<typeof ReportCounts>[0]["counts"];

afterEach(cleanup);

describe("ReportCounts id control placement (#1746)", () => {
	it("keeps the control out of the count row and in a full-width row after it", () => {
		render(<ReportCounts counts={counts} />);
		const button = screen.getByRole("button", {
			name: /source ids \(2\) for Meetings/,
		});
		const detailRow = button.closest("tr") as HTMLTableRowElement;
		const countRow = detailRow.previousElementSibling as HTMLTableRowElement;
		expect(countRow.textContent).toContain("Meetings");
		expect(countRow.contains(button)).toBe(false);
		// the Missing cell holds only the number
		expect(countRow.cells[3].textContent).toBe("2");
		expect(detailRow.cells).toHaveLength(1);
		expect(detailRow.cells[0].colSpan).toBe(4);
	});

	it("names the control by its count and keeps the visible text", () => {
		render(<ReportCounts counts={counts} />);
		expect(screen.getAllByText(/Show source ids/)).toHaveLength(1);
		expect(
			screen.getByRole("button", { name: "Show source ids (2) for Meetings" }),
		).toBeTruthy();
	});

	it("renders no detail row for a count without ids", () => {
		const { container } = render(<ReportCounts counts={counts} />);
		// People has no ids so is filtered upstream: 2 rows in thead+body only
		expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
		expect(container.textContent).not.toContain("People");
	});
});
