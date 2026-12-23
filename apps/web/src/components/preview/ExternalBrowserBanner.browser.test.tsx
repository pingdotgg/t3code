import { externalBrowserThreadState } from "@t3tools/client-runtime/state/preview";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExternalBrowserHostSummary } from "@t3tools/contracts/externalBrowser";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ExternalBrowserApprovalList } from "./ExternalBrowserApprovals";
import { ExternalBrowserBannerView } from "./ExternalBrowserBanner";

const threadId = ThreadId.make("thread-a");

const workBrowser: ExternalBrowserHostSummary = {
  clientId: "work",
  sessionId: "session-work",
  label: "Work Chrome",
  browserName: "Chrome",
  os: "macOS",
  loopbackShared: true,
  connectedAt: "2026-12-01T00:00:00.000Z",
  tabs: [
    {
      tabId: "ext:work:1",
      threadId,
      handedOver: false,
      url: "https://staging.example.com/",
      title: "Staging",
      active: true,
      visible: true,
    },
  ],
  pendingApprovals: [
    {
      approvalId: "approval-1",
      clientId: "work",
      threadId,
      tabId: "ext:work:1",
      origin: "https://staging.example.com",
      url: "https://staging.example.com/",
      requestedAt: "2026-12-01T00:00:01.000Z",
    },
  ],
};

describe("external browser thread controls", () => {
  it("lets the user allow a site the agent wants to open before the thread has a browser", async () => {
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    const state = externalBrowserThreadState(
      { hosts: [workBrowser], threadBindings: [] },
      threadId,
    );
    await using screen = await render(
      <ExternalBrowserApprovalList
        approvals={state.pendingApprovals}
        canAnswer
        onAnswer={onAnswer}
      />,
    );

    await expect.element(screen.getByText("https://staging.example.com")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));

    expect(onAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: "work", approvalId: "approval-1" }),
      "allow-thread",
    );
  });

  it.each([
    { browser: "an online", hosts: [workBrowser] },
    { browser: "an offline", hosts: [] },
  ])("returns a thread bound to $browser browser to the built-in preview", async ({ hosts }) => {
    const onUseBuiltInPreview = vi.fn();
    const state = externalBrowserThreadState(
      { hosts, threadBindings: [{ threadId, clientId: "work" }] },
      threadId,
    );
    await using screen = await render(
      <ExternalBrowserBannerView
        state={state}
        canOperate
        onUseBuiltInPreview={onUseBuiltInPreview}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Use built-in preview" }));

    expect(onUseBuiltInPreview).toHaveBeenCalledOnce();
  });
});
