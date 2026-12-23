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

type ToolDecision = "confirmed" | "reused" | "declined" | "replaced";

type Grant = { readonly name: string; readonly title: string };

const sameTool = (left: Grant, right: Grant) =>
  left.name === right.name && left.title === right.title;

export function createToolReviews() {
  const MAX_APPROVED_CARDS = 64;
  const grants = new Map<string, Grant>();
  const listeners = new Set<(card: string) => void>();
  const refresh = (card: string) => {
    for (const listener of listeners) listener(card);
  };
  const remember = (card: string, grant: Grant) => {
    grants.delete(card);
    grants.set(card, grant);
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
    let card = cardKey(readCard());
    const pending = new Map<ToolRequest, (decision: ToolDecision) => void>();
    const settle = (request: ToolRequest, decision: ToolDecision) => {
      const resolve = pending.get(request);
      pending.delete(request);
      resolve?.(decision);
    };
    const publish = (changed = card) => {
      if (changed !== card) return;
      const grant = grants.get(card);
      if (grant) {
        for (const request of pending.keys()) {
          if (sameTool(request, grant)) settle(request, "reused");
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
    const declineAll = () => {
      for (const request of pending.keys()) settle(request, "declined");
    };
    // A mounted card can move between a thread and its fork. Neither its approval nor a
    // request still waiting may carry over.
    const syncCard = () => {
      const next = cardKey(readCard());
      if (next === card) return;
      declineAll();
      card = next;
      publish();
    };
    listeners.add(publish);
    if (grants.has(card)) publish();

    const review = (
      name: string,
      title: string,
      args: Record<string, unknown>,
    ): Promise<ToolDecision> => {
      syncCard();
      const grant = grants.get(card);
      if (grant && sameTool(grant, { name, title })) return Promise.resolve("reused");
      return new Promise((resolve) => {
        const request: ToolRequest = {
          name,
          title,
          args,
          respond(choice) {
            syncCard();
            if (!pending.has(request)) return;
            settle(request, choice === "deny" ? "declined" : "confirmed");
            if (choice === "repeat") remember(card, { name, title });
            else publish();
          },
        };
        // Waiting calls hold the host's request slots. Keep the one on screen, which may be
        // open for review, and only the newest call to each tool behind it.
        const [, ...waiting] = pending.keys();
        for (const older of waiting) {
          if (sameTool(older, request)) settle(older, "replaced");
        }
        pending.set(request, resolve);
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
          if (decision === "replaced")
            throw new McpAppHostRefusal({ message: "Replaced by a newer request." });
        } else if (await confirm()) {
          return call;
        }
        throw new McpAppHostRefusal({ message: "Declined by the user." });
      },
      syncCard,
      dispose() {
        if (!listeners.delete(publish)) return;
        declineAll();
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
