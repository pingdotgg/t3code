import {
  EnvironmentId,
  type ExternalBrowserHostSummary,
  type ExternalBrowserStateSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { previewEnvironment } from "~/state/preview";
import { render } from "../../../test/render";
import { ExternalBrowserBanner } from "./ExternalBrowserBanner";

const environmentId = EnvironmentId.make("env-local");
const threadId = ThreadId.make("thread-a");
const threadRef = { environmentId, threadId };

const state = vi.hoisted(() => ({
  snapshot: null as ExternalBrowserStateSnapshot | null,
  bindThread: vi.fn(),
  resolveOriginApproval: vi.fn(),
}));

vi.mock(import("~/state/preview"), async (original) => ({
  ...(await original()),
  useExternalBrowserSnapshot: (() => state.snapshot) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) =>
    command === previewEnvironment.externalBrowserBindThread
      ? state.bindThread
      : command === previewEnvironment.externalBrowserResolveOriginApproval
        ? state.resolveOriginApproval
        : vi.fn()) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
}));

const workBrowser: ExternalBrowserHostSummary = {
  clientId: "work",
  sessionId: "session-work",
  label: "Work Chrome",
  browserName: "Chrome",
  os: "macOS",
  loopbackShared: true,
  paused: false,
  connectedAt: "2026-12-01T00:00:00.000Z",
  tabs: [
    {
      tabId: "ext:work:1",
      threadId,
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

function setup(snapshot: ExternalBrowserStateSnapshot) {
  state.snapshot = snapshot;
  state.bindThread.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.resolveOriginApproval.mockReset().mockResolvedValue(AsyncResult.success(undefined));
}

describe("ExternalBrowserBanner", () => {
  it("lets the user allow a site the agent wants to open in their browser", async () => {
    setup({ hosts: [workBrowser], threadBindings: [{ threadId, clientId: "work" }] });
    await using screen = await render(<ExternalBrowserBanner threadRef={threadRef} />);

    await expect.element(screen.getByText("Work Chrome")).toBeVisible();
    await expect.element(screen.getByText("https://staging.example.com")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));

    expect(state.resolveOriginApproval).toHaveBeenCalledWith({
      environmentId,
      input: { clientId: "work", approvalId: "approval-1", decision: "allow-thread" },
    });
  });

  it("returns a thread bound to an offline browser to the built-in preview", async () => {
    setup({ hosts: [], threadBindings: [{ threadId, clientId: "work" }] });
    await using screen = await render(<ExternalBrowserBanner threadRef={threadRef} />);

    await userEvent.click(screen.getByRole("button", { name: "Unbind" }));

    expect(state.bindThread).toHaveBeenCalledWith({
      environmentId,
      input: { threadId, clientId: null },
    });
  });
});
