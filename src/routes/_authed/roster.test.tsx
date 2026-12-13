// @vitest-environment jsdom
//
// Component tests for the roster table's PHONE column (the WhatsApp
// phone-links change). Everything else on the route is unchanged; these cover
// only what the new column adds.
//
// What jsdom can and cannot see here is the whole point of this file. It CAN
// see that the column exists, that the number links to WhatsApp, that a member
// with no number gets the fallback dash, and that the two independent grids
// (header row and body rows) still have the same number of cells. It CANNOT
// see the thing that actually breaks: the roster row is an OVERLAY-LINK row —
// an absolutely-positioned `<Link>` at `z-0` fills the row and every content
// cell is `pointer-events-none` so clicks fall through to it. A phone cell that
// copied the Pathway cell's classes would render correctly, carry the right
// href, and pass every assertion below while being completely unclickable,
// because jsdom performs no layout and dispatches no hit test. The class
// assertion in the last test is not proof of clickability — it pins the INTENT
// so a refactor that re-adds `pointer-events-none` fails loudly. Real proof is
// a click in a browser, done by hand.
//
// Pattern follows vpe-dashboard.test.tsx / club-settings.test.tsx: mock the
// server-fn modules (they reach `#/db` → `pg`, which must not load under
// jsdom), stub `Route.useLoaderData` / `useRouteContext`, and render
// `Route.options.component` directly rather than running the real loader.
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderUnderMemoryRouter } from "#/test/router-harness";

vi.mock("#/server/account-invite", () => ({
	inviteAllMembers: vi.fn(),
	inviteMember: vi.fn(),
}));
vi.mock("#/server/club", () => ({
	listClubMembers: vi.fn(),
}));
// The loader reads the club's zone for tenure (#1017).
vi.mock("#/server/clubs", () => ({
	loadClubTimezoneSettings: vi.fn(async () => ({
		timezone: "America/Chicago",
		zones: [],
	})),
}));
vi.mock("#/server/meetings", () => ({
	listUpcomingMeetings: vi.fn(),
}));
vi.mock("#/server/members", () => ({
	bulkImportMembers: vi.fn(),
	mergeMembers: vi.fn(),
}));
vi.mock("#/server/pathways-read", () => ({
	listClubMemberPathways: vi.fn(),
}));
vi.mock("#/server/upload-members", () => ({
	commitMemberUpload: vi.fn(),
	previewMemberUpload: vi.fn(),
}));
vi.mock("sonner", () => ({
	toast: {
		success: vi.fn(),
		error: vi.fn(),
		info: vi.fn(),
	},
}));

import { Route } from "./roster";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

const CLUB_ID = "11111111-1111-4111-8111-111111111111";

/** One row of `listClubMembers`' payload, with only what the view reads. */
function memberRow(over: Record<string, unknown> = {}) {
	return {
		id: "22222222-2222-4222-8222-222222222222",
		name: "Ada Member",
		email: "ada@example.com",
		// Server-normalized to E.164 before it ever reaches the view (#295).
		phone: "+14155552671",
		officerPositions: [] as string[],
		userId: null,
		invitedAt: null,
		status: "active" as const,
		createdAt: new Date("2024-01-15T00:00:00Z"),
		joinedAt: new Date("2024-01-15T00:00:00Z"),
		originalJoinDate: null,
		speeches: 3,
		...over,
	};
}

async function renderRoute(
	members: ReturnType<typeof memberRow>[],
	opts: {
		canManage?: boolean;
		officerPositions?: string[];
		impersonating?: { clubId: string; mode: "read_only" | "read_write" };
		pathways?: Record<string, unknown[]>;
		formerPathwaysRequested?: boolean;
	} = {},
) {
	vi.spyOn(Route, "useRouteContext").mockReturnValue({
		clubs: [
			{
				clubId: CLUB_ID,
				name: "Downtown Club",
				clubNumber: "123456",
				clubRole: opts.canManage ? "admin" : "member",
			},
		],
		activeClubId: CLUB_ID,
		officerPositions: opts.officerPositions ?? [],
		impersonating: opts.impersonating ?? null,
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);
	vi.spyOn(Route, "useLoaderData").mockReturnValue({
		members,
		openRoles: 0,
		pathways: opts.pathways ?? {},
		formerPathwaysRequested: opts.formerPathwaysRequested ?? false,
		timezone: "UTC",
		// The instant the loader pins for tenure (#1017).
		now: Date.parse("2026-09-15T12:00:00Z"),
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);

	const Component = Route.options.component as () => React.ReactElement;
	await renderUnderMemoryRouter(<Component />);
}

/**
 * One member's row element — the ancestor of that member's full-row overlay
 * `<Link>`. Scoping to it is what keeps an assertion from passing on some other
 * member's phone number.
 */
function rowFor(name: string): HTMLElement {
	const overlay = screen.getByRole("link", { name: `Open ${name}'s profile` });
	const row = overlay.parentElement;
	expect(row, `no row element around "${name}"`).toBeTruthy();
	return row as HTMLElement;
}

/** The header grid — the one that carries the "Member" column label. */
function headerRow(): HTMLElement {
	return screen.getByText("Member").parentElement as HTMLElement;
}

/**
 * A row's grid cells, in column order. The overlay `<Link>` is positioned out
 * of flow and occupies no cell, so it is excluded.
 */
function cellsOf(row: HTMLElement): HTMLElement[] {
	return [...row.children].filter((c) => c.tagName !== "A") as HTMLElement[];
}

/**
 * Every `grid-cols-[…]` track list declared on an element, in source order —
 * i.e. narrowest breakpoint tier first, widest last.
 */
function gridTemplatesOf(el: HTMLElement): string[] {
	return [...el.className.matchAll(/grid-cols-\[([^\]]+)\]/g)].map((m) => m[1]);
}

/**
 * The responsive tier prefix on an element's WIDEST `grid-cols-[…]` — "xl" for a
 * trailing `xl:grid-cols-[…]`, null when the widest one is unprefixed.
 */
function widestGridTierOf(el: HTMLElement): string | null {
	const declared = [
		...el.className.matchAll(/(?:^|\s)(?:([a-z0-9]+):)?grid-cols-\[/g),
	];
	return declared.at(-1)?.[1] ?? null;
}

/** The responsive tier prefix on an element's `…:block`, e.g. "xl". */
function blockTierOf(el: HTMLElement): string | null {
	return el.className.match(/(?:^|\s)([a-z0-9]+):block(?=\s|$)/)?.[1] ?? null;
}

/** Which grid column the "Phone" header label sits in. */
function phoneColumn(): number {
	const column = [...headerRow().children].findIndex(
		(c) => c.textContent === "Phone",
	);
	expect(column, "no `Phone` column header").toBeGreaterThanOrEqual(0);
	return column;
}

/** The "Phone" header cell. */
function phoneHeaderCell(): HTMLElement {
	return headerRow().children[phoneColumn()] as HTMLElement;
}

/**
 * One row's PHONE cell, located by the position of the "Phone" header label.
 *
 * Positional rather than by-content on purpose. The first draft asserted the
 * dash by text within the whole ROW and could not fail: the Pathway cell to its
 * left renders the SAME "—" for a member with no synced path, so deleting the
 * `fallback` prop entirely left the test green. An assertion about the phone
 * cell has to actually be about the phone cell.
 */
function phoneCellOf(row: HTMLElement): HTMLElement {
	const cell = cellsOf(row)[phoneColumn()];
	expect(cell, "no body cell under the `Phone` header").toBeTruthy();
	return cell as HTMLElement;
}

describe("roster table — phone column", () => {
	it("renders a Phone header alongside the other column headers", async () => {
		await renderRoute([memberRow()]);
		expect(within(headerRow()).getByText("Phone")).toBeTruthy();
	});

	it("links a member's number to WhatsApp, addressed to that member", async () => {
		await renderRoute([memberRow()]);
		const cell = within(phoneCellOf(rowFor("Ada Member")));

		const phone = cell.getByRole("link", { name: /\+14155552671/ });
		expect(phone.getAttribute("href")).toContain("whatsapp");
		expect(phone.getAttribute("href")).toContain("14155552671");
		expect(phone.getAttribute("title")).toBe("Message Ada Member on WhatsApp");
		expect(phone.getAttribute("target")).toBe("_blank");
	});

	it("shows the fallback dash for a member with no number on file", async () => {
		await renderRoute([
			memberRow(),
			memberRow({
				id: "33333333-3333-4333-8333-333333333333",
				name: "No Phone",
				phone: null,
			}),
		]);

		// The row still has a phone CELL — it just holds the dash, so the column
		// keeps its width and the grid stays aligned. Asserted on the CELL's own
		// text: an empty cell renders "" here, and without the `fallback` prop
		// that is exactly what ships.
		const cell = phoneCellOf(rowFor("No Phone"));
		expect(cell.textContent).toBe("—");
		expect(within(cell).queryByRole("link")).toBeNull();

		// …and the member who does have one is unaffected.
		expect(
			within(phoneCellOf(rowFor("Ada Member"))).getByRole("link", {
				name: /\+14155552671/,
			}),
		).toBeTruthy();
	});

	// THE TRAP. Not proof of clickability — jsdom does no hit testing — but a
	// loud failure if a future refactor re-adds the class that makes the row's
	// overlay `<Link>` swallow the tap and open the profile instead of WhatsApp.
	it("keeps pointer events on the phone cell, unlike every other content cell", async () => {
		await renderRoute([memberRow()]);
		const row = rowFor("Ada Member");
		const cell = phoneCellOf(row);
		const phone = within(cell).getByRole("link", { name: /\+14155552671/ });

		for (let el: HTMLElement | null = phone; el && el !== row; ) {
			expect(
				el.className,
				"The phone cell (or something between it and the row) is " +
					"pointer-events-none, so the row's overlay Link swallows the click " +
					"and the WhatsApp link is unreachable. See the comment on that cell " +
					"in roster.tsx.",
			).not.toContain("pointer-events-none");
			el = el.parentElement;
		}

		// Stacked above the overlay Link (`z-0`), like the invite control.
		expect(cell.className).toContain("z-[2]");

		// The OTHER half of the same trade-off, and an intent pin for the same
		// reason: jsdom performs no layout, so this asserts the class, not the
		// geometry it buys. Keeping pointer events ON this cell makes its whole box
		// live, and the box is a fixed 150px grid track — without `w-fit` the live
		// area is the full column, so every click in the empty space to the RIGHT of
		// a number is swallowed instead of falling through to the row's overlay
		// Link, and that row can no longer be opened by clicking near its phone.
		// `w-fit` shrinks the box to the number itself. Removing it left all 12
		// tests in this file green; the assertion above cannot see it, because it
		// walks UPWARD from the link and a wider cell is still not
		// `pointer-events-none`. Real proof is a click in a browser, done by hand.
		expect(
			cell.className,
			"The phone cell lost `w-fit`. It is NOT pointer-events-none, so its box " +
				"is live — at the column's full width that box covers the empty space " +
				"beside every number and swallows clicks meant for the row's overlay " +
				"Link. See the comment on that cell in roster.tsx.",
		).toContain("w-fit");
	});

	// The OTHER side of that trade-off, and the defect the version above shipped:
	// the live box was applied to EVERY row, including the two branches that
	// render nothing clickable. Those rows got a box that is live and dead — the
	// click is swallowed by a `z-[2]` element with no anchor in it, instead of
	// falling through to the row's overlay `<Link>`, so that patch of the row
	// stopped opening the profile. Unlike the geometry above, jsdom CAN see this:
	// it is a class on a cell, keyed on data.
	it.each([
		["no number on file", null],
		["a digit-less value", "ask at church"],
	])("makes the phone cell click-through for %s", async (_label, phone) => {
		await renderRoute([
			memberRow({
				id: "33333333-3333-4333-8333-333333333333",
				name: "No Link",
				phone,
			}),
		]);
		const cell = phoneCellOf(rowFor("No Link"));

		// Both branches are covered because `whatsappHref` keys on DIGITS, not on
		// the column being non-empty: gating the cell on `m.phone` alone would fix
		// the dash row and leave the digit-less row exactly as broken.
		expect(within(cell).queryByRole("link")).toBeNull();
		expect(
			cell.className,
			"This row renders no clickable link, so its phone cell must be " +
				"pointer-events-none — otherwise the live box swallows the click " +
				"instead of letting it reach the row's overlay Link, and that part " +
				"of the row stops opening the member's profile.",
		).toContain("pointer-events-none");
		// The live-box classes belong to the linked branch only; leaving them on
		// here is what made the box swallow clicks in the first place.
		expect(cell.className).not.toContain("z-[2]");
	});

	// The header and the body rows are INDEPENDENT grids that must carry the SAME
	// `grid-cols-*` string. Adding a body cell without its header cell shifts
	// every column label by one and nothing else notices — and BOTH templates
	// (member and canManage) had to grow a column.
	it.each([
		false,
		true,
	])("keeps the header and body grids aligned (canManage=%s)", async (canManage) => {
		await renderRoute([memberRow()], { canManage });
		const header = headerRow();
		const row = rowFor("Ada Member");
		const cells = cellsOf(row);

		expect(cells.length).toBe(header.children.length);
		expect(gridTemplatesOf(header)).toEqual(gridTemplatesOf(row));

		// The WIDEST tier declares one track per cell. Only the widest: the
		// narrower tiers deliberately declare FEWER, because the cells they drop
		// are `display: none` there (Speeches/Pathway below `sm`, Phone below
		// `xl`) and a `display: none` grid item occupies no track.
		const widest = gridTemplatesOf(header).at(-1);
		expect(widest?.split("_").length).toBe(cells.length);
	});

	// …and the tier that REVEALS those cells has to be the tier that grew the
	// track for them. jsdom applies no CSS, so `hidden xl:block` is invisible to
	// every other assertion in this file: dropping BOTH phone cells to `lg:block`
	// while the templates stay at `xl:grid-cols-…` leaves all six tests green,
	// and renders five cells into a four-track grid between 1024px and 1279px —
	// wrapping the Account cell onto a second row. The tier is read off the
	// template rather than hard-coded, so moving the gate stays a one-place edit.
	it.each([
		false,
		true,
	])("reveals the Phone cells at the tier that grows the grid (canManage=%s)", async (canManage) => {
		await renderRoute([memberRow()], { canManage });
		const tier = widestGridTierOf(headerRow());
		expect(tier, "widest `grid-cols-[…]` declares no tier").toBeTruthy();

		// ABSOLUTE, and it earns its place NEXT TO the relative assertion below
		// rather than instead of it. The relative one catches the two sides
		// drifting apart; it cannot catch them moving TOGETHER, and moving them
		// together is the regression that hurts. Dropping both to `sm:` keeps this
		// test green while shipping the exact layout the measurements rejected —
		// CLAUDE.md's "a test stated RELATIVE to the constant it guards cannot
		// fail". So the measured value is pinned here as a number, not a comment.
		expect(
			tier,
			"The Phone column's breakpoint moved off `xl`. The measurements in the " +
				"comment above `TABLE_GRID` in roster.tsx are why it is `xl`, and a " +
				"fifth fixed column can only take width from the `1fr` Member track " +
				"that carries the member's NAME: at `sm` the four fixed columns want " +
				"570px inside a 542px content box, so at 640px the Member track " +
				"collapses to 0px — the name is gone entirely, the avatar overlaps " +
				"Speeches, and the card's `overflow-hidden` clips the trailing " +
				"chevron. `lg` is no better: the 248px app sidebar returns at exactly " +
				"that tier and eats the viewport gain (108px of Member at 1024px). " +
				"`xl` is the first tier where the column is free. Re-measure in a " +
				"real browser before moving this — jsdom applies no CSS and cannot " +
				"tell you.",
		).toBe("xl");

		const cells: [string, HTMLElement][] = [
			["header", phoneHeaderCell()],
			["body", phoneCellOf(rowFor("Ada Member"))],
		];
		for (const [which, cell] of cells) {
			expect(
				blockTierOf(cell),
				`The ${which} Phone cell appears at a different breakpoint than the ` +
					`one that adds its grid track (grid grows at \`${tier}\`). Between ` +
					"the two tiers the row renders more cells than the template has " +
					"tracks and the last column wraps onto a second row.",
			).toBe(tier);
		}
	});
});

describe("CSV officer approvals", () => {
	it.each([
		false,
		true,
		"unavailable",
	])("starts unchecked and submits only selected grants (select=%s)", async (select) => {
		const { fireEvent, waitFor } = await import("@testing-library/react");
		const { previewMemberUpload, commitMemberUpload } = await import(
			"#/server/upload-members"
		);
		vi.mocked(previewMemberUpload).mockResolvedValue({
			officerAccessUnavailable:
				select === "unavailable"
					? "Officer approvals unavailable; roster import remains available."
					: undefined,
			totalRows: 1,
			paidRows: 1,
			unpaidSkipped: 0,
			summary: {
				toInsert: 1,
				toUpdate: 0,
				toSkip: 0,
				foreignSkipped: 0,
				addressConflicts: 0,
				emailNotWritten: 0,
				peopleCreated: 1,
				peopleMatched: 0,
				ambiguous: 0,
				unparseablePositions: 0,
			},
			rows: [
				{
					name: "Pat",
					email: "pat@example.com",
					phone: null,
					joinedAt: null,
					action: "insert",
					note: null,
				},
			],
			officerAccessChanges:
				select === "unavailable"
					? []
					: [
							{
								rowIndex: 0,
								name: "Pat",
								email: "pat@example.com",
								customerId: "123",
								personId: null,
								position: "president",
								approval: "signed-proposal",
							},
						],
		});
		vi.mocked(commitMemberUpload).mockResolvedValue({
			totalRows: 1,
			paidRows: 1,
			unpaidSkipped: 0,
			stats: {
				peopleCreated: 1,
				peopleMatchedByCustomerId: 0,
				peopleMatchedByEmail: 0,
				membersCreated: 1,
				membersUpdated: 0,
				ambiguous: 0,
				skippedBlankName: 0,
				foreignSkipped: 0,
				addressConflicts: 0,
				emailNotWritten: 0,
				unparseablePosition: 0,
				skippedOfficerAssignments: select === true ? 0 : 1,
			},
			officerGrants: select === true ? 1 : 0,
			officerRefreshRequired: [],
		});
		await renderRoute([], { canManage: true });
		fireEvent.click(screen.getByRole("button", { name: "Upload TM CSV" }));
		const input = document.querySelector('input[type="file"]');
		if (!input) throw new Error("Missing CSV file input");
		fireEvent.change(input, {
			target: {
				files: [{ name: "roster.csv", text: async () => "csv-content" }],
			},
		});
		if (select === "unavailable") {
			expect(
				await screen.findByText(/Officer approvals unavailable/),
			).toBeTruthy();
			expect(
				screen.queryByRole("checkbox", { name: /Pat.*President/ }),
			).toBeNull();
		} else {
			const checkbox = await screen.findByRole("checkbox", {
				name: /Pat.*President/,
			});
			expect((checkbox as HTMLInputElement).checked).toBe(false);
			expect(screen.getByText("Officer access changes")).toBeTruthy();
			fireEvent.click(checkbox);
			fireEvent.change(input, {
				target: {
					files: [{ name: "replacement.csv", text: async () => "csv-content" }],
				},
			});
			const refreshed = await screen.findByRole("checkbox", {
				name: /Pat.*President/,
			});
			expect((refreshed as HTMLInputElement).checked).toBe(false);
			if (select) fireEvent.click(refreshed);
		}
		fireEvent.click(screen.getByRole("button", { name: "Import 1 member" }));
		await waitFor(() =>
			expect(commitMemberUpload).toHaveBeenCalledWith({
				data: {
					clubId: CLUB_ID,
					csv: "csv-content",
					officerApprovals: select === true ? ["signed-proposal"] : [],
				},
			}),
		);
	});
});

/**
 * The two counts #759 adds to the import preview. Each is its OWN line: the
 * existing "skipped" count means a blank name, and folding a foreign row into
 * it would make one number mean two things.
 */
describe("CSV import preview — cross-club counts (#759)", () => {
	async function preview(summary: {
		toSkip: number;
		foreignSkipped: number;
		addressConflicts: number;
		ambiguous?: number;
		unparseablePositions?: number;
	}) {
		const { fireEvent } = await import("@testing-library/react");
		const { previewMemberUpload } = await import("#/server/upload-members");
		vi.mocked(previewMemberUpload).mockResolvedValue({
			officerAccessChanges: [],
			totalRows: 3,
			paidRows: 3,
			unpaidSkipped: 0,
			summary: {
				toInsert: 1,
				toUpdate: 0,
				emailNotWritten: 0,
				peopleCreated: 1,
				peopleMatched: 0,
				ambiguous: 0,
				unparseablePositions: 0,
				...summary,
			},
			rows: [],
		});
		await renderRoute([], { canManage: true });
		fireEvent.click(screen.getByRole("button", { name: "Upload TM CSV" }));
		const input = document.querySelector('input[type="file"]');
		if (!input) throw new Error("Missing CSV file input");
		fireEvent.change(input, {
			target: { files: [{ name: "r.csv", text: async () => "csv" }] },
		});
		await screen.findByText(/new$/);
	}

	it("renders foreign skips and shared addresses as distinct lines", async () => {
		await preview({ toSkip: 1, foreignSkipped: 2, addressConflicts: 3 });

		expect(
			screen.getByText(/^2 rows skipped: .*not on this club's roster/),
		).toBeTruthy();
		expect(
			screen.getByText(/^3 rows will be imported with an email/),
		).toBeTruthy();
		// The blank-name count keeps its own number, unmerged.
		const counts = screen.getByText(/to update$/).parentElement;
		expect(counts?.textContent).toContain("1 skipped");
		expect(counts?.textContent).not.toContain("3 skipped");
	});

	// protects=each import-preview line states its count with an agreeing noun and verb, for 1 and for 2;
	// fails_when=the "(s)" form returns, a verb keeps its plural form at 1, or a line is dropped;
	// no_claim=the server counts (mocked).
	it.each([
		[
			1,
			"1 row skipped: ",
			"1 row will be imported with an email another member already has",
			"1 row shares an email and was added as a separate member.",
			"1 office title couldn't be recognized and was left blank.",
		],
		[
			2,
			"2 rows skipped: ",
			"2 rows will be imported with an email another member already has",
			"2 rows share an email and were added as separate members.",
			"2 office titles couldn't be recognized and were left blank.",
		],
	])("agrees with a count of %i", async (n, skipped, conflict, shared, titles) => {
		await preview({
			toSkip: 0,
			foreignSkipped: n,
			addressConflicts: n,
			ambiguous: n,
			unparseablePositions: n,
		});
		const text = document.body.textContent ?? "";
		expect(text).toContain(skipped);
		expect(text).toContain(conflict);
		expect(text).toContain(shared);
		expect(text).toContain(titles);
		expect(text).not.toContain("(s)");
	});

	it("says nothing about either when both are zero", async () => {
		await preview({ toSkip: 0, foreignSkipped: 0, addressConflicts: 0 });

		expect(screen.queryByText(/not on this club's roster/)).toBeNull();
		expect(screen.queryByText(/will be imported with an email/)).toBeNull();
	});
});

describe("roster Pathway column — former members", () => {
	const FORMER_ID = "33333333-3333-4333-8333-333333333333";
	const path = (pathName: string) => ({
		pathName,
		complete: false,
		currentLevel: 1,
		levels: [],
	});
	const roster = () => [
		memberRow(),
		memberRow({ id: FORMER_ID, name: "Fay Former", status: "inactive" }),
	];
	const toggle = () =>
		screen.queryByRole("checkbox", { name: "Show inactive members' Pathways" });

	it("offers the control to an admin", async () => {
		await renderRoute(roster(), { canManage: true });
		expect(toggle()).toBeTruthy();
	});

	it("offers it to an elected officer whose stored role is member", async () => {
		await renderRoute(roster(), { officerPositions: ["secretary"] });
		expect(toggle()).toBeTruthy();
	});

	it("does not offer it to a plain member", async () => {
		await renderRoute(roster());
		expect(toggle()).toBeNull();
	});

	it("does not offer it under View as this club, which the server refuses", async () => {
		await renderRoute(roster(), {
			canManage: true,
			impersonating: { clubId: CLUB_ID, mode: "read_only" },
		});
		expect(toggle()).toBeNull();
	});

	it("tells an officer a former member's Pathway is hidden until they opt in", async () => {
		await renderRoute(roster(), { canManage: true });
		expect(within(rowFor("Fay Former")).getByText("Hidden")).toBeTruthy();
		expect(within(rowFor("Ada Member")).queryByText("Hidden")).toBeNull();
	});

	it("shows a plain member the ordinary dash, never the path", async () => {
		await renderRoute(roster(), {
			pathways: { [FORMER_ID]: [path("Leaked Path")] },
			formerPathwaysRequested: true,
		});
		const row = rowFor("Fay Former");
		expect(within(row).queryByText("Hidden")).toBeNull();
		expect(within(row).queryByText("Leaked Path")).toBeNull();
		expect(within(row).getByText("—")).toBeTruthy();
	});

	it("shows an officer who opted in the former member's path", async () => {
		await renderRoute(roster(), {
			canManage: true,
			pathways: { [FORMER_ID]: [path("Dynamic Leadership")] },
			formerPathwaysRequested: true,
		});
		expect(
			within(rowFor("Fay Former")).getByText("Dynamic Leadership"),
		).toBeTruthy();
		expect((toggle() as HTMLInputElement).checked).toBe(true);
	});

	it("turning it on puts the request in the URL", async () => {
		const navigate = vi.fn();
		vi.spyOn(Route, "useNavigate").mockReturnValue(
			navigate as unknown as ReturnType<typeof Route.useNavigate>,
		);
		const { fireEvent } = await import("@testing-library/react");
		await renderRoute(roster(), { canManage: true });
		fireEvent.click(toggle() as HTMLElement);
		expect(navigate).toHaveBeenCalledWith(
			expect.objectContaining({ search: { formerPathways: true } }),
		);
	});

	it("the loader passes the URL's request to the server fn", async () => {
		const { listClubMemberPathways } = await import("#/server/pathways-read");
		const { listClubMembers } = await import("#/server/club");
		const { listUpcomingMeetings } = await import("#/server/meetings");
		vi.mocked(listClubMembers).mockResolvedValue([]);
		vi.mocked(listUpcomingMeetings).mockResolvedValue([]);
		vi.mocked(listClubMemberPathways).mockResolvedValue({});
		type Loader = (a: {
			context: { activeClubId: string };
			deps: { includeFormer: boolean };
		}) => Promise<unknown>;
		const loader = Route.options.loader as unknown as Loader;
		for (const includeFormer of [false, true]) {
			await loader({
				context: { activeClubId: CLUB_ID },
				deps: { includeFormer },
			});
			expect(listClubMemberPathways).toHaveBeenLastCalledWith({
				data: { clubId: CLUB_ID, includeFormer },
			});
		}
	});

	it("reads only an explicit true out of the URL", () => {
		const validate = Route.options.validateSearch as unknown as (
			s: Record<string, unknown>,
		) => unknown;
		expect(validate({ formerPathways: true })).toEqual({
			formerPathways: true,
		});
		expect(validate({ formerPathways: "true" })).toEqual({
			formerPathways: true,
		});
		expect(validate({})).toEqual({});
		expect(validate({ formerPathways: "1" })).toEqual({});
	});
});

describe("roster page header (#1790)", () => {
	// protects=the header subtitle is exactly the sentence, with no hard-coded term;
	// fails_when=a term or any other suffix is added back;
	// no_claim=the rest of the header.
	it("says only that it shows every member at a glance", async () => {
		await renderRoute([]);
		const subtitle = screen.getByText(/^Every member of your club/);
		expect(subtitle.textContent).toBe("Every member of your club at a glance");
	});
});
