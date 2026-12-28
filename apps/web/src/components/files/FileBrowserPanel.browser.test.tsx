import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectEntry } from "@t3tools/contracts/project";
import { useEffect, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ComposerHandleContext } from "~/composerHandleContext";
import type { ChatComposerHandle } from "~/components/chat/ChatComposer";
import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { isMacPlatform } from "~/lib/utils";
import { render } from "../../../test/render";
import FileBrowserPanel from "./FileBrowserPanel";

const entries: readonly ProjectEntry[] = [
  { path: "src", kind: "directory" },
  { path: "README.md", kind: "file" },
];
const loadingDirectories: ReadonlySet<string> = new Set();
const loadDirectory = (_path?: string) => Promise.resolve();
const directory: {
  entries: readonly ProjectEntry[];
  load: (path: string) => Promise<void>;
  refresh: () => void;
  revalidate: (directoryPath: string) => void;
  ready: boolean;
  error: null;
  isPending: boolean;
  loadingDirectories: ReadonlySet<string>;
  notify: () => void;
  renderCount: number;
} = {
  entries,
  load: loadDirectory,
  refresh: () => {},
  revalidate: () => {},
  ready: true,
  error: null,
  isPending: false,
  loadingDirectories,
  notify: () => {},
  renderCount: 0,
};
const pathSearch: {
  entries: readonly ProjectEntry[];
  isPending: boolean;
  error: null;
  truncated: boolean;
  refresh: () => void;
} = {
  entries: [],
  isPending: false,
  error: null,
  truncated: false,
  refresh: () => {},
};

function useDirectoryFixture() {
  const [visibleEntries, setVisibleEntries] = useState(() => directory.entries);
  useEffect(() => {
    directory.renderCount += 1;
  });
  useEffect(() => {
    const notify = () => setVisibleEntries([...directory.entries]);
    directory.notify = notify;
    return () => {
      if (directory.notify === notify) directory.notify = () => {};
    };
  }, []);
  return { ...directory, entries: visibleEntries };
}

vi.mock("./useDirectoryEntries", () => ({ useDirectoryEntries: () => useDirectoryFixture() }));
vi.mock("~/state/queries", () => ({ useProjectPathSearch: () => pathSearch }));
vi.mock("~/fileContextMenu", () => ({
  useFileContextMenu: () => ({ buildItems: () => [], activate: () => Promise.resolve() }),
}));
const downloadFile = vi.fn();
vi.mock("./useFileDownload", () => ({ useFileDownload: () => downloadFile }));
const contextMenuChoice = vi.hoisted(() => ({ value: null as string | null }));
vi.mock("~/localApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/localApi")>();
  return {
    ...actual,
    readLocalApi: () =>
      contextMenuChoice.value === null
        ? actual.readLocalApi()
        : ({ contextMenu: { show: async () => contextMenuChoice.value } } as never),
  };
});
vi.mock("~/hooks/useWorkspaceMutationRefresh", () => ({ useWorkspaceMutationRefresh: () => {} }));

function findTreeRow(path: string): HTMLElement | null {
  for (const host of document.querySelectorAll("*")) {
    const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
    if (row) return row;
  }
  return null;
}

function withDirectoryListing(listing: readonly ProjectEntry[]): Disposable {
  directory.entries = listing;
  return {
    [Symbol.dispose]: () => {
      directory.entries = entries;
      directory.load = loadDirectory;
      directory.ready = true;
      directory.isPending = false;
      directory.loadingDirectories = loadingDirectories;
    },
  };
}

function withPathSearchListing(listing: readonly ProjectEntry[]): Disposable {
  const previous = pathSearch.entries;
  pathSearch.entries = listing;
  return {
    [Symbol.dispose]: () => {
      pathSearch.entries = previous;
    },
  };
}

function storedExpansionPaths(root: string): readonly string[] {
  const stored = JSON.parse(
    localStorage.getItem("t3code.fileTreeExpandedDirectories") ?? "[]",
  ) as Array<{
    root: string;
    paths: string[];
  }>;
  return stored.find((entry) => entry.root === root)?.paths ?? [];
}

function clearStoredExpansion(root: string): void {
  const stored = JSON.parse(
    localStorage.getItem("t3code.fileTreeExpandedDirectories") ?? "[]",
  ) as Array<{
    root: string;
    paths: string[];
  }>;
  localStorage.setItem(
    "t3code.fileTreeExpandedDirectories",
    JSON.stringify(stored.filter((entry) => entry.root !== root)),
  );
}

function chooseContextMenuItem(id: string): Disposable {
  contextMenuChoice.value = id;
  return { [Symbol.dispose]: () => (contextMenuChoice.value = null) };
}

function openContextMenu(row: HTMLElement) {
  row.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: 10,
      clientY: 10,
    }),
  );
}

describe("FileBrowserPanel", () => {
  it("dragging a file row carries a composer mention without opening it, and dragend releases it", async () => {
    const onOpenFile = vi.fn();
    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={onOpenFile}
        workspaceMutationId={null}
      />,
    );
    await vi.waitFor(() => expect(findTreeRow("README.md")).not.toBeNull());
    const row = findTreeRow("README.md")!;

    const dataTransfer = new DataTransfer();
    row.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, composed: true, dataTransfer }),
    );
    // The tree selects the row the drag picked up; mid-drag that must not open it.
    row.click();
    await vi.waitFor(() => expect(row.getAttribute("aria-selected")).toBe("true"));

    expect(dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE)).toContain("README.md");
    expect(onOpenFile).not.toHaveBeenCalled();

    row.dispatchEvent(new DragEvent("dragend", { bubbles: true, composed: true, dataTransfer }));
    await vi.waitFor(() => expect(row.getAttribute("aria-selected")).not.toBe("true"));

    row.click();
    await vi.waitFor(() => expect(onOpenFile).toHaveBeenCalledTimes(1));

    // The selection stays put, so reopening the selected file must not depend on a selection change.
    row.click();
    await vi.waitFor(() => expect(onOpenFile).toHaveBeenCalledTimes(2));
  });

  it("opens and mentions a file under a folder literally named ~ as a workspace-relative path", async () => {
    using _listing = withDirectoryListing([
      { path: "~", kind: "directory" },
      { path: "~/notes.txt", kind: "file" },
    ]);
    using _choice = chooseContextMenuItem("add-to-chat");
    const onOpenFile = vi.fn();
    const insertTextAtEnd = vi.fn<ChatComposerHandle["insertTextAtEnd"]>(() => true);
    await using _screen = await render(
      <ComposerHandleContext.Provider
        value={{
          current: { insertTextAtEnd } as Partial<ChatComposerHandle> as ChatComposerHandle,
        }}
      >
        <FileBrowserPanel
          environmentId={EnvironmentId.make("env-files-tilde")}
          cwd="/repo-tilde"
          projectName="repo"
          selectedPath={null}
          selectedPathRevealId={0}
          onOpenFile={onOpenFile}
          workspaceMutationId={null}
        />
      </ComposerHandleContext.Provider>,
    );
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await userEvent.type(search, "notes");
    await vi.waitFor(() => expect(findTreeRow("~/notes.txt")).not.toBeNull());
    const row = findTreeRow("~/notes.txt")!;
    row.click();
    await vi.waitFor(() => expect(onOpenFile).toHaveBeenCalledWith("./~/notes.txt", "preview"));

    openContextMenu(row);
    await vi.waitFor(() =>
      expect(insertTextAtEnd).toHaveBeenCalledWith("[notes.txt](./~/notes.txt) ", {
        ensureLeadingBoundary: true,
      }),
    );

    const dataTransfer = new DataTransfer();
    row.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, composed: true, dataTransfer }),
    );
    expect(dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE)).toBe("[notes.txt](./~/notes.txt)");
  });

  it("Cmd/Ctrl+F focuses the file search on a non-Latin keyboard layout", async () => {
    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo-find-shortcut-layout"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    const refresh = page.getByRole("button", { name: "Refresh workspace files" });
    await expect.element(refresh).toBeVisible();
    refresh.element().focus();

    const isMac = isMacPlatform(navigator.platform);
    // A Russian layout's physical F key reports "а".
    refresh.element().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "а",
        code: "KeyF",
        metaKey: isMac,
        ctrlKey: !isMac,
        bubbles: true,
        cancelable: true,
      }),
    );

    await expect.element(page.getByRole("searchbox", { name: "Search repo files" })).toHaveFocus();
  });

  it("downloads a file under a folder literally named ~ as a workspace-relative path", async () => {
    using _listing = withDirectoryListing([
      { path: "~", kind: "directory" },
      { path: "~/notes.txt", kind: "file" },
      { path: "README.md", kind: "file" },
    ]);
    using _choice = chooseContextMenuItem("download");
    downloadFile.mockClear();
    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files-tilde-download")}
        cwd="/repo-tilde"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await userEvent.type(search, "notes");
    await vi.waitFor(() => expect(findTreeRow("~/notes.txt")).not.toBeNull());
    openContextMenu(findTreeRow("~/notes.txt")!);
    await vi.waitFor(() =>
      expect(downloadFile).toHaveBeenCalledWith("/repo-tilde", ["./~/notes.txt"]),
    );

    await userEvent.fill(search, "README");
    await vi.waitFor(() => expect(findTreeRow("README.md")).not.toBeNull());
    openContextMenu(findTreeRow("README.md")!);
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalledWith("/repo-tilde", ["README.md"]));
  });

  it("search keeps typed spaces and casing while filtering", async () => {
    using _listing = withDirectoryListing([...entries, { path: "my notes.md", kind: "file" }]);
    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo-search-spaces"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await userEvent.type(search, "My notes");

    await expect.element(search).toHaveValue("My notes");
    await vi.waitFor(() => {
      expect(findTreeRow("my notes.md")).not.toBeNull();
      expect(findTreeRow("README.md")).toBeNull();
    });
  });

  it("loads an ignored folder when it is opened by hand during search", async () => {
    clearStoredExpansion("env-files-ignored-folder:/repo-ignored-folder");
    using _listing = withDirectoryListing([
      { path: "dist", kind: "directory", ignored: true },
      { path: "README.md", kind: "file" },
    ]);
    const load = vi.fn(async (path: string) => {
      if (path === "dist") {
        directory.entries = [
          { path: "dist", kind: "directory", ignored: true },
          { path: "dist/output.js", kind: "file", ignored: true },
          { path: "README.md", kind: "file" },
        ];
        directory.notify();
      }
    });
    directory.load = load;
    const renderPanel = () => (
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files-ignored-folder")}
        cwd="/repo-ignored-folder"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />
    );
    await using screen = await render(renderPanel());
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await userEvent.fill(search, "dist");
    await vi.waitFor(() => expect(findTreeRow("dist/")).not.toBeNull());
    expect(load).not.toHaveBeenCalled();

    if (findTreeRow("dist/")?.getAttribute("aria-expanded") !== "true") {
      findTreeRow("dist/")!.click();
      await Promise.resolve();
      await vi.waitFor(() => expect(load).toHaveBeenCalledWith("dist"));
      await vi.waitFor(() =>
        expect(findTreeRow("dist/")?.getAttribute("aria-expanded")).toBe("true"),
      );
    }
    findTreeRow("dist/")!.click();
    await Promise.resolve();
    await vi.waitFor(() =>
      expect(findTreeRow("dist/")?.getAttribute("aria-expanded")).toBe("false"),
    );
    load.mockClear();

    findTreeRow("dist/")!.click();
    await Promise.resolve();
    await vi.waitFor(() =>
      expect(findTreeRow("dist/")?.getAttribute("aria-expanded")).toBe("true"),
    );
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith("dist"));
    await screen.rerender(renderPanel());

    await vi.waitFor(() => expect(findTreeRow("dist/output.js")).not.toBeNull());
    expect(load).toHaveBeenCalledTimes(1);
    await expect.element(search).toHaveValue("dist");

    await vi.waitFor(() =>
      expect(storedExpansionPaths("env-files-ignored-folder:/repo-ignored-folder")).toContain(
        "dist/",
      ),
    );
    const modifier = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
    findTreeRow("dist/")!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, composed: true, button: 0, ...modifier }),
    );
    await vi.waitFor(() =>
      expect(findTreeRow("dist/")?.getAttribute("aria-expanded")).toBe("true"),
    );
    expect(storedExpansionPaths("env-files-ignored-folder:/repo-ignored-folder")).toContain(
      "dist/",
    );
    findTreeRow("dist/")!.click();
    await vi.waitFor(() =>
      expect(findTreeRow("dist/")?.getAttribute("aria-expanded")).toBe("false"),
    );
    await vi.waitFor(() =>
      expect(storedExpansionPaths("env-files-ignored-folder:/repo-ignored-folder")).not.toContain(
        "dist/",
      ),
    );
  });

  it("loads unlisted ancestors before opening a nested folder during search", async () => {
    clearStoredExpansion("env-files-nested-ignored-folder:/repo-nested-ignored-folder");
    using _listing = withDirectoryListing([{ path: "README.md", kind: "file" }]);
    const targetPath = "src/one/two/three/nested";
    const ancestorPaths = ["src", "src/one", "src/one/two", "src/one/two/three"];
    using _searchListing = withPathSearchListing([
      { path: targetPath, kind: "directory", ignored: true },
    ]);
    const resolveAncestors: Array<() => void> = [];
    const ancestorPending = new Map(
      ancestorPaths.map((path) => [
        path,
        new Promise<void>((resolve) => {
          resolveAncestors.push(resolve);
        }),
      ]),
    );
    const load = vi.fn(async (path: string) => {
      if (ancestorPending.has(path)) {
        directory.isPending = true;
        directory.loadingDirectories = new Set(ancestorPaths);
        directory.notify();
        await ancestorPending.get(path);
        directory.isPending = false;
        directory.loadingDirectories = loadingDirectories;
        directory.notify();
      } else if (path === targetPath) {
        directory.entries = [
          { path: "src", kind: "directory" },
          { path: "src/one", kind: "directory" },
          { path: "src/one/two", kind: "directory" },
          { path: "src/one/two/three", kind: "directory" },
          { path: targetPath, kind: "directory", ignored: true },
          { path: `${targetPath}/output.js`, kind: "file", ignored: true },
        ];
        directory.notify();
      }
    });
    directory.load = load;
    const renderPanel = () => (
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files-nested-ignored-folder")}
        cwd="/repo-nested-ignored-folder"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />
    );
    await using _screen = await render(renderPanel());
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await userEvent.fill(search, "nested");
    await vi.waitFor(() => expect(findTreeRow(`${targetPath}/`)).not.toBeNull());

    if (findTreeRow(`${targetPath}/`)?.getAttribute("aria-expanded") === "true") {
      findTreeRow(`${targetPath}/`)!.click();
      await vi.waitFor(() =>
        expect(findTreeRow(`${targetPath}/`)?.getAttribute("aria-expanded")).toBe("false"),
      );
    }
    const renderCountBeforeOpen = directory.renderCount;
    findTreeRow(`${targetPath}/`)!.click();
    await vi.waitFor(() => expect(directory.renderCount).toBeGreaterThan(renderCountBeforeOpen));
    load.mockClear();
    for (const resolve of resolveAncestors) resolve();

    await vi.waitFor(() => expect(findTreeRow(`${targetPath}/output.js`)).not.toBeNull());
    expect(load.mock.calls.map(([path]) => path)).toContain(targetPath);
    await expect.element(search).toHaveValue("nested");
  });

  it("loads an only-child directory expanded from a parent during search", async () => {
    clearStoredExpansion("env-files-only-child:/repo-only-child");
    using _listing = withDirectoryListing([
      { path: "parent", kind: "directory" },
      { path: "parent/child", kind: "directory" },
    ]);
    using _searchListing = withPathSearchListing([
      { path: "parent", kind: "directory" },
      { path: "parent/sibling.txt", kind: "file" },
    ]);
    const load = vi.fn(async (path: string) => {
      if (path === "parent/child") {
        directory.entries = [
          { path: "parent", kind: "directory" },
          { path: "parent/child", kind: "directory" },
          { path: "parent/child/output.js", kind: "file" },
        ];
        directory.notify();
      }
    });
    directory.load = load;
    const renderPanel = () => (
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files-only-child")}
        cwd="/repo-only-child"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />
    );
    await using screen = await render(renderPanel());
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await userEvent.fill(search, "parent");
    await vi.waitFor(() => expect(findTreeRow("parent/")).not.toBeNull());
    const parent = findTreeRow("parent/")!;
    parent.click();
    await vi.waitFor(() => expect(parent.getAttribute("aria-expanded")).toBe("false"));
    load.mockClear();
    parent.click();
    await vi.waitFor(() => expect(parent.getAttribute("aria-expanded")).toBe("true"));
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith("parent/child"));
    await screen.rerender(renderPanel());
    await vi.waitFor(() => expect(findTreeRow("parent/child/output.js")).not.toBeNull());
    await expect.element(search).toHaveValue("parent");
  });

  it("keeps an open search accurate when a very large folder listing arrives", async () => {
    const renderPanel = () => (
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo-large-folder-3"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />
    );
    using _listing = withDirectoryListing([
      ...entries,
      { path: "lib", kind: "directory" },
      { path: "lib/generated-existing.ts", kind: "file" },
    ]);
    await using screen = await render(renderPanel());
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await userEvent.fill(search, "generated-");
    await vi.waitFor(() => expect(findTreeRow("lib/generated-existing.ts")).not.toBeNull());

    directory.entries = [
      ...directory.entries,
      ...Array.from({ length: 2_000 }, (_, index): ProjectEntry => {
        const name = String((index * 7_919) % 2_000).padStart(4, "0");
        return { path: `src/generated-${name}.ts`, kind: "file" };
      }),
    ];
    directory.notify();
    await screen.rerender(renderPanel());

    await vi.waitFor(() => expect(findTreeRow("src/generated-0000.ts")).not.toBeNull());
    expect(findTreeRow("lib/generated-existing.ts")).not.toBeNull();
    await expect.element(search).toHaveValue("generated-");
  });

  it("reports and downloads all selected files while skipping directories", async () => {
    using _listing = withDirectoryListing([
      { path: "src", kind: "directory" },
      { path: "a.txt", kind: "file" },
      { path: "b.txt", kind: "file" },
      { path: "c.txt", kind: "file" },
    ]);
    using _choice = chooseContextMenuItem("download");
    downloadFile.mockClear();
    const onSelectedFilesChange = vi.fn();
    await using screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files-multi")}
        cwd="/repo-multi"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        onSelectedFilesChange={onSelectedFilesChange}
        workspaceMutationId={null}
      />,
    );
    await vi.waitFor(() => expect(findTreeRow("c.txt")).not.toBeNull());
    const isMac = isMacPlatform(navigator.platform);
    const mod = isMac ? { metaKey: true } : { ctrlKey: true };
    const rowA = findTreeRow("a.txt")!;
    const rowB = findTreeRow("b.txt")!;
    const rowC = findTreeRow("c.txt")!;
    const rowSrc = findTreeRow("src/")!;

    rowA.click();
    rowB.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true, ...mod }));
    rowSrc.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true, ...mod }));
    await vi.waitFor(() =>
      expect(onSelectedFilesChange).toHaveBeenLastCalledWith(["a.txt", "b.txt"]),
    );

    openContextMenu(rowA);
    await vi.waitFor(() =>
      expect(downloadFile).toHaveBeenCalledWith("/repo-multi", ["a.txt", "b.txt"]),
    );

    // Right-clicking an unselected row downloads only that row.
    downloadFile.mockClear();
    openContextMenu(rowC);
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalledWith("/repo-multi", ["c.txt"]));

    await screen.unmount();
    expect(onSelectedFilesChange).toHaveBeenLastCalledWith([]);
  });
});
