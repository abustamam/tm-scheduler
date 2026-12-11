import { describe, expect, it, vi } from "vitest";

// The helper builds SQL only; no query runs, so no database is needed.
vi.mock("#/db", () => ({ db: {} }));

import { identifierConditions } from "#/server/clubs-logic";

describe("identifierConditions (#1751)", () => {
	// protects=an all-zero URL segment adds no club-number condition, a numeric one does;
	// fails_when=0000 is compared against club_number (it would match an empty number) or 00004896 gets no number condition;
	// no_claim=counts conditions only; the SQL is not run (resolveClubByIdentifier is covered in clubs.integration.test.ts).
	it("adds a club-number condition for a number but not for all zeros", () => {
		expect(identifierConditions("0000")).toHaveLength(1); // slug only
		expect(identifierConditions("00004896")).toHaveLength(2); // slug + number
		expect(identifierConditions("a-slug")).toHaveLength(2); // non-digit: compared as typed, as before
	});
});
