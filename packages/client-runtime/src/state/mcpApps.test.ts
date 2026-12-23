import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createToolReviews, type McpAppToolReview } from "./mcpApps.ts";

const SAVE = { callable: true, readOnly: false, canApproveRepeats: true, title: "Save view" };

function openCard(attach: ReturnType<typeof createToolReviews>, conversation = "thread") {
  const shown: { review: McpAppToolReview | null } = { review: null };
  const confirm = vi.fn(async () => true);
  const shows = { conversation };
  const reviews = attach(
    () => ({
      environmentId: EnvironmentId.make("environment"),
      conversationThreadId: ThreadId.make(shows.conversation),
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
    moveTo: (next: string) => {
      shows.conversation = next;
      reviews.syncCard();
    },
    save: (session: string, info: Parameters<typeof reviews.authorize>[2] = SAVE) =>
      reviews.authorize("save", { session }, info, confirm),
  };
}

const fresh = (session: string) => ({ name: "save", arguments: { session } });
const reused = (session: string) => ({ ...fresh(session), repeatApprovalTitle: "Save view" });

describe("MCP app tool reviews", () => {
  it("runs the approved tool with any arguments, on that card and conversation, until revoked", async () => {
    const attach = createToolReviews();
    const first = openCard(attach);
    const save = first.save("a");
    expect(first.shown.review?.request?.args).toEqual({ session: "a" });
    first.shown.review?.request?.respond("repeat");
    await expect(save).resolves.toEqual(fresh("a"));
    await expect(first.save("b")).resolves.toEqual(reused("b"));

    const renamed = first.save("b", { ...SAVE, title: "Publish" });
    first.shown.review?.request?.respond("deny");
    await expect(renamed).rejects.toThrow("Declined by the user.");
    first.dispose();

    const reopened = openCard(attach);
    await expect(reopened.save("a")).resolves.toEqual(reused("a"));

    // The card can stay mounted while the chat moves to a fork and back.
    reopened.moveTo("fork");
    expect(reopened.shown.review).toBeNull();
    const forked = reopened.save("a");
    reopened.shown.review?.request?.respond("once");
    await expect(forked).resolves.toEqual(fresh("a"));
    // A request left waiting in the fork must not run on the thread's approval.
    const left = reopened.save("b");
    reopened.moveTo("thread");
    await expect(left).rejects.toThrow("Declined by the user.");
    expect(reopened.shown.review?.allowed?.title).toBe("Save view");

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

  it("keeps only the shown and the newest save waiting, so edits cannot fill the host's request slots", async () => {
    const card = openCard(createToolReviews());
    const shown = card.save("0");
    const replaced = Promise.allSettled(
      Array.from({ length: 16 }, (_, n) => card.save(`${n + 1}`)),
    );
    const newest = card.save("newest");
    for (const save of await replaced) {
      expect(save).toMatchObject({
        status: "rejected",
        reason: { message: "Replaced by a newer request." },
      });
    }
    expect(card.shown.review?.request?.args).toEqual({ session: "0" });
    card.shown.review?.request?.respond("repeat");
    await expect(shown).resolves.toEqual(fresh("0"));
    await expect(newest).resolves.toEqual(reused("newest"));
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
