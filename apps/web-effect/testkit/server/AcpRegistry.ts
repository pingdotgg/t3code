import {
  AcpRegistryOperationError,
  type AcpRegistrySearchAgent,
  type AcpRegistrySession,
} from "@t3tools/contracts/acpRegistry";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";

import type { ServerContext } from "./Context.ts";

/** What the ACP registry offers and the sessions its agents keep. */
export interface AcpRegistryOptions {
  /** The registry's agents; Gemini CLI and Goose unless set. */
  readonly agents?: ReadonlyArray<AcpRegistrySearchAgent>;
  /** The sessions an agent lists for a project; none unless set. */
  readonly sessions?: ReadonlyArray<AcpRegistrySession>;
  /** The first this many searches fail, as a registry that can't be reached yet. */
  readonly failedSearches?: number;
}

const registryAgent = (
  agent: Pick<AcpRegistrySearchAgent, "id" | "name" | "version" | "description" | "repository">,
): AcpRegistrySearchAgent => ({
  authors: [],
  license: null,
  website: null,
  icon: null,
  distribution: "npx",
  integrity: "registry",
  ...agent,
});

export const REGISTRY_AGENTS: ReadonlyArray<AcpRegistrySearchAgent> = [
  registryAgent({
    id: "gemini",
    name: "Gemini CLI",
    version: "1.2.0",
    description: "Google's coding agent",
    repository: null,
  }),
  registryAgent({
    id: "goose",
    name: "Goose",
    version: "0.9.0",
    description: "An open agent",
    repository: "https://github.com/block/goose",
  }),
];

/**
 * The ACP registry as the server relays it: searched by name, an agent prepared at version 1.0.0,
 * and an agent's sessions listed, imported into a thread once, and deleted.
 */
export const install = (ctx: ServerContext, options: AcpRegistryOptions = {}) => {
  const agents = options.agents ?? REGISTRY_AGENTS;
  let sessions = options.sessions ?? [];
  let failedSearches = options.failedSearches ?? 0;
  answer(ctx.host, WS_METHODS.serverSearchAcpRegistry, ({ query }) => {
    if (failedSearches > 0) {
      failedSearches -= 1;
      return Effect.fail(
        new AcpRegistryOperationError({
          reason: "registry_unavailable",
          message: "The ACP Registry could not be reached.",
        }),
      );
    }
    return Effect.succeed({
      agents: agents.filter((agent) =>
        agent.name.toLowerCase().includes(query.trim().toLowerCase()),
      ),
    });
  });
  answer(ctx.host, WS_METHODS.serverPrepareAcpRegistryAgent, ({ agentId }) => ({
    agentId,
    version: "1.0.0",
    distribution: "npx" as const,
    prepared: true as const,
  }));
  const listings = answer(ctx.host, WS_METHODS.serverListAcpRegistrySessions, () => ({
    sessions,
    nextCursor: null,
    canLoad: true,
    canResume: false,
    canDelete: true,
  }));
  const imports = answer(ctx.host, WS_METHODS.serverImportAcpRegistrySession, ({ sessionId }) => {
    const threadId = ThreadId.make(`imported-${sessionId}`);
    const imported = sessions.some(
      (session) => session.sessionId === sessionId && session.importedThreadId === null,
    );
    sessions = sessions.map((session) =>
      session.sessionId === sessionId ? { ...session, importedThreadId: threadId } : session,
    );
    return { threadId, imported };
  });
  answer(ctx.host, WS_METHODS.serverDeleteAcpRegistrySession, ({ sessionId }) => {
    sessions = sessions.filter((session) => session.sessionId !== sessionId);
    return { deleted: true as const };
  });
  return { listings, imports };
};

export type FakeAcpRegistry = ReturnType<typeof install>;
