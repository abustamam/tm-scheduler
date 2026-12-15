import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import {
	type RequestSignInResult,
	requestSignInSchema,
	sendSignInEmail,
} from "./sign-in-request-logic";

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
