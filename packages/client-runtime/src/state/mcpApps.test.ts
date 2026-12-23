import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { McpAppToolInfo } from "@t3tools/contracts/mcpApps";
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
    save: (session: string, info: McpAppToolInfo | Promise<McpAppToolInfo> = SAVE) =>
      reviews.authorize("save", { session }, async () => info, confirm),
  };
}

const lookedUp = async () => {
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
};
const fresh = (session: string) => ({ name: "save", arguments: { session } });
const reused = (session: string) => ({ ...fresh(session), repeatApprovalTitle: "Save view" });

describe("MCP app tool reviews", () => {
  it("runs the approved tool with any arguments, on that card and conversation, until revoked", async () => {
    const attach = createToolReviews();
    const first = openCard(attach);
    const save = first.save("a");
    await lookedUp();
    expect(first.shown.review?.request?.args).toEqual({ session: "a" });
    first.shown.review?.request?.respond("repeat");
    await expect(save).resolves.toEqual(fresh("a"));
    await expect(first.save("b")).resolves.toEqual(reused("b"));

    const renamed = first.save("b", { ...SAVE, title: "Publish" });
    await lookedUp();
    first.shown.review?.request?.respond("deny");
    await expect(renamed).rejects.toThrow("Declined by the user.");
    first.dispose();

    const reopened = openCard(attach);
    await expect(reopened.save("a")).resolves.toEqual(reused("a"));

    // The card can stay mounted while the chat moves to a fork and back.
    reopened.moveTo("fork");
    expect(reopened.shown.review).toBeNull();
    const forked = reopened.save("a");
    await lookedUp();
    reopened.shown.review?.request?.respond("once");
    await expect(forked).resolves.toEqual(fresh("a"));
    // A request left waiting in the fork must not run on the thread's approval.
    const left = reopened.save("b");
    await lookedUp();
    reopened.moveTo("thread");
    await expect(left).rejects.toThrow("Declined by the user.");
    expect(reopened.shown.review?.allowed?.title).toBe("Save view");

    // Nor may one whose tool lookup was still running when the chat moved.
    reopened.moveTo("fork");
    const lookup = Promise.withResolvers<McpAppToolInfo>();
    const late = reopened.save("c", lookup.promise);
    reopened.moveTo("thread");
    lookup.resolve(SAVE);
    await expect(late).rejects.toThrow("Declined by the user.");

    // The same card can be mounted twice, inline and full screen.
    const mirror = openCard(attach);
    mirror.shown.review?.allowed?.revoke();
    expect(reopened.shown.review).toBeNull();
    const revoked = reopened.save("a");
    await lookedUp();
    expect(reopened.shown.review?.request).toBeDefined();
    reopened.dispose();
    await expect(revoked).rejects.toThrow("Declined by the user.");
    expect(reopened.confirm).not.toHaveBeenCalled();
  });

  it("shows every waiting write for its own decision, and runs them all once repeats are allowed", async () => {
    const card = openCard(createToolReviews());
    const writes = ["a", "b", "c", "d"].map((record) => card.save(record));
    await lookedUp();
    card.shown.review?.request?.respond("once");
    expect(card.shown.review?.request?.args).toEqual({ session: "b" });
    card.shown.review?.request?.respond("repeat");
    await expect(Promise.all(writes)).resolves.toEqual([
      fresh("a"),
      fresh("b"),
      reused("c"),
      reused("d"),
    ]);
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
