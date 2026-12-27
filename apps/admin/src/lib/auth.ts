import { jwtClient, organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient({
  baseURL: window.location.origin,
  basePath: "/api/auth",
  plugins: [organizationClient(), jwtClient()],
});

type Session = ReturnType<typeof authClient.useSession>;

export const currentUserId = (): string | undefined =>
  (authClient.$store.atoms.session?.get() as Session | undefined)?.data?.user.id;

/** Better Auth resolves a refusal but rejects when there is no network; this resolves both. */
export const authProblem = async (
  request: Promise<{ readonly error: { readonly message?: string | undefined } | null }>,
): Promise<string | undefined> => {
  const noAnswer = "The CabriCode server did not answer. Try again in a moment.";
  try {
    const { error } = await request;
    return error ? error.message || noAnswer : undefined;
  } catch {
    return noAnswer;
  }
};

/** Reads the session again, which shows the sign-in page if it has ended. */
export const recheckSession = () => authClient.$store.notify("$sessionSignal");
