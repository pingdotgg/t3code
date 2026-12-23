import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopPreviewBridge, DesktopPreviewTabState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";

import { readThreadPreviewState, resetPreviewStateForTests } from "~/previewStateStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { usePreviewBridge } from "./usePreviewBridge";

const threadRef = scopeThreadRef(EnvironmentId.make("env-bridge"), ThreadId.make("thread-bridge"));

function Bridge({ bridge }: { bridge: Pick<DesktopPreviewBridge, "onStateChange"> }) {
  usePreviewBridge({
    threadRef,
    tabId: "tab_a",
    runtimeTabId: "runtime_a",
    serverDriven: true,
    bridge,
  });
  return null;
}

const audible: DesktopPreviewTabState = {
  tabId: "runtime_a",
  webContentsId: 1,
  navStatus: { kind: "Success", url: "https://example.com/", title: "Example" },
  canGoBack: false,
  canGoForward: false,
  zoomFactor: 1,
  pictureInPicture: false,
  colorScheme: "system",
  audioMuted: false,
  audible: true,
  controller: "none",
  capturing: false,
  viewerSize: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("usePreviewBridge", () => {
  it("drops a tab's desktop state when its guest is torn down", async () => {
    const listeners = new Set<Parameters<DesktopPreviewBridge["onStateChange"]>[0]>();
    const bridge: Pick<DesktopPreviewBridge, "onStateChange"> = {
      onStateChange: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    resetPreviewStateForTests();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Bridge bridge={bridge} />
      </AppAtomRegistryProvider>,
    );
    await act(() => listeners.forEach((listener) => listener("runtime_a", audible)));
    expect(readThreadPreviewState(threadRef).desktopByTabId.tab_a?.audible).toBe(true);

    await screen.unmount();
    expect(readThreadPreviewState(threadRef).desktopByTabId.tab_a).toBeUndefined();
  });
});
