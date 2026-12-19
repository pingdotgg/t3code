import {
  WS_METHODS,
  type EnvironmentId,
  type McpAppToolInfo,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import type { McpAppReference } from "@t3tools/shared/mcpApp";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

type Card = {
  readonly environmentId: EnvironmentId;
  readonly conversationThreadId: ThreadId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly app: McpAppReference;
};

function cardKey({ environmentId, conversationThreadId, threadId, itemId, app }: Card) {
  return JSON.stringify([
    environmentId,
    conversationThreadId,
    threadId,
    itemId,
    app.attachmentId,
    app.server,
    app.tool,
    app.resourceUri,
  ]);
}

type ToolRequest = {
  readonly name: string;
  readonly title: string;
  readonly args: Record<string, unknown>;
  readonly respond: (choice: "deny" | "once" | "repeat") => void;
};

export type McpAppToolReview = {
  readonly request: ToolRequest | undefined;
  readonly allowed: { readonly title: string; readonly revoke: () => void } | undefined;
};

function createToolReviews() {
  // Retain one exact request per card, up to 16 MiB of arguments at the bridge's 256 KiB limit.
  const MAX_APPROVED_CARDS = 64;
  const grants = new Map<string, { title: string; key: string }>();
  const remember = (card: string, title: string, key: string) => {
    grants.delete(card);
    grants.set(card, { title, key });
    if (grants.size > MAX_APPROVED_CARDS) {
      const oldest = grants.keys().next().value;
      if (oldest !== undefined) grants.delete(oldest);
    }
  };
  return (readCard: () => Card, display: (review: McpAppToolReview | null) => void) => {
    const card = cardKey(readCard());
    const pending = new Map<ToolRequest, { key: string; resolve: (approved: boolean) => void }>();
    const publish = () => {
      const grant = grants.get(card);
      const request = pending.keys().next().value;
      if (!request && !grant) return display(null);
      display({
        request,
        allowed: grant && {
          title: grant.title,
          revoke: () => {
            if (grants.get(card) === grant) grants.delete(card);
            publish();
          },
        },
      });
    };
    if (grants.has(card)) publish();
    return {
      request(name: string, args: Record<string, unknown>, info: McpAppToolInfo) {
        if (info.canApproveRepeats !== true) return undefined;
        if (cardKey(readCard()) !== card) return Promise.resolve(false);
        const title = info.title ?? name;
        const key = JSON.stringify([name, title, args]);
        if (grants.get(card)?.key === key) return Promise.resolve(true);
        return new Promise<boolean>((resolve) => {
          const request: ToolRequest = {
            name,
            title,
            args,
            respond(choice) {
              if (!pending.delete(request)) return;
              const approved = choice !== "deny" && cardKey(readCard()) === card;
              resolve(approved);
              if (approved && choice === "repeat") {
                remember(card, title, key);
                for (const [other, entry] of pending) {
                  if (entry.key !== key) continue;
                  pending.delete(other);
                  entry.resolve(true);
                }
              }
              publish();
            },
          };
          pending.set(request, { key, resolve });
          if (pending.size === 1) publish();
        });
      },
      dispose() {
        for (const entry of pending.values()) entry.resolve(false);
        pending.clear();
        display(null);
      },
    };
  };
}

export function createMcpAppEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    attachToolReviews: createToolReviews(),
    callTool: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:call-tool",
      tag: WS_METHODS.mcpAppsCallTool,
    }),
    toolInfo: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:tool-info",
      tag: WS_METHODS.mcpAppsToolInfo,
    }),
    /** The tool definition an app reads from its host context. */
    toolInfoQuery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mcp-apps:tool-info",
      tag: WS_METHODS.mcpAppsToolInfo,
    }),
    readResource: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:read-resource",
      tag: WS_METHODS.mcpAppsReadResource,
    }),
    updateModelContext: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:update-model-context",
      tag: WS_METHODS.mcpAppsUpdateModelContext,
    }),
  };
}
