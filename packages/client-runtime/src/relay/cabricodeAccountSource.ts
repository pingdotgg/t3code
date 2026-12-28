import type { CloudAccountSource } from "./cloudAccountService.ts";

/** What each client supplies from its own Better Auth client. */
export interface CabriCodeSessionPort {
  /**
   * Null only when the server confirmed there is no session. Must reject when it could not answer:
   * Better Auth's client resolves `{ data: null, error }` for that, which reads as signed out.
   */
  readonly getSession: () => Promise<{ readonly user: { readonly id: string } } | null>;
  /** Calls back whenever the session may have changed, including when the app comes online. */
  readonly subscribe: (onChange: () => void) => () => void;
  /** A relay subject token. Null only on 401; rejects on a transient failure. */
  readonly getJwt: () => Promise<string | null>;
}

/**
 * Better Auth sessions as the account source the relay runtime observes. A signed-out emission
 * removes the account's saved relay environments, so an unanswered read emits nothing and the next
 * change notification reads again.
 */
export function makeCabriCodeAccountSource(
  port: Pick<CabriCodeSessionPort, "getSession" | "subscribe">,
): CloudAccountSource {
  return {
    addListener: (listener) => {
      // Bumped on every read and on unsubscribe, so a slow older answer never wins.
      let latest = 0;
      const read = async () => {
        const current = ++latest;
        let session: Awaited<ReturnType<CabriCodeSessionPort["getSession"]>>;
        try {
          session = await port.getSession();
        } catch {
          return;
        }
        if (current !== latest) return;
        listener({
          client: { id: "better-auth", signedInSessions: [] },
          user: session === null ? null : { id: session.user.id },
        });
      };
      const unsubscribe = port.subscribe(() => void read());
      void read();
      return () => {
        latest += 1;
        unsubscribe();
      };
    },
  };
}
