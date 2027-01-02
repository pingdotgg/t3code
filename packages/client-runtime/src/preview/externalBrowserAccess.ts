import {
  AuthAccessWriteScope,
  AuthBrowserHostServeScope,
  AuthPreviewOperateScope,
  type AuthSessionState,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExternalBrowserStateSnapshot } from "@t3tools/contracts/externalBrowser";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { PreparedConnection } from "../connection/model.ts";
import { resolveDirectPairingUrl } from "../environmentAccess.ts";
import type { createAuthEnvironmentAtoms } from "../state/auth.ts";
import { isAtomCommandInterrupted, runAtomCommand } from "../state/runtime.ts";
import {
  type BrowserConnection,
  groupBrowsers,
  type PairingEnvironment,
  pairingBlock,
} from "./externalBrowsers.ts";

type AuthCommands = ReturnType<typeof createAuthEnvironmentAtoms>;

/** A one-time link that pairs a browser extension with the environment, to serve previews only. */
export async function createBrowserPairingLink(
  registry: AtomRegistry.AtomRegistry,
  command: AuthCommands["createPairingCredential"],
  environmentId: EnvironmentId,
  httpBaseUrl: string | undefined,
  resolveUrl: (endpointUrl: string, credential: string) => string = resolveDirectPairingUrl,
): Promise<string | null> {
  if (httpBaseUrl === undefined) return null;
  const result = await runAtomCommand(
    registry,
    command,
    {
      environmentId,
      // No label: the session would take it in place of the name the browser gives.
      input: { scopes: [AuthBrowserHostServeScope] },
    },
    { reportFailure: false },
  );
  return result._tag === "Success" ? resolveUrl(httpBaseUrl, result.value.credential) : null;
}

/** Ends a browser's pairings and resolves whether none of them failed. */
export async function disconnectBrowser(
  registry: AtomRegistry.AtomRegistry,
  command: AuthCommands["revokeClient"],
  connections: ReadonlyArray<BrowserConnection>,
): Promise<boolean> {
  const results = await Promise.all(
    connections.map(({ environmentId, host }) =>
      runAtomCommand(
        registry,
        command,
        { environmentId, input: { sessionId: AuthSessionId.make(host.sessionId) } },
        { reportFailure: false },
      ),
    ),
  );
  return results.every((result) => result._tag === "Success" || isAtomCommandInterrupted(result));
}

/**
 * The browsers paired with some environments, each once, and which of the environments another can
 * pair with. For a client on no environment's own computer, such as a phone. The key comes from
 * `externalBrowserListKey`.
 */
export const createExternalBrowserListAtom = (input: {
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ExternalBrowserStateSnapshot | null>;
  readonly preparedConnectionValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<PreparedConnection>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
}) =>
  Atom.family((key: string) =>
    Atom.make((get) => {
      const environments = JSON.parse(key) as ReadonlyArray<readonly [EnvironmentId, string]>;
      return {
        browsers: groupBrowsers(
          [],
          environments.map(([environmentId]) => {
            const snapshot = get(input.snapshotAtom(environmentId));
            return {
              environmentId,
              local: false,
              hosts: snapshot?.hosts ?? [],
              offline: snapshot?.offlineHosts ?? [],
            };
          }),
        ),
        environments: environments.map(([environmentId, label]): PairingEnvironment => {
          const connection = get(input.preparedConnectionValueAtom(environmentId));
          const session = AsyncResult.getOrElse(
            get(input.sessionStateAtom(environmentId)),
            () => null,
          );
          const canShareAccess =
            session !== null && sessionGrantsScope(session, AuthAccessWriteScope);
          return {
            environmentId,
            label,
            local: false,
            blocked: pairingBlock({
              connection,
              canShareAccess,
              canOperatePreviews:
                session !== null && sessionGrantsScope(session, AuthPreviewOperateScope),
            }),
            canRevoke: canShareAccess,
          };
        }),
      };
    }).pipe(Atom.withLabel(`environment-data:preview:external-browser-list:${key}`)),
  );

export const externalBrowserListKey = (
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>,
): string => JSON.stringify(environments.map(({ environmentId, label }) => [environmentId, label]));
