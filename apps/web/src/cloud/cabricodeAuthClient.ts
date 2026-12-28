import { adminClient, jwtClient, organizationClient } from "better-auth/client/plugins";
import { defaultRoles, memberAc } from "better-auth/plugins/organization/access";
import { createAuthClient } from "better-auth/react";

import { type CabriCodeAuthBackend, CabriCodeAuthRequestError } from "./cabricodeAuth";

export function makeCabriCodeAuthClient(relayUrl: string) {
  return createAuthClient({
    baseURL: `${relayUrl}/api/auth`,
    plugins: [
      // The server's roles, so invitations can name each of them.
      organizationClient({ roles: { ...defaultRoles, viewer: memberAc } }),
      adminClient(),
      jwtClient(),
    ],
  });
}
export type CabriCodeAuthClient = ReturnType<typeof makeCabriCodeAuthClient>;

/** The browser's session, held in the relay origin's cookie. */
export function makeBrowserAuthBackend(client: CabriCodeAuthClient): CabriCodeAuthBackend {
  // Better Auth refetches this atom on focus, on `online` and when another tab changes the session,
  // and keeps the last session when a refetch fails.
  const session = client.$store.atoms.session!;
  type SessionState = ReturnType<typeof client.useSession>;
  const isSettled = (state: SessionState) => !state.isPending && !state.isRefetching;
  return {
    getSession: () =>
      new Promise((resolve, reject) => {
        const settle = (state: SessionState) => {
          if (!isSettled(state)) return false;
          if (state.error && state.error.status !== 401) reject(state.error);
          else resolve(state.data);
          return true;
        };
        if (settle(session.get())) return;
        const stop = session.listen((state: SessionState) => {
          if (settle(state)) stop();
        });
      }),
    subscribe: (onChange) =>
      session.listen((state: SessionState) => {
        if (isSettled(state)) onChange();
      }),
    getJwt: async () => {
      const { data, error } = await client.$fetch<{ token: string }>("/token");
      if (error?.status === 401) return null;
      if (error) throw CabriCodeAuthRequestError.from(error);
      return data.token;
    },
    signOut: async () => {
      const { error } = await client.signOut();
      if (error) throw CabriCodeAuthRequestError.from(error);
    },
  };
}
