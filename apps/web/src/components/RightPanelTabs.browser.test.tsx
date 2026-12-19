import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import type { RightPanelSurface } from "~/rightPanelStore";
import { act, render } from "../../test/render";
import { RightPanelSurfaceContent } from "./chat/RightPanelSurfaceContent";
import { RightPanelTabs, type RightPanelTabsProps } from "./RightPanelTabs";
import { subscribePreviewAction } from "./preview/previewActionBus";

const navigateHistory = vi.hoisted(() => vi.fn());
const showContextMenu = vi.hoisted(() => vi.fn());
const filePanelProbe = vi.hoisted(() => ({
  mounts: 0,
  unmounts: 0,
  props: null as null | { relativePath: string | null; active?: boolean },
}));
vi.mock("../navigationHistory", () => ({ canNavigateHistory: () => true, navigateHistory }));
vi.mock(import("../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: () => ({ contextMenu: { show: showContextMenu } }) as never,
}));
vi.mock("./files/FilePreviewPanel", () => ({
  default: function MockFilePreviewPanel(props: { relativePath: string | null; active?: boolean }) {
    filePanelProbe.props = props;
    useEffect(() => {
      filePanelProbe.mounts += 1;
      return () => {
        filePanelProbe.unmounts += 1;
      };
    }, []);
    return <div data-testid="mock-file-panel">{props.relativePath}</div>;
  },
}));
vi.mock("./DiffPanel", () => ({
  default: function MockDiffPanel() {
    return <div data-testid="mock-diff-panel">Diff</div>;
  },
}));

const SIDE_CHAT_TITLE = "مراجعة صفحة الإعدادات قبل إطلاق النسخة الجديدة (v2)";
vi.mock(import("../state/threads"), async (original) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const sideChatShellAtom = EffectAtom.make(() => ({
    title: SIDE_CHAT_TITLE,
    lineage: { sideChat: true },
    runtime: null,
  }));
  const emptyShellAtom = EffectAtom.make(null);
  return {
    ...(await original()),
    environmentThreadShells: {
      quietThreadShellAtom: (ref: { readonly threadId: string }) =>
        ref.threadId === "side-chat-1" ? sideChatShellAtom : emptyShellAtom,
    } as never,
  };
});

const BROWSER_SURFACE: RightPanelSurface = {
  id: "browser:tab-1",
  kind: "preview",
  resourceId: "tab-1",
};
const DIFF_SURFACE: RightPanelSurface = { id: "diff", kind: "diff" };

function panel(
  activeSurface: RightPanelSurface,
  surfaces: RightPanelSurface[] = [BROWSER_SURFACE, DIFF_SURFACE],
  overrides: Partial<RightPanelTabsProps> = {},
) {
  const noop = () => {};
  const props: RightPanelTabsProps = {
    mode: "inline",
    keybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: true,
      isWeb: true,
      isDesktop: false,
    }),
    surfaces,
    environmentId: EnvironmentId.make("environment-local"),
    activeSurfaceId: activeSurface.id,
    pendingSurfaceIds: new Set(),
    previewSessions: {},
    desktopByTabId: {},
    terminalLabelsById: new Map(),
    onActivate: noop,
    onCloseSurface: noop,
    onCloseSelectedSurfaces: noop,
    onCloseOtherSurfaces: noop,
    onCloseSurfacesToRight: noop,
    onCloseAllSurfaces: noop,
    onCopyFilePath: noop,
    onAddBrowser: noop,
    onAddBrowserInProfile: noop,
    onAddTerminal: noop,
    onAddDiff: noop,
    onAddFiles: noop,
    onAddPullRequest: noop,
    onAddPullRequests: noop,
    onAddDevice: noop,
    browserAvailable: true,
    terminalAvailable: true,
    diffAvailable: true,
    filesAvailable: true,
    pullRequestAvailable: true,
    pullRequestsAvailable: true,
    deviceAvailable: true,
    children: (
      <div data-testid="surface-content">
        {/* Stands in for ServerBrowserSurface, whose page canvas handles thumb buttons itself. */}
        <canvas data-testid="page-canvas" onMouseUp={(event) => event.preventDefault()} />
        <InputGroup>
          <InputGroupInput aria-label="Address" />
          <InputGroupAddon data-testid="address-addon" align="inline-end" />
        </InputGroup>
      </div>
    ),
  };
  return <RightPanelTabs {...props} {...overrides} />;
}

// Chromium focuses on an uncancelled mousedown and runs history back/forward on an
// uncancelled button 3/4 mouseup.
function releaseThumbButton(
  target: Element,
  button: 3 | 4,
): { focusMoved: boolean; routerMoved: boolean } {
  const focused = document.activeElement;
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button });
  const up = new MouseEvent("mouseup", { bubbles: true, cancelable: true, button });
  target.dispatchEvent(down);
  target.dispatchEvent(up);
  return {
    focusMoved: !down.defaultPrevented || document.activeElement !== focused,
    routerMoved: !up.defaultPrevented,
  };
}

const STAYS_PUT = { focusMoved: false, routerMoved: false };

describe("right panel thumb buttons", () => {
  it("go back and forward in the active browser tab instead of the app router", async () => {
    const actions: string[] = [];
    using _subscription = { [Symbol.dispose]: subscribePreviewAction((a) => actions.push(a)) };
    await using screen = await render(panel(BROWSER_SURFACE));
    const tabStrip = screen.container.querySelector("[data-right-panel-tabbar]")!;
    const content = screen.getByTestId("surface-content").element();

    expect(releaseThumbButton(tabStrip, 3)).toEqual(STAYS_PUT);
    expect(releaseThumbButton(content, 4)).toEqual(STAYS_PUT);
    // The address addon focuses its input on press; a thumb press must leave focus alone.
    expect(releaseThumbButton(screen.getByTestId("address-addon").element(), 3)).toEqual(STAYS_PUT);
    expect(actions).toEqual(["back", "forward", "back"]);

    // The page canvas already went back in the tab; the panel must not go back a second time.
    releaseThumbButton(screen.getByTestId("page-canvas").element(), 3);
    expect(actions).toEqual(["back", "forward", "back"]);
  });
});

async function pressModT() {
  const event = new KeyboardEvent("keydown", {
    key: "t",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(() => {
    document.body.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

describe("add surface launcher", () => {
  it("keeps menu focus and surface shortcuts working when Mod+T is pressed again while the Add menu is open", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const onAddFiles = vi.fn();
    await using _screen = await render(
      <RightPanelTabs
        {...(panel(DIFF_SURFACE).props as RightPanelTabsProps)}
        open
        surfaces={[]}
        activeSurfaceId={null}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        onAddFiles={onAddFiles}
      >
        {null}
      </RightPanelTabs>,
    );

    expect(await pressModT()).toBe(true);
    const menu = page.getByRole("menu");
    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      expect(menu.element().contains(document.activeElement)).toBe(true);
    });

    expect(await pressModT()).toBe(true);
    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      expect(menu.element().contains(document.activeElement)).toBe(true);
    });

    await userEvent.keyboard("f");
    await vi.waitFor(() => {
      expect(onAddFiles).toHaveBeenCalledTimes(1);
    });
    await expect.element(menu).not.toBeInTheDocument();
  });
});

describe("preview file tab context menu", () => {
  it("offers Keep open on preview file tabs and omits it on kept file tabs", async () => {
    showContextMenu.mockReset();
    const previewFile: RightPanelSurface = {
      id: "file:src/preview.ts",
      kind: "file",
      relativePath: "src/preview.ts",
      revealLine: null,
      revealRequestId: 1,
      tabMode: "preview",
    };
    const keptFile: RightPanelSurface = {
      id: "file:src/kept.ts",
      kind: "file",
      relativePath: "src/kept.ts",
      revealLine: null,
      revealRequestId: 2,
    };
    const onKeepFile = vi.fn();
    await using screen = await render(
      <RightPanelTabs
        {...(panel(previewFile).props as RightPanelTabsProps)}
        surfaces={[previewFile, keptFile]}
        activeSurfaceId={previewFile.id}
        onKeepFile={onKeepFile}
      >
        {null}
      </RightPanelTabs>,
    );

    showContextMenu.mockResolvedValueOnce("keep-open");
    await act(async () => {
      screen
        .getByRole("button", { name: "preview.ts" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(onKeepFile).toHaveBeenCalledWith("src/preview.ts");
    });
    const previewItems = showContextMenu.mock.calls[0]?.[0] as Array<{ id: string; label: string }>;
    expect(previewItems).toContainEqual({ id: "keep-open", label: "Keep open" });

    showContextMenu.mockResolvedValueOnce(null);
    await act(async () => {
      screen
        .getByRole("button", { name: "kept.ts" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(showContextMenu).toHaveBeenCalledTimes(2);
    });
    const keptItems = showContextMenu.mock.calls[1]?.[0] as Array<{ id: string; label: string }>;
    expect(keptItems.some((item) => item.id === "keep-open")).toBe(false);
  });
});

describe("side chat tab", () => {
  it("lays a right-to-left title out right to left in its tooltip", async () => {
    const sideChat: RightPanelSurface = {
      id: "thread:side-chat-1",
      kind: "thread",
      threadId: ThreadId.make("side-chat-1"),
    };
    await using screen = await render(panel(sideChat, [sideChat, DIFF_SURFACE]));
    await screen.getByText(SIDE_CHAT_TITLE, { exact: true }).hover();
    await vi.waitFor(() => {
      expect(page.getByText(SIDE_CHAT_TITLE, { exact: true }).all()).toHaveLength(2);
    });
    const tooltipTitle = page.getByText(SIDE_CHAT_TITLE, { exact: true }).last();
    await expect.element(tooltipTitle).toBeVisible();
    expect(tooltipTitle.element().closest("button")).toBeNull();
    expect(tooltipTitle.element().getAttribute("dir")).toBe("rtl");
  });
});

// regression: #19079
it("closes the tab even when the pointer moves past the drag threshold", async () => {
  const onCloseSurface = vi.fn();
  const onMoveSurfaces = vi.fn();
  await using screen = await render(
    panel(BROWSER_SURFACE, undefined, { onCloseSurface, onMoveSurfaces }),
  );
  const close = screen.getByRole("button", { name: "Close Diff" }).element();
  const pointer = (type: string, clientX: number) =>
    close.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerType: "mouse",
        buttons: type === "pointerup" ? 0 : 1,
        clientX,
      }),
    );
  await act(() => {
    pointer("pointerdown", 100);
    pointer("pointermove", 20);
    pointer("pointerup", 20);
    close.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  expect(onMoveSurfaces).not.toHaveBeenCalled();
  expect(onCloseSurface).toHaveBeenCalledExactlyOnceWith(DIFF_SURFACE);
});

// regression: #59257
it("keeps the workspace file panel behind other tabs while an Office tab is open", async () => {
  filePanelProbe.mounts = 0;
  filePanelProbe.unmounts = 0;

  const envId = EnvironmentId.make("environment-local");
  const thread1 = scopeThreadRef(envId, ThreadId.make("thread-1"));
  const docA: RightPanelSurface = {
    id: "file:docs/a.docx",
    kind: "file",
    relativePath: "docs/a.docx",
    revealLine: null,
    revealRequestId: 0,
  };
  const docB: RightPanelSurface = {
    id: "file:docs/b.xlsx",
    kind: "file",
    relativePath: "docs/b.xlsx",
    revealLine: null,
    revealRequestId: 0,
  };
  const noop = () => {};
  const renderSurface = (
    activeSurface: RightPanelSurface,
    surfaces: RightPanelSurface[],
    threadRef = thread1,
  ) => (
    <div style={{ display: "flex", flexDirection: "column", width: "480px", height: "320px" }}>
      <RightPanelSurfaceContent
        surface={activeSurface}
        surfaces={surfaces}
        activeSurfaceId={activeSurface.id}
        threadRef={threadRef}
        serverThreadRef={threadRef}
        environmentId={envId}
        visible
        composerDraftTarget={threadRef}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        previewScripts={undefined}
        workspaceMutationId={null}
        workspaceRevision={null}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: true,
          isWeb: true,
          isDesktop: false,
        })}
        onSendAnnotation={noop}
        onCloseSurface={noop}
        terminal={{
          launchContext: null,
          keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
          onAddTerminalContext: noop,
          onSplitTerminal: noop,
          onSplitTerminalVertical: noop,
          onNewTerminal: noop,
          onActiveTerminalChange: noop,
          onCloseTerminal: noop,
        }}
        pullRequest={{
          capabilityKnown: true,
          supported: false,
          projectId: null,
          pullRequests: [],
          linkedPullRequest: null,
          branchPullRequest: null,
          onBack: undefined,
        }}
        issuesSupported={false}
        files={{
          projectName: "demo",
          workspaceRoot: "/repo",
          availableEditors: [],
          pendingSurfaceIds: new Set(),
          onOpenFile: noop,
          onPendingChange: noop,
        }}
        sideChatParentPanel={{
          hostRef: threadRef,
          openToolDiff: noop,
          runShellCommand: async () => {},
        }}
      />
    </div>
  );

  const notes: RightPanelSurface = {
    id: "file:notes.md",
    kind: "file",
    relativePath: "notes.md",
    revealLine: null,
    revealRequestId: 0,
  };
  const allSurfaces = [docA, docB, DIFF_SURFACE];
  await using screen = await render(renderSurface(docA, allSurfaces));
  const panel = screen.getByTestId("mock-file-panel");
  await expect.element(panel).toHaveTextContent("docs/a.docx");

  // Another file and another tab reuse the one panel instance and its explorer.
  await screen.rerender(renderSurface(docB, allSurfaces));
  await screen.rerender(renderSurface(DIFF_SURFACE, allSurfaces));
  await expect.element(screen.getByTestId("mock-diff-panel")).toBeVisible();
  expect(filePanelProbe.props?.active).toBe(false);
  expect(panel.element().closest("[inert]")).not.toBeNull();

  // Closing the remembered Office tab while viewing Diff keeps the panel alive for remaining ones.
  await screen.rerender(renderSurface(DIFF_SURFACE, [docA, DIFF_SURFACE]));
  expect(filePanelProbe.props?.active).toBe(false);
  expect(filePanelProbe.mounts).toBe(1);
  expect(filePanelProbe.unmounts).toBe(0);

  await screen.rerender(renderSurface(docA, [docA, DIFF_SURFACE]));
  await expect.element(panel).toHaveTextContent("docs/a.docx");
  expect(filePanelProbe.props?.active).toBe(true);
  expect(panel.element().closest("[inert]")).toBeNull();
  expect(filePanelProbe.mounts).toBe(1);
  expect(filePanelProbe.unmounts).toBe(0);

  // With no Office tab open, other tabs unmount the panel as before.
  await screen.rerender(renderSurface(notes, [notes, DIFF_SURFACE]));
  await screen.rerender(renderSurface(DIFF_SURFACE, [notes, DIFF_SURFACE]));
  expect(filePanelProbe.unmounts).toBe(1);
  // No wrapper of its own, so workspace focus still sees an empty container while a lazy tab loads.
  expect(screen.getByTestId("mock-diff-panel").element().parentElement?.style.width).toBe("480px");
});
