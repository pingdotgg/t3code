import { DEFAULT_THEMES, disposeHighlighter, preloadHighlighter } from "@pierre/diffs";
import {
  EnvironmentId,
  ThreadId,
  type ClientSettings,
  type ProjectReadFileResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import JSZip from "jszip";
import { StrictMode, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import appCss from "~/index.css?inline";
import { useComposerDraftStore } from "~/composerDraftStore";
import { isMacPlatform } from "~/lib/utils";
import {
  createWorkspaceFocusController,
  startWorkspaceFocus,
  workspaceAreaProps,
} from "~/lib/workspaceFocus";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  fileRefresh: vi.fn(),
  optimistic: null as ProjectReadFileResult | null,
  optimisticListeners: new Set<() => void>(),
  writeFile: vi.fn(),
  assetUrl: { _tag: "Loading" } as import("~/assets/assetUrls").AssetUrlState,
  assetUrlForRevision: null as
    | ((revision: string | null | undefined) => import("~/assets/assetUrls").AssetUrlState)
    | null,
  assetResources: [] as Array<import("@t3tools/contracts").AssetResource>,
  mintUrl: vi.fn<() => Promise<string | null>>(),
  browserAssetMints: 0,
  openedBrowserUrls: [] as string[],
  diffWorkersReady: true,
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, _command: unknown, request: unknown) =>
    state.writeFile(request)) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  readPreparedConnection: () => ({ httpBaseUrl: "http://environment.test" }) as never,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.writeFile) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
  useRenderedAppearance: () => "dark",
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => state.mintUrl,
  useAssetUrlState: (
    _environmentId: unknown,
    resource: import("@t3tools/contracts").AssetResource | null,
    revision?: string | null,
  ) => {
    if (resource) state.assetResources.push(resource);
    return state.assetUrlForRevision ? state.assetUrlForRevision(revision) : state.assetUrl;
  },
}));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  usePreviewAvailable: () => true,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://environment.test",
}));
vi.mock(import("~/state/assets"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  // Like the real query family, a minted URL stays cached until the atom is refreshed.
  const createUrl = Atom.family((path: string) =>
    Atom.make(
      Effect.sync(() => ({
        relativeUrl: `/api/assets/mint-${++state.browserAssetMints}/${path}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      })),
    ).pipe(Atom.keepAlive),
  );
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: ((target: { input: { resource: { path: string } } }) =>
        createUrl(target.input.resource.path)) as never,
    },
  };
});
vi.mock(import("~/browser/openFileInPreview"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    openFileInPreview: (async (input: Parameters<typeof actual.openFileInPreview>[0]) => {
      const result = await input.createAssetUrl({
        environmentId: input.threadRef.environmentId,
        input: {
          resource: {
            _tag: "workspace-file",
            threadId: input.threadRef.threadId,
            path: input.filePath,
          },
        },
      });
      if (result._tag === "Success") state.openedBrowserUrls.push(result.value.relativeUrl);
      return AsyncResult.success(undefined);
    }) as never,
  };
});
// The Word engine compiles a large WebAssembly bundle; these tests only need the URL it loads.
vi.mock(import("./OfficeFilePreview"), () => ({
  OfficeFilePreview: ({ src }: { src: string }) => <div data-testid="office-preview">{src}</div>,
}));
vi.mock(import("./FileBreadcrumbs"), () => ({ FileBreadcrumbs: () => <></> }));
vi.mock(import("./FileBrowserPanel"), () => ({
  default: ({
    onRefreshSelectedFile,
    onSelectedFilesChange,
  }: {
    onRefreshSelectedFile?: () => void;
    onSelectedFilesChange?: (paths: readonly string[]) => void;
  }) => (
    <div role="tree">
      <button
        type="button"
        onClick={() => onSelectedFilesChange?.(["a.txt", "docs/b.txt", "c.txt"])}
      >
        Select three files
      </button>
      {onRefreshSelectedFile ? (
        <button type="button" onClick={onRefreshSelectedFile}>
          Refresh workspace files
        </button>
      ) : null}
      <button type="button" role="treeitem" data-item-path="src/">
        src
      </button>
      <button type="button" role="treeitem" data-item-path="server.ts">
        server.ts
      </button>
    </div>
  ),
}));
vi.mock(import("../DiffWorkerPoolProvider"), () => ({
  // Like the real provider, a pool that is still starting unmounts the viewer it wraps.
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => (
    <>{state.diffWorkersReady ? children : null}</>
  ),
}));
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: () => {
    // Like the real query, an unsaved edit re-renders the panel and wins over the read.
    const optimistic = useSyncExternalStore(
      (listener) => {
        state.optimisticListeners.add(listener);
        return () => state.optimisticListeners.delete(listener);
      },
      () => state.optimistic,
    );
    return {
      data: optimistic ?? state.file,
      error: null,
      isPending: false,
      readError: null,
      isNotFile: false,
      isFile: true,
      changedOnDisk: false,
      isOverwriting: false,
      refresh: state.fileRefresh,
    };
  },
  getOptimisticProjectFileQueryData: () => state.optimistic,
  getUnsavedProjectFile: () =>
    state.optimistic && {
      saved: false,
      data: state.optimistic,
      replaces: [],
      changedOnDisk: false,
    },
  setProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string,
    contents: string,
  ) => {
    state.optimistic = { relativePath, contents, truncated: false, byteLength: contents.length };
    for (const listener of state.optimisticListeners) listener();
  },
  confirmProjectFileQueryData: () => true,
}));

import {
  __resetClientSettingsPersistenceForTests,
  updateClientSettings,
} from "~/hooks/useSettings";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { shouldTypeToFocusComposer } from "~/components/chat/composerFocusRedirect";
import { I18nProvider } from "~/i18n/I18nProvider";
import { initializeI18n } from "~/i18n/initializeI18n";
import { startI18n, whenLocaleReady } from "~/i18n/runtime";
import { ensureLocalApi } from "~/localApi";
import FilePreviewPanel from "./FilePreviewPanel";
import BinaryViewer from "./BinaryViewer";
import NotebookPreview from "./NotebookPreview";
import OpenXmlOfficeViewer from "./OpenXmlOfficeViewer";
import Presentation from "./office/Presentation";
import type { WordPageSize, WordSpan } from "./office/word-protocol";
import { PREVIEW_PAGE_ROWS } from "./largeTextProtocol";
import { PreviewPositionKey } from "./previewPosition";
import VirtualTablePreview from "./VirtualTablePreview";
import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";

const environmentId = EnvironmentId.make("markdown-preview-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
function setup() {
  const keys = ["t3code.fileExplorerOpen", "t3code.renderMarkdown"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, "false");
  localStorage.setItem(keys[1]!, "true");
  state.file = null;
  state.fileRefresh.mockReset();
  state.optimistic = null;
  state.assetUrl = { _tag: "Loading" };
  state.assetUrlForRevision = null;
  state.assetResources = [];
  state.openedBrowserUrls = [];
  state.diffWorkersReady = true;
  let mints = 0;
  state.mintUrl.mockReset().mockImplementation(async () => `/assets/report.docx?mint=${++mints}`);
  state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  return {
    [Symbol.dispose]() {
      for (const [index, key] of keys.entries()) {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

function markdownPreview(
  truncated: boolean,
  contents = "- [ ] Keep the rest of this file\n",
  relativePath = "tasks.md",
) {
  state.file = {
    relativePath,
    contents,
    byteLength: truncated ? 1_200_000 : contents.length,
    truncated,
  };
  return filePreview(relativePath);
}

function filePreview(
  relativePath: string,
  workspaceMutationId: string | null = null,
  reveal: { line: number; requestId: number } | null = null,
  thread = threadRef,
) {
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      cwd="/workspace"
      projectName="Project"
      relativePath={relativePath}
      threadRef={thread}
      composerDraftTarget={thread}
      keybindings={[]}
      availableEditors={[]}
      openInShortcutEnabled={false}
      revealLine={reveal?.line ?? null}
      revealRequestId={reveal?.requestId ?? 0}
      onOpenFile={vi.fn()}
      onNavigateFolder={vi.fn()}
      folderTrail={undefined}
      onPendingChange={vi.fn()}
      selectedFilePending={false}
      workspaceMutationId={workspaceMutationId}
    />
  );
}

function documentPreview(workspaceMutationId: string, fileRevision: string) {
  state.file = null;
  state.assetUrl = {
    _tag: "Success",
    url: "/assets/report.docx",
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision,
  };
  return filePreview("report.docx", workspaceMutationId);
}

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

describe("source file focus", () => {
  it("hands panel focus to the file's editor, which owns mod+f", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await screen.rerender(panel());
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("x");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("xconst server"));

    (deepActiveElement() as HTMLElement).blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));

    const findField = deepActiveElement() as HTMLInputElement;
    await userEvent.keyboard("server");
    findField.blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    const editor = deepActiveElement() as HTMLElement;
    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(editor.textContent).toContain("xabconst server"));
    expect(findField.value).toBe("server");
    editorHasFocus();
  });

  it("types where the user clicked in a file shown in another window", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const frame = document.createElement("iframe");
    frame.style.cssText = "width: 700px; height: 400px";
    document.body.append(frame);
    using _frame = { [Symbol.dispose]: () => frame.remove() };
    const popoutDoc = frame.contentDocument!;
    const popoutWin = frame.contentWindow as Window & typeof globalThis;
    const style = popoutDoc.createElement("style");
    style.textContent = appCss;
    popoutDoc.head.append(style);
    const contents = "API_KEY=alpha\nPORT=3000\n";
    state.file = {
      relativePath: ".env",
      contents,
      byteLength: contents.length,
      truncated: false,
    };

    await using _screen = await render(
      createPortal(
        <div style={{ display: "flex", flexDirection: "column", height: "400px" }}>
          {filePreview(".env")}
        </div>,
        popoutDoc.body,
      ),
    );
    const content = await vi.waitFor(() => {
      const element = popoutDoc
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>('[data-content][contenteditable="true"]');
      expect(element).toBeTruthy();
      return element!;
    });
    const gutter = popoutDoc
      .querySelector("diffs-container")!
      .shadowRoot!.querySelector<HTMLElement>("[data-gutter]")!;
    const gutterBox = gutter.getBoundingClientRect();
    const contentBox = content.getBoundingClientRect();
    expect(gutterBox.width).toBeGreaterThan(0);
    expect(gutterBox.right).toBeLessThanOrEqual(contentBox.left + 2);
    expect(Math.abs(gutterBox.top - contentBox.top)).toBeLessThan(8);

    const line = content.querySelector<HTMLElement>('[data-line="2"]')!;
    const outer = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const popout = frame.getBoundingClientRect();
    const box = line.getBoundingClientRect();
    for (const type of ["mousePressed", "mouseReleased"] as const) {
      await cdp().send("Input.dispatchMouseEvent", {
        type,
        x: outer.left + popout.left + box.left + 300,
        y: outer.top + popout.top + box.top + box.height / 2,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    }
    await vi.waitFor(() => expect(content.matches(":focus")).toBe(true));
    await userEvent.keyboard("xy");
    await vi.waitFor(() => expect(content.textContent).toContain("PORT=3000xy"));

    const isMac = isMacPlatform(navigator.platform);
    await act(() => {
      content.dispatchEvent(
        new popoutWin.KeyboardEvent("keydown", {
          key: "s",
          code: "KeyS",
          metaKey: isMac,
          ctrlKey: !isMac,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
    });
    await vi.waitFor(() =>
      expect(state.writeFile).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            relativePath: ".env",
            contents: "API_KEY=alpha\nPORT=3000xy\n",
          }),
        }),
      ),
    );

    await act(() => {
      popoutDoc.dispatchEvent(
        new popoutWin.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await vi.waitFor(() => expect(content.matches(":focus")).toBe(false));
  });

  it("does not undo a reload from disk back over the reloaded file", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const editor = () =>
      [...document.querySelectorAll("*")]
        .map((element) => element.shadowRoot?.querySelector<HTMLElement>("[data-content]"))
        .find((content) => content != null);

    await using screen = await render(file("const server = 1;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 1"));
    await screen.rerender(file("const server = 2;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 2"));

    editor()!.focus();
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}",
    );
    expect(state.optimistic?.contents ?? "const server = 2;\n").toBe("const server = 2;\n");
    expect(editor()?.textContent).toContain("server = 2");
  });

  it("drops unsaved text when the disk file returns to what it was before the edits", async () => {
    using _settings = setup();
    // The workers use the app's highlighter, and a page has one kind at a time.
    await disposeHighlighter();
    onTestFinished(disposeHighlighter);
    const { DiffWorkerPoolProvider } = await vi.importActual<
      typeof import("~/components/DiffWorkerPoolProvider")
    >("~/components/DiffWorkerPoolProvider");
    const file = (contents: string) => {
      state.optimistic = null;
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return <DiffWorkerPoolProvider>{filePreview("server.ts")}</DiffWorkerPoolProvider>;
    };
    const editor = () =>
      [...document.querySelectorAll("*")]
        .map((element) => element.shadowRoot?.querySelector<HTMLElement>("[data-content]"))
        .find((content) => content != null);

    await using screen = await render(file("const server = 1;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 1"));
    await screen.rerender(file("const server = 2;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 2"));
    await vi.waitFor(() => expect(editor()?.getAttribute("contenteditable")).toBe("true"));
    await userEvent.click(editor()!);
    await userEvent.keyboard("{Control>}{Home}{/Control}x");
    await vi.waitFor(() => expect(editor()?.textContent).toContain("xconst server"));

    await screen.rerender(file("const server = 2;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).not.toContain("xconst server"));
  });

  it("does not rewrite a file with mixed line endings reloaded from disk", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const editor = () =>
      [...document.querySelectorAll("*")]
        .map((element) => element.shadowRoot?.querySelector<HTMLElement>("[data-content]"))
        .find((content) => content != null);

    await using screen = await render(file("const server = 1;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 1"));
    // The editor reports one line ending for the whole file.
    await screen.rerender(file("const server = 2;\r\nconst port = 3;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("port = 3"));
    expect(state.optimistic).toBeNull();

    await vi.waitFor(() => expect(editor()?.getAttribute("contenteditable")).toBe("true"));
    await userEvent.click(editor()!);
    await userEvent.keyboard("{Control>}{Home}{/Control}x");
    await vi.waitFor(() => expect(editor()?.textContent).toContain("xconst server"));
    expect(state.optimistic?.contents).toContain("xconst server");
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}",
    );
    await vi.waitFor(() =>
      expect(state.optimistic?.contents).toBe("const server = 2;\r\nconst port = 3;\n"),
    );
  });

  it("focuses the editor when a file row is clicked or activated with Enter", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await using screen = await render(
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")} style={{ width: 900 }}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>,
    );
    using _focus = {
      [Symbol.dispose]: startWorkspaceFocus({ subscribe: () => () => {} } as never),
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    // The explorer measures its parent row; a wrapper without a box would cap it at the minimum.
    await expect
      .element(screen.getByRole("separator", { name: "Resize file explorer" }))
      .toHaveAttribute("aria-valuemax", "560");
    const folderRow = screen.getByRole("treeitem", { name: "src" });
    const fileRow = screen.getByRole("treeitem", { name: "server.ts" });

    (folderRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(folderRow.element());

    await userEvent.click(fileRow);
    await vi.waitFor(editorHasFocus);

    (fileRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(editorHasFocus);
  });

  it("does not trap panel focus on the hidden proxy for a read-only workspace file", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );
    const expectVisiblePanelControl = () => {
      const active = document.activeElement;
      expect(active).toBeInstanceOf(HTMLElement);
      expect(active?.matches(".sr-only, [data-file-content-focus]")).toBe(false);
      expect(active?.closest("[data-right-panel-surface-content]")).not.toBeNull();
    };

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    expect(document.activeElement?.matches("[data-file-content-focus]")).toBe(true);

    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
      readOnly: true,
    };
    await screen.rerender(panel());
    await vi.waitFor(() => {
      expect(document.querySelector("[data-file-content-focus]")).toBeNull();
      expectVisiblePanelControl();
    });

    (document.activeElement as HTMLElement).blur();
    expect(focus.focus("panel", false)).toBe(true);
    expectVisiblePanelControl();
  });

  it("drops a comment draft whose line a reload from disk removed, so lines can be commented again", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const lineNumber = (line: number) =>
      [...document.querySelectorAll("*")]
        .map((element) =>
          element.shadowRoot?.querySelector<HTMLElement>(`[data-column-number="${line}"]`),
        )
        .find((cell) => cell != null);

    await using screen = await render(file("const a = 1;\nconst b = 2;\nconst c = 3;\n"));
    await vi.waitFor(() => expect(lineNumber(3)).toBeDefined());
    await userEvent.click(lineNumber(3)!);
    await screen.getByRole("textbox", { name: "Comment on lines L3" }).fill("Unsent note");

    await screen.rerender(file("const a = 1;\n"));
    await vi.waitFor(() => expect(lineNumber(3)).toBeUndefined());
    await userEvent.click(lineNumber(1)!);
    await expect
      .element(screen.getByRole("textbox", { name: "Comment on lines L1" }))
      .toBeInTheDocument();
  });

  it("keeps the code a sent comment quotes when the file changed under it on disk", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const thread = { environmentId, threadId: ThreadId.make("stale-comment") };
    const original = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    const show = (contents: string) => {
      state.file = {
        relativePath: "src/stale.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/stale.ts", null, null, thread)}
        </div>
      );
    };

    await using screen = await render(show(original));
    const annotation = () => screen.container.querySelector("[data-diff-comment-annotation]");
    const inEditor = (selector: string) =>
      screen.container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>(selector);
    const reviewComment = () =>
      useComposerDraftStore.getState().getComposerDraft(thread)?.reviewComments[0];
    const typeOnLine = async (line: number, key: string, loaded: string) => {
      const editor = await vi.waitFor(() => {
        const content = inEditor('[data-content][contenteditable="true"]');
        expect(content?.textContent).toContain(loaded);
        return content!;
      });
      await userEvent.click(editor.querySelector<HTMLElement>(`[data-line="${line}"]`)!);
      await userEvent.keyboard(key);
      await vi.waitFor(() => expect(state.optimistic?.contents).toContain(key));
    };
    await vi.waitFor(() => expect(inEditor('[data-column-number="2"]')).toBeTruthy());
    await userEvent.click(inEditor('[data-column-number="2"]')!);
    await screen.getByRole("textbox", { name: "Comment on lines L2" }).fill("Rename this");
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));

    // The composer is empty from sending until the send fails; the file changes meanwhile.
    const sent = await vi.waitFor(() => {
      expect(reviewComment()).toBeDefined();
      return reviewComment()!;
    });
    useComposerDraftStore.getState().removeReviewComment(thread, sent.id);
    await screen.rerender(show(original.replace("one", "uno")));
    await typeOnLine(2, "Q", "uno");
    useComposerDraftStore.getState().addReviewComment(thread, sent);
    await typeOnLine(3, "Z", "uno");
    const quoted = state.optimistic!.contents.split("\n")[1]!;
    expect(quoted).toContain("Q");
    expect(reviewComment()?.diff).toBe(quoted);
    state.optimistic = null;

    await vi.waitFor(() => expect(annotation()?.textContent).toContain("Rename this"));
    await screen.rerender(show(`// new a\n// new b\n${original}`));
    await typeOnLine(1, "x", "// new b");

    expect(reviewComment()?.diff).toBe(quoted);
    expect(reviewComment()?.startIndex).toBe(1);
    expect(annotation()).toBeNull();
  });
});

describe("source file line selection", () => {
  it("selects the dragged line numbers in another window", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const frame = document.createElement("iframe");
    frame.style.cssText = "width: 800px; height: 600px";
    document.body.append(frame);
    using _frame = { [Symbol.dispose]: () => frame.remove() };
    const popout = frame.contentDocument!;
    const { PointerEvent: PopoutPointerEvent } = frame.contentWindow as Window & typeof globalThis;
    const container = popout.createElement("div");
    container.style.cssText = "display: flex; height: 600px";
    popout.body.append(container);

    state.file = {
      relativePath: "server.ts",
      contents: "const a = 1;\nconst b = 2;\nconst c = 3;\n",
      byteLength: 39,
      truncated: false,
    };
    await using screen = await render(filePreview("server.ts"), { container });
    const lineNumber = (line: number) =>
      container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>(`[data-column-number="${line}"]`);
    await vi.waitFor(() => expect(lineNumber(3)).toBeTruthy());
    const point = (type: string, line: number) => {
      const cell = lineNumber(line)!;
      const box = cell.getBoundingClientRect();
      return act(() => {
        cell.dispatchEvent(
          new PopoutPointerEvent(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            pointerId: 1,
            pointerType: "mouse",
            clientX: box.x + box.width / 2,
            clientY: box.y + box.height / 2,
          }),
        );
      });
    };
    await point("pointerdown", 1);
    await point("pointermove", 3);
    await point("pointerup", 3);

    await vi.waitFor(() =>
      expect(screen.container.querySelector("textarea")?.getAttribute("aria-label")).toBe(
        "Comment on lines L1 to L3",
      ),
    );
  });
});

describe("source file scroll", () => {
  it("returns a file tab to where it was scrolled after another file was shown", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const sourceFile = (relativePath: string, lines: number) => {
      const contents = Array.from({ length: lines }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      // The app mounts under StrictMode, whose remount must not wipe the saved offset.
      return (
        <StrictMode>
          <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
            {filePreview(relativePath)}
          </div>
        </StrictMode>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(sourceFile("a.ts", 2000));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
    scroller()!.scrollTop = 4200;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));

    await screen.rerender(sourceFile("b.ts", 1500));
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(0));
    await screen.rerender(sourceFile("a.ts", 2000));

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
  });

  it("returns a file to where it was scrolled in each thread after the panel remounts", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const contents = Array.from({ length: 2000 }, (_, i) => `const line${i} = ${i};`).join("\n");
    state.file = { relativePath: "a.ts", contents, byteLength: contents.length, truncated: false };
    const otherThread = { environmentId, threadId: ThreadId.make("other-thread") };
    const panel = (thread: typeof threadRef) => (
      <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview("a.ts", null, null, thread)}
      </div>
    );
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    const scrollTo = async (top: number) => {
      await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
      scroller()!.scrollTop = top;
      await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(top));
    };

    for (const [thread, top] of [
      [threadRef, 4200],
      [otherThread, 1000],
    ] as const) {
      await using _screen = await render(panel(thread));
      await scrollTo(top);
    }
    for (const [thread, top] of [
      [threadRef, 4200],
      [otherThread, 1000],
    ] as const) {
      await using _screen = await render(panel(thread));
      await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(top));
    }
  });

  it.each([
    ["an editable file", "a.ts"],
    ["a read-only host file", "/outside/a.ts"],
  ])(
    "keeps each thread's offset in %s when the panel stays mounted across threads",
    async (_, path) => {
      using _settings = setup();
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      using _style = { [Symbol.dispose]: () => style.remove() };
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
      const contents = Array.from({ length: 2000 }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = { relativePath: path, contents, byteLength: contents.length, truncated: false };
      const first = { environmentId, threadId: ThreadId.make(`mounted-first:${path}`) };
      const second = { environmentId, threadId: ThreadId.make(`mounted-second:${path}`) };
      const panel = (thread: typeof threadRef) => (
        <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
          {filePreview(path, null, null, thread)}
        </div>
      );
      const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
      const scrollTo = async (top: number) => {
        await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
        scroller()!.scrollTop = top;
        await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(top));
      };

      await using screen = await render(panel(first));
      await scrollTo(4200);
      await screen.rerender(panel(second));
      await scrollTo(1000);
      await screen.rerender(panel(first));
      await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
      await screen.rerender(panel(second));
      await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(1000));
    },
  );

  it("returns a file opened from a line link to where it was scrolled after the panel remounts", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const contents = Array.from({ length: 2000 }, (_, i) => `const line${i} = ${i};`).join("\n");
    const linkedFile = () => {
      state.file = {
        relativePath: "linked.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
          {filePreview("linked.ts", null, { line: 200, requestId: 1 })}
        </div>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(linkedFile());
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBeGreaterThan(1000));
    // A wheel event is how the user takes the scroll position over from the reveal.
    scroller()!.dispatchEvent(new WheelEvent("wheel"));
    scroller()!.scrollTop = 9000;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(9000));

    await screen.rerender(<div />);
    await vi.waitFor(() => expect(scroller()).toBeNull());
    await screen.rerender(linkedFile());

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBeGreaterThan(0));
    expect(scroller()?.scrollTop).toBe(9000);
  });

  it("centers a linked line in a scrolled read-only file, and again when the viewer is rebuilt", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["text"] });
    // Wrapped lines of differing lengths, so the viewer estimates heights until it measures them.
    const contents = Array.from(
      { length: 140 },
      (_, i) =>
        `Line ${i + 1}. ${"Notes that wrap across the preview. ".repeat(2 + ((i * 7) % 9))}`,
    ).join("\n");
    // A file outside the workspace is read-only, which CodeView renders.
    const hostFile = (reveal: { line: number; requestId: number } | null) => {
      const relativePath = "/outside/notes.txt";
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      return (
        <div style={{ height: 400, width: 500, display: "flex", flexDirection: "column" }}>
          {filePreview(relativePath, null, reveal)}
        </div>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    const row = (line: number) =>
      document.querySelector("diffs-container")?.shadowRoot?.querySelector(`[data-line="${line}"]`);
    const middle = (element: Element | null | undefined) => {
      const rect = element?.getBoundingClientRect();
      return rect ? (rect.top + rect.bottom) / 2 : Number.NaN;
    };
    const lineIsCentered = () =>
      expect(Math.abs(middle(row(82)) - middle(scroller()))).toBeLessThan(2);

    await using screen = await render(hostFile(null));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(3000));
    scroller()!.scrollTop = 2500;
    // The viewer has moved its window of mounted rows to the new offset.
    await vi.waitFor(() => expect(row(1)).toBeNull());

    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(lineIsCentered);

    // Starting the worker pool unmounts the viewer and mounts a new one.
    state.diffWorkersReady = false;
    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(() => expect(scroller()).toBeNull());
    state.diffWorkersReady = true;
    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(lineIsCentered);
  });

  it("reveals a large file's requested line once the line arrives past the preview", async () => {
    using _settings = setup();
    using _style = withAppCss();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["text"] });
    const lines = (count: number) =>
      Array.from({ length: count }, (_, i) => `large ${i + 1}`).join("\n");
    const download = Promise.withResolvers<Response>();
    const requested = Promise.withResolvers<void>();
    state.file = {
      relativePath: "large.log",
      contents: lines(100),
      byteLength: 2_000_000,
      truncated: true,
    };
    state.assetUrl = {
      _tag: "Success",
      url: "/assets/large.log",
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (new URL(String(input), location.href).pathname !== "/assets/large.log") {
        return realFetch(input, init);
      }
      requested.resolve();
      return download.promise;
    });
    const root = () => document.querySelector("diffs-container")?.shadowRoot;
    const expectRevealed = (line: number) => {
      const target = root()?.querySelector(`[data-line="${line}"]`);
      expect(target?.hasAttribute("data-file-link-reveal")).toBe(true);
      const box = target!.getBoundingClientRect();
      const viewport = document
        .querySelector<HTMLElement>(".file-preview-virtualizer")!
        .getBoundingClientRect();
      expect(box.top).toBeGreaterThanOrEqual(viewport.top);
      expect(box.bottom).toBeLessThanOrEqual(viewport.bottom);
    };

    await using screen = await render(
      sized(filePreview("large.log", null, { line: 100, requestId: 1 })),
    );
    await requested.promise;
    await vi.waitFor(() => expectRevealed(100));

    await screen.rerender(sized(filePreview("large.log", null, { line: 450, requestId: 2 })));
    await vi.waitFor(() => expect(root()?.querySelector("[data-file-link-reveal]")).toBeNull());

    download.resolve(new Response(`${lines(500)}\n`));
    await vi.waitFor(() => expectRevealed(450));
  });

  it.each([
    {
      label: "keeps a downward drag whose anchor stays mounted across a window shift",
      startLine: 65,
      initialScrollLine: 65,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps a downward drag whose anchor unmounts on a window shift",
      startLine: 5,
      initialScrollLine: null,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps an upward drag whose anchor unmounts on a window shift",
      startLine: 385,
      initialScrollLine: 385,
      direction: "up" as const,
      targetFirstMounted: 201,
      expectedIncludedLine: 290,
    },
  ])(
    "$label",
    async ({
      label,
      startLine,
      initialScrollLine,
      direction,
      targetFirstMounted,
      expectedIncludedLine,
    }) => {
      using _settings = setup();
      localStorage.setItem("t3code.renderMarkdown", "false");
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      using _style = { [Symbol.dispose]: () => style.remove() };
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["markdown"] });

      const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1} markdown content`);
      const contents = `${lines.join("\n")}\n`;
      state.file = {
        relativePath: "notes.md",
        contents,
        byteLength: contents.length,
        truncated: false,
      };

      await using screen = await render(
        <div style={{ width: 560, height: 400, display: "flex", flexDirection: "column" }}>
          {/* Each case gets its own thread so it does not resume the previous case's scroll. */}
          {filePreview("notes.md", null, null, { environmentId, threadId: ThreadId.make(label) })}
        </div>,
      );

      const shadowRoot = () => screen.container.querySelector("diffs-container")?.shadowRoot;
      const rows = () => shadowRoot()?.querySelectorAll<HTMLElement>("[data-line]") ?? [];
      await vi.waitFor(() =>
        expect(
          shadowRoot()?.querySelector('[data-content][contenteditable="true"]'),
        ).not.toBeNull(),
      );

      const scroller = screen.container.querySelector<HTMLElement>(".file-preview-virtualizer")!;
      if (initialScrollLine !== null) {
        if (direction === "up") {
          await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(5000));
          scroller.scrollTop = scroller.scrollHeight;
          await vi.waitFor(() =>
            expect(
              [...rows()].some((row) => row.getAttribute("data-line") === String(startLine)),
            ).toBe(true),
          );
        }
        const target = [...rows()].find(
          (row) => row.getAttribute("data-line") === String(initialScrollLine),
        );
        expect(target).toBeDefined();
        target!.scrollIntoView({ block: direction === "up" ? "end" : "start" });
        await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
      }

      const startRow = [...rows()].find(
        (row) => row.getAttribute("data-line") === String(startLine),
      );
      expect(startRow).toBeDefined();
      const startRect = startRow!.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const nearEdgeY = direction === "down" ? scrollerRect.bottom - 5 : scrollerRect.top + 5;
      const outsideEdgeY = direction === "down" ? scrollerRect.bottom + 60 : scrollerRect.top - 60;
      const frame = window.frameElement?.getBoundingClientRect();
      const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
        cdp().send("Input.dispatchMouseEvent", {
          type,
          x: x + (frame?.left ?? 0),
          y: y + (frame?.top ?? 0),
          button: "left",
          buttons: type === "mouseReleased" ? 0 : 1,
          clickCount: 1,
        });

      const startX = direction === "up" ? startRect.left + 140 : startRect.left + 2;
      // The editor records the drag anchor on the press's selectionchange; drag only after it.
      const anchored = new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
      await mouse("mousePressed", startX, startRect.top + 5);
      await anchored;
      await mouse("mouseMoved", startRect.left + 80, nearEdgeY);
      await mouse("mouseMoved", startRect.left + 80, outsideEdgeY);
      await vi.waitFor(() => {
        const firstMounted = Number(rows()[0]?.getAttribute("data-line"));
        if (direction === "down") {
          expect(firstMounted).toBeGreaterThanOrEqual(targetFirstMounted);
        } else {
          expect(firstMounted).toBeLessThanOrEqual(targetFirstMounted);
        }
      });
      await mouse("mouseReleased", startRect.left + 80, outsideEdgeY);

      const overlayRanges = shadowRoot()!.querySelectorAll("[data-selection-range]");
      expect(overlayRanges.length).toBeGreaterThan(0);

      const clipboardData = new DataTransfer();
      const contentEl = shadowRoot()!.querySelector("[data-content]")!;
      const handled = !contentEl.dispatchEvent(
        new ClipboardEvent("copy", {
          clipboardData,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(handled).toBe(true);
      const copied = clipboardData.getData("text/plain");
      expect(copied).toContain(`line ${startLine} `);
      expect(copied).toContain(`line ${expectedIncludedLine} markdown content`);
    },
  );

  it("scrolls a find match below many wrapped lines into view", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const wrapped = "wrap ".repeat(60);
    const lines = Array.from({ length: 800 }, (_, i) => `const line${i} = "${wrapped}";`);
    lines.push(
      "const needle = 1;",
      ...Array.from({ length: 40 }, (_, i) => `const tail${i} = ${i};`),
    );
    const contents = lines.join("\n");
    state.file = {
      relativePath: "wrapped.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using _screen = await render(
      <div style={{ width: 500, height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview("wrapped.ts")}
      </div>,
    );
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(20_000));
    const shadowRows = () =>
      [...document.querySelectorAll("*")].flatMap((host) =>
        host.shadowRoot ? [...host.shadowRoot.querySelectorAll<HTMLElement>("[data-line]")] : [],
      );
    await userEvent.click(shadowRows().find((row) => row.getAttribute("data-line") === "1")!);
    await vi.waitFor(() => expect(deepActiveElement()?.matches("[data-content]")).toBe(true));
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));
    await userEvent.keyboard("needle{Enter}");

    const visibleLines = () => {
      const viewport = scroller()!.getBoundingClientRect();
      return shadowRows()
        .filter((row) => {
          const box = row.getBoundingClientRect();
          return box.height > 0 && box.top >= viewport.top && box.bottom <= viewport.bottom;
        })
        .map((row) => Number(row.getAttribute("data-line")));
    };
    await vi.waitFor(() => expect(visibleLines()).toContain(801));
  });
});

describe("rendered Markdown task saves", () => {
  it("renders the whole file of a truncated read, read-only", async () => {
    using _settings = setup();
    state.assetUrl = {
      _tag: "Success",
      url: "/assets/tasks.md",
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/tasks.md"
          ? Promise.resolve(
              new Response("- [ ] Keep the rest of this file\n\nPast the first megabyte\n"),
            )
          : realFetch(input, init),
      );
    await using screen = await render(markdownPreview(true));
    await expect.element(screen.getByText("Past the first megabyte")).toBeVisible();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.disabled).toBe(true);
    await act(async () => checkbox.click());
    expect(state.optimistic).toBeNull();
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it("still toggles and saves tasks from a complete read", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(false));
    // The virtualized list mounts its pieces after measuring the viewport.
    await expect.element(screen.getByRole("checkbox")).toBeInTheDocument();
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(false);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "tasks.md",
        contents: "- [x] Keep the rest of this file\n",
        ifRevisions: [],
      },
    });
  });
});

describe("workspace document previews", () => {
  it("keeps an unchanged document loaded when another workspace change lands", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    await screen.rerender(documentPreview("mutation-2", "revision-1"));

    expect(state.mintUrl, "an unchanged document re-minted its URL").toHaveBeenCalledOnce();
    expect(screen.container.contains(loaded), "an unchanged document was remounted").toBe(true);
  });

  it("keeps an unchanged document mounted while its revision check reloads", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    state.assetUrl = { _tag: "Loading" };
    await screen.rerender(filePreview("report.docx", "mutation-1"));
    await screen.rerender(documentPreview("mutation-1", "revision-1"));

    expect(
      state.mintUrl,
      "a reloading revision check re-minted the document URL",
    ).toHaveBeenCalledOnce();
    expect(
      screen.container.contains(loaded),
      "a reloading revision check remounted the document",
    ).toBe(true);
  });

  it("keeps the document through a dropped connection and reloads it once its URL is refused", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    const loaded = preview.element();

    state.assetUrl = { _tag: "Failure" };
    await screen.rerender(filePreview("report.docx", "mutation-2"));
    expect(screen.container.contains(loaded), "a dropped connection closed the document").toBe(
      true,
    );
    expect(state.mintUrl).toHaveBeenCalledOnce();

    state.assetUrl = { _tag: "Failure", reason: "missing-file-access" };
    await screen.rerender(filePreview("report.docx", "mutation-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });

  it("loads the new bytes when the document itself changes", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    await screen.rerender(documentPreview("mutation-2", "revision-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });
});

describe("workspace image previews", () => {
  it("keeps an unchanged image loaded across commands and reloads it on refresh", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    state.assetUrl = {
      _tag: "Success",
      url: "/favicon-16x16.png",
      expiresAt: Number.MAX_SAFE_INTEGER,
      fileRevision: "revision-1",
    };
    const image = () => screen.container.querySelector("img[src^='/favicon-16x16.png']");
    await using screen = await render(filePreview("diagram.png", "mutation-1"));
    await vi.waitFor(() => expect(image()).not.toBeNull(), { timeout: 5_000 });
    const loaded = image();

    await screen.rerender(filePreview("diagram.png", "mutation-2"));
    expect(image(), "an unchanged image was remounted").toBe(loaded);

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));
    await vi.waitFor(() => expect(image()).not.toBe(loaded));
  });
});

describe("open file in preview browser", () => {
  it("mints a fresh asset URL on every click so the browser cannot reuse cached bytes", async () => {
    using _settings = setup();
    state.file = {
      relativePath: "page.html",
      contents: "<h1>page</h1>",
      byteLength: 13,
      truncated: false,
    };
    await using screen = await render(filePreview("page.html"));
    const button = screen.getByRole("button", { name: "Open file in preview browser" });

    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(1));
    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(2));

    expect(state.openedBrowserUrls[1], "the second click reused the first signed URL").not.toBe(
      state.openedBrowserUrls[0],
    );
  });
});

describe("workspace browser preview refresh", () => {
  it.each([
    {
      label: "reloads a rendered HTML preview on refresh when fileRevision advances",
      relativePath: "page.html",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
    },
    {
      label: "reloads a rendered HTML preview on refresh without a server fileRevision",
      relativePath: "page.html",
      workspaceMutationId: "mutation-1" as string | null,
      withFileRevision: false,
    },
    {
      label: "reloads a PDF preview on refresh when fileRevision advances",
      relativePath: "report.pdf",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
    },
  ])("$label", async ({ relativePath, workspaceMutationId, withFileRevision }) => {
    using _settings = setup();
    using _native = vi.spyOn(navigator, "pdfViewerEnabled", "get").mockReturnValue(true);
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const isPdf = relativePath.endsWith(".pdf");
    const mediaType = isPdf ? "application/pdf" : "text/html";
    const v1Url = `data:${mediaType},v1`;
    const v2Url = `data:${mediaType},v2`;
    if (!isPdf) {
      state.file = {
        relativePath,
        contents: "<h1>v1</h1>",
        byteLength: 11,
        truncated: false,
      };
    }
    const seenRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      seenRevisions.push(revision);
      const refreshed = revision !== workspaceMutationId;
      return {
        _tag: "Success",
        url: refreshed ? v2Url : v1Url,
        expiresAt: Number.MAX_SAFE_INTEGER,
        ...(withFileRevision ? { fileRevision: refreshed ? "rev-2" : "rev-1" } : {}),
      };
    };

    await using screen = await render(filePreview(relativePath, workspaceMutationId));
    const shownIframeSrc = () =>
      screen.container.querySelector('iframe:not([aria-hidden="true"])')?.getAttribute("src");
    await vi.waitFor(() => expect(shownIframeSrc()?.startsWith(v1Url)).toBe(true));

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));

    await vi.waitFor(() => expect(shownIframeSrc()?.startsWith(v2Url)).toBe(true));
    expect(seenRevisions.at(-1)).not.toBe(workspaceMutationId);
    if (isPdf) expect(state.fileRefresh).not.toHaveBeenCalled();
    else expect(state.fileRefresh).toHaveBeenCalledOnce();
  });
});

describe("workspace large file preview refresh", () => {
  it.each([
    {
      label: "reloads a large file preview on refresh when fileRevision advances",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
      assetPath: "/assets/large-refresh-rev.md",
    },
    {
      label: "reloads a large file preview on refresh without a server fileRevision",
      workspaceMutationId: "mutation-1" as string | null,
      withFileRevision: false,
      assetPath: "/assets/large-refresh-legacy.md",
    },
  ])("$label", async ({ workspaceMutationId, withFileRevision, assetPath }) => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    state.file = {
      relativePath: "large.md",
      contents: "Initial preview.\n",
      byteLength: 1_200_000,
      truncated: true,
    };
    let waitingForRefresh = false;
    state.assetUrlForRevision = (revision) => {
      const refreshed = (revision ?? null) !== workspaceMutationId;
      if (refreshed && waitingForRefresh) {
        return {
          _tag: "Success",
          url: `${assetPath}?v=1`,
          expiresAt: Number.MAX_SAFE_INTEGER,
          waiting: true,
          ...(withFileRevision ? { fileRevision: "rev-1" } : {}),
        };
      }
      return {
        _tag: "Success",
        url: refreshed ? `${assetPath}?v=2` : `${assetPath}?v=1`,
        expiresAt: Number.MAX_SAFE_INTEGER,
        ...(withFileRevision ? { fileRevision: refreshed ? "rev-2" : "rev-1" } : {}),
      };
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(String(input), location.href);
      if (url.pathname !== assetPath) return realFetch(input, init);
      const version = url.searchParams.get("v");
      if (version === "1") return Promise.resolve(new Response("Initial large body.\n"));
      if (version === "2") return Promise.resolve(new Response("Updated large body.\n"));
      return Promise.resolve(new Response("", { status: 404 }));
    });

    await using screen = await render(filePreview("large.md", workspaceMutationId));
    await expect.element(screen.getByText("Initial large body.")).toBeVisible();

    waitingForRefresh = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));
    waitingForRefresh = false;
    await screen.rerender(filePreview("large.md", workspaceMutationId));

    await expect.element(screen.getByText("Updated large body.")).toBeVisible();
  });
});

describe("save file", () => {
  it("offers one Save file, whether the toolbar or the preview provides it", async () => {
    using _settings = setup();
    state.file = { relativePath: "notes.txt", contents: "notes", byteLength: 5, truncated: false };
    await using screen = await render(filePreview("notes.txt"));
    await expect.element(screen.getByRole("button", { name: "Save file" })).toBeVisible();

    await screen.rerender(documentPreview("mutation-1", "revision-1"));
    await expect.element(screen.getByTestId("office-preview")).toBeVisible();
    expect(screen.getByRole("button", { name: "Save file" }).elements()).toHaveLength(1);
  });
});

describe("workspace image previews", () => {
  it("omits the word-wrap toggle on SVG image previews", async () => {
    using _settings = setup();
    const contents = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';
    state.file = {
      relativePath: "icon.svg",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    state.assetUrl = {
      _tag: "Success",
      url: `data:image/svg+xml,${encodeURIComponent(contents)}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    await using screen = await render(filePreview("icon.svg"));
    await expect.element(screen.getByRole("img", { name: "icon.svg" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /word wrap/i }))
      .not.toBeInTheDocument();
  });
});

describe("workspace image preview refresh", () => {
  it("reloads an open image when workspace files refresh", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    state.file = null;
    const seenRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      seenRevisions.push(revision);
      return {
        _tag: "Success",
        url: "/assets/diagram.png",
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
    };
    await using screen = await render(filePreview("diagram.png"));
    await vi.waitFor(() => expect(seenRevisions).not.toHaveLength(0));
    const loaded = seenRevisions.at(-1);

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));

    await vi.waitFor(() => {
      expect(seenRevisions.at(-1)).toEqual(expect.any(String));
      expect(seenRevisions.at(-1)).not.toBe(loaded);
    });
  });
});

describe("rendered Markdown select all", () => {
  it("selects only the rendered file, including after a task toggle", async () => {
    using _settings = setup();
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {markdownPreview(false, "- [ ] Task item\n\nRendered file body.\n")}
      </>,
    );
    const expectFileOnlySelection = async () => {
      await userEvent.keyboard(
        isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
      );
      const selection = window.getSelection()?.toString() ?? "";
      expect(selection).toContain("Rendered file body.");
      expect(selection).not.toContain("Transcript text from the chat thread.");
    };

    await userEvent.click(screen.getByText("Rendered file body."));
    await expectFileOnlySelection();
    // A toggled checkbox keeps focus on an input inside the preview.
    await userEvent.click(screen.getByRole("checkbox"));
    await expectFileOnlySelection();
  });

  it("copies the whole chunked file with its own line endings", async () => {
    using _settings = setup();
    const contents = `first\r\r# ${"x\r\r# ".repeat(2_000)}end`;
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "cr.md")}
      </div>,
    );
    const firstChunk = await vi.waitFor(() => {
      const first = document.querySelector("h1");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(firstChunk);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.clipboardData?.getData("text/plain");
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toBe(contents);
  });

  it("selects and copies the whole file in a large rendered Markdown preview", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const block = `## Section\n\n${"Paragraph body text. ".repeat(4)}\n\n`;
    const contents = `Loaded opening body.\n\n${block.repeat(400)}Trailing sentinel.`;
    state.assetUrl = {
      _tag: "Success",
      url: "/assets/large.md",
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/large.md"
          ? Promise.resolve(new Response(contents))
          : realFetch(input, init),
      );
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {sized(markdownPreview(true, `Initial preview.\n\n${block.repeat(40)}`, "large.md"))}
      </>,
    );
    await expect.element(screen.getByText("Loaded opening body.")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Trailing sentinel.");

    await userEvent.click(screen.getByText("Loaded opening body."));
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    const selection = window.getSelection()?.toString() ?? "";
    expect(selection).toContain("Loaded opening body.");
    expect(selection).not.toContain("Transcript text from the chat thread.");

    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.clipboardData?.getData("text/plain");
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toBe(contents);
  });

  it("copies only a word selected inside the preview", async () => {
    using _settings = setup();
    await using screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, "---\ntitle: Internal draft\n---\n\nHello\n", "draft.md")}
      </div>,
    );
    await userEvent.dblClick(screen.getByText("Hello"));
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied?.trim()).toBe("Hello");
  });

  it("copies every section when the native Select All command runs", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = Array.from(
      { length: 500 },
      (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
    ).join("\n");
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "long.md")}
      </div>,
    );
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(heading);
    // The context menu's and Edit menu's Select All run this command, not a key event.
    document.execCommand("selectAll");
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      // Unhandled, the browser copies the selection as the page renders it.
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toContain("Section 0");
    expect(copied).toContain("Section 250");
    expect(copied).toContain("Section 499");
  });

  it("keeps a selection's start while it is dragged across offscreen sections", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = Array.from(
      { length: 2000 },
      (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
    ).join("\n");
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "dragged.md")}
      </div>,
    );
    const paragraphText = (index: number) =>
      [...document.querySelectorAll("p")].find(
        (paragraph) => paragraph.textContent === `Paragraph ${index}.`,
      )?.firstChild ?? null;
    const start = await vi.waitFor(() => {
      const text = paragraphText(1);
      expect(text).not.toBeNull();
      return text!;
    });
    await userEvent.click(start.parentElement!);
    const selection = document.getSelection()!;
    const selectionChange = () =>
      new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
    let changed = selectionChange();
    selection.setBaseAndExtent(start, 5, start, 6);
    await changed;
    const scroller = document.querySelector<HTMLElement>("[data-file-content-focus]")!;
    // A drag that scrolls the list moves the selection's end onto each newly shown row.
    let focus: Node = start;
    let end = paragraphText(1000);
    while (!end) {
      scroller.scrollTop += 3000;
      await vi.waitFor(() => {
        const bottom = scroller.getBoundingClientRect().bottom;
        const shown = [...document.querySelectorAll("p")].findLast(
          (paragraph) =>
            paragraph.textContent?.startsWith("Paragraph") &&
            paragraph.getBoundingClientRect().top < bottom,
        )?.firstChild;
        expect(shown && shown !== focus).toBe(true);
        focus = shown!;
      });
      changed = selectionChange();
      selection.extend(focus, 4);
      await changed;
      end = paragraphText(1000);
    }
    selection.extend(end, 4);
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toMatch(/^raph 1\./);
    expect(copied).toContain("Section 600");
    expect(copied).toMatch(/Section 1000\n+Para$/);
  });
});

describe("table preview select all", () => {
  it("selects only the table, headers included, in a CSV preview", async () => {
    using _settings = setup();
    using _style = withAppCss();
    state.file = {
      relativePath: "cities.csv",
      contents: "name,city\nAda,London\nBob,Paris\n",
      byteLength: 31,
      truncated: false,
    };
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {sized(filePreview("cities.csv"))}
      </>,
    );
    await userEvent.click(screen.getByText("London"));
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    const selection = window.getSelection()?.toString() ?? "";
    expect(selection).toContain("city");
    expect(selection).toContain("London");
    expect(selection).not.toContain("Transcript text from the chat thread.");
  });

  it("selects only the table, headers included, in archive and SQLite previews", async () => {
    using _style = withAppCss();
    const selectAll = isMacPlatform(navigator.platform)
      ? "{Meta>}a{/Meta}"
      : "{Control>}a{/Control}";
    const archiveSrc = URL.createObjectURL(
      new Blob([
        await new JSZip().file("readme.txt", "hello").generateAsync({ type: "arraybuffer" }),
      ]),
    );
    const [{ default: initSqlJs }, { default: wasmUrl }] = await Promise.all([
      import("sql.js"),
      import("sql.js/dist/sql-wasm.wasm?url"),
    ]);
    const SQL = await initSqlJs({ locateFile: () => wasmUrl });
    const database = new SQL.Database();
    database.run(
      "CREATE TABLE products (name TEXT, price INTEGER); INSERT INTO products VALUES ('Widget Alpha', 29)",
    );
    const sqliteSrc = URL.createObjectURL(new Blob([new Uint8Array(database.export())]));
    database.close();
    try {
      {
        await using screen = await render(
          <>
            <p>Transcript text from the chat thread.</p>
            {sized(<BinaryViewer src={archiveSrc} name="bundle.zip" kind="archive" />)}
          </>,
        );
        await expect.element(screen.getByText("readme.txt")).toBeVisible();
        await userEvent.click(screen.getByText("1 KB"));
        await userEvent.keyboard(selectAll);
        const selection = window.getSelection()?.toString() ?? "";
        expect(selection).toContain("Name");
        expect(selection).toContain("readme.txt");
        expect(selection).not.toContain("Archive contents");
        expect(selection).not.toContain("Transcript text from the chat thread.");
      }

      {
        await using screen = await render(
          <>
            <p>Transcript text from the chat thread.</p>
            {sized(<BinaryViewer src={sqliteSrc} name="catalog.sqlite" kind="sqlite" />)}
          </>,
        );
        await expect.element(screen.getByText("Widget Alpha")).toBeVisible();
        await userEvent.click(screen.getByText("Widget Alpha"));
        await userEvent.keyboard(selectAll);
        const selection = window.getSelection()?.toString() ?? "";
        expect(selection).toContain("price");
        expect(selection).toContain("Widget Alpha");
        expect(selection).not.toContain("Read-only.");
        expect(selection).not.toContain("Transcript text from the chat thread.");

        window.getSelection()?.removeAllRanges();
        const scroller = screen
          .getByRole("table", { name: "catalog.sqlite: products" })
          .element().parentElement;
        await act(() =>
          screen.container.querySelector<HTMLButtonElement>('[aria-label="Table"]')!.focus(),
        );
        await userEvent.tab();
        expect(document.activeElement).toBe(scroller);
        await userEvent.keyboard(selectAll);
        const tabSelection = window.getSelection()?.toString() ?? "";
        expect(tabSelection).toContain("price");
        expect(tabSelection).toContain("Widget Alpha");
        expect(tabSelection).not.toContain("Read-only.");
        expect(tabSelection).not.toContain("Transcript text from the chat thread.");
      }
    } finally {
      URL.revokeObjectURL(archiveSrc);
      URL.revokeObjectURL(sqliteSrc);
    }
  });
});

function stubWordDocumentWorker(pages: readonly WordPageSize[], spans: readonly WordSpan[]) {
  const RealWorker = globalThis.Worker;
  class StubWordWorker extends EventTarget {
    private terminated = false;
    onerror: Worker["onerror"] = null;
    onmessage: Worker["onmessage"] = null;
    onmessageerror: Worker["onmessageerror"] = null;

    postMessage(message: { id?: number; method?: string; cancel?: number }) {
      if (this.terminated || typeof message.id !== "number") return;
      const value =
        message.method === "open"
          ? { pages, loading: false }
          : message.method === "text"
            ? spans
            : undefined;
      queueMicrotask(() => {
        if (this.terminated) return;
        this.dispatchEvent(
          new MessageEvent("message", {
            data: { id: message.id, ok: true, value, transferred: [] },
          }),
        );
      });
    }

    terminate() {
      this.terminated = true;
    }
  }

  return stubGlobal(
    "Worker",
    function WorkerStub(scriptURL: string | URL, options?: WorkerOptions) {
      if (String(scriptURL).includes("document.worker")) return new StubWordWorker();
      return new RealWorker(scriptURL, options);
    },
  );
}

describe("Word document preview select all", () => {
  it("selects only the document text, excluding surrounding UI and subheader", async () => {
    using _settings = setup();
    using _style = withAppCss();
    // Stub only the ~30 MB Word WASM worker so the test stays fast while exercising the real
    // OpenXmlOfficeViewer, WordDocument, OfficePages, and WordTextLayer DOM.
    using _worker = stubWordDocumentWorker(
      [{ width: 612, height: 792, background: "#fff" }],
      [
        {
          text: "Quarterly Engineering Brief",
          left: 0.1,
          top: 0.1,
          size: 0.03,
          transform: "scaleX(1)",
          dir: "ltr",
          link: undefined,
          title: undefined,
          after: "br",
        },
        {
          text: "Throughput improved after worker migration.",
          left: 0.1,
          top: 0.15,
          size: 0.02,
          transform: "scaleX(1)",
          dir: "ltr",
          link: undefined,
          title: undefined,
          after: undefined,
        },
      ],
    );
    const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
    const bytes = await new JSZip()
      .file(
        "[Content_Types].xml",
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      )
      .file(
        "_rels/.rels",
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      )
      .file("word/document.xml", `<w:document ${ns}><w:body/></w:document>`)
      .generateAsync({ type: "arraybuffer" });
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/report.docx"
          ? Promise.resolve(new Response(bytes))
          : realFetch(input, init),
      );
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {sized(<OpenXmlOfficeViewer src="/assets/report.docx" name="report.docx" kind="docx" />)}
      </>,
    );
    await expect.element(screen.getByText("1 page · Fit to width")).toBeVisible();
    await expect.element(screen.getByText("Quarterly Engineering Brief")).toBeVisible();

    await userEvent.click(screen.getByText("Quarterly Engineering Brief"));
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    const selection = window.getSelection()?.toString() ?? "";
    expect(selection).toContain("Quarterly Engineering Brief");
    expect(selection).toContain("Throughput improved after worker migration.");
    expect(selection).not.toContain("Transcript text from the chat thread.");
    expect(selection).not.toContain("Fit to width");
  });
});

describe("PowerPoint preview select all", () => {
  it("selects only the slides and speaker notes, excluding surrounding UI and subheader", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const RealWorker = globalThis.Worker;
    class StubSlideWorker extends EventTarget {
      postMessage(message: { id?: number; method?: string }) {
        if (typeof message.id !== "number") return;
        const value =
          message.method === "open"
            ? [{ width: 960, height: 540, hidden: false, notes: "Mention the hiring plan." }]
            : { kind: "cancelled" };
        queueMicrotask(() =>
          this.dispatchEvent(
            new MessageEvent("message", {
              data: { id: message.id, ok: true, value, transferred: [] },
            }),
          ),
        );
      }
      terminate() {}
    }
    using _worker = stubGlobal(
      "Worker",
      function WorkerStub(scriptURL: string | URL, options?: WorkerOptions) {
        if (String(scriptURL).includes("presentation.worker")) return new StubSlideWorker();
        return new RealWorker(scriptURL, options);
      },
    );
    const noop = () => {};
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {sized(<Presentation bytes={new ArrayBuffer(8)} onDetails={noop} onError={noop} />)}
      </>,
    );
    await expect.element(screen.getByText("Mention the hiring plan.")).toBeVisible();

    await userEvent.click(screen.getByText("Mention the hiring plan."));
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    const selection = window.getSelection()?.toString() ?? "";
    window.getSelection()?.removeAllRanges();
    expect(selection).toContain("Mention the hiring plan.");
    expect(selection).not.toContain("Transcript text from the chat thread.");
    expect(selection).not.toContain("Slide 1 of 1");
  });
});

describe("rendered Markdown keyboard scrolling", () => {
  const longMarkdown = Array.from(
    { length: 200 },
    (_, index) => `## Section ${index + 1}\n\nParagraph ${index + 1}.\n`,
  ).join("\n");
  const withAppCss = () => {
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    return { [Symbol.dispose]: () => style.remove() };
  };
  const scroller = () => {
    const list = document.querySelector<HTMLElement>(".scrollbar-gutter-both");
    expect(list).not.toBeNull();
    return list!;
  };

  it("scrolls with PageDown after clicking the rendered text", async () => {
    using _settings = setup();
    using _style = withAppCss();
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, longMarkdown, "long.md")}
      </div>,
    );
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    expect(scroller().scrollHeight).toBeGreaterThan(scroller().clientHeight);
    await userEvent.click(heading);
    await userEvent.keyboard("{PageDown}");
    await vi.waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
  });

  it("pages with Space and Shift+Space instead of typing into the composer", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const typed: string[] = [];
    const redirect = (event: KeyboardEvent) => {
      if (!shouldTypeToFocusComposer(event)) return;
      event.preventDefault();
      typed.push(event.key);
    };
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, longMarkdown, "long.md")}
      </div>,
    );
    window.addEventListener("keydown", redirect, true);
    using _redirect = {
      [Symbol.dispose]: () => window.removeEventListener("keydown", redirect, true),
    };
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(heading);
    // Space pages with a smooth scroll; a key pressed mid-animation stops short of the edge.
    const scrollEnd = () =>
      new Promise((resolve) => scroller().addEventListener("scrollend", resolve, { once: true }));
    const settled = scrollEnd();
    await userEvent.keyboard(" ");
    await settled;
    expect(typed).toEqual([]);
    const paged = scroller().scrollTop;
    expect(paged).toBeGreaterThan(0);
    await userEvent.keyboard("{Shift>} {/Shift}");
    // The smooth scroll back can end a few pixels short of the top under load.
    await vi.waitFor(() => expect(scroller().scrollTop).toBeLessThan(paged));
    expect(typed).toEqual([]);
  });

  it.each([
    ["focus moves into the panel", undefined],
    ["a tree row opens the file", "[data-file-content-focus]"],
  ])("scrolls with PageDown once %s", async (_case, selector) => {
    using _settings = setup();
    using _style = withAppCss();
    await using _screen = await render(
      <div
        {...workspaceAreaProps("panel", 1, "Workspace panel")}
        style={{ height: 600, display: "flex", flexDirection: "column" }}
      >
        <div data-right-panel-surface-content style={{ display: "contents" }}>
          {markdownPreview(false, longMarkdown, "long.md")}
        </div>
      </div>,
    );
    await vi.waitFor(() => {
      expect(document.querySelector("h2")).not.toBeNull();
      expect(scroller().scrollHeight).toBeGreaterThan(scroller().clientHeight);
    });
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    if (selector) focus.request({ area: "panel", selector });
    else focus.focus("panel");
    await vi.waitFor(() => expect(document.activeElement).toBe(scroller()));
    await userEvent.keyboard("{PageDown}");
    await vi.waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
  });
});

describe("rendered Markdown fragment links", () => {
  it("scrolls to a heading in a piece the list has not mounted yet", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const sections = Array.from(
      { length: 40 },
      (_, index) => `## Part ${index}\n\n${"Words. ".repeat(80)}`,
    );
    const contents = `[Jump](#bottom-section)\n\n## Setup\n\n${sections.join("\n\n")}\n\n## Bottom Section\n\n<a id="setup">Explicit</a> [Back](#setup-1)\n`;
    await using screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "fragment-links.md")}
      </div>,
    );
    const link = screen.getByRole("link", { name: "Jump" });
    await expect.element(link).toBeVisible();
    expect(document.getElementById("user-content-bottom-section")).toBeNull();
    await userEvent.click(link);
    await expect.element(screen.getByRole("heading", { name: "Bottom Section" })).toBeInViewport();
    // The later explicit id="setup" takes the slug, so the earlier heading is setup-1.
    await userEvent.click(screen.getByRole("link", { name: "Back" }));
    await expect.element(screen.getByRole("heading", { name: "Setup" })).toBeInViewport();
  });
});
describe("rendered Markdown relative images", () => {
  it.each([
    ["2026-11-23T14:05/README.md", "/workspace/2026-11-23T14:05/diagram.png"],
    ["/README.md", "/diagram.png"],
  ])("resolves relative images in %s against its folder", async (relativePath, expectedPath) => {
    using _settings = setup();
    await using _screen = await render(
      markdownPreview(false, "![diagram](diagram.png)\n", relativePath),
    );
    await vi.waitFor(() => expect(state.assetResources).not.toHaveLength(0));
    expect(state.assetResources).toContainEqual(
      expect.objectContaining({ _tag: "media-file", path: expectedPath }),
    );
  });
});

describe("rendered Markdown image refresh", () => {
  it("re-mints embedded workspace images when workspace files refresh", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const seenRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      seenRevisions.push(revision);
      return {
        _tag: "Success",
        url: `data:image/png;base64,${typeof revision === "string" ? "djI=" : "djE="}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
    };
    await using screen = await render(markdownPreview(false, "![diagram](diagram.png)\n"));
    await vi.waitFor(() => expect(seenRevisions).not.toHaveLength(0));
    const loaded = seenRevisions.at(-1);

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));

    await vi.waitFor(() => {
      expect(seenRevisions.at(-1)).toEqual(expect.any(String));
      expect(seenRevisions.at(-1)).not.toBe(loaded);
    });
  });
});

describe("large rendered Markdown image refresh", () => {
  it("re-mints embedded workspace images when workspace files refresh", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const imageRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      if (!JSON.stringify(state.assetResources.at(-1)).includes("diagram.png")) {
        return {
          _tag: "Success",
          url: "/assets/large-image.md",
          expiresAt: Number.MAX_SAFE_INTEGER,
        };
      }
      imageRevisions.push(revision);
      return {
        _tag: "Success",
        url: `data:image/png;base64,${typeof revision === "string" ? "djI=" : "djE="}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/large-image.md"
          ? Promise.resolve(new Response("![diagram](diagram.png)\n\nPast the first megabyte\n"))
          : realFetch(input, init),
      );
    await using screen = await render(markdownPreview(true, "![diagram](diagram.png)\n", "big.md"));
    await expect.element(screen.getByText("Past the first megabyte")).toBeVisible();
    await vi.waitFor(() => expect(imageRevisions).not.toHaveLength(0));
    const loaded = imageRevisions.at(-1);

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));
    await expect.element(screen.getByText("Past the first megabyte")).toBeVisible();

    await vi.waitFor(() => {
      expect(imageRevisions.at(-1)).toEqual(expect.any(String));
      expect(imageRevisions.at(-1)).not.toBe(loaded);
    });
  });
});

function withAppCss() {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

function sized(children: ReactNode) {
  return (
    <div style={{ width: 500, height: 400, display: "flex", flexDirection: "column" }}>
      {children}
    </div>
  );
}

describe("rendered Markdown scroll position", () => {
  const sections = Array.from(
    { length: 200 },
    (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
  ).join("\n");
  const scroller = () =>
    document.querySelector<HTMLElement>(".scrollbar-gutter-both") ?? expect.unreachable();
  /** The first heading in view and its offset from the top of the viewport. */
  const readingPosition = () => {
    const top = scroller().getBoundingClientRect().top;
    for (const heading of scroller().querySelectorAll("h2")) {
      const offset = Math.round(heading.getBoundingClientRect().top - top);
      if (offset > -100) return { heading: heading.textContent, offset };
    }
    return null;
  };
  const scrollDown = async () => {
    scroller().scrollTop = 3000;
    scroller().dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(readingPosition()?.heading).not.toBe("Section 0"));
    return readingPosition();
  };
  const expectReadingPosition = (saved: ReturnType<typeof readingPosition>) =>
    vi.waitFor(() => {
      const position = readingPosition();
      expect(position?.heading).toBe(saved?.heading);
      expect(Math.abs((position?.offset ?? 0) - (saved?.offset ?? 0))).toBeLessThanOrEqual(2);
    });

  it("restores each file's reading position after the preview remounts", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const preview = (relativePath: string) => sized(markdownPreview(false, sections, relativePath));

    let saved: ReturnType<typeof readingPosition>;
    {
      await using screen = await render(preview("reading-position.md"));
      await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
      saved = await scrollDown();
    }
    {
      await using screen = await render(preview("other.md"));
      await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
      expect(scroller().scrollTop, "another file opens at the top").toBe(0);
    }
    await using _screen = await render(preview("reading-position.md"));
    await expectReadingPosition(saved);
  });

  it("waits for the saved chunk when a reopened file is still streaming in", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const { chunks, definitions } = splitMarkdown(sections, 200);
    const preview = (loaded: number, loading: boolean) =>
      sized(
        <ChunkedMarkdown
          chunks={chunks.slice(0, loaded)}
          definitions={definitions}
          loading={loading}
          cwd="/workspace"
          relativePath="streaming.md"
          threadRef={threadRef}
          workspaceMutationId={null}
        />,
      );

    let saved: ReturnType<typeof readingPosition>;
    {
      await using screen = await render(preview(chunks.length, false));
      await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
      saved = await scrollDown();
    }
    await using screen = await render(preview(3, true));
    expect(document.querySelector(".scrollbar-gutter-both"), "no list before the chunk").toBeNull();
    await screen.rerender(preview(chunks.length, false));
    await expectReadingPosition(saved);
  });

  it("keeps each thread's position when the same file stays open across threads", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const { chunks, definitions } = splitMarkdown(sections, 200);
    const preview = (threadId: string) =>
      sized(
        <ChunkedMarkdown
          chunks={chunks}
          definitions={definitions}
          cwd="/workspace"
          relativePath="shared.md"
          threadRef={{ environmentId, threadId: ThreadId.make(threadId) }}
          workspaceMutationId={null}
        />,
      );

    await using screen = await render(preview("first"));
    await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
    const saved = await scrollDown();
    await screen.rerender(preview("second"));
    await vi.waitFor(() => expect(readingPosition()?.heading).toBe("Section 0"));
    await screen.rerender(preview("first"));
    await expectReadingPosition(saved);
  });
});

describe("rendered Markdown footnotes across chunks", () => {
  it("renders cross-chunk footnotes with document-wide numbering and one footnotes section", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const paragraphs = Array.from(
      { length: 60 },
      (_, i) =>
        `Paragraph ${i}. ${"Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(2)}`,
    );
    const markdown = [
      "A footnote reference.[^1]",
      "",
      ...paragraphs.slice(0, 35).flatMap((p) => [p, ""]),
      "Second note[^second] and repeat[^1].",
      "",
      ...paragraphs.slice(35).flatMap((p) => [p, ""]),
      "[^1]: The footnote text.",
      "[^second]: The second footnote.",
      "",
      "    - [ ] Footnote task",
    ].join("\n");
    const onTaskListChange = vi.fn();

    const split = splitMarkdown(markdown);
    expect(split.chunks.length).toBeGreaterThan(1);
    expect(split.footnotes).toBeDefined();

    await using screen = await render(
      sized(
        <ChunkedMarkdown
          {...split}
          cwd="/workspace"
          relativePath="footnotes.md"
          threadRef={threadRef}
          workspaceMutationId={null}
          onTaskListChange={onTaskListChange}
        />,
      ),
    );

    const firstRef = await vi.waitFor(() => {
      const link = screen.container.querySelector<HTMLAnchorElement>(
        'a[data-footnote-ref][href="#user-content-fn-1"]',
      );
      expect(link).not.toBeNull();
      return link!;
    });
    expect(firstRef.textContent).toBe("1");
    expect(screen.container.textContent).not.toContain("[^1]");

    // Clicking the footnote ref scrolls to the trailing footnotes section even in a virtualized list.
    firstRef.click();
    await vi.waitFor(() => {
      const sections = screen.container.querySelectorAll("section[data-footnotes]");
      expect(sections.length).toBe(1);
      expect(sections[0]!.textContent).toContain("The footnote text.");
      expect(sections[0]!.textContent).toContain("The second footnote.");
    });

    // A task in a footnote edits its line in the file, not in the section's own text.
    await act(async () =>
      screen.container
        .querySelector<HTMLInputElement>('section[data-footnotes] input[type="checkbox"]')!
        .click(),
    );
    expect(onTaskListChange).toHaveBeenCalledExactlyOnceWith({
      markerOffset: markdown.indexOf("[ ] Footnote task"),
      checked: true,
    });

    // Clicking the backref returns to the first reference (fnref-1) at the top of chunk 0.
    const backref = screen.container.querySelector<HTMLAnchorElement>(
      'section[data-footnotes] a[data-footnote-backref][href="#user-content-fnref-1"]',
    );
    expect(backref).not.toBeNull();
    const scroller = screen.container.querySelector<HTMLElement>(".scrollbar-gutter-both")!;
    expect(scroller.scrollTop).toBeGreaterThan(0);
    backref!.click();
    await vi.waitFor(() => {
      const topRef = screen.container.querySelector<HTMLAnchorElement>(
        'a[data-footnote-ref][id$="fnref-1"]',
      );
      expect(topRef).not.toBeNull();
      expect(topRef!.textContent).toBe("1");
      expect(scroller.scrollTop).toBeLessThan(200);
    });
  });
});

function withPreviewAppCss() {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

function opened(positionKey: string, children: ReactNode, height = 400) {
  return (
    <PreviewPositionKey value={positionKey}>
      <div style={{ width: 500, height, display: "flex", flexDirection: "column" }}>{children}</div>
    </PreviewPositionKey>
  );
}

describe("large text scroll position", () => {
  const log = (count: number, indexing = false, revealLine?: number) => (
    <VirtualTablePreview
      name="app.log"
      indexing={indexing}
      revealLine={revealLine ?? null}
      revealRequestId={1}
      count={count}
      columns={1}
      source
      getRows={(page) =>
        Array.from({ length: PREVIEW_PAGE_ROWS }, (_, row) => [
          `entry ${page * PREVIEW_PAGE_ROWS + row + 1}`,
        ])
      }
    />
  );
  const scroller = () =>
    document
      .querySelector<HTMLElement>("[data-preview-row]")
      ?.closest<HTMLElement>(".overflow-auto") ?? expect.unreachable();
  const firstVisibleRow = () => {
    const top = scroller().getBoundingClientRect().top;
    const row = Array.from(scroller().querySelectorAll<HTMLElement>("[data-preview-row]")).find(
      (node) => node.getBoundingClientRect().bottom > top + 1,
    );
    return Number(row?.dataset.previewRow);
  };

  it("returns a reopened log to its line, once that line has streamed in", async () => {
    using _style = withPreviewAppCss();
    let saved: number;
    {
      await using _screen = await render(opened("app.log", log(5000)));
      await vi.waitFor(() => expect(firstVisibleRow()).toBe(0));
      scroller().scrollTop = 1000 * 29;
      scroller().dispatchEvent(new Event("scroll"));
      await vi.waitFor(() => expect(firstVisibleRow()).toBeGreaterThan(900));
      saved = firstVisibleRow();
    }
    {
      await using _screen = await render(opened("other.log", log(5000)));
      await vi.waitFor(() => expect(firstVisibleRow(), "another file opens at the top").toBe(0));
    }
    await using screen = await render(opened("app.log", log(100)));
    await vi.waitFor(() => expect(firstVisibleRow()).toBe(0));
    await screen.rerender(opened("app.log", log(5000)));
    await vi.waitFor(() => expect(firstVisibleRow()).toBe(saved));
  });

  it.each([{ indexing: true }, { indexing: false }])(
    "keeps the reading row past a cited line on return (indexing: $indexing)",
    async ({ indexing }) => {
      using _style = withPreviewAppCss();
      const key = `cited-log-${indexing}`;
      {
        await using _screen = await render(opened(key, log(66000, false, 1000), 608));
        await vi.waitFor(() => expect(firstVisibleRow()).toBe(999));
        scroller().scrollTop = 1499 * 29;
        scroller().dispatchEvent(new Event("scroll"));
        await vi.waitFor(() => expect(firstVisibleRow()).toBe(1499));
      }
      // While indexing, the viewer has no line request yet.
      await using screen = await render(
        opened(key, indexing ? log(2000, true) : log(66000, false, 1000), 608),
      );
      if (indexing) {
        await vi.waitFor(() => expect(firstVisibleRow()).toBe(1499));
        await screen.rerender(opened(key, log(66000, false, 1000), 608));
      }
      await vi.waitFor(() => expect(firstVisibleRow()).toBe(1499));
    },
  );

  const wrappedLog = (
    count: number,
    { missingPage = -1, indexing = false, wrap = true, wide = false } = {},
  ) => (
    <VirtualTablePreview
      name="wrapped.log"
      count={count}
      indexing={indexing}
      columns={wide ? 8 : 1}
      source={!wide}
      wrap={wrap}
      getRows={(page) =>
        page === missingPage
          ? undefined
          : Array.from({ length: PREVIEW_PAGE_ROWS }, (_, local) => {
              const index = page * PREVIEW_PAGE_ROWS + local;
              return [
                `entry ${index}: ${index >= 80 ? "wrapped content ".repeat(wide && index >= 96 ? 2 : 60) : ""}`,
              ];
            })
      }
    />
  );
  const row = (index: number) =>
    scroller().querySelector<HTMLElement>(`[data-preview-row="${index}"]`);
  const waitForRowLayout = (index: number) =>
    new Promise<void>((resolve) => {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        resolve();
      });
      observer.observe(row(index)!);
    });
  const atEnd = (index: number) =>
    Math.abs(
      (row(index)?.getBoundingClientRect().bottom ?? 0) - scroller().getBoundingClientRect().bottom,
    ) < 2;
  const scrollToEnd = async () => {
    await vi.waitFor(() => expect(firstVisibleRow()).toBe(0));
    await act(() =>
      scroller().dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
    );
    await vi.waitFor(() => expect(atEnd(99)).toBe(true));
    await act(() => scroller().dispatchEvent(new Event("scroll")));
  };
  const scrollToRow = async (index: number) => {
    const viewport = scroller();
    await act(() => {
      viewport.scrollTop +=
        row(index)!.getBoundingClientRect().top - viewport.getBoundingClientRect().top + 2;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => expect(firstVisibleRow()).toBe(index));
  };

  it.each([
    { name: "an interior row in the wrapped tail", interior: true, count: 100 },
    { name: "the new bottom after truncation", interior: false, count: 98 },
  ])("restores $name when reopening a preview", async ({ name, interior, count }) => {
    using _style = withPreviewAppCss();
    {
      await using _screen = await render(opened(name, wrappedLog(100)));
      await scrollToEnd();
      if (interior) await scrollToRow(94);
    }
    await using screen = await render(
      opened(name, wrappedLog(interior ? count : 85, { indexing: !interior })),
    );
    if (!interior) {
      await vi.waitFor(() => expect(firstVisibleRow()).toBe(0));
      await screen.rerender(opened(name, wrappedLog(count)));
    }
    await vi.waitFor(() => {
      if (interior) expect(firstVisibleRow()).toBe(94);
      else expect(atEnd(count - 1)).toBe(true);
    });
  });

  it("shows a submitted comment inline again after the file view remounts", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const commentThread = { environmentId, threadId: ThreadId.make("comment-remount-thread") };
    const contents = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    state.file = {
      relativePath: "src/remount.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    useComposerDraftStore.getState().addReviewComment(
      commentThread,
      buildFileReviewComment({
        id: "remounted-comment",
        filePath: "src/remount.ts",
        startLine: 1,
        endLine: 2,
        text: "Rename these",
        contents,
      }),
    );

    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/remount.ts", null, null, commentThread)}
      </div>,
    );

    await vi.waitFor(() =>
      expect(
        screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector('[data-line="2"]'),
      ).toBeTruthy(),
    );
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector("[data-diff-comment-annotation]")?.textContent ?? "",
      ).toContain("Rename these"),
    );
  });

  it.each(["before the file view opens", "after it opened on cached contents"])(
    "keeps the code a comment quotes when the file changed %s",
    async (when) => {
      using _settings = setup();
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
      const thread = { environmentId, threadId: ThreadId.make(`stale-comment ${when}`) };
      const original = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
      const show = (contents: string) => {
        state.file = {
          relativePath: "src/stale.ts",
          contents,
          byteLength: contents.length,
          truncated: false,
        };
        return (
          <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
            {filePreview("src/stale.ts", null, null, thread)}
          </div>
        );
      };
      useComposerDraftStore.getState().addReviewComment(
        thread,
        buildFileReviewComment({
          id: "stale-comment",
          filePath: "src/stale.ts",
          startLine: 2,
          endLine: 2,
          text: "Rename this",
          contents: original,
        }),
      );
      const changed = `// new a\n// new b\n${original}`;
      const openedOnCache = when.startsWith("after");

      await using screen = await render(show(openedOnCache ? original : changed));
      const annotation = () => screen.container.querySelector("[data-diff-comment-annotation]");
      if (openedOnCache) {
        await vi.waitFor(() => expect(annotation()?.textContent).toContain("Rename this"));
        await screen.rerender(show(changed));
      }
      const editor = await vi.waitFor(() => {
        const content = screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector<HTMLElement>('[data-content][contenteditable="true"]');
        expect(content?.textContent).toContain("// new b");
        return content!;
      });
      await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
      await userEvent.keyboard("x");
      await vi.waitFor(() => expect(state.optimistic?.contents).toContain("x"));

      expect(annotation()).toBeNull();
      expect(
        useComposerDraftStore.getState().getComposerDraft(thread)?.reviewComments[0],
      ).toMatchObject({ startIndex: 1, diff: "const two = 2;" });
    },
  );

  it("keeps a manual scroll made before the final page arrives", async () => {
    using _style = withPreviewAppCss();
    const key = "wrapped log with delayed final page";
    {
      await using _screen = await render(opened(key, wrappedLog(100)));
      await scrollToEnd();
    }
    await using screen = await render(opened(key, wrappedLog(100, { missingPage: 3 })));
    await vi.waitFor(() => expect(row(94)?.textContent).toContain("entry 94"));
    await scrollToRow(94);
    await screen.rerender(opened(key, wrappedLog(100)));
    await vi.waitFor(() => expect(row(99)?.textContent).toContain("entry 99"));
    await waitForRowLayout(99);
    expect(firstVisibleRow()).toBe(94);
  });

  it.each([false, true])(
    "handles a late preceding page with manual scrolling set to %s",
    async (manualScroll) => {
      using _style = withPreviewAppCss();
      const key = `wrapped log with late preceding page ${manualScroll}`;
      {
        await using _screen = await render(opened(key, wrappedLog(100)));
        await scrollToEnd();
        await scrollToRow(96);
      }
      await using screen = await render(opened(key, wrappedLog(100, { missingPage: 2 })));
      await vi.waitFor(() => expect(row(96)?.textContent).toContain("entry 96"));
      await waitForRowLayout(96);
      const viewport = scroller();
      if (manualScroll) {
        viewport.style.overflowAnchor = "none";
        await scrollToRow(97);
      }
      const manualTop = viewport.scrollTop;
      await screen.rerender(opened(key, wrappedLog(100)));
      await vi.waitFor(() => expect(row(94)?.textContent).toContain("entry 94"));
      if (manualScroll) {
        await waitForRowLayout(94);
        expect(viewport.scrollTop).toBe(manualTop);
      } else await vi.waitFor(() => expect(firstVisibleRow()).toBe(96));
    },
  );

  it("keeps a wide table at the bottom when the preceding tail page arrives last", async () => {
    using _style = withPreviewAppCss();
    const key = "wide table with late preceding page";
    {
      await using _screen = await render(opened(key, wrappedLog(100, { wide: true })));
      await scrollToEnd();
    }
    await using screen = await render(opened(key, wrappedLog(100, { wide: true, missingPage: 2 })));
    // Require the preview to preserve the bottom even when the browser does not anchor it.
    scroller().style.overflowAnchor = "none";
    await vi.waitFor(() => expect(atEnd(99)).toBe(true));
    await waitForRowLayout(99);
    await screen.rerender(opened(key, wrappedLog(100, { wide: true })));
    await vi.waitFor(() => {
      expect(row(94)?.offsetHeight).toBeGreaterThan(29);
      expect(atEnd(99)).toBe(true);
    });
  });

  it("allows scrolling up after a saved tail row can no longer align with the top", async () => {
    using _style = withPreviewAppCss();
    const key = "wrapped log with wrap turned off";
    {
      await using _screen = await render(opened(key, wrappedLog(100)));
      await scrollToEnd();
      await scrollToRow(94);
    }
    await using _screen = await render(opened(key, wrappedLog(100, { wrap: false })));
    const viewport = scroller();
    await vi.waitFor(() => {
      expect(viewport.scrollTop).toBeGreaterThan(0);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2);
    });
    await act(() => {
      viewport.scrollTop -= 3 * 29;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => expect(firstVisibleRow()).toBeLessThan(87));
  });
});

describe("notebook scroll position", () => {
  const notebook = (
    <NotebookPreview
      notebook={{
        type: "notebook",
        language: "python",
        cells: Array.from({ length: 40 }, (_, index) => ({
          kind: "raw" as const,
          source: Array.from({ length: 8 }, (_, line) => `cell ${index} line ${line}`).join("\n"),
          outputs: [],
        })),
      }}
    />
  );
  const scroller = () =>
    document.querySelector<HTMLElement>("section")?.closest<HTMLElement>(".overflow-auto") ??
    expect.unreachable();
  const readingPosition = () => {
    const top = scroller().getBoundingClientRect().top;
    const cells = Array.from(scroller().querySelectorAll("section"));
    const cell = cells.findIndex((node) => node.getBoundingClientRect().bottom > top);
    return { cell, offset: Math.round(top - cells[cell]!.getBoundingClientRect().top) };
  };

  it("keeps cells shown with Show more when the notebook closes without another scroll", async () => {
    using _style = withPreviewAppCss();
    {
      await using screen = await render(opened("expanded.ipynb", notebook));
      await screen.getByRole("button", { name: /Show more cells/ }).click();
      await vi.waitFor(() => expect(scroller().querySelectorAll("section")).toHaveLength(40));
    }
    await using _screen = await render(opened("expanded.ipynb", notebook));
    await vi.waitFor(() => expect(scroller().querySelectorAll("section")).toHaveLength(40));
  });

  it("returns a reopened notebook to its cell, including cells shown with Show more", async () => {
    using _style = withPreviewAppCss();
    let saved: ReturnType<typeof readingPosition>;
    {
      await using screen = await render(opened("analysis.ipynb", notebook));
      await screen.getByRole("button", { name: /Show more cells/ }).click();
      await vi.waitFor(() => expect(scroller().querySelectorAll("section")).toHaveLength(40));
      scroller().scrollTop = scroller().scrollHeight - scroller().clientHeight - 200;
      scroller().dispatchEvent(new Event("scroll"));
      saved = readingPosition();
      expect(saved.cell, "scrolled into the cells Show more added").toBeGreaterThan(20);
    }
    {
      await using _screen = await render(opened("other.ipynb", notebook));
      await vi.waitFor(() => expect(scroller().querySelectorAll("section")).toHaveLength(20));
      expect(scroller().scrollTop, "another notebook opens at the top").toBe(0);
    }
    await using _screen = await render(opened("analysis.ipynb", notebook));
    await vi.waitFor(() => {
      const position = readingPosition();
      expect(position.cell).toBe(saved.cell);
      expect(Math.abs(position.offset - saved.offset)).toBeLessThanOrEqual(2);
    });
  });
});

it("highlights Jupyter kernel languages while keeping labels and raw cells plain", async () => {
  // Loading a grammar on first use can outlast waitFor on a busy runner.
  await preloadHighlighter({
    themes: Object.values(DEFAULT_THEMES),
    langs: ["rust", "cpp", "csharp", "fsharp", "zsh"],
  });
  for (const [language, source] of [
    ["Rust", 'fn main() { println!("hi"); }'],
    ["C++17", "int main() { return 0; }"],
    ["C#", "class C { int x = 1; }"],
    ["F#", "let answer = 42"],
    ["Bash", 'if [ -n "$HOME" ]; then echo "hi"; fi'],
  ] as const) {
    const cells = (["code", "raw"] as const).map((kind) => ({ kind, source, outputs: [] }));
    const notebook = { type: "notebook" as const, language, cells };
    await using screen = await render(<NotebookPreview notebook={notebook} />);
    expect(screen.getByRole("status").first().element().textContent).toContain(`· ${language}`);
    expect(screen.container.querySelector("section > div")?.textContent).toBe(`${language} · 1`);
    await vi.waitFor(() => {
      const [code, raw] = [...screen.container.querySelectorAll("diffs-container")].map((el) => {
        const spans = el.shadowRoot?.querySelectorAll("[data-line] span") ?? [];
        return new Set(Array.from(spans, (span) => getComputedStyle(span).color)).size;
      });
      expect(code, language).toBeGreaterThan(1);
      expect(raw, `raw:${language}`).toBe(1);
    });
  }
});

it("groups a truncated preview's byte count in the app language, not the browser's", async () => {
  using _settings = setup();
  const { persistence } = ensureLocalApi();
  let savedSettings: ClientSettings | null = null;
  using _readSettings = vi
    .spyOn(persistence, "getClientSettings")
    .mockImplementation(async () => savedSettings);
  using _writeSettings = vi
    .spyOn(persistence, "setClientSettings")
    .mockImplementation(async (settings) => {
      savedSettings = settings;
    });
  __resetClientSettingsPersistenceForTests();
  const setLanguage = async (language: string) => {
    await act(async () => {
      await updateClientSettings({ language });
      await whenLocaleReady();
    });
  };
  try {
    startI18n();
    await setLanguage("de");
    state.file = {
      relativePath: "flow.mmd",
      contents: "graph TD\n  A --> B\n",
      byteLength: 2_345_678,
      truncated: true,
    };
    await using screen = await render(<I18nProvider>{filePreview("flow.mmd")}</I18nProvider>);
    const byteCount = () => /einer (\S+) Byte/.exec(screen.container.textContent ?? "")?.[1];
    await vi.waitFor(() => expect(byteCount()).toBe("2.345.678"));
  } finally {
    await setLanguage("en");
    __resetClientSettingsPersistenceForTests();
    // Restore the GT fallback locale for tests that render without an I18nProvider.
    initializeI18n(() => {});
  }
});

it("selects only notebook content on Cmd/Ctrl+A", async () => {
  using _style = withAppCss();
  const baseCells = [
    { kind: "markdown" as const, source: "Quarterly analysis notes.", outputs: [] },
    {
      kind: "code" as const,
      source: "total = 42",
      outputs: [
        {
          kind: "text" as const,
          text: Array.from({ length: 12 }, (_, index) => `Result: ${42 + index}`).join("\n"),
        },
      ],
    },
  ];
  const selectAllKey = isMacPlatform(navigator.platform)
    ? "{Meta>}a{/Meta}"
    : "{Control>}a{/Control}";
  const renderView = (
    cells: typeof baseCells,
    style: { width?: number; height: number } = { height: 240 },
  ) => (
    <>
      <p>Transcript text from the chat thread.</p>
      <button type="button">Before notebook</button>
      <div style={{ display: "flex", flexDirection: "column", ...style }}>
        <NotebookPreview
          notebook={{ type: "notebook", language: "python", cells }}
          sizeBytes={512}
        />
      </div>
    </>
  );
  await using screen = await render(renderView(baseCells));
  const scroller = screen.container
    .querySelector<HTMLElement>("section")!
    .closest<HTMLElement>(".overflow-auto")!;

  const expectNotebookOnlySelection = () => {
    const selection = window.getSelection()?.toString() ?? "";
    expect(selection).toContain("Quarterly analysis notes.");
    expect(selection).toContain("Result: 42");
    expect(selection).not.toContain("Transcript text from the chat thread.");
    expect(selection).not.toContain("Saved outputs only. Code is never executed.");
    expect(selection).not.toContain("cells · python");
    expect(selection).not.toContain("Show more cells");
  };

  // Cmd/Ctrl+A inside a code cell's Find input still selects the search query, not the notebook.
  const firstCodeLine = await vi.waitFor(() => {
    const line = screen.container
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelector<HTMLElement>("[data-line]");
    expect(line?.textContent).toContain("total = 42");
    return line!;
  });
  await userEvent.click(firstCodeLine);
  await userEvent.keyboard(
    isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
  );
  const findInput = await vi.waitFor(() => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    expect(active).toBeInstanceOf(HTMLInputElement);
    return active as HTMLInputElement;
  });
  await userEvent.keyboard("total");
  await userEvent.keyboard(selectAllKey);
  expect(findInput.selectionStart).toBe(0);
  expect(findInput.selectionEnd).toBe("total".length);
  expect(window.getSelection()?.toString() ?? "").not.toContain("Quarterly analysis notes.");
  await userEvent.keyboard("{Escape}");

  await userEvent.click(screen.getByText("Quarterly analysis notes."));
  await userEvent.keyboard(selectAllKey);
  expectNotebookOnlySelection();

  // Clicking blank side gutters or space below the last cell focuses the wrapper, not <body>.
  await screen.rerender(renderView([baseCells[0]!], { width: 1100, height: 420 }));
  const inner = scroller.firstElementChild as HTMLElement;
  const firstCellRect = scroller.querySelector("section")!.getBoundingClientRect();
  const scrollerRect = scroller.getBoundingClientRect();
  expect(firstCellRect.left - scrollerRect.left).toBeGreaterThan(60);
  expect(scrollerRect.bottom - firstCellRect.bottom).toBeGreaterThan(60);
  for (const position of [
    { x: 8, y: Math.round(firstCellRect.top - scrollerRect.top + 16) },
    { x: 200, y: Math.round(scrollerRect.height - 16) },
  ]) {
    screen.getByRole("button", { name: "Before notebook" }).element().focus();
    window.getSelection()?.removeAllRanges();
    await userEvent.click(scroller, { position });
    expect(document.activeElement).toBe(inner);
    await userEvent.keyboard(selectAllKey);
    const selection = window.getSelection()?.toString() ?? "";
    expect(selection).toContain("Quarterly analysis notes.");
    expect(selection).not.toContain("Transcript text from the chat thread.");
    expect(selection).not.toContain("Saved outputs only. Code is never executed.");
  }

  // Show more cells pagination chrome stays excluded from notebook selection.
  await screen.rerender(
    renderView([
      ...baseCells,
      ...Array.from({ length: 19 }, (_, index) => ({
        kind: "markdown" as const,
        source: `Extra cell ${index + 3}.`,
        outputs: [],
      })),
    ]),
  );
  await expect.element(screen.getByRole("button", { name: /Show more cells/ })).toBeInTheDocument();
  await userEvent.click(screen.getByText("Quarterly analysis notes."));
  await userEvent.keyboard(selectAllKey);
  expectNotebookOnlySelection();
});

it("saves every file selected in the explorer and carries on past one that fails", async () => {
  using _settings = setup();
  localStorage.setItem("t3code.fileExplorerOpen", "true");
  state.file = { relativePath: "a.txt", contents: "a\n", byteLength: 2, truncated: false };
  await using screen = await render(filePreview("a.txt", null, null));
  const realFetch = globalThis.fetch;
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.startsWith("http://environment.test/api/assets/")) return realFetch(input, init);
    return url.endsWith("/a.txt") ? new Response(null, { status: 404 }) : new Response("x");
  });
  const saved: string[] = [];
  using _click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.download);
  });

  await expect.element(screen.getByRole("button", { name: "Save file" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Select three files" }));
  const save = screen.getByRole("button", { name: "Save 3 files" });
  await userEvent.dblClick(save);
  await vi.waitFor(() => expect(saved).toContain("c.txt"));
  await expect.element(save).not.toHaveAttribute("aria-disabled");
  // The second click lands while the first batch is still saving.
  expect(saved).toEqual(["b.txt", "c.txt"]);
});
