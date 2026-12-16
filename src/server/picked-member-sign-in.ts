import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";
import type {
	PickedMemberSignInResult,
	PickedMemberTarget,
} from "./picked-member-sign-in-logic";

export type {
	PickedMemberSignInResult,
	PickedMemberTarget,
} from "./picked-member-sign-in-logic";

/**
 * Loose strings, like the other session-less member readers: a malformed id
 * must come back as the ordinary `ineligible` answer, not as a validation
 * error that tells a prober the id was the wrong shape.
 */
const targetSchema = z.object({
	clubId: z.string().max(64),
	memberId: z.string().max(64),
});

const sendSchema = targetSchema.extend({
	returnTo: z.string().max(2048),
});

/** What the sign-in control offers a picked member: the masked address, or
 *  nothing. PUBLIC, no session; sends nothing. */
export const getPickedMemberSignInTarget = createServerFn({ method: "GET" })
	.validator((i: unknown) => targetSchema.parse(i))
	.handler(async ({ data }): Promise<PickedMemberTarget> => {
		const { pickedMemberSignInTarget } = await import(
			"./picked-member-sign-in-logic"
		);
		return pickedMemberSignInTarget(data);
	});

// The logic is imported inside each handler, not at the top: it pulls `#/db`
// (and so `pg`) in, and every test that renders a page which only IMPORTS this
// module for the server fn would then need a database URL.

/** Email the picked member's own address a sign-in link. PUBLIC, no session;
 *  capped per member (see the logic module). */
export const sendPickedMemberSignIn = createServerFn({ method: "POST" })
	.validator((i: unknown) => sendSchema.parse(i))
	.handler(async ({ data }): Promise<PickedMemberSignInResult> => {
		const { requestPickedMemberSignIn } = await import(
			"./picked-member-sign-in-logic"
		);
		return requestPickedMemberSignIn(data, getRequest().headers);
	});
