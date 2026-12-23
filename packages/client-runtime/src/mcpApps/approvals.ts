import type { McpAppToolInfo } from "@t3tools/contracts";

export type McpAppToolAnswer = "deny" | "once" | "always";

/**
 * "reused" means no question was asked for this call: the server must check at dispatch that the
 * earlier answer still applies (`repeatApprovalTitle`).
 */
export type McpAppToolApproval = "denied" | "answered" | "reused";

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
    }): Promise<McpAppToolApproval> => {
      const { card, info } = input;
      if (info.readOnly) return "answered";
      if (info.canApproveRepeats !== true) {
        return (await input.ask(false)) === "deny" ? "denied" : "answered";
      }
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
        if (remembered.has(key)) return "reused";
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
          return answer === "deny" ? ("denied" as const) : ("answered" as const);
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

export interface McpAppToolReview {
  readonly title: string;
  readonly detail: string;
  readonly answer: (answer: McpAppToolAnswer) => void;
}

/**
 * Shows one card's questions one at a time through `show`, which the card renders over the app so
 * it cannot be edited, and so cannot queue more saves, until the user answers. `close` denies the
 * open question and every later one.
 */
export function createMcpAppToolReviews(show: (review: McpAppToolReview | null) => void) {
  let last: Promise<unknown> = Promise.resolve();
  let open: McpAppToolReview | undefined;
  let closed = false;
  return {
    ask: (title: string, detail: string): Promise<McpAppToolAnswer> => {
      const next = last.then(
        () =>
          new Promise<McpAppToolAnswer>((resolve) => {
            if (closed) {
              resolve("deny");
              return;
            }
            const review: McpAppToolReview = {
              title,
              detail,
              answer: (answer) => {
                if (open !== review) return;
                open = undefined;
                show(null);
                resolve(answer);
              },
            };
            open = review;
            show(review);
          }),
      );
      last = next;
      return next;
    },
    close: () => {
      closed = true;
      open?.answer("deny");
    },
  };
}

export const mcpAppToolApprovals = createMcpAppToolApprovals();
