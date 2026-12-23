import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";

import { render } from "../../../test/render";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { usePopoutStore } from "~/popout/popoutStore";
import { hostRightPanel, useRightPanelStore } from "~/rightPanelStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import {
  dismissFilePreviewDialog,
  FilePreviewDialogHost,
  openFileLinkFromChat,
} from "./FilePreviewDialog";

vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));
vi.mock("./FilePreviewPanel", () => ({
  default: (props: { readonly relativePath: string; readonly revealLine: number | null }) => (
    <p>{`${props.relativePath}:${props.revealLine ?? "top"}`}</p>
  ),
}));

const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread-file-dialog"));
const panel = () => useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)];

const workspace = {
  detailRef: null,
  visit: { threadKey: null, visit: 0, revision: "", awaitsBaseline: false, baseline: null },
};

const renderHost = () => {
  useRightPanelStore.setState({ byThreadKey: {} });
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  return render(
    <AppAtomRegistryProvider>
      {["one.ts", "two.ts"].map((file) => (
        <button
          key={file}
          type="button"
          onClick={() => openFileLinkFromChat(threadRef, file, undefined)}
        >
          {file}
        </button>
      ))}
      <FilePreviewDialogHost
        threadRef={threadRef}
        workspaceRoot="/repo"
        projectName="repo"
        projectId={undefined}
        composerDraftTarget={threadRef}
        keybindings={[]}
        availableEditors={[]}
        pendingSurfaceIds={new Set()}
        onPendingChange={() => {}}
        workspace={workspace}
        filesHead={null}
      />
    </AppAtomRegistryProvider>,
  );
};

describe("FilePreviewDialogHost", () => {
  it("opens a file link over the chat and moves it to the panel on request", async () => {
    await using _screen = await renderHost();
    openFileLinkFromChat(threadRef, "src/app.ts", 12);

    await expect.element(page.getByText("src/app.ts:12")).toBeVisible();
    expect(panel()).toBeUndefined();

    await userEvent.click(page.getByRole("button", { name: "Open in panel" }));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(panel()).toMatchObject({
      isOpen: true,
      surfaces: [{ kind: "file", relativePath: "src/app.ts", revealLine: 12 }],
    });
  });

  it("closes on Escape and when an action moves on to the message box", async () => {
    await using _screen = await renderHost();
    for (const close of [() => userEvent.keyboard("{Escape}"), dismissFilePreviewDialog]) {
      openFileLinkFromChat(threadRef, "README.md", undefined);
      await expect.element(page.getByText("README.md:top")).toBeVisible();
      await close();
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    }
    expect(panel()).toBeUndefined();
  });

  it("opens folders, and every link once the panel is chosen, in the side panel", async () => {
    await using _screen = await renderHost();
    openFileLinkFromChat(threadRef, "src/", undefined);
    expect(panel()?.isOpen).toBe(true);

    useRightPanelStore.setState({ byThreadKey: {} });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fileLinkOpenTarget: "panel" });
    openFileLinkFromChat(threadRef, "src/app.ts", 3);
    expect(panel()?.surfaces).toMatchObject([{ relativePath: "src/app.ts", revealLine: 3 }]);
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });

  it("returns focus to the link that opened the dialog each time", async () => {
    await using _screen = await renderHost();
    for (const file of ["one.ts", "two.ts"]) {
      const link = page.getByRole("button", { name: file });
      await userEvent.click(link);
      await expect.element(page.getByText(`${file}:top`)).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect.element(link).toHaveFocus();
    }
  });

  it("opens a side chat's links in the panel while the panel has its own window", async () => {
    await using _screen = await renderHost();
    const sideChat = scopeThreadRef(threadRef.environmentId, ThreadId.make("side-chat"));
    using _host = { [Symbol.dispose]: hostRightPanel(sideChat, threadRef) };
    const { rightPanel } = usePopoutStore.getState();
    using _popout = { [Symbol.dispose]: () => usePopoutStore.setState({ rightPanel }) };
    usePopoutStore.setState({ rightPanel: { ...rightPanel, open: true, pinnedRef: threadRef } });

    openFileLinkFromChat(sideChat, "src/app.ts", 3);
    expect(panel()?.surfaces).toMatchObject([{ relativePath: "src/app.ts", revealLine: 3 }]);
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });
});
