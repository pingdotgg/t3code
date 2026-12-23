import type { McpAppToolInfo } from "@t3tools/contracts";

export type McpAppToolAnswer = "deny" | "once" | "always";

// Oldest answers go first, so a long session cannot grow the set without bound.
const MAX_REMEMBERED = 256;

/**
 * Decides whether a card's tool call may run. An "always" answer is kept in memory for that
 * tool on that card in that conversation, and only where the server says repeats may be approved.
 */
export function createMcpAppToolApprovals() {
  const remembered = new Set<string>();
  const asking = new Map<string, Promise<unknown>>();

  return {
    approve: async (input: {
      readonly card: {
        readonly environmentId: string;
        readonly conversationThreadId: string;
        readonly itemId: string;
      };
      readonly name: string;
      readonly info: Pick<McpAppToolInfo, "readOnly" | "canApproveRepeats" | "title">;
      readonly ask: (canRemember: boolean) => Promise<McpAppToolAnswer>;
    }): Promise<boolean> => {
      const { card, info } = input;
      if (info.readOnly) return true;
      if (info.canApproveRepeats !== true) return (await input.ask(false)) !== "deny";
      // The title is what the user was shown, so a renamed tool is asked about again.
      const key = JSON.stringify([
        card.environmentId,
        card.conversationThreadId,
        card.itemId,
        input.name,
        info.title,
      ]);
      // Calls that queue behind an open question reuse an "always" answer instead of asking again.
      for (;;) {
        if (remembered.has(key)) return true;
        const open = asking.get(key);
        if (open === undefined) break;
        await open;
      }
      const decision = input
        .ask(true)
        .then((answer) => {
          if (answer === "always") {
            remembered.add(key);
            if (remembered.size > MAX_REMEMBERED) {
              for (const oldest of remembered) {
                remembered.delete(oldest);
                break;
              }
            }
          }
          return answer !== "deny";
        })
        .finally(() => asking.delete(key));
      asking.set(
        key,
        decision.catch(() => undefined),
      );
      return decision;
    },
  };
}

export const mcpAppToolApprovals = createMcpAppToolApprovals();
