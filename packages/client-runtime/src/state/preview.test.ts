import {
  type ExternalBrowserHostSummary,
  type ExternalBrowserStateSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { externalBrowserThreadState } from "./preview.ts";

const threadId = ThreadId.make("thread-a");
const otherThreadId = ThreadId.make("thread-b");

const host = (clientId: string): ExternalBrowserHostSummary => ({
  clientId,
  sessionId: `session-${clientId}`,
  label: `Browser ${clientId}`,
  browserName: "Chrome",
  os: "macOS",
  loopbackShared: true,
  paused: false,
  connectedAt: "2026-12-01T00:00:00.000Z",
  tabs: [
    {
      tabId: `ext:${clientId}:1`,
      threadId,
      url: "https://a.test/",
      title: "A",
      active: true,
      visible: true,
    },
    {
      tabId: `ext:${clientId}:2`,
      threadId: otherThreadId,
      url: "https://b.test/",
      title: "B",
      active: false,
      visible: true,
    },
  ],
  pendingApprovals: [
    {
      approvalId: `approval-${clientId}-a`,
      clientId,
      threadId,
      tabId: `ext:${clientId}:1`,
      origin: "https://a.test",
      url: "https://a.test/",
      requestedAt: "2026-12-01T00:00:01.000Z",
    },
    {
      approvalId: `approval-${clientId}-b`,
      clientId,
      threadId: otherThreadId,
      tabId: `ext:${clientId}:2`,
      origin: "https://b.test",
      url: "https://b.test/",
      requestedAt: "2026-12-01T00:00:02.000Z",
    },
  ],
});

describe("externalBrowserThreadState", () => {
  it("shows a thread its own browser, tabs and approvals, and an offline browser it can leave", () => {
    const live: ExternalBrowserStateSnapshot = {
      hosts: [host("work"), host("home")],
      threadBindings: [{ threadId, clientId: "work" }],
    };
    const bound = externalBrowserThreadState(live, threadId);
    expect(bound.clientId).toBe("work");
    expect(bound.host?.label).toBe("Browser work");
    expect(bound.offline).toBe(false);
    expect(bound.tabs.map((tab) => tab.tabId)).toEqual(["ext:work:1"]);
    expect(bound.pendingApprovals.map((approval) => approval.approvalId)).toEqual([
      "approval-work-a",
    ]);

    expect(externalBrowserThreadState(live, otherThreadId)).toMatchObject({
      clientId: null,
      host: null,
      offline: false,
    });

    const offline = externalBrowserThreadState(
      { hosts: [host("home")], threadBindings: [{ threadId, clientId: "work" }] },
      threadId,
    );
    expect(offline).toMatchObject({ clientId: "work", host: null, offline: true });
    expect(offline.tabs).toEqual([]);
    expect(offline.pendingApprovals).toEqual([]);

    expect(externalBrowserThreadState(null, threadId)).toMatchObject({
      clientId: null,
      offline: false,
    });
  });
});
