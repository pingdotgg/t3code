import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createToolReviews, type McpAppToolReview } from "./mcpApps.ts";

const SAVE = { callable: true, readOnly: false, canApproveRepeats: true, title: "Save view" };

function openCard(attach: ReturnType<typeof createToolReviews>, conversation = "thread") {
  const shown: { review: McpAppToolReview | null } = { review: null };
  const confirm = vi.fn(async () => true);
  const reviews = attach(
    () => ({
      environmentId: EnvironmentId.make("environment"),
      conversationThreadId: ThreadId.make(conversation),
      threadId: ThreadId.make("thread"),
      itemId: TurnItemId.make("item"),
      app: { attachmentId: "app", server: "Demo", tool: "show", resourceUri: "ui://demo/app" },
    }),
    (review) => {
      shown.review = review;
    },
  );
  return {
    shown,
    confirm,
    dispose: reviews.dispose,
    save: (session: string, info: Parameters<typeof reviews.authorize>[2] = SAVE) =>
      reviews.authorize("save", { session }, info, confirm),
  };
}

const fresh = (session: string) => ({ name: "save", arguments: { session } });
const reused = (session: string) => ({ ...fresh(session), repeatApprovalTitle: "Save view" });

describe("MCP app tool reviews", () => {
  it("repeats only the approved arguments, on the same card and conversation, until revoked", async () => {
    const attach = createToolReviews();
    const first = openCard(attach);
    const save = first.save("a");
    expect(first.shown.review?.request?.args).toEqual({ session: "a" });
    first.shown.review?.request?.respond("repeat");
    await expect(save).resolves.toEqual(fresh("a"));
    first.dispose();

    const reopened = openCard(attach);
    await expect(reopened.save("a")).resolves.toEqual(reused("a"));

    const changed = reopened.save("b");
    reopened.shown.review?.request?.respond("deny");
    await expect(changed).rejects.toThrow("Declined by the user.");

    const fork = openCard(attach, "fork");
    const forked = fork.save("a");
    fork.shown.review?.request?.respond("once");
    await expect(forked).resolves.toEqual(fresh("a"));
    const again = fork.save("a");
    expect(fork.shown.review?.request).toBeDefined();
    fork.dispose();
    await expect(again).rejects.toThrow("Declined by the user.");

    // The same card can be mounted twice, inline and full screen.
    const mirror = openCard(attach);
    mirror.shown.review?.allowed?.revoke();
    expect(reopened.shown.review).toBeNull();
    const revoked = reopened.save("a");
    expect(reopened.shown.review?.request).toBeDefined();
    reopened.dispose();
    await expect(revoked).rejects.toThrow("Declined by the user.");
    expect(reopened.confirm).not.toHaveBeenCalled();
  });

  it("confirms every write the server does not offer repeats for", async () => {
    const card = openCard(createToolReviews());
    const info = { callable: true, readOnly: false };
    await expect(card.save("a", info)).resolves.toEqual(fresh("a"));
    await expect(card.save("a", info)).resolves.toEqual(fresh("a"));
    expect(card.confirm).toHaveBeenCalledTimes(2);
    card.confirm.mockResolvedValueOnce(false);
    await expect(card.save("a", info)).rejects.toThrow("Declined by the user.");
  });
});
