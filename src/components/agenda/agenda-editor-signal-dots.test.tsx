// @vitest-environment jsdom
/**
 * The agenda editor's timing line carries a coloured dot before each mark
 * (#1772). Its own file, like `agenda-editor-table-topics.test.tsx`: the club's
 * marks panel renders a `<Link>`, which needs a router.
 */
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgendaDraft, AgendaDraftRow } from "#/server/meeting-agenda-edit";
import { renderUnderMemoryRouter } from "#/test/router-harness";
import { AgendaEditor } from "./agenda-editor";

afterEach(cleanup);

function row(over: Partial<AgendaDraftRow> & { id: string }): AgendaDraftRow {
	return {
		sortOrder: 0,
		kind: "role",
		label: "Row",
		detail: null,
		minutes: 5,
		roleKey: null,
		repeatsRoleKey: null,
		flex: false,
		handoff: false,
		markGreen: null,
		markYellow: null,
		markRed: null,
		clubGoverned: false,
		awardCategory: null,
		...over,
	};
}

const noop = vi.fn(async () => ({}) as never);

async function renderEditor(rows: AgendaDraftRow[]) {
	const draft: AgendaDraft = {
		templateId: "tpl",
		templateName: "Standard",
		editable: true,
		rows,
		roles: [
			{
				key: "table_topics_master",
				name: "Table Topics Master",
				category: "leadership",
				defaultCount: 1,
				isSpeakerRole: false,
			},
		],
		slots: [],
		scheduledAt: "2026-09-30T02:00:00.000Z",
		timeZone: "America/Chicago",
		lengthMinutes: 90,
		geIntroducesFunctionaries: false,
		attachableRoles: [],
	};
	await renderUnderMemoryRouter(
		<AgendaEditor
			draft={draft}
			clubUuid="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
			onAddRow={vi.fn(async () => rows[0])}
			onUpdateRow={noop}
			onRemoveRow={noop}
			onMoveRow={noop}
			onRefresh={noop}
			onAddRole={noop}
			planRoleRemoval={vi.fn(async () => [])}
			onRemoveRole={noop}
		/>,
	);
}

async function openDetail(index: number) {
	const buttons = screen.getAllByRole("button", { name: "Show row details" });
	const { default: userEvent } = await import("@testing-library/user-event");
	await userEvent.setup().click(buttons[index]);
}

describe("signal dots in the agenda editor (#1772)", () => {
	// protects=a timed row's timing line shows three aria-hidden dots in text-timer-green / -yellow / -red before Green, Yellow and Red, with the words and clocks unchanged; an untimed row's panel shows none;
	// fails_when=a dot is dropped, mis-coloured or exposed to assistive tech, the words or clocks change, or an untimed row grows dots;
	// no_claim=the editable mark inputs of an ordinary timed row (their labels are untouched), or the stylesheet's token values
	it("puts one dot before each mark of the club's window, none on an untimed row", async () => {
		await renderEditor([
			row({
				id: "tt",
				label: "Table Topics Master",
				roleKey: "table_topics_master",
				flex: true,
				clubGoverned: true,
				markGreen: 1,
				markYellow: 1.5,
				markRed: 2,
			}),
			row({ id: "plain", sortOrder: 1, label: "Closing" }),
		]);
		await openDetail(0);
		const line = within(
			screen.getByTestId("agenda-row-club-marks-tt"),
		).getByTestId("club-marks-line");
		const dots = within(line).getAllByTestId("signal-dot");
		expect(dots.map((d) => d.className)).toEqual([
			"text-timer-green",
			"text-timer-yellow",
			"text-timer-red",
		]);
		expect(dots.every((d) => d.getAttribute("aria-hidden") === "true")).toBe(
			true,
		);
		expect(line.textContent?.replace(/\s+/g, " ").trim()).toBe(
			"● Green 1:00 · ● Yellow 1:30 · ● Red 2:00",
		);
		// The untimed row: open its panel and find no dot anywhere on the page
		// outside the club's window panel.
		await openDetail(1);
		expect(screen.getAllByTestId("signal-dot")).toHaveLength(3);
	});
});
