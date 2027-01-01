import { DEFAULT_THEMES, preloadHighlighter } from "@pierre/diffs";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProjectReadFileError, type ProjectReadFileResult } from "@t3tools/contracts/project";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { StrictMode, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import appCss from "~/index.css?inline";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { isMacPlatform } from "~/lib/utils";
import { createWorkspaceFocusController, workspaceAreaProps } from "~/lib/workspaceFocus";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  readError: null as ProjectReadFileError | null,
  fileRefresh: vi.fn(),
  optimistic: null as ProjectReadFileResult | null,
  optimisticListeners: new Set<() => void>(),
  writeFile: vi.fn(),
  assetUrl: { _tag: "Loading" } as import("~/assets/assetUrls").AssetUrlState,
  assetUrlForRevision: null as
    | ((revision: string | null | undefined) => import("~/assets/assetUrls").AssetUrlState)
    | null,
  assetResources: [] as Array<import("@t3tools/contracts/assets").AssetResource>,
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
    resource: import("@t3tools/contracts/assets").AssetResource | null,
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
      readError: state.readError,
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

import { __resetClientSettingsPersistenceForTests } from "~/hooks/useSettings";
import { DraftId, queuedRunEditDraftId, useComposerDraftStore } from "~/composerDraftStore";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { shouldTypeToFocusComposer } from "~/components/chat/composerFocusRedirect";
import FilePreviewPanel from "./FilePreviewPanel";

const environmentId = EnvironmentId.make("markdown-preview-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
function setup() {
  const keys = ["t3code.fileExplorerOpen", "t3code.renderMarkdown"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, "false");
  localStorage.setItem(keys[1]!, "true");
  state.file = null;
  state.readError = null;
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
  composerDraftTarget: typeof thread | DraftId = thread,
  cwd = "/workspace",
) {
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      cwd={cwd}
      projectName="Project"
      relativePath={relativePath}
      threadRef={thread}
      composerDraftTarget={composerDraftTarget}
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

async function selectSourceLines(root: ShadowRoot, from: number, keys: string) {
  await userEvent.click(root.querySelector<HTMLElement>(`[data-line="${from}"]`)!);
  await vi.waitFor(() => {
    expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    expect(root.querySelector("[data-caret]")).not.toBeNull();
  });
  // Anchor the selection at the start of the file regardless of the click column.
  await userEvent.keyboard(
    isMacPlatform(navigator.platform) ? "{Meta>}{ArrowUp}{/Meta}" : "{Control>}{Home}{/Control}",
  );
  await userEvent.keyboard(`{Shift>}${keys}{/Shift}`);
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
    const popoutWin = frame.contentWindow!;
    const popoutDoc = frame.contentDocument!;
    // As a pop-out does, so nodes keep this page's prototypes.
    popoutDoc.createElement = document.createElement.bind(document);
    const style = document.createElement("style");
    style.textContent = appCss;
    popoutDoc.head.append(style);
    const contents = "const alpha = 1;\nconst bravo = 2;\n";
    state.file = {
      relativePath: "server.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };

    await using _screen = await render(
      createPortal(
        <OwnerWindowContext value={popoutWin}>
          <div style={{ display: "flex", flexDirection: "column", height: "400px" }}>
            {filePreview("server.ts")}
          </div>
        </OwnerWindowContext>,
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
    const line = content.querySelector<HTMLElement>('[data-line="2"]')!;
    const outer = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const popout = frame.getBoundingClientRect();
    const box = line.getBoundingClientRect();
    // Past the end of the line's text, which puts the caret after its last character.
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
    await vi.waitFor(() => expect(content.textContent).toContain("const bravo = 2;xy"));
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
    await userEvent.keyboard(
      isMacPlatform(navigator.platform)
        ? "{Meta>}{ArrowUp}{/Meta}x"
        : "{Control>}{Home}{/Control}x",
    );
    await vi.waitFor(() => expect(editor()?.textContent).toContain("xconst server"));
    expect(state.optimistic?.contents).toContain("xconst server");
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}",
    );
    await vi.waitFor(() =>
      expect(state.optimistic?.contents).toBe("const server = 2;\r\nconst port = 3;\n"),
    );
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
    // A thread pop-out makes its nodes with the main window's document.
    popout.createElement = document.createElement.bind(document);
    const container = document.createElement("div");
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
      // Native drag autoscroll moves one step per frame, so a slow runner can take seconds to
      // cross a window. Scroll a few rows at a time instead, extending the drag after each step.
      const reachedTarget = () => {
        const firstMounted = Number(rows()[0]?.getAttribute("data-line"));
        return direction === "down"
          ? firstMounted >= targetFirstMounted
          : firstMounted <= targetFirstMounted;
      };
      for (let step = 0; step < 20 && !reachedTarget(); step++) {
        scroller.scrollTop += (direction === "down" ? 20 : -20) * startRect.height;
        await vi.waitFor(() => {
          const topLine = String(Math.floor(scroller.scrollTop / startRect.height) + 1);
          expect([...rows()].some((row) => row.getAttribute("data-line") === topLine)).toBe(true);
        });
        await mouse("mouseMoved", startRect.left + 80, outsideEdgeY);
      }
      expect(reachedTarget()).toBe(true);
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

  it("loads the new bytes when the document itself changes", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    await screen.rerender(documentPreview("mutation-2", "revision-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });
});

const SILENT_WAV =
  "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA#preview";

describe("unchanged workspace previews", () => {
  it.each([
    { path: "diagram.png", selector: "img[src^='/favicon-16x16.png']", url: "/favicon-16x16.png" },
    {
      path: "page.html",
      selector: "iframe:not([aria-hidden='true'])",
      url: "data:text/html,same",
    },
    { path: "demo.mp4", selector: "video", url: SILENT_WAV },
    { path: "clip.wav", selector: "audio", url: SILENT_WAV },
  ])("keeps $path loaded across commands and reloads it on refresh", async (file) => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    state.assetUrl = {
      _tag: "Success",
      url: file.url,
      expiresAt: Number.MAX_SAFE_INTEGER,
      fileRevision: "revision-1",
    };
    const preview = () => screen.container.querySelector(file.selector);
    await using screen = await render(filePreview(file.path, "mutation-1"));
    await vi.waitFor(() => expect(preview()).not.toBeNull(), { timeout: 5_000 });
    const loaded = preview();
    const loadedSrc = loaded?.getAttribute("src");

    await screen.rerender(filePreview(file.path, "mutation-2"));
    expect(preview(), "an unchanged preview was remounted").toBe(loaded);
    expect(preview()?.getAttribute("src")).toBe(loadedSrc);

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));
    await vi.waitFor(() => {
      expect(preview()).not.toBeNull();
      expect(preview()?.getAttribute("src")).not.toBe(loadedSrc);
    });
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

describe("rendered Markdown select all", () => {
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
        {markdownPreview(false, contents, "long.md")}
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
  it.each([["2026-11-23T14:05/README.md", "/workspace/2026-11-23T14:05/diagram.png"]])(
    "resolves relative images in %s against its folder",
    async (relativePath, expectedPath) => {
      using _settings = setup();
      await using _screen = await render(
        markdownPreview(false, "![diagram](diagram.png)\n", relativePath),
      );
      await vi.waitFor(() => expect(state.assetResources).not.toHaveLength(0));
      expect(state.assetResources).toContainEqual(
        expect.objectContaining({ _tag: "media-file", path: expectedPath }),
      );
    },
  );
});

describe("source file highlight quoting", () => {
  it("quotes a multi-line highlighted selection into the composer and opens comment form from the floating toolbar", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const quoteThread = {
      environmentId,
      threadId: ThreadId.make("quote-highlight-thread"),
    };
    const contents = [
      "const alpha = 1;",
      "const beta = 2;",
      "const gamma = 3;",
      "const delta = 4;",
    ].join("\n");
    state.file = {
      relativePath: "src/sample.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };

    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/sample.ts", null, null, quoteThread)}
      </div>,
    );

    const root = await vi.waitFor(() => {
      const shadowRoot = screen.container.querySelector("diffs-container")?.shadowRoot;
      expect(shadowRoot?.querySelector("[data-content]")).not.toBeNull();
      return shadowRoot!;
    });
    await selectSourceLines(root, 1, "{ArrowDown}{ArrowDown}{ArrowRight}");
    const quoteButton = await vi.waitFor(() => {
      const toolbar = document.querySelector("[data-file-selection-toolbar]");
      expect(toolbar).not.toBeNull();
      const button = toolbar!.querySelector<HTMLButtonElement>(
        'button[aria-label="Quote selection in composer"]',
      );
      expect(button).not.toBeNull();
      return button!;
    });

    await userEvent.click(quoteButton);
    await vi.waitFor(() => {
      const comments =
        useComposerDraftStore.getState().getComposerDraft(quoteThread)?.reviewComments ?? [];
      expect(comments).toHaveLength(1);
      expect(comments[0]).toMatchObject({
        filePath: "src/sample.ts",
        sectionId: "file:src/sample.ts",
        sectionTitle: "File excerpt",
        rangeLabel: "L1 to L3",
        text: "",
        fenceLanguage: "ts",
        diff: "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;",
      });
    });
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).toBeNull(),
    );

    // Highlight again and click Comment -> inline form exposes zero-note Quote action.
    // Start elsewhere so a fast second click cannot select a word as a double click.
    await selectSourceLines(root, 2, "{ArrowDown}{ArrowRight}");
    const commentButton = await vi.waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(
        '[data-file-selection-toolbar] button[aria-label="Comment on selection"]',
      );
      expect(button).not.toBeNull();
      return button!;
    });
    await userEvent.click(commentButton);
    const inlineQuoteButton = await vi.waitFor(() => {
      const annotation = screen.container.querySelector("[data-diff-comment-annotation]");
      expect(annotation).not.toBeNull();
      const button = Array.from(annotation!.querySelectorAll("button")).find(
        (candidate) => candidate.textContent?.trim() === "Quote",
      );
      expect(button).toBeDefined();
      return button!;
    });
    await userEvent.click(inlineQuoteButton);
    await vi.waitFor(() => {
      const comments =
        useComposerDraftStore.getState().getComposerDraft(quoteThread)?.reviewComments ?? [];
      expect(comments).toHaveLength(2);
      expect(comments[1]).toMatchObject({
        rangeLabel: "L1 to L2",
        sectionTitle: "File excerpt",
        text: "",
      });
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull();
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

  async function clickGutterLine(container: Element, line: number) {
    const cell = await vi.waitFor(() => {
      const gutter = container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>(`[data-column-number="${line}"]`);
      expect(gutter).toBeTruthy();
      return gutter!;
    });
    await userEvent.click(cell);
  }

  async function waitForEditableContent(container: Element, expectedText?: string) {
    return vi.waitFor(() => {
      const content = container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>('[data-content][contenteditable="true"]');
      expect(content).toBeTruthy();
      if (expectedText !== undefined) {
        expect(content?.textContent).toContain(expectedText);
      }
      return content!;
    });
  }

  it("syncs externally added comments into the mounted editor without losing an open draft and remaps them on edit", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const commentThread = { environmentId, threadId: ThreadId.make("comment-live-sync-thread") };
    const contents = "const one = 1;\nconst two = 2;\n";
    state.file = {
      relativePath: "src/live.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };

    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/live.ts", null, null, commentThread)}
      </div>,
    );
    await clickGutterLine(screen.container, 2);
    await screen.getByRole("textbox", { name: "Comment on lines L2" }).fill("Still typing");

    useComposerDraftStore.getState().addReviewComment(
      commentThread,
      buildFileReviewComment({
        id: "external-live-comment",
        filePath: "src/live.ts",
        startLine: 1,
        endLine: 1,
        text: "Review this line",
        contents,
      }),
    );

    await vi.waitFor(() => {
      const texts = Array.from(
        screen.container.querySelectorAll("[data-diff-comment-annotation]"),
      ).map((node) => node.textContent ?? "");
      expect(texts.some((text) => text.includes("Review this line"))).toBe(true);
    });
    await expect
      .element(screen.getByRole("textbox", { name: "Comment on lines L2" }))
      .toHaveValue("Still typing");

    await userEvent.click(screen.getByRole("button", { name: "Cancel", exact: true }));
    const editor = await waitForEditableContent(screen.container, "const one = 1;");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{Home}{Enter}");
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore
          .getState()
          .getComposerDraft(commentThread)
          ?.reviewComments.find((entry) => entry.id === "external-live-comment"),
      ).toMatchObject({ rangeLabel: "L2", diff: "const one = 1;" }),
    );
  });

  it("switches file comments while keeping the open draft until the workspace changes", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const switchThread = { environmentId, threadId: ThreadId.make("comment-switch-thread") };
    const queuedDraftId = DraftId.make("queued-edit:comment-switch-thread:run-1");
    const repoAContents = "const repo = 'a';\nconst second = 2;\n";
    const repoBContents = "const repo = 'b';\nconst second = 2;\n";

    useComposerDraftStore.getState().addReviewComment(
      queuedDraftId,
      buildFileReviewComment({
        id: "queued-comment",
        filePath: "src/app.ts",
        startLine: 1,
        endLine: 1,
        text: "Queued follow-up note",
        contents: repoAContents,
      }),
    );

    const view = (target: typeof switchThread | DraftId, cwd: string, contents: string) => {
      state.file = {
        relativePath: "src/app.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/app.ts", null, null, switchThread, target, cwd)}
        </div>
      );
    };

    await using screen = await render(view(switchThread, "/workspace-a", repoAContents));
    await clickGutterLine(screen.container, 2);
    await screen.getByRole("textbox", { name: "Comment on lines L2" }).fill("Main draft");

    await screen.rerender(view(queuedDraftId, "/workspace-a", repoAContents));
    await vi.waitFor(() => {
      const texts = Array.from(
        screen.container.querySelectorAll("[data-diff-comment-annotation]"),
      ).map((node) => node.textContent ?? "");
      expect(texts.some((text) => text.includes("Queued follow-up note"))).toBe(true);
    });
    await expect
      .element(screen.getByRole("textbox", { name: "Comment on lines L2" }))
      .toHaveValue("Main draft");

    await screen.rerender(view(switchThread, "/workspace-a", repoAContents));
    await vi.waitFor(() => {
      expect(screen.container.textContent).not.toContain("Queued follow-up note");
    });
    await expect
      .element(screen.getByRole("textbox", { name: "Comment on lines L2" }))
      .toHaveValue("Main draft");

    useComposerDraftStore.getState().addReviewComment(
      switchThread,
      buildFileReviewComment({
        id: "repo-b-comment",
        filePath: "src/app.ts",
        startLine: 1,
        endLine: 1,
        text: "Repo B note",
        contents: repoBContents,
      }),
    );
    await screen.rerender(view(switchThread, "/workspace-b", repoBContents));
    await vi.waitFor(() =>
      expect(
        Array.from(screen.container.querySelectorAll("[data-diff-comment-annotation]"))
          .map((node) => node.textContent ?? "")
          .some((text) => text.includes("Repo B note")),
      ).toBe(true),
    );
  });

  it("keeps a second comment draft when sending the first comment promotes the draft to a thread", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const promotedThread = { environmentId, threadId: ThreadId.make("comment-promotion-thread") };
    const draftId = DraftId.make("promotion-draft");
    const contents = "const one = 1;\nconst two = 2;\n";
    state.file = {
      relativePath: "src/promotion.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const view = (target: typeof promotedThread | DraftId) => (
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/promotion.ts", null, null, promotedThread, target)}
      </div>
    );

    await using screen = await render(view(draftId));
    await clickGutterLine(screen.container, 1);
    await screen.getByRole("textbox", { name: "Comment on lines L1" }).fill("First comment");
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    await clickGutterLine(screen.container, 2);
    await screen.getByRole("textbox", { name: "Comment on lines L2" }).fill("Still typing");

    useComposerDraftStore.getState().clearComposerContent(draftId);
    await screen.rerender(view(promotedThread));

    await expect
      .element(screen.getByRole("textbox", { name: "Comment on lines L2" }))
      .toHaveValue("Still typing");
  });

  it("remaps an inactive target's comment in both the editor and draft store across target switches and file switches", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const mainThread = { environmentId, threadId: ThreadId.make("inactive-remap-thread") };
    const queuedDraftId = queuedRunEditDraftId(mainThread, "run-1");
    const files: Record<string, string> = {
      "src/a.ts": "const one = 1;\nconst two = 2;\nconst three = 3;\n",
      "src/b.ts": "export const other = true;\n",
    };
    useComposerDraftStore.getState().addReviewComment(
      mainThread,
      buildFileReviewComment({
        id: "main-comment",
        filePath: "src/a.ts",
        startLine: 2,
        endLine: 2,
        text: "Check line two",
        contents: files["src/a.ts"]!,
      }),
    );

    const view = (relativePath: string, target: typeof mainThread | DraftId) => {
      const contents =
        state.optimistic?.relativePath === relativePath
          ? state.optimistic.contents
          : files[relativePath]!;
      state.file = {
        relativePath,
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview(relativePath, null, null, mainThread, target)}
        </div>
      );
    };

    const insertBlankFirstLine = async (container: Element) => {
      const editor = await waitForEditableContent(container, "const one = 1;");
      await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
      await userEvent.keyboard("{Home}{Enter}");
    };

    await using screen = await render(view("src/a.ts", mainThread));
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Check line two"));

    // Switch to queued edit (no comments), edit a.ts, then cancel back to main thread.
    await screen.rerender(view("src/a.ts", queuedDraftId));
    await vi.waitFor(() => expect(screen.container.textContent).not.toContain("Check line two"));
    await insertBlankFirstLine(screen.container);
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore
          .getState()
          .getComposerDraft(mainThread)
          ?.reviewComments.find((c) => c.id === "main-comment"),
      ).toMatchObject({ startIndex: 2, endIndex: 2, rangeLabel: "L3", diff: "const two = 2;" }),
    );
    files["src/a.ts"] = state.optimistic!.contents;

    await screen.rerender(view("src/a.ts", mainThread));
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector('[slot="annotation-3"] [data-diff-comment-annotation]')
          ?.textContent ?? "",
      ).toContain("Check line two"),
    );

    // Switch to queued edit, switch to b.ts and back to a.ts (remounting EditableFileSurface),
    // insert another blank line in a.ts, and cancel back to main thread.
    await screen.rerender(view("src/a.ts", queuedDraftId));
    state.optimistic = null;
    await screen.rerender(view("src/b.ts", queuedDraftId));
    await waitForEditableContent(screen.container, "export const other = true;");
    await screen.rerender(view("src/a.ts", queuedDraftId));
    await insertBlankFirstLine(screen.container);
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore
          .getState()
          .getComposerDraft(mainThread)
          ?.reviewComments.find((c) => c.id === "main-comment"),
      ).toMatchObject({ startIndex: 3, endIndex: 3, rangeLabel: "L4", diff: "const two = 2;" }),
    );

    await screen.rerender(view("src/a.ts", mainThread));
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector('[slot="annotation-4"] [data-diff-comment-annotation]')
          ?.textContent ?? "",
      ).toContain("Check line two"),
    );
  });

  it("does not resurrect a cancelled queued-edit comment when the file is edited before reopening", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const mainThread = { environmentId, threadId: ThreadId.make("cancel-queued-no-resurrect") };
    const queuedDraftId = queuedRunEditDraftId(mainThread, "run-1");
    const original = "const one = 1;\nconst foo = 2;\nconst three = 3;\n";
    const serverComment = buildFileReviewComment({
      id: "queued-foo",
      filePath: "src/foo.ts",
      startLine: 2,
      endLine: 2,
      text: "Check foo",
      contents: original,
    });
    const view = (target: typeof mainThread | DraftId) => {
      const contents = state.optimistic?.contents ?? original;
      state.file = {
        relativePath: "src/foo.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/foo.ts", null, null, mainThread, target)}
        </div>
      );
    };

    useComposerDraftStore.getState().setReviewComments(queuedDraftId, [serverComment]);
    await using screen = await render(view(queuedDraftId));
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Check foo"));

    // Cancel queued edit: clears queued draft and returns to main thread.
    useComposerDraftStore.getState().clearComposerContent(queuedDraftId);
    useComposerDraftStore.getState().clearDraftThread(queuedDraftId);
    await screen.rerender(view(mainThread));
    await vi.waitFor(() => expect(screen.container.textContent).not.toContain("Check foo"));

    // Edit L2 (replace foo with bar) and insert blank L1 in the still-open editor.
    const editor = await waitForEditableContent(screen.container, "const foo = 2;");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="2"]')!);
    await userEvent.keyboard("{Home}{Shift>}{End}{/Shift}const bar = 2;");
    await vi.waitFor(() => expect(state.optimistic?.contents).toContain("const bar = 2;"));

    // Reopen queued edit with the server's original record (`foo` at L2).
    useComposerDraftStore.getState().setReviewComments(queuedDraftId, [serverComment]);
    await screen.rerender(view(queuedDraftId));

    expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull();
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(queuedDraftId)
        ?.reviewComments.find((c) => c.id === "queued-foo"),
    ).toMatchObject({ startIndex: 1, endIndex: 1, diff: "const foo = 2;" });

    // Also verify the line-shift case: cancel queued edit, insert a blank line at L1, reopen.
    const secondQueuedDraftId = queuedRunEditDraftId(mainThread, "run-2");
    const shiftOriginal = "const one = 1;\nconst baz = 2;\nconst three = 3;\n";
    const shiftComment = buildFileReviewComment({
      id: "queued-baz",
      filePath: "src/baz.ts",
      startLine: 2,
      endLine: 2,
      text: "Check baz",
      contents: shiftOriginal,
    });
    const shiftView = (target: typeof mainThread | DraftId) => {
      const contents =
        state.optimistic?.relativePath === "src/baz.ts" ? state.optimistic.contents : shiftOriginal;
      state.file = {
        relativePath: "src/baz.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/baz.ts", null, null, mainThread, target)}
        </div>
      );
    };

    state.optimistic = null;
    useComposerDraftStore.getState().setReviewComments(secondQueuedDraftId, [shiftComment]);
    await screen.rerender(shiftView(secondQueuedDraftId));
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Check baz"));

    useComposerDraftStore.getState().clearComposerContent(secondQueuedDraftId);
    useComposerDraftStore.getState().clearDraftThread(secondQueuedDraftId);
    await screen.rerender(shiftView(mainThread));
    await vi.waitFor(() => expect(screen.container.textContent).not.toContain("Check baz"));

    const bazEditor = await waitForEditableContent(screen.container, "const baz = 2;");
    await userEvent.click(bazEditor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{Home}{Enter}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(`\n${shiftOriginal}`));

    useComposerDraftStore.getState().setReviewComments(secondQueuedDraftId, [shiftComment]);
    await screen.rerender(shiftView(secondQueuedDraftId));

    expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull();
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(secondQueuedDraftId)
        ?.reviewComments.find((c) => c.id === "queued-baz"),
    ).toMatchObject({ startIndex: 1, endIndex: 1, diff: "const baz = 2;" });
  });

  it("keeps a sent comment at its remapped line and reconciles the store when opened as a queued edit", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const mainThread = { environmentId, threadId: ThreadId.make("sent-reopen-queued") };
    const queuedDraftId = queuedRunEditDraftId(mainThread, "run-1");
    const original = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    const view = (target: typeof mainThread | DraftId) => {
      const contents = state.optimistic?.contents ?? original;
      state.file = {
        relativePath: "src/queued.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/queued.ts", null, null, mainThread, target)}
        </div>
      );
    };

    await using screen = await render(view(mainThread));
    await clickGutterLine(screen.container, 2);
    await screen.getByRole("textbox", { name: "Comment on lines L2" }).fill("Fix line two");
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    const sent = await vi.waitFor(() => {
      const comment = useComposerDraftStore.getState().getComposerDraft(mainThread)
        ?.reviewComments[0];
      expect(comment).toBeDefined();
      return comment!;
    });

    // Send clears main draft (message is now queued).
    useComposerDraftStore.getState().clearComposerContent(mainThread);
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull(),
    );

    // Insert a blank line at L1 in the still-open editor (remaps sent comment to L3).
    const editor = await waitForEditableContent(screen.container, "const one = 1;");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{Home}{Enter}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(`\n${original}`));

    // Click Edit on the queued message: hydrates the sent comment (same id, original L2).
    useComposerDraftStore.getState().setReviewComments(queuedDraftId, [sent]);
    await screen.rerender(view(queuedDraftId));

    await vi.waitFor(() =>
      expect(
        screen.container.querySelector('[slot="annotation-3"] [data-diff-comment-annotation]')
          ?.textContent ?? "",
      ).toContain("Fix line two"),
    );
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore
          .getState()
          .getComposerDraft(queuedDraftId)
          ?.reviewComments.find((c) => c.id === sent.id),
      ).toMatchObject({ startIndex: 2, endIndex: 2, rangeLabel: "L3", diff: "const two = 2;" }),
    );
  });

  it("keeps other sent comments remapped across opening and cancelling an unrelated queued edit", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const mainThread = { environmentId, threadId: ThreadId.make("multi-sent-queued-switch") };
    const queuedDraft1 = queuedRunEditDraftId(mainThread, "run-1");
    const queuedDraft2 = queuedRunEditDraftId(mainThread, "run-2");
    const original = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    const view = (target: typeof mainThread | DraftId) => {
      const contents = state.optimistic?.contents ?? original;
      state.file = {
        relativePath: "src/multi-queued.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/multi-queued.ts", null, null, mainThread, target)}
        </div>
      );
    };

    await using screen = await render(view(mainThread));
    // Comment A on L2 and send.
    await clickGutterLine(screen.container, 2);
    await screen.getByRole("textbox", { name: "Comment on lines L2" }).fill("First queued note");
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    const sentA = await vi.waitFor(() => {
      const comment = useComposerDraftStore.getState().getComposerDraft(mainThread)
        ?.reviewComments[0];
      expect(comment).toBeDefined();
      return comment!;
    });
    useComposerDraftStore.getState().clearComposerContent(mainThread);
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull(),
    );

    // Comment B on L3 and send.
    await clickGutterLine(screen.container, 3);
    await screen.getByRole("textbox", { name: "Comment on lines L3" }).fill("Second queued note");
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    const sentB = await vi.waitFor(() => {
      const comment = useComposerDraftStore.getState().getComposerDraft(mainThread)
        ?.reviewComments[0];
      expect(comment).toBeDefined();
      return comment!;
    });
    useComposerDraftStore.getState().clearComposerContent(mainThread);
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull(),
    );

    // Insert blank line at L1 so A shifts to L3 and B shifts to L4.
    const editor = await waitForEditableContent(screen.container, "const one = 1;");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{Home}{Enter}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(`\n${original}`));

    // Open queued edit 1 (A), cancel it, then open queued edit 2 (B).
    useComposerDraftStore.getState().setReviewComments(queuedDraft1, [sentA]);
    await screen.rerender(view(queuedDraft1));
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector('[slot="annotation-3"] [data-diff-comment-annotation]')
          ?.textContent ?? "",
      ).toContain("First queued note"),
    );

    useComposerDraftStore.getState().clearComposerContent(queuedDraft1);
    useComposerDraftStore.getState().clearDraftThread(queuedDraft1);
    await screen.rerender(view(mainThread));
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull(),
    );

    useComposerDraftStore.getState().setReviewComments(queuedDraft2, [sentB]);
    await screen.rerender(view(queuedDraft2));
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector('[slot="annotation-4"] [data-diff-comment-annotation]')
          ?.textContent ?? "",
      ).toContain("Second queued note"),
    );
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore
          .getState()
          .getComposerDraft(queuedDraft2)
          ?.reviewComments.find((c) => c.id === sentB.id),
      ).toMatchObject({ startIndex: 3, endIndex: 3, rangeLabel: "L4", diff: "const three = 3;" }),
    );
  });

  it("does not resurrect a cancelled queued-edit comment on undo and preserves its quote on reopen", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const mainThread = { environmentId, threadId: ThreadId.make("undo-cancel-queued-comment") };
    const queuedDraftId = queuedRunEditDraftId(mainThread, "run-1");
    const original = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    const serverComment = buildFileReviewComment({
      id: "queued-two",
      filePath: "src/undo-cancel.ts",
      startLine: 2,
      endLine: 2,
      text: "Check two",
      contents: original,
    });
    const view = (target: typeof mainThread | DraftId) => {
      const contents = state.optimistic?.contents ?? original;
      state.file = {
        relativePath: "src/undo-cancel.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/undo-cancel.ts", null, null, mainThread, target)}
        </div>
      );
    };

    useComposerDraftStore.getState().setReviewComments(queuedDraftId, [serverComment]);
    await using screen = await render(view(queuedDraftId));
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Check two"));

    // Press Enter on L1 while queued edit is open, then cancel queued edit.
    const editor = await waitForEditableContent(screen.container, "const two = 2;");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{Home}{Enter}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(`\n${original}`));

    useComposerDraftStore.getState().clearComposerContent(queuedDraftId);
    useComposerDraftStore.getState().clearDraftThread(queuedDraftId);
    await screen.rerender(view(mainThread));
    await vi.waitFor(() => expect(screen.container.textContent).not.toContain("Check two"));

    // Undo in main thread, replace L2 with `const bar = 2;`, then reopen queued edit.
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(original));

    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="2"]')!);
    await userEvent.keyboard("{Home}{Shift>}{End}{/Shift}const bar = 2;");
    await vi.waitFor(() => expect(state.optimistic?.contents).toContain("const bar = 2;"));

    useComposerDraftStore.getState().setReviewComments(queuedDraftId, [serverComment]);
    await screen.rerender(view(queuedDraftId));

    expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull();
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(queuedDraftId)
        ?.reviewComments.find((c) => c.id === "queued-two"),
    ).toMatchObject({ startIndex: 1, endIndex: 1, diff: "const two = 2;" });
  });

  it("does not resurrect a pre-cancel queued-edit comment or overwrite its quote on undo after cancel and reopen", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const mainThread = { environmentId, threadId: ThreadId.make("undo-after-cancel-reopen") };
    const queuedDraftId = queuedRunEditDraftId(mainThread, "run-1");
    const original = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    const serverComment = buildFileReviewComment({
      id: "queued-two",
      filePath: "src/cancel-reopen-undo.ts",
      startLine: 2,
      endLine: 2,
      text: "Check two",
      contents: original,
    });
    const view = (target: typeof mainThread | DraftId) => {
      const contents = state.optimistic?.contents ?? original;
      state.file = {
        relativePath: "src/cancel-reopen-undo.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/cancel-reopen-undo.ts", null, null, mainThread, target)}
        </div>
      );
    };

    useComposerDraftStore.getState().setReviewComments(queuedDraftId, [serverComment]);
    await using screen = await render(view(queuedDraftId));
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector('[slot="annotation-2"] [data-diff-comment-annotation]')
          ?.textContent ?? "",
      ).toContain("Check two"),
    );

    // Replace L2 with `const bar = 2;`, then insert a blank line at the top.
    const editor = await waitForEditableContent(screen.container, "const two = 2;");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="2"]')!);
    await userEvent.keyboard("{Home}{Shift>}{End}{/Shift}const bar = 2;");
    await vi.waitFor(() =>
      expect(state.optimistic?.contents).toBe("const one = 1;\nconst bar = 2;\nconst three = 3;\n"),
    );
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{Home}{Enter}");
    await vi.waitFor(() =>
      expect(state.optimistic?.contents).toBe(
        "\nconst one = 1;\nconst bar = 2;\nconst three = 3;\n",
      ),
    );

    // Cancel queued edit, then reopen the same queued edit (quote no longer matches L2).
    useComposerDraftStore.getState().clearComposerContent(queuedDraftId);
    useComposerDraftStore.getState().clearDraftThread(queuedDraftId);
    await screen.rerender(view(mainThread));
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull(),
    );

    useComposerDraftStore.getState().setReviewComments(queuedDraftId, [serverComment]);
    await screen.rerender(view(queuedDraftId));
    expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull();
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(queuedDraftId)
        ?.reviewComments.find((c) => c.id === "queued-two"),
    ).toMatchObject({ startIndex: 1, endIndex: 1, rangeLabel: "L2", diff: "const two = 2;" });

    // Undo the blank line at the top; stale pre-cancel history must NOT resurrect the comment or overwrite its quote.
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
    await vi.waitFor(() =>
      expect(state.optimistic?.contents).toBe("const one = 1;\nconst bar = 2;\nconst three = 3;\n"),
    );
    expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull();
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(queuedDraftId)
        ?.reviewComments.find((c) => c.id === "queued-two"),
    ).toMatchObject({ startIndex: 1, endIndex: 1, rangeLabel: "L2", diff: "const two = 2;" });
  });

  it("remaps single-line and multi-line reclaimed comments and submitted drafts accurately across undo, redo, and undo", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const undo = "{ControlOrMeta>}z{/ControlOrMeta}";
    const redo = "{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}";
    const original = "const one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\n";

    // 1. Single-line reclaimed comment: send L2 -> Enter at top (L3) -> open queued edit -> undo -> redo -> undo.
    const singleThread = { environmentId, threadId: ThreadId.make("reclaim-single-undo-redo") };
    const singleQueuedId = queuedRunEditDraftId(singleThread, "run-single");
    const singleView = (target: typeof singleThread | DraftId) => {
      const contents =
        state.optimistic?.relativePath === "src/single-undo-redo.ts"
          ? state.optimistic.contents
          : original;
      state.file = {
        relativePath: "src/single-undo-redo.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/single-undo-redo.ts", null, null, singleThread, target)}
        </div>
      );
    };

    await using screen = await render(singleView(singleThread));
    await clickGutterLine(screen.container, 2);
    await screen.getByRole("textbox", { name: "Comment on lines L2" }).fill("Track line two");
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    const sentSingle = await vi.waitFor(() => {
      const comment = useComposerDraftStore.getState().getComposerDraft(singleThread)
        ?.reviewComments[0];
      expect(comment).toBeDefined();
      return comment!;
    });
    useComposerDraftStore.getState().clearComposerContent(singleThread);
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull(),
    );

    const singleEditor = await waitForEditableContent(screen.container, "const one = 1;");
    await userEvent.click(singleEditor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{Home}{Enter}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(`\n${original}`));

    useComposerDraftStore.getState().setReviewComments(singleQueuedId, [sentSingle]);
    await screen.rerender(singleView(singleQueuedId));
    const expectSingleState = async (line: number) => {
      await vi.waitFor(() =>
        expect(
          screen.container.querySelector(
            `[slot="annotation-${line}"] [data-diff-comment-annotation]`,
          )?.textContent ?? "",
        ).toContain("Track line two"),
      );
      expect(screen.container.querySelectorAll("[data-diff-comment-annotation]")).toHaveLength(1);
      await vi.waitFor(() =>
        expect(
          useComposerDraftStore
            .getState()
            .getComposerDraft(singleQueuedId)
            ?.reviewComments.find((c) => c.id === sentSingle.id),
        ).toMatchObject({
          startIndex: line - 1,
          endIndex: line - 1,
          rangeLabel: `L${line}`,
          diff: "const two = 2;",
        }),
      );
    };

    await expectSingleState(3);
    await userEvent.click(singleEditor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard(undo);
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(original));
    await expectSingleState(2);

    await userEvent.keyboard(redo);
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(`\n${original}`));
    await expectSingleState(3);

    await userEvent.keyboard(undo);
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(original));
    await expectSingleState(2);

    // 2. Multi-line reclaimed comment: send L2-L3 -> delete L2 -> open queued edit -> undo -> redo -> undo.
    const rangeThread = { environmentId, threadId: ThreadId.make("reclaim-range-undo-redo") };
    const rangeQueuedId = queuedRunEditDraftId(rangeThread, "run-range");
    const rangeComment = buildFileReviewComment({
      id: "sent-range-redo",
      filePath: "src/range-undo-redo.ts",
      startLine: 2,
      endLine: 3,
      text: "Track two and three",
      contents: original,
    });
    const rangeView = (target: typeof rangeThread | DraftId) => {
      const contents =
        state.optimistic?.relativePath === "src/range-undo-redo.ts"
          ? state.optimistic.contents
          : original;
      state.file = {
        relativePath: "src/range-undo-redo.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/range-undo-redo.ts", null, null, rangeThread, target)}
        </div>
      );
    };

    state.optimistic = null;
    useComposerDraftStore.getState().addReviewComment(rangeThread, rangeComment);
    await screen.rerender(rangeView(rangeThread));
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Track two and three"));
    useComposerDraftStore.getState().clearComposerContent(rangeThread);
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull(),
    );

    const rangeEditor = await waitForEditableContent(screen.container, "const two = 2;");
    const deletedL2 = "const one = 1;\nconst three = 3;\nconst four = 4;\n";
    await userEvent.click(rangeEditor.querySelector<HTMLElement>('[data-line="2"]')!);
    await userEvent.keyboard("{Home}{Shift>}{ArrowDown}{/Shift}{Backspace}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(deletedL2));

    useComposerDraftStore.getState().setReviewComments(rangeQueuedId, [rangeComment]);
    await screen.rerender(rangeView(rangeQueuedId));
    const expectRangeState = async (
      slotLine: number,
      startIndex: number,
      endIndex: number,
      rangeLabel: string,
      diff: string,
    ) => {
      await vi.waitFor(() =>
        expect(
          screen.container.querySelector(
            `[slot="annotation-${slotLine}"] [data-diff-comment-annotation]`,
          )?.textContent ?? "",
        ).toContain("Track two and three"),
      );
      expect(screen.container.querySelectorAll("[data-diff-comment-annotation]")).toHaveLength(1);
      await vi.waitFor(() =>
        expect(
          useComposerDraftStore
            .getState()
            .getComposerDraft(rangeQueuedId)
            ?.reviewComments.find((c) => c.id === "sent-range-redo"),
        ).toMatchObject({ startIndex, endIndex, rangeLabel, diff }),
      );
    };

    await expectRangeState(2, 1, 1, "L2", "const three = 3;");
    await userEvent.click(rangeEditor.querySelector<HTMLElement>('[data-line="2"]')!);
    await userEvent.keyboard(undo);
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(original));
    await expectRangeState(3, 1, 2, "L2 to L3", "const two = 2;\nconst three = 3;");

    await userEvent.keyboard(redo);
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(deletedL2));
    await expectRangeState(2, 1, 1, "L2", "const three = 3;");

    await userEvent.keyboard(undo);
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(original));
    await expectRangeState(3, 1, 2, "L2 to L3", "const two = 2;\nconst three = 3;");

    // 3. Submitted draft comment: open draft on L2 -> Enter on L1 -> submit -> undo -> redo -> undo.
    const submitThread = { environmentId, threadId: ThreadId.make("submitted-draft-undo-redo") };
    const submitView = () => {
      const contents =
        state.optimistic?.relativePath === "src/submit-undo-redo.ts"
          ? state.optimistic.contents
          : original;
      state.file = {
        relativePath: "src/submit-undo-redo.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/submit-undo-redo.ts", null, null, submitThread, submitThread)}
        </div>
      );
    };

    state.optimistic = null;
    await screen.rerender(submitView());
    await clickGutterLine(screen.container, 2);
    await screen.getByRole("textbox", { name: "Comment on lines L2" }).fill("Submitted draft note");

    const submitEditor = await waitForEditableContent(screen.container, "const one = 1;");
    await userEvent.click(submitEditor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{Home}{Enter}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(`\n${original}`));

    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    const expectSubmittedState = async (line: number) => {
      await vi.waitFor(() =>
        expect(
          screen.container.querySelector(
            `[slot="annotation-${line}"] [data-diff-comment-annotation]`,
          )?.textContent ?? "",
        ).toContain("Submitted draft note"),
      );
      expect(screen.container.querySelectorAll("[data-diff-comment-annotation]")).toHaveLength(1);
      await vi.waitFor(() =>
        expect(
          useComposerDraftStore.getState().getComposerDraft(submitThread)?.reviewComments[0],
        ).toMatchObject({
          startIndex: line - 1,
          endIndex: line - 1,
          rangeLabel: `L${line}`,
          diff: "const two = 2;",
        }),
      );
    };

    await expectSubmittedState(3);
    await userEvent.click(submitEditor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard(undo);
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(original));
    await expectSubmittedState(2);

    await userEvent.keyboard(redo);
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(`\n${original}`));
    await expectSubmittedState(3);

    await userEvent.keyboard(undo);
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(original));
    await expectSubmittedState(2);
  });

  it("remaps a comment added after an edit in an uncommented file across undo and redo", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const undo = "{ControlOrMeta>}z{/ControlOrMeta}";
    const redo = "{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}";
    const thread = { environmentId, threadId: ThreadId.make("comment-after-edit-undo-redo") };
    const original = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    state.file = {
      relativePath: "src/comment-after-edit.ts",
      contents: original,
      byteLength: original.length,
      truncated: false,
    };

    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/comment-after-edit.ts", null, null, thread, thread)}
      </div>,
    );

    // Edit the uncommented file first so the history entry has no pre-edit annotation snapshot.
    const editor = await waitForEditableContent(screen.container, "const one = 1;");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{Home}{Enter}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(`\n${original}`));

    // Add a comment on L3 (`const two = 2;`) after the edit.
    await clickGutterLine(screen.container, 3);
    await screen.getByRole("textbox", { name: "Comment on lines L3" }).fill("Check line two");
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));

    const expectCommentAt = async (line: number) => {
      await vi.waitFor(() =>
        expect(
          screen.container.querySelector(
            `[slot="annotation-${line}"] [data-diff-comment-annotation]`,
          )?.textContent ?? "",
        ).toContain("Check line two"),
      );
      expect(screen.container.querySelectorAll("[data-diff-comment-annotation]")).toHaveLength(1);
      await vi.waitFor(() =>
        expect(
          useComposerDraftStore.getState().getComposerDraft(thread)?.reviewComments[0],
        ).toMatchObject({
          startIndex: line - 1,
          endIndex: line - 1,
          rangeLabel: `L${line}`,
          diff: "const two = 2;",
        }),
      );
    };

    await expectCommentAt(3);

    // Undo the L1 insertion: the comment must move to L2 and keep quoting `const two = 2;`.
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard(undo);
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(original));
    await expectCommentAt(2);

    // Redo the L1 insertion: the comment must move back to L3 and keep quoting `const two = 2;`.
    await userEvent.keyboard(redo);
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(`\n${original}`));
    await expectCommentAt(3);
  });

  it("does not reopen a ghost empty comment form on undo after cancelling a queued edit", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const mainThread = { environmentId, threadId: ThreadId.make("undo-no-ghost-draft") };
    const queuedDraftId = queuedRunEditDraftId(mainThread, "run-1");
    const original = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    const view = (target: typeof mainThread | DraftId) => {
      const contents = state.optimistic?.contents ?? original;
      state.file = {
        relativePath: "src/ghost-draft.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/ghost-draft.ts", null, null, mainThread, target)}
        </div>
      );
    };

    await using screen = await render(view(queuedDraftId));
    await clickGutterLine(screen.container, 3);
    await screen.getByRole("textbox", { name: "Comment on lines L3" }).fill("Queued note on L3");

    // Press Enter on L1 while the draft form is open (records draft in editor undo history).
    const editor = await waitForEditableContent(screen.container, "const three = 3;");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{Home}{Enter}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(`\n${original}`));

    // Submit the comment, cancel the queued edit, then undo in the main thread.
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector("[data-diff-comment-annotation]")?.textContent,
      ).toContain("Queued note on L3"),
    );
    useComposerDraftStore.getState().clearComposerContent(queuedDraftId);
    useComposerDraftStore.getState().clearDraftThread(queuedDraftId);
    await screen.rerender(view(mainThread));
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull(),
    );

    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(original));

    expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull();
    expect(screen.container.querySelector("textarea")).toBeNull();
  });

  it("restores a reclaimed multi-line comment range and a pre-open deleted comment cleanly on undo without duplicates", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const mainThread = { environmentId, threadId: ThreadId.make("undo-reclaimed-range") };
    const queuedDraftId = queuedRunEditDraftId(mainThread, "run-1");
    const original = "const one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\n";
    const rangeComment = buildFileReviewComment({
      id: "sent-range",
      filePath: "src/reclaim-undo.ts",
      startLine: 2,
      endLine: 3,
      text: "Check two and three",
      contents: original,
    });
    const view = (target: typeof mainThread | DraftId) => {
      const contents = state.optimistic?.contents ?? original;
      state.file = {
        relativePath: "src/reclaim-undo.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/reclaim-undo.ts", null, null, mainThread, target)}
        </div>
      );
    };

    // Start with a L2-L3 comment in main thread and send it.
    useComposerDraftStore.getState().addReviewComment(mainThread, rangeComment);
    await using screen = await render(view(mainThread));
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Check two and three"));
    useComposerDraftStore.getState().clearComposerContent(mainThread);
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull(),
    );

    // Delete L2 so the sent comment shrinks to L2 (`const three = 3;`), then open the queued edit.
    const editor = await waitForEditableContent(screen.container, "const two = 2;");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="2"]')!);
    await userEvent.keyboard("{Home}{Shift>}{ArrowDown}{/Shift}{Backspace}");
    await vi.waitFor(() =>
      expect(state.optimistic?.contents).toBe(
        "const one = 1;\nconst three = 3;\nconst four = 4;\n",
      ),
    );

    useComposerDraftStore.getState().setReviewComments(queuedDraftId, [rangeComment]);
    await screen.rerender(view(queuedDraftId));
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore
          .getState()
          .getComposerDraft(queuedDraftId)
          ?.reviewComments.find((c) => c.id === "sent-range"),
      ).toMatchObject({ startIndex: 1, endIndex: 1, rangeLabel: "L2", diff: "const three = 3;" }),
    );

    // Undo restores the full L2-L3 range and excerpt on the queued edit with no duplicate.
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="2"]')!);
    await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(original));
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector('[slot="annotation-3"] [data-diff-comment-annotation]')
          ?.textContent ?? "",
      ).toContain("Check two and three"),
    );
    expect(screen.container.querySelectorAll("[data-diff-comment-annotation]")).toHaveLength(1);
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore
          .getState()
          .getComposerDraft(queuedDraftId)
          ?.reviewComments.find((c) => c.id === "sent-range"),
      ).toMatchObject({
        startIndex: 1,
        endIndex: 2,
        rangeLabel: "L2 to L3",
        diff: "const two = 2;\nconst three = 3;",
      }),
    );

    // Also verify deleting a single-line commented line before opening the queued edit + undo.
    const singleThread = { environmentId, threadId: ThreadId.make("undo-deleted-before-open") };
    const singleQueuedId = queuedRunEditDraftId(singleThread, "run-2");
    const singleComment = buildFileReviewComment({
      id: "sent-single",
      filePath: "src/single-undo.ts",
      startLine: 2,
      endLine: 2,
      text: "Restore single line",
      contents: original,
    });
    const singleView = (target: typeof singleThread | DraftId) => {
      const contents =
        state.optimistic?.relativePath === "src/single-undo.ts"
          ? state.optimistic.contents
          : original;
      state.file = {
        relativePath: "src/single-undo.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/single-undo.ts", null, null, singleThread, target)}
        </div>
      );
    };
    state.optimistic = null;
    useComposerDraftStore.getState().addReviewComment(singleThread, singleComment);
    await screen.rerender(singleView(singleThread));
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Restore single line"));
    useComposerDraftStore.getState().clearComposerContent(singleThread);
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull(),
    );

    const singleEditor = await waitForEditableContent(screen.container, "const two = 2;");
    await userEvent.click(singleEditor.querySelector<HTMLElement>('[data-line="2"]')!);
    await userEvent.keyboard("{Home}{Shift>}{ArrowDown}{/Shift}{Backspace}");
    await vi.waitFor(() =>
      expect(state.optimistic?.contents).toBe(
        "const one = 1;\nconst three = 3;\nconst four = 4;\n",
      ),
    );

    useComposerDraftStore.getState().setReviewComments(singleQueuedId, [singleComment]);
    await screen.rerender(singleView(singleQueuedId));
    expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull();

    await userEvent.click(singleEditor.querySelector<HTMLElement>('[data-line="2"]')!);
    await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(original));
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector('[slot="annotation-2"] [data-diff-comment-annotation]')
          ?.textContent ?? "",
      ).toContain("Restore single line"),
    );
    expect(screen.container.querySelectorAll("[data-diff-comment-annotation]")).toHaveLength(1);
  });

  it("does not duplicate a submitted comment across delete, sync, and undo", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const undoThread = { environmentId, threadId: ThreadId.make("delete-sync-undo-thread") };
    const original = "const dup = 1;\nconst dup = 1;\nconst end = 3;\n";
    state.file = {
      relativePath: "src/dup.ts",
      contents: original,
      byteLength: original.length,
      truncated: false,
    };

    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/dup.ts", null, null, undoThread)}
      </div>,
    );
    await clickGutterLine(screen.container, 1);
    await screen.getByRole("textbox", { name: "Comment on lines L1" }).fill("Fix dup");
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    await vi.waitFor(() =>
      expect(screen.container.querySelectorAll("[data-diff-comment-annotation]")).toHaveLength(1),
    );

    const editor = await waitForEditableContent(screen.container, "const dup = 1;");
    // Delete line 1 completely so the comment drops while the surviving line 1 still matches its quote.
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{Home}{Shift>}{ArrowDown}{/Shift}{Backspace}");
    await vi.waitFor(() =>
      expect(state.optimistic?.contents).toBe("const dup = 1;\nconst end = 3;\n"),
    );

    // Trigger sync by adding another comment, re-attaching the L1 comment on the surviving line 1.
    useComposerDraftStore.getState().addReviewComment(
      undoThread,
      buildFileReviewComment({
        id: "second-comment",
        filePath: "src/dup.ts",
        startLine: 2,
        endLine: 2,
        text: "Check end",
        contents: state.optimistic!.contents,
      }),
    );
    await vi.waitFor(() => {
      const texts = Array.from(
        screen.container.querySelectorAll("[data-diff-comment-annotation]"),
      ).map((node) => node.textContent ?? "");
      expect(texts.filter((text) => text.includes("Fix dup"))).toHaveLength(1);
    });

    // Undo the line deletion; canonical identity prevents a duplicate annotation from being restored.
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe(original));
    const fixDupNodes = Array.from(
      screen.container.querySelectorAll("[data-diff-comment-annotation]"),
    ).filter((node) => (node.textContent ?? "").includes("Fix dup"));
    expect(fixDupNodes).toHaveLength(1);
  });

  it("keeps an open draft mounted when deleting an earlier comment inline", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const deleteThread = { environmentId, threadId: ThreadId.make("inline-delete-keeps-draft") };
    const contents = "const one = 1;\nconst two = 2;\n";
    state.file = {
      relativePath: "src/delete-draft.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };

    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/delete-draft.ts", null, null, deleteThread)}
      </div>,
    );
    await clickGutterLine(screen.container, 1);
    await screen.getByRole("textbox", { name: "Comment on lines L1" }).fill("Delete me");
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    await clickGutterLine(screen.container, 2);
    await screen.getByRole("textbox", { name: "Comment on lines L2" }).fill("Keep my typed draft");

    await userEvent.click(screen.getByRole("button", { name: "Delete comment" }));

    await vi.waitFor(() => expect(screen.container.textContent).not.toContain("Delete me"));
    await expect
      .element(screen.getByRole("textbox", { name: "Comment on lines L2" }))
      .toHaveValue("Keep my typed draft");
  });

  it("moves a visible comment to L3 when a shared group diverges on a blank line", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const divergeThread = { environmentId, threadId: ThreadId.make("diverge-endlines-thread") };
    const queuedDraftId = queuedRunEditDraftId(divergeThread, "run-1");
    const original = "const one = 1;\n\nconst three = 3;\n";
    state.file = {
      relativePath: "src/diverge.ts",
      contents: original,
      byteLength: original.length,
      truncated: false,
    };
    useComposerDraftStore.getState().addReviewComment(
      divergeThread,
      buildFileReviewComment({
        id: "hidden-span",
        filePath: "src/diverge.ts",
        startLine: 1,
        endLine: 2,
        text: "Hidden span",
        contents: original,
      }),
    );
    useComposerDraftStore.getState().addReviewComment(
      queuedDraftId,
      buildFileReviewComment({
        id: "visible-blank",
        filePath: "src/diverge.ts",
        startLine: 2,
        endLine: 2,
        text: "Visible blank note",
        contents: original,
      }),
    );

    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/diverge.ts", null, null, divergeThread, queuedDraftId)}
      </div>,
    );
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector('[slot="annotation-2"] [data-diff-comment-annotation]')
          ?.textContent ?? "",
      ).toContain("Visible blank note"),
    );

    const editor = await waitForEditableContent(screen.container, "const three = 3;");
    // Pressing Enter at start of blank L2 keeps hidden-span on L1-L2 and moves visible-blank to L3.
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="2"]')!);
    await userEvent.keyboard("{Home}{Enter}");

    await vi.waitFor(() =>
      expect(
        screen.container.querySelector('[slot="annotation-3"] [data-diff-comment-annotation]')
          ?.textContent ?? "",
      ).toContain("Visible blank note"),
    );
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(queuedDraftId)
        ?.reviewComments.find((c) => c.id === "visible-blank"),
    ).toMatchObject({ startIndex: 2, endIndex: 2, rangeLabel: "L3" });
  });

  it("keeps a file comment's full range through an edit inside it, undo and redo", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const thread = { environmentId, threadId: ThreadId.make("range-comment-edit-thread") };
    const original = [
      "const one = 1;",
      "const two = 2;",
      "const three = 3;",
      "const four = 4;",
    ].join("\n");
    state.file = {
      relativePath: "src/range.ts",
      contents: original,
      byteLength: original.length,
      truncated: false,
    };
    useComposerDraftStore.getState().addReviewComment(
      thread,
      buildFileReviewComment({
        id: "range-comment",
        filePath: "src/range.ts",
        startLine: 2,
        endLine: 3,
        text: "Keep this range",
        contents: original,
      }),
    );

    await using screen = await render(filePreview("src/range.ts", null, null, thread));
    const editor = await waitForEditableContent(screen.container, "const three = 3;");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="2"]')!);
    const savedComment = () =>
      useComposerDraftStore
        .getState()
        .getComposerDraft(thread)
        ?.reviewComments.find((entry) => entry.id === "range-comment");
    const quoted = "const two = 2;\nconst three = 3;";
    const grown = "const two = 2;\n\nconst three = 3;";
    const split = "const two = 2;\n\nconst\n three = 3;";
    const expectSaved = (rangeLabel: string, diff: string) =>
      vi.waitFor(() => expect(savedComment()).toMatchObject({ rangeLabel, diff }));
    const undo = "{ControlOrMeta>}z{/ControlOrMeta}";
    const redo = "{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}";

    await userEvent.keyboard("{End}{Enter}");
    await expectSaved("L2 to L4", grown);
    await userEvent.keyboard("{ArrowDown}{Home}{ArrowRight>5/}{Enter}");
    await expectSaved("L2 to L5", split);
    await userEvent.keyboard(undo);
    await expectSaved("L2 to L4", grown);
    await userEvent.keyboard(undo);
    await expectSaved("L2 to L3", quoted);
    await userEvent.keyboard(redo);
    await expectSaved("L2 to L4", grown);
    await userEvent.keyboard(redo);
    await expectSaved("L2 to L5", split);

    await userEvent.keyboard("{End}{Delete}");
    await expectSaved("L2 to L5", `${split}const four = 4;`);
    await userEvent.keyboard(undo);
    await expectSaved("L2 to L5", split);

    // An open draft keeps its typed text when edits move it onto or delete another comment, or delete its own line.
    const shadow = screen.container.querySelector("diffs-container")!.shadowRoot!;
    await userEvent.click(shadow.querySelector<HTMLElement>('[data-column-number="6"]')!);
    await screen.getByRole("textbox", { name: "Comment on lines L6" }).fill("Not sent yet");
    const expectDraft = (line: string) =>
      expect
        .element(screen.getByRole("textbox", { name: `Comment on lines ${line}` }))
        .toHaveValue("Not sent yet");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="5"]')!);
    await userEvent.keyboard("{End}{Delete}");
    await expectDraft("L5");
    await userEvent.keyboard(undo);
    await expectDraft("L6");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{End}{Shift>}{ArrowDown>4/}{End}{/Shift}{Delete}");
    await expectDraft("L2");
    await userEvent.keyboard(undo);
    await expectDraft("L6");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="5"]')!);
    await userEvent.keyboard("{End}{Shift>}{ArrowDown}{End}{/Shift}{Delete}");
    await expectDraft("L5");
    await userEvent.keyboard(undo);
    await expectDraft("L6");
    await expectSaved("L2 to L5", split);
  });

  it.each([
    "before the file view opens",
    "after it opened on cached contents",
    "after the comment was submitted in this view",
  ])("keeps the code a comment quotes when the file changed %s", async (when) => {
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
    const submittedHere = when === "after the comment was submitted in this view";
    if (!submittedHere) {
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
    }
    const changed = `// new a\n// new b\n${original}`;
    let quoted = "const two = 2;";
    const openedOnOriginal = when.startsWith("after");

    await using screen = await render(show(openedOnOriginal ? original : changed));
    const annotation = () => screen.container.querySelector("[data-diff-comment-annotation]");
    const reviewComment = () =>
      useComposerDraftStore.getState().getComposerDraft(thread)?.reviewComments[0];
    const typeOnLine = async (line: number, key: string, loaded: string) => {
      const editor = await waitForEditableContent(screen.container, loaded);
      await userEvent.click(editor.querySelector<HTMLElement>(`[data-line="${line}"]`)!);
      await userEvent.keyboard(key);
      await vi.waitFor(() => expect(state.optimistic?.contents).toContain(key));
    };
    if (submittedHere) {
      const lineTwo = await vi.waitFor(() => {
        const cell = screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector<HTMLElement>('[data-column-number="2"]');
        expect(cell).toBeTruthy();
        return cell!;
      });
      await userEvent.click(lineTwo);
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
      quoted = state.optimistic!.contents.split("\n")[1]!;
      expect(quoted).toContain("Q");
      expect(reviewComment()?.diff).toBe(quoted);
      state.optimistic = null;
    }
    if (openedOnOriginal) {
      await vi.waitFor(() => expect(annotation()?.textContent).toContain("Rename this"));
      await screen.rerender(show(changed));
    }
    await typeOnLine(1, "x", "// new b");

    expect(reviewComment()?.diff).toBe(quoted);
    expect(reviewComment()?.startIndex).toBe(1);
    expect(annotation()).toBeNull();
  });

  it("dismisses the floating toolbar on Escape and when the file reloads from disk", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const dismissThread = {
      environmentId,
      threadId: ThreadId.make("quote-dismiss-thread"),
    };
    const renderFile = (contents: string) => {
      state.file = {
        relativePath: "src/dismiss.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div className="flex h-[500px] w-[800px] flex-col">
          {filePreview("src/dismiss.ts", null, null, dismissThread)}
        </div>
      );
    };

    await using screen = await render(renderFile("const one = 1;\nconst two = 2;\n"));
    const root = await vi.waitFor(() => {
      const shadowRoot = screen.container.querySelector("diffs-container")?.shadowRoot;
      expect(shadowRoot?.querySelector("[data-content]")).not.toBeNull();
      return shadowRoot!;
    });
    await selectSourceLines(root, 1, "{ArrowDown}{ArrowRight}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).not.toBeNull(),
    );

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).toBeNull(),
    );

    // Start elsewhere so a fast second click cannot select a word as a double click.
    await selectSourceLines(root, 2, "{ArrowDown}{ArrowRight}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).not.toBeNull(),
    );

    await screen.rerender(renderFile("const one = 10;\nconst two = 20;\n"));
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).toBeNull(),
    );
  });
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
