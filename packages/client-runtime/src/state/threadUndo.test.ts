import { describe, expect, it } from "vite-plus/test";

import * as ThreadUndo from "./threadUndo.ts";

describe("offerUndoOnceShown", () => {
  it("offers a batch before the replies and drops a thread the server then refuses", async () => {
    const reply = Promise.withResolvers<boolean>();
    const offers: string[][] = [];
    const firstOffer = Promise.withResolvers<void>();
    const entries = [Promise.resolve(true), reply.promise].map((succeeded, index) => {
      const threadKey = `batch-${index}`;
      return {
        claim: ThreadUndo.begin("settle", threadKey),
        sent: { kind: "settle" as const, threadKey, succeeded },
        shown: Promise.resolve(true),
      };
    });

    const done = ThreadUndo.offerUndoOnceShown(entries, (offered) => {
      offers.push(
        offered.filter(({ claim }) => claim.isCurrent()).map(({ sent }) => sent.threadKey),
      );
      firstOffer.resolve();
    });
    await firstOffer.promise;
    expect(offers).toEqual([["batch-0", "batch-1"]]);

    const undo = ThreadUndo.canUndoOnceSaved(entries[1]!.sent);
    reply.resolve(false);

    expect(await undo).toBe(false);
    expect(await done).toEqual([entries[0]]);
    expect(offers).toEqual([["batch-0", "batch-1"], ["batch-0"]]);
  });
});
