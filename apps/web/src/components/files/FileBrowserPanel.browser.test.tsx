import { FileTree } from "@pierre/trees";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectEntry } from "@t3tools/contracts/project";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ComposerHandleContext } from "~/composerHandleContext";
import type { ChatComposerHandle } from "~/components/chat/ChatComposer";
import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { isMacPlatform } from "~/lib/utils";
import { render } from "../../../test/render";
import FileBrowserPanel from "./FileBrowserPanel";
import { readExpandedDirectories } from "./fileTreeExpansion";

const entries: readonly ProjectEntry[] = [
  { path: "src", kind: "directory" },
  { path: "README.md", kind: "file" },
];
const loadingDirectories: ReadonlySet<string> = new Set();
const directory: {
  entries: readonly ProjectEntry[];
  load: (directoryPath: string) => Promise<void>;
  refresh: () => void;
  revalidate: (directoryPath: string) => void;
  ready: boolean;
  error: null;
  isPending: boolean;
  loadingDirectories: ReadonlySet<string>;
} = {
  entries,
  load: () => Promise.resolve(),
  refresh: () => {},
  revalidate: () => {},
  ready: true,
  error: null,
  isPending: false,
  loadingDirectories,
};
const pathSearch = {
  get entries(): readonly ProjectEntry[] {
    return [];
  },
  isPending: false,
  error: null,
  truncated: false,
  refresh: () => {},
};

vi.mock("./useDirectoryEntries", () => ({ useDirectoryEntries: () => directory }));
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
      directory.ready = true;
    },
  };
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
  it("dragging a file row carries a composer mention without opening it, and dragend restores the selection", async () => {
    using _listing = withDirectoryListing([...entries, { path: "LICENSE", kind: "file" }]);
    const onOpenFile = vi.fn();
    const renderPanel = (selectedPath: string | null = null) => (
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo"
        projectName="repo"
        selectedPath={selectedPath}
        selectedPathRevealId={0}
        onOpenFile={onOpenFile}
        workspaceMutationId={null}
      />
    );
    await using screen = await render(renderPanel());
    await vi.waitFor(() => expect(findTreeRow("README.md")).not.toBeNull());
    const row = findTreeRow("README.md")!;
    const selectedRow = findTreeRow("LICENSE")!;
    selectedRow.click();
    await vi.waitFor(() => expect(selectedRow.getAttribute("aria-selected")).toBe("true"));
    await screen.rerender(renderPanel("LICENSE"));
    onOpenFile.mockClear();

    const dataTransfer = new DataTransfer();
    row.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, composed: true, dataTransfer }),
    );
    // The tree selects the row the drag picked up; mid-drag that must not open it.
    await vi.waitFor(() => expect(row.getAttribute("aria-selected")).toBe("true"));

    expect(dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE)).toContain("README.md");
    expect(onOpenFile).not.toHaveBeenCalled();

    await screen.rerender(renderPanel("LICENSE"));
    row.dispatchEvent(new DragEvent("dragend", { bubbles: true, composed: true, dataTransfer }));
    await vi.waitFor(() => expect(row.getAttribute("aria-selected")).not.toBe("true"));
    expect(selectedRow.getAttribute("aria-selected")).toBe("true");
    expect(onOpenFile).not.toHaveBeenCalled();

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

    // The tree cancels drags during a search, so no dragend follows; clicks must still open files.
    onOpenFile.mockClear();
    row.click();
    await vi.waitFor(() => expect(onOpenFile).toHaveBeenCalledWith("./~/notes.txt", "preview"));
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

  it("lists a folder opened during search, with its unlisted ancestors and only child", async () => {
    const renderPanel = () => (
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo-open-in-search"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />
    );
    using _listing = withDirectoryListing([{ path: "packages", kind: "directory" }]);
    using load = vi.spyOn(directory, "load");
    using _search = vi
      .spyOn(pathSearch, "entries", "get")
      .mockReturnValue([{ path: "packages/app/dist", kind: "directory", ignored: true }]);
    await using screen = await render(renderPanel());
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await userEvent.fill(search, "dist");
    const folder = "packages/app/dist/";
    await vi.waitFor(() => expect(findTreeRow(folder)?.ariaExpanded).toBe("true"));
    findTreeRow(folder)!.click();
    await vi.waitFor(() => expect(findTreeRow(folder)?.ariaExpanded).toBe("false"));
    expect(load).not.toHaveBeenCalled();

    findTreeRow(folder)!.click();
    await vi.waitFor(() =>
      expect(load.mock.calls.map(([path]) => path)).toEqual(
        expect.arrayContaining(["packages", "packages/app", "packages/app/dist"]),
      ),
    );

    directory.entries = [
      { path: "packages", kind: "directory" },
      { path: "packages/app", kind: "directory" },
      { path: "packages/app/dist", kind: "directory", ignored: true },
      { path: "packages/app/dist/assets", kind: "directory", ignored: true },
    ];
    await screen.rerender(renderPanel());
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith("packages/app/dist/assets"));
    await expect.element(search).toHaveValue("dist");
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

  it("expands and collapses all folders without quadratic tree lookups or per-folder storage writes", async () => {
    const folders = 120;
    const listing: ProjectEntry[] = Array.from({ length: folders }, (_, index) => [
      { path: `pkg-${index}`, kind: "directory" as const },
      { path: `pkg-${index}/a.ts`, kind: "file" as const },
      { path: `pkg-${index}/lib`, kind: "directory" as const },
      { path: `pkg-${index}/lib/b.ts`, kind: "file" as const },
    ]).flat();
    using _listing = withDirectoryListing(listing);

    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo-expand-all-coalesce"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    const expandAll = page.getByRole("button", { name: "Expand all folders" });
    await expect.element(expandAll).toBeVisible();

    using getItem = vi.spyOn(FileTree.prototype, "getItem");
    using setStorageItem = vi.spyOn(Storage.prototype, "setItem");
    await userEvent.click(expandAll);
    await expect.element(page.getByRole("button", { name: "Collapse all folders" })).toBeVisible();
    await vi.waitFor(() => expect(setStorageItem).toHaveBeenCalled());

    const expandLookups = getItem.mock.calls.length;
    const expandWrites = setStorageItem.mock.calls.length;
    expect(expandLookups).toBeGreaterThanOrEqual(folders * 2);
    expect(expandLookups).toBeLessThan(folders * 2 * 4);
    expect(expandWrites).toBe(1);
    expect(readExpandedDirectories("env-files:/repo-expand-all-coalesce")).toHaveLength(100);

    getItem.mockClear();
    setStorageItem.mockClear();
    await userEvent.click(page.getByRole("button", { name: "Collapse all folders" }));
    await expect.element(page.getByRole("button", { name: "Expand all folders" })).toBeVisible();
    await vi.waitFor(() => expect(setStorageItem).toHaveBeenCalled());

    expect(getItem.mock.calls.length).toBeGreaterThanOrEqual(folders * 2);
    expect(getItem.mock.calls.length).toBeLessThan(folders * 2 * 4);
    expect(setStorageItem.mock.calls.length).toBe(1);
    expect(readExpandedDirectories("env-files:/repo-expand-all-coalesce")).toEqual([]);
  });
});
