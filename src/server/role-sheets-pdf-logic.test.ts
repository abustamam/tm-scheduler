/**
 * Pure unit tests for the role-sheet speaker-label model (#311). `speakerLabels`
 * is the single source of the names pre-filled into the Timer / Ah-Counter
 * sheets, so these tests pin the rule: only *assigned speaker* slots appear (open
 * slots leave blank rows), in agenda order, with the speech title when set.
 *
 * Plus the render caps on the real request path (#519), which need the db read
 * stubbed rather than bypassed — see the second describe.
 */
import { describe, expect, it, vi } from "vitest";
import {
	RENDER_CAPS,
	sheetScripts,
	standardTimingRows,
} from "#/server/role-sheet-layout";

/** What the stubbed database is holding for the current test. */
const stored = vi.hoisted(() => ({
	row: {} as Record<string, unknown>,
	program: [] as unknown[],
	/** `role_definitions` rows for the club's script role names (#520). */
	roleDefs: [] as { key: string | null; name: string }[],
	/** The meeting's slots as `loadMeetingSlots` returns them (#1885). */
	slots: [] as unknown[],
}));

// role-sheets-pdf-logic imports #/db (via minutes-logic) at the top level; mock
// it so these tests run without a DATABASE_URL and without Postgres.
//
// The stub answers by SHAPE, not by call order: `loadRoleSheetFill` issues its
// meeting/club read and `loadRoleSheetLogo`'s read together inside one
// `Promise.all`, so keying off the selected columns keeps the fixture honest if
// that ordering is ever rearranged. The logo read is answered with no row, which
// short-circuits `loadRoleSheetLogo` to null and leaves the image decode — a
// separately bounded concern (`isDecodeSafe`) — out of these tests.
//
// THENABLE, not just `.limit()`-resolving. Drizzle's query builders are awaitable
// at any point, and #520's role-name read has no `.limit()` — it ends at
// `.where()` — so a `.limit()`-only stub returned the builder itself and the
// caller got `rows.flatMap is not a function`. Answering on `then` as well makes
// the stub match the real shape rather than the one shape the existing callers
// happened to use.
vi.mock("#/db", () => {
	const chain = (cols: Record<string, unknown>) => {
		const rows = () => {
			if ("clubName" in cols) return [stored.row];
			// The role-name read (#520) selects `{ key, name }`.
			if ("key" in cols && "name" in cols) return stored.roleDefs;
			// The logo read: no row ⇒ `loadRoleSheetLogo` short-circuits to null.
			return [];
		};
		// The role-name read is AWAITED at `.where()`; the other two go on to
		// `.limit()`. So `where` resolves for the first and keeps chaining for the
		// rest, which is the same answer-by-shape the header describes. A `then` on
		// `self` would model drizzle's real thenable builder more closely, but
		// Biome's `noThenProperty` rejects it and the rule is right in general —
		// this narrower branch needs no suppression.
		const self = {
			from: () => self,
			innerJoin: () => self,
			where: () =>
				"key" in cols && "name" in cols ? Promise.resolve(rows()) : self,
			limit: () => Promise.resolve(rows()),
		};
		return self;
	};
	return { db: { select: chain } };
});

vi.mock("#/server/minutes-logic", () => ({
	loadMinutesProgram: () => Promise.resolve(stored.program),
}));

vi.mock("#/server/meeting-slots-logic", () => ({
	loadMeetingSlots: () => Promise.resolve(stored.slots),
}));

import type { AgendaSlot } from "#/lib/agenda-runsheet";
import type { MinutesProgramRow } from "./minutes-logic";
import {
	buildEvaluationOrder,
	loadRoleSheetFill,
	renderRoleSheetPdf,
	speakerLabels,
} from "./role-sheets-pdf-logic";

function row(p: Partial<MinutesProgramRow>): MinutesProgramRow {
	return {
		slotId: "slot",
		roleName: "Speaker",
		category: "speaker",
		assigneeName: null,
		isGuest: false,
		speechTitle: null,
		...p,
	};
}

describe("speakerLabels (#311)", () => {
	it("keeps only assigned speaker slots, in order", () => {
		const program = [
			row({ category: "speaker", assigneeName: "Alice" }),
			row({ category: "evaluator", assigneeName: "Ed" }),
			row({ category: "speaker", assigneeName: "Bob" }),
		];
		expect(speakerLabels(program)).toEqual(["Alice", "Bob"]);
	});

	it("drops open speaker slots (no assignee) so their rows stay blank", () => {
		const program = [
			row({ category: "speaker", assigneeName: "Alice" }),
			row({ category: "speaker", assigneeName: null }),
		];
		expect(speakerLabels(program)).toEqual(["Alice"]);
	});

	it("appends the speech title in quotes when set", () => {
		const program = [
			row({ assigneeName: "Alice", speechTitle: "My Icebreaker" }),
			row({ assigneeName: "Bob", speechTitle: null }),
		];
		expect(speakerLabels(program)).toEqual(['Alice — "My Icebreaker"', "Bob"]);
	});

	it("returns an empty list for a program with no assigned speakers", () => {
		expect(speakerLabels([])).toEqual([]);
		expect(
			speakerLabels([row({ category: "evaluator", assigneeName: "Ed" })]),
		).toEqual([]);
	});
});

/** A bare `AgendaSlot`; every test names only what it varies. */
function agendaSlot(over: Partial<AgendaSlot> & { id: string }): AgendaSlot {
	return {
		roleName: "Speaker",
		roleKey: null,
		category: "speaker",
		isSpeakerRole: true,
		slotIndex: 1,
		speechTitle: null,
		projectLevel: null,
		minMinutes: null,
		maxMinutes: null,
		assigneeName: null,
		evaluatesSlotId: null,
		evaluates: null,
		...over,
	};
}
const speech = (id: string, name: string | null, slotIndex = 1) =>
	agendaSlot({ id, assigneeName: name, slotIndex });
const evaluator = (
	id: string,
	name: string | null,
	evaluates: string,
	slotIndex: number,
) =>
	agendaSlot({
		id,
		roleName: "Evaluator",
		roleKey: "evaluator",
		category: "evaluator",
		assigneeName: name,
		evaluatesSlotId: evaluates,
		slotIndex,
	});
const functionary = (
	id: string,
	roleName: string,
	name: string | null,
	roleKey: string | null = null,
) =>
	agendaSlot({
		id,
		roleName,
		roleKey,
		category: "functionary",
		isSpeakerRole: false,
		assigneeName: name,
	});

describe("buildEvaluationOrder (#1885)", () => {
	// protects=the pairing prints in SPEECH order; fails_when=rows follow the
	// evaluator slots' order instead (B's slot comes first below, yet speaker 1
	// is listed first), or a speech with no evaluator is dropped or mis-paired;
	// no_claim=the database read that produces the slots (integration test).
	it("lists speeches in speech order, with a blank evaluator for an unpaired speech", () => {
		const slots = [
			speech("s1", "Sam", 1),
			speech("s2", "Sue", 2),
			speech("s3", "Seth", 3),
			evaluator("e1", "Avery", "s2", 1),
			evaluator("e2", "Blake", "s1", 2),
		];
		expect(buildEvaluationOrder(slots).evaluations).toEqual([
			{ evaluator: "Blake", speaker: "Sam" },
			{ evaluator: "Avery", speaker: "Sue" },
			{ evaluator: null, speaker: "Seth" },
		]);
	});

	// protects=two evaluators on one speech both print, in slot order, joined by
	// " and "; fails_when=only the first prints or the join differs; no_claim=
	// three evaluators.
	it("joins two paired evaluators with ' and '", () => {
		const slots = [
			speech("s1", "Sam"),
			evaluator("e2", "Blake", "s1", 2),
			evaluator("e1", "Avery", "s1", 1),
		];
		expect(buildEvaluationOrder(slots).evaluations).toEqual([
			{ evaluator: "Avery and Blake", speaker: "Sam" },
		]);
	});

	// protects=an open speech slot still gets a row, with a null speaker;
	// fails_when=open speeches are dropped (the numbering would no longer match
	// the agenda); no_claim=none beyond protects.
	it("keeps an open speech as a row with no speaker", () => {
		const slots = [speech("s1", null), evaluator("e1", "Avery", "s1", 1)];
		expect(buildEvaluationOrder(slots).evaluations).toEqual([
			{ evaluator: "Avery", speaker: null },
		]);
	});

	// protects=an Evaluator slot is never itself listed as a speech even though
	// its role is a speaker-style role; fails_when=an unpaired-looking evaluator
	// appears as a row; no_claim=contestant roles.
	it("does not list evaluator slots as speeches", () => {
		const slots = [
			speech("s1", "Sam"),
			{ ...evaluator("e1", "Avery", "s1", 1), isSpeakerRole: true },
		];
		expect(buildEvaluationOrder(slots).evaluations).toHaveLength(1);
	});

	// protects=reports are the reporting functionaries holding a slot, in agenda
	// order, under the club's role names; fails_when=the Vote Counter (by key,
	// under a renamed role) appears, an unassigned Grammarian appears, or a name
	// is replaced by ours; no_claim=non-functionary roles (never reported).
	it("reports only reporting functionaries with a holder, in agenda order", () => {
		const slots = [
			functionary("f1", "Timekeeper", "Tia", "timer"),
			functionary("f2", "Wordsmith", null, "grammarian"),
			functionary("f3", "Teller", "Vic", "vote_counter"),
			functionary("f4", "Ah-Counter", "Al", "ah_counter"),
		];
		expect(buildEvaluationOrder(slots).reports).toEqual([
			{ role: "Timekeeper", holder: "Tia" },
			{ role: "Ah-Counter", holder: "Al" },
		]);
	});
});

// ---------------------------------------------------------------------------
// #519, on the REAL request path. `renderRoleSheetPdf` is what the public GET
// calls; every other assertion about the caps exercises `buildRoleSheetDoc` or
// `capFill` directly, so nothing covered the step that actually matters — that
// the values read OUT OF THE DATABASE reach the capped entry point rather than
// some other builder. Deleting `capFill` from `buildRoleSheetDoc` is caught in
// `role-sheet-layout.test.ts`; a future `renderRoleSheetPdf` that called
// `BUILDERS[key](fill)` itself, or a new column plumbed into the fill past the
// cap, is caught only here.
//
// Asserts PAGE COUNT rather than wall-clock time: timing is flaky on CI and
// passes for the wrong reason on a fast machine, whereas 500 stored speakers
// and a 50,000-character stored definition are visibly multi-page uncapped.
// ---------------------------------------------------------------------------
describe("renderRoleSheetPdf bounds what the public route renders (#519)", () => {
	function pageCount(bytes: Uint8Array): number {
		const m = Buffer.from(bytes)
			.toString("latin1")
			.match(/\/Count\s+(\d+)/);
		if (m == null) throw new Error("no /Count in the PDF page tree");
		return Number(m[1]);
	}

	it("caps values coming from the database, not just a hand-built fill", async () => {
		stored.row = {
			clubName: "C".repeat(50_000),
			scheduledAt: new Date("2026-07-23T01:00:00Z"),
			timezone: "America/Chicago",
			wordOfTheDay: "w".repeat(50_000),
			wodDefinition: "n".repeat(50_000),
		};
		// 500 assigned speaker slots — the measured second half of the attack
		// (2,059ms against an 87ms baseline).
		stored.program = Array.from({ length: 500 }, (_, i) => ({
			category: "speaker",
			assigneeName: `Speaker ${i}`,
			speechTitle: "A Speech Title",
		}));

		// The Timer's sheet takes the speaker rows; the Grammarian's takes the WOD.
		// Both are one page, which is also the product promise these sheets ship on.
		const timer = await renderRoleSheetPdf("meeting-1", "timer");
		expect(pageCount(timer.bytes)).toBe(1);
		const grammarian = await renderRoleSheetPdf("meeting-1", "grammarian");
		expect(pageCount(grammarian.bytes)).toBe(1);

		// The RETURNED club name is capped too. It never enters the PDF — the route
		// interpolates it into the `content-disposition` filename — so it was the
		// one value on this public route reaching a response without a bound, and
		// `clubs.name` has no write-side max. Asserting the bytes alone cannot see
		// it: reverting this cap leaves every page-count assertion above green.
		expect(timer.clubName.length).toBeLessThanOrEqual(RENDER_CAPS.club);
		expect(timer.date.length).toBeLessThanOrEqual(RENDER_CAPS.date);
	});

	/**
	 * #520 through the REAL loader, not a hand-built fill.
	 *
	 * `role-sheet-layout.test.ts` proves the builders substitute a name they are
	 * given; this proves `loadRoleSheetFill` gives them the club's. Between the two
	 * sits the query and the canonical-defaults merge, which is where a rename
	 * silently stops arriving — the layout tests would stay green through any
	 * failure in here.
	 */
	it("carries the club's own role names from the database onto the sheet", async () => {
		stored.row = {
			clubName: "Harborlight",
			scheduledAt: new Date("2026-07-23T01:00:00Z"),
			timezone: "America/Chicago",
			wordOfTheDay: null,
			wodDefinition: null,
		};
		stored.program = [];
		stored.roleDefs = [
			{ key: "timer", name: "Timekeeper" },
			// A role the scripts never name — must not disturb the merge.
			{ key: "speaker", name: "Presenter" },
			// A club-invented role with no key, which the query returns and the
			// merge has to skip rather than crash on.
			{ key: null, name: "Chief Vibes Officer" },
		];

		const ge = await renderRoleSheetPdf("meeting-1", "general-evaluator");
		const text = Buffer.from(ge.bytes).toString("latin1");
		// PDF text is compressed, so assert through the fill the loader built
		// rather than by grepping bytes — the render is covered above.
		const fill = await loadRoleSheetFill("meeting-1");
		expect(fill.roleNames?.timer).toBe("Timekeeper");
		// Unnamed roles keep OUR word, so a partially-configured club reads as it
		// always did instead of as a blank.
		expect(fill.roleNames?.grammarian).toBe("Grammarian");
		expect(fill.roleNames?.toastmaster_of_the_day).toBe("Toastmaster");
		expect(text.startsWith("%PDF-")).toBe(true);
	});

	/**
	 * #443's window through the REAL loader, for the reason the test above it
	 * gives about role names — and it was missing (#679).
	 *
	 * `role-sheet-layout.test.ts` proves the Timer's table and spoken script both
	 * move when they are HANDED a window; the only thing standing between that
	 * and the printed sheet was four `toContain` string greps in
	 * `table-topics-limits-wiring.guard.test.ts`. A grep sees the columns being
	 * selected and the fill naming them; it cannot see the two being wired to each
	 * other, so swapping min and max here would have passed every gate and printed
	 * red before green.
	 */
	it("carries the club's Table Topics window from the database onto the fill", async () => {
		stored.row = {
			clubName: "Harborlight",
			scheduledAt: new Date("2026-07-23T01:00:00Z"),
			timezone: "America/Chicago",
			wordOfTheDay: null,
			wodDefinition: null,
			// MCF's rule: 1:00–2:30.
			tableTopicsMinSeconds: 60,
			tableTopicsMaxSeconds: 150,
		};
		stored.program = [];
		stored.roleDefs = [];

		const fill = await loadRoleSheetFill("meeting-1");
		// ABSOLUTE seconds, and NOT `toEqual(stored.row)` — the two columns are
		// interchangeable by type, so an assertion that compares the object to
		// itself cannot see them swapped.
		expect(fill.tableTopicsLimits?.minSeconds).toBe(60);
		expect(fill.tableTopicsLimits?.maxSeconds).toBe(150);

		// And through the builder the route actually calls, since a fill the
		// document ignores is the failure #443 shipped once already. ABSOLUTE
		// clocks: 1:00 / 1:45 / 2:30, with the pre-fix 2:00 named as the negative.
		const rows = standardTimingRows(fill.tableTopicsLimits);
		expect(rows.find((r) => r[0] === "Table Topics")).toEqual([
			"Table Topics",
			"1:00",
			"1:45",
			"2:30",
			"1:00–3:00",
		]);
		const says = sheetScripts(fill.roleNames, fill.tableTopicsLimits)
			.timer.map((c) => c.say)
			.join(" | ");
		expect(says).toContain("For Table Topics: green at 1:00");
		expect(says).toContain("red at 2:30");
		expect(says, "the standard window must be gone").not.toContain(
			"red at 2:00",
		);
	});

	it("leaves the fill on the standard window when the club states nothing", async () => {
		// The vacuity control for the case above: a loader that hardcoded MCF's
		// numbers would pass it. Null columns must arrive as null, not as zeros.
		stored.row = {
			clubName: "Harborlight",
			scheduledAt: new Date("2026-07-23T01:00:00Z"),
			timezone: "America/Chicago",
			wordOfTheDay: null,
			wodDefinition: null,
			tableTopicsMinSeconds: null,
			tableTopicsMaxSeconds: null,
		};
		stored.program = [];
		stored.roleDefs = [];

		const fill = await loadRoleSheetFill("meeting-1");
		expect(fill.tableTopicsLimits).toEqual({
			minSeconds: null,
			maxSeconds: null,
		});
		expect(
			standardTimingRows(fill.tableTopicsLimits).find(
				(r) => r[0] === "Table Topics",
			),
			// Since #720 the standard row floors at green: a Table Topics response
			// must reach the minimum to be eligible. The marks are unchanged.
		).toEqual(["Table Topics", "1:00", "1:30", "2:00", "1:00–2:30"]);
	});

	it("caps a stored role name before it reaches the renderer", async () => {
		stored.row = {
			clubName: "Harborlight",
			scheduledAt: new Date("2026-07-23T01:00:00Z"),
			timezone: "America/Chicago",
			wordOfTheDay: null,
			wodDefinition: null,
		};
		stored.program = [];
		// `role_definitions.name` has no write-side max, and since #520 it is
		// interpolated mid-sentence into a one-page sheet rendered in this process.
		stored.roleDefs = [{ key: "timer", name: "T".repeat(50_000) }];

		const timer = await renderRoleSheetPdf("meeting-1", "timer");
		expect(pageCount(timer.bytes)).toBe(1);
	});
});
