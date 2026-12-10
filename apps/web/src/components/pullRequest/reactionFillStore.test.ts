import { describe, expect, it } from "vite-plus/test";

import {
  ensureThreadReactionsFilled,
  filledCommentReactions,
  invalidateReactionFillForComment,
  overlayFilledReactions,
  subscribeReactionFills,
} from "./reactionFillStore";

const comment = (id: string, reactions?: ReadonlyArray<{ readonly content: string }>) => ({
  id,
  ...(reactions === undefined ? {} : { reactions }),
});

const page = (comments: ReadonlyArray<{ readonly id: string; readonly reactions?: unknown }>) =>
  Promise.resolve({
    comments: comments as never,
    hiddenCount: 0,
    nextCursor: null,
  });

const nextPublish = () =>
  new Promise<void>((resolve) => {
    const unsubscribe = subscribeReactionFills(() => {
      unsubscribe();
      resolve();
    });
  });

describe("reaction fill store", () => {
  it("fills a thread once and overlays the reactions onto reactionless comments", async () => {
    const threadId = "thread-1";
    const commentId = "comment1";
    let loads = 0;
    const load = () => {
      loads += 1;
      return page([
        {
          id: commentId,
          reactions: [{ content: "eyes", count: 1, actors: [], viewerHasReacted: false }],
        },
      ]);
    };
    const published = nextPublish();
    ensureThreadReactionsFilled(threadId, load);
    ensureThreadReactionsFilled(threadId, load);
    await published;
    expect(loads).toBe(1);
    expect(filledCommentReactions(commentId)).toEqual([
      { content: "eyes", count: 1, actors: [], viewerHasReacted: false },
    ]);

    const base = [comment(commentId), comment("other")];
    const overlaid = overlayFilledReactions(base);
    expect(overlaid[0]?.reactions).toEqual([
      { content: "eyes", count: 1, actors: [], viewerHasReacted: false },
    ]);
    expect(overlaid[1]?.reactions).toBeUndefined();
  });

  it("returns the input identity when no fill applies", () => {
    const base = [comment("never2")];
    expect(overlayFilledReactions(base)).toBe(base);
  });

  it("re-reads the thread after a reaction write invalidates it", async () => {
    const threadId = "thread-inv";
    const commentId = "comment-inv";
    let loads = 0;
    const load = () => {
      loads += 1;
      return page([{ id: commentId, reactions: [] }]);
    };
    let published = nextPublish();
    ensureThreadReactionsFilled(threadId, load);
    await published;
    expect(loads).toBe(1);

    invalidateReactionFillForComment(commentId);
    published = nextPublish();
    ensureThreadReactionsFilled(threadId, load);
    await published;
    expect(loads).toBe(2);
  });

  it("does not re-read a thread that already filled", async () => {
    const threadId = "thread-dedup";
    let loads = 0;
    const load = () => {
      loads += 1;
      return page([]);
    };
    const published = nextPublish();
    ensureThreadReactionsFilled(threadId, load);
    await published;
    // The dedupe is synchronous: a second pass for a filled thread never starts the read.
    ensureThreadReactionsFilled(threadId, load);
    expect(loads).toBe(1);
  });
});
