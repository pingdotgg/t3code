import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { describe, expect, it } from "vite-plus/test";

import { presentPreviewThread, unshownForcedReveals } from "./preview.ts";

const environmentId = EnvironmentId.make("environment-1");
const ref = { environmentId, threadId: ThreadId.make("thread-1") };
const host = { environmentId, threadId: ThreadId.make("thread-host") };

const session = (tabId: string, force: boolean | null): PreviewSessionSnapshot => ({
  threadId: ref.threadId,
  tabId,
  navStatus: { _tag: "Idle" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...(force === null ? {} : { revealRequest: { id: `request-${tabId}`, force } }),
});

describe("unshownForcedReveals", () => {
  const sessions = [session("forced", true), session("offered", false), session("plain", null)];

  it("declines only forced reveals, and only while nothing shows the thread", () => {
    const declined = [{ threadId: ref.threadId, tabId: "forced", requestId: "request-forced" }];
    expect(unshownForcedReveals(ref, sessions)).toEqual(declined);

    const first = presentPreviewThread(ref);
    const second = presentPreviewThread(ref);
    expect(unshownForcedReveals(ref, sessions)).toEqual([]);
    first();
    expect(unshownForcedReveals(ref, sessions)).toEqual([]);
    second();
    expect(unshownForcedReveals(ref, sessions)).toEqual(declined);
  });

  it("declines nothing while the thread's panel host is shown", () => {
    const release = presentPreviewThread(host);
    expect(unshownForcedReveals(ref, sessions, host)).toEqual([]);
    expect(unshownForcedReveals(ref, sessions)).toHaveLength(1);
    release();
    expect(unshownForcedReveals(ref, sessions, host)).toHaveLength(1);
  });
});
