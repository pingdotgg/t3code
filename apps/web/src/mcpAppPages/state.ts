import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS, type EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "../state/server";

/** Which server feeds an environment's app pages, and how T3 reaches it. */
export function mcpAppPagesConnectionKey(settings: ServerSettings): string {
  const { server } = settings.mcpAppPages;
  return JSON.stringify([server, settings.mcpServers[server] ?? null]);
}

export function createMcpAppPagesAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  /** An environment's settings; pages re-list when its pages server or hide list changes. */
  settingsValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerSettings | null>,
) {
  const appChanges = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:mcp-apps:app-changes:${environmentId}`),
    ),
  );
  const pagesConfig = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const changes = get(appChanges(environmentId));
      const settings = get(settingsValueAtom(environmentId));
      if (settings === null) return null;
      return JSON.stringify([
        mcpAppPagesConnectionKey(settings),
        settings.mcpAppPages.hidden,
        changes,
      ]);
    }).pipe(Atom.withLabel(`environment-data:mcp-apps:pages-config:${environmentId}`)),
  );
  return {
    /**
     * An environment's app pages. Keyed by environment, so two environments on one endpoint never
     * share an answer. A denial is an answer, not a failure, so nothing retries it on its own.
     */
    pages: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mcp-apps:pages",
      tag: WS_METHODS.mcpAppsListPages,
      refreshTrigger: ({ environmentId }) => pagesConfig(environmentId),
    }),
    /** Bump after a page's tool that is not read-only succeeds, so pages re-list their rows. */
    appChanges,
    openPage: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:open-page",
      tag: WS_METHODS.mcpAppsOpenPage,
    }),
  };
}

export const mcpAppPages = createMcpAppPagesAtoms(
  connectionAtomRuntime,
  serverEnvironment.settingsValueAtom,
);
