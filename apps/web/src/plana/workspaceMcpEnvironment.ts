import {
  authorizeConnectedEnvironmentHttpUrl,
  type AuthorizedEnvironmentHttpUrl,
} from "@t3tools/client-runtime/state/environmentHttpAuth";
import {
  createEnvironmentCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";

/**
 * The connected environment that serves workspace MCP apps when no primary does, as in the hosted
 * app, which reaches its environments on another origin. Null while a primary exists.
 */
const connectedEnvironmentIdAtom = Atom.make((get): EnvironmentId | null =>
  get(primaryEnvironmentIdAtom) === null ? get(globalEnvironmentIdAtom) : null,
).pipe(Atom.withLabel("web-workspace-mcp-connected-environment-id"));

/** That environment's `workspaceMcp.url` setting; empty with a primary or with none connected. */
export const connectedWorkspaceMcpEndpointAtom = Atom.make((get): string => {
  const environmentId = get(connectedEnvironmentIdAtom);
  if (environmentId === null) return "";
  return get(serverEnvironment.settingsValueAtom(environmentId))?.workspaceMcp.url ?? "";
}).pipe(Atom.withLabel("web-workspace-mcp-connected-endpoint"));

export function readWorkspaceMcpEnvironmentId(): EnvironmentId | null {
  return appAtomRegistry.get(connectedEnvironmentIdAtom);
}

/** False in the hosted app, where no server shares the page's origin. */
export function hasPrimaryEnvironment(): boolean {
  return appAtomRegistry.get(primaryEnvironmentIdAtom) !== null;
}

const authorizeUrl = createEnvironmentCommand(connectionAtomRuntime, {
  label: "workspace-mcp-apps:authorize-url",
  execute: authorizeConnectedEnvironmentHttpUrl,
});

/** Where to send one request on that environment, and the credentials it accepts for it. */
export async function authorizeWorkspaceMcpRequest(
  environmentId: EnvironmentId,
  input: Parameters<typeof authorizeConnectedEnvironmentHttpUrl>[0],
): Promise<AuthorizedEnvironmentHttpUrl> {
  const result = await runAtomCommand(
    appAtomRegistry,
    authorizeUrl,
    { environmentId, input },
    { reportFailure: false },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}
