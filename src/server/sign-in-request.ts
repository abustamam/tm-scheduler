import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";
import {
	type RequestSignInResult,
	sendSignInEmail,
} from "./sign-in-request-logic";

/** The input schema, exported so a test can pin its limits (the server fn hides it). */
export const requestSignInSchema = z.object({
	email: z.string().trim().min(1).max(320),
	// 2048 (`safeRedirect`'s limit) plus the `%` -> `%25` escaping, at most 3x.
	callbackURL: z.string().max(6144),
	surface: z.enum(["signin", "claim", "one-tap"]),
});

/**
 * The client's way in: `/signin` and the "Save this to your account" card call
 * this where they called `authClient.signIn.magicLink`. Anonymous by design,
 * as that endpoint was.
 */
export const requestSignIn = createServerFn({ method: "POST" })
	.validator((i: unknown) => requestSignInSchema.parse(i))
	.handler(async ({ data }): Promise<RequestSignInResult> => {
		return sendSignInEmail(data, getRequest().headers);
	});
