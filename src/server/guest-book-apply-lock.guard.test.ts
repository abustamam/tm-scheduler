/**
 * The lock order of the guest-book apply (#1895, ADR-0031). A race between two
 * writers has no seam a test can park on reliably, so the order is pinned on the
 * source, comment-blind, as `guest-merge-authz.guard.test.ts` does.
 */
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readSource } from "#/test/guard-source";

const APPLY = readSource(resolve(__dirname, "guest-book-apply.ts"));

describe("guest-book apply lock order", () => {
	it("takes the club lock, then the Persons, then re-plans, before any write", () => {
		// protects=lockClubForWrite, then lockPersonsInOrder, then the second re-plan, then the writes, in that source order;
		// fails_when=either lock or the re-plan under the Person locks is removed or moved, or a write comes before it;
		// no_claim=that the order is deadlock-free against writers which take no club lock
		const from = APPLY.indexOf("export async function applyGuestBookPlan");
		expect(from).toBeGreaterThanOrEqual(0);
		const body = APPLY.slice(from);
		// At the callback body's own depth: an `if`, a `&&` or a block around
		// the club lock changes the line and stops it matching.
		const club = body.search(
			/\n\t\t\tawait lockClubForWrite\(tx, input\.club\.clubId\);\n/,
		);
		const persons = body.indexOf(
			"await lockPersonsInOrder(tx, noKeyUpdate(...personIds));",
		);
		// The assignment, not the call: a discarded re-plan leaves the plan read
		// before the Person locks as the one executed.
		const replan = body.indexOf("planned = await replan();", persons);
		const writes = [
			"createGuestRecord(",
			"fillBlankGuestBookContact(",
			".update(",
			".insert(",
			"logActivity(",
		].map((call) => body.indexOf(call));
		expect(club).toBeGreaterThanOrEqual(0);
		expect(persons).toBeGreaterThan(club);
		expect(replan).toBeGreaterThan(persons);
		for (const at of writes) expect(at).toBeGreaterThan(replan);
	});
});
