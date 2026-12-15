import { describe, expect, it } from "vitest";
import {
	openSignInCaptureFor,
	runWithSignInCapture,
	signInCompletedLine,
	signInRequestedLine,
} from "./sign-in-capture";

describe("the sign-in capture (#1861)", () => {
	// protects=a plugin callback records into the capture of ITS request only,
	// and sees none once the request is over; fails_when=a second concurrent
	// request reads the first's capture, a callback for another address joins it,
	// or the capture outlives its run (the invite and every later send would then
	// be swallowed); no_claim=the two real Better Auth callbacks use it (the
	// integration suite drives those).
	it("is open only inside its run, only for its own address, and per request", async () => {
		expect(openSignInCaptureFor("a@example.com")).toBeUndefined();

		const seen: Array<string | undefined> = [];
		await Promise.all([
			runWithSignInCapture("A@Example.com", async (capture) => {
				await new Promise((r) => setTimeout(r, 5));
				expect(openSignInCaptureFor("a@example.com")).toBe(capture);
				// Another address is not this request's.
				expect(openSignInCaptureFor("b@example.com")).toBeUndefined();
				capture.code = "111111";
				await new Promise((r) => setTimeout(r, 5));
				seen.push(capture.code);
			}),
			runWithSignInCapture("b@example.com", async (capture) => {
				capture.code = "222222";
				await new Promise((r) => setTimeout(r, 10));
				seen.push(capture.code);
			}),
		]);
		expect(seen.sort()).toEqual(["111111", "222222"]);
		expect(openSignInCaptureFor("a@example.com")).toBeUndefined();
	});
});

describe("the sign-in log lines (#1861)", () => {
	// protects=the two measurement lines name the surface or the method and
	// nothing else; fails_when=an address (`@`) or an id-shaped value could reach
	// a line: the line is built from a closed set, so a UUID or an address passed
	// in anyway shows up as a failure here; no_claim=the lines are written (the
	// integration suite spies on console.info).
	it("carry the surface or the method and no address or id", () => {
		expect(signInRequestedLine("signin")).toBe(
			'signin.requested {"surface":"signin"}',
		);
		expect(signInRequestedLine("claim")).toBe(
			'signin.requested {"surface":"claim"}',
		);
		expect(signInCompletedLine("code")).toBe(
			'signin.completed {"method":"code"}',
		);
		expect(signInCompletedLine("link")).toBe(
			'signin.completed {"method":"link"}',
		);
		for (const line of [
			signInRequestedLine("one-tap"),
			signInCompletedLine("link"),
		]) {
			expect(line).not.toContain("@");
			expect(line).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
		}
	});
});
