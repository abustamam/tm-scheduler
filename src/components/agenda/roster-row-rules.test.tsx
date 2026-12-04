// @vitest-environment jsdom
/**
 * Roster rows carry no bottom rule outside the boxed grid. #1678 added a
 * dotted leader between each role label and its name; a solid rule a few
 * pixels under it made every row read as two lines. Grid and timing keep their
 * rules because those draw the box.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	type AgendaLayout,
	MeetingAgendaPrint,
} from "#/components/agenda/meeting-agenda-print";
import { buildRosterEntries, type RosterSlot } from "#/lib/agenda";
import { MCF_HEADER, MCF_OFFICERS, MCF_ROWS } from "#/test/mcf-agenda-fixture";

const slots: RosterSlot[] = [
	"Timer",
	"Ah-Counter",
	"Grammarian",
	"Vote Counter",
].map((roleName, i) => ({
	roleName,
	slotIndex: 0,
	category: "functionary",
	isSpeakerRole: false,
	assigneeName: `Person ${i}`,
}));

function render(layout: AgendaLayout) {
	const host = document.createElement("div");
	host.innerHTML = renderToStaticMarkup(
		<MeetingAgendaPrint
			layout={layout}
			header={MCF_HEADER}
			roles={buildRosterEntries(slots)}
			officers={MCF_OFFICERS}
			explainers={[]}
			rows={MCF_ROWS}
		/>,
	);
	return host;
}

const rule = (el: Element) => (el as HTMLElement).style.borderBottom;

describe("roster row rules", () => {
	// protects=editorial roster cells and officer-rail rows draw no solid bottom rule under the leader
	// fails_when=a roster cell or an officer row gets a border-bottom again
	// no_claim=the leader itself, or how the rows look in a browser
	it("editorial: roster cells and officer rows have no bottom border", () => {
		const host = render("editorial");
		const cells = [...host.querySelectorAll("[data-roster-entry]")];
		expect(cells.length).toBeGreaterThan(0);
		for (const c of cells) expect(rule(c)).toBe("");
		const officerRows = [...host.querySelectorAll("[data-leader]")]
			.map((l) => l.parentElement as HTMLElement)
			.filter((p) => !p.hasAttribute("data-roster-entry"));
		expect(officerRows.length).toBeGreaterThan(0);
		for (const r of officerRows) expect(rule(r)).toBe("");
	});

	// protects=the boxed grid keeps the rules that draw its box
	// fails_when=the rules are removed from the boxed variant too
	// no_claim=editorial or spacious
	it("grid: boxed cells keep a bottom rule", () => {
		const cells = [...render("grid").querySelectorAll("[data-roster-entry]")];
		expect(cells.some((c) => rule(c) !== "")).toBe(true);
	});
});
