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
import { McpAppHostRefusal } from "../mcpApps/host.ts";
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

type ToolDecision = "confirmed" | "reused" | "declined";

export function createToolReviews() {
  // Retain one exact request per card, up to 16 MiB of arguments at the bridge's 256 KiB limit.
  const MAX_APPROVED_CARDS = 64;
  const grants = new Map<string, { title: string; key: string }>();
  const listeners = new Set<(card: string) => void>();
  const refresh = (card: string) => {
    for (const listener of listeners) listener(card);
  };
  const remember = (card: string, title: string, key: string) => {
    grants.delete(card);
    grants.set(card, { title, key });
    if (grants.size > MAX_APPROVED_CARDS) {
      const oldest = grants.keys().next().value;
      if (oldest !== undefined) {
        grants.delete(oldest);
        refresh(oldest);
      }
    }
    refresh(card);
  };
  return (readCard: () => Card, display: (review: McpAppToolReview | null) => void) => {
    const card = cardKey(readCard());
    const pending = new Map<
      ToolRequest,
      { key: string; resolve: (decision: ToolDecision) => void }
    >();
    const publish = (changed = card) => {
      if (changed !== card) return;
      const grant = grants.get(card);
      if (grant && cardKey(readCard()) === card) {
        for (const [request, entry] of pending) {
          if (entry.key !== grant.key) continue;
          pending.delete(request);
          entry.resolve("reused");
        }
      }
      const request = pending.keys().next().value;
      if (!request && !grant) return display(null);
      display({
        request,
        allowed: grant && {
          title: grant.title,
          revoke: () => {
            if (grants.get(card) !== grant) return;
            grants.delete(card);
            refresh(card);
          },
        },
      });
    };
    listeners.add(publish);
    if (grants.has(card)) publish();

    const review = (
      name: string,
      title: string,
      args: Record<string, unknown>,
    ): Promise<ToolDecision> => {
      if (cardKey(readCard()) !== card) return Promise.resolve("declined");
      const key = JSON.stringify([name, title, args]);
      if (grants.get(card)?.key === key) return Promise.resolve("reused");
      return new Promise((resolve) => {
        const request: ToolRequest = {
          name,
          title,
          args,
          respond(choice) {
            if (!pending.delete(request)) return;
            const approved = choice !== "deny" && cardKey(readCard()) === card;
            resolve(approved ? "confirmed" : "declined");
            if (approved && choice === "repeat") remember(card, title, key);
            else publish();
          },
        };
        pending.set(request, { key, resolve });
        if (pending.size === 1) publish();
      });
    };
    return {
      async authorize(
        name: string,
        args: Record<string, unknown>,
        info: McpAppToolInfo,
        confirm: () => Promise<boolean>,
      ) {
        if (!info.callable)
          throw new McpAppHostRefusal({ message: "This app cannot call that tool." });
        const call = { name, arguments: args };
        if (info.readOnly) return call;
        const title = info.title ?? name;
        if (info.canApproveRepeats === true) {
          const decision = await review(name, title, args);
          if (decision === "confirmed") return call;
          if (decision === "reused") return { ...call, repeatApprovalTitle: title };
        } else if (await confirm()) {
          return call;
        }
        throw new McpAppHostRefusal({ message: "Declined by the user." });
      },
      dispose() {
        if (!listeners.delete(publish)) return;
        for (const entry of pending.values()) entry.resolve("declined");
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
