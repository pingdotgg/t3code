import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";

import { endedSessionOpener } from "./PreviewMiniPlayer.ts";

const session = (tabId: string, openerTabId?: string) =>
  ({
    threadId: ThreadId.make("thread-mini"),
    tabId,
    navStatus: { _tag: "Success", url: `http://localhost:5173/${tabId}`, title: tabId },
    canGoBack: false,
    canGoForward: false,
    runtime: "server",
    updatedAt: "2026-12-02T00:00:00.000Z",
    ...(openerTabId === undefined ? {} : { openerTabId }),
  }) as const;

it("a floating popup whose session ends hands over to its opener while that is still open", () => {
  const open = { opener: session("opener"), popup: session("popup", "opener") };
  assert.isUndefined(endedSessionOpener(open, open, "popup"));
  assert.strictEqual(endedSessionOpener(open, { opener: open.opener }, "popup"), "opener");
  assert.isNull(endedSessionOpener(open, {}, "popup"));
  assert.isNull(endedSessionOpener(open, { popup: open.popup }, "opener"));
});
