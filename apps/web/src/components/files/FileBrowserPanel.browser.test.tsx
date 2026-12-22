import { EnvironmentId, type ProjectEntry } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  COMPOSER_MENTION_DRAG_TYPE,
  makeComposerMentionDragHandlers,
} from "~/components/chat/composerMentionDrag";
import { makeWorkspaceFileDropHandlers } from "~/components/chat/workspaceFileDrop";
import { isMacPlatform } from "~/lib/utils";
import { render } from "../../../test/render";
import FileBrowserPanel from "./FileBrowserPanel";

const entries: readonly ProjectEntry[] = [
  { path: "src", kind: "directory" },
  { path: "README.md", kind: "file" },
];
const loadingDirectories: ReadonlySet<string> = new Set();
const directory: {
  entries: readonly ProjectEntry[];
  load: () => Promise<void>;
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
  entries: [],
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
const nativeDragStart = vi.hoisted(() => ({ value: null as ReturnType<typeof vi.fn> | null }));
vi.mock("~/useNativeFileDrag", () => ({ useStartNativeFileDrag: () => nativeDragStart.value }));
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

  it("dragging a row on the desktop app drags the file, and the composer still gets a mention", async () => {
    const startDrag = vi.fn((event: React.DragEvent, _paths: () => readonly string[]) => {
      event.preventDefault();
      event.stopPropagation();
      return Promise.resolve();
    });
    nativeDragStart.value = startDrag;
    using _native = { [Symbol.dispose]: () => (nativeDragStart.value = null) };
    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    await vi.waitFor(() => expect(findTreeRow("README.md")).not.toBeNull());
    const select = (path: string) =>
      findTreeRow(path)!.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          composed: true,
          ctrlKey: true,
          metaKey: true,
        }),
      );
    select("src/");
    select("README.md");
    await vi.waitFor(() => expect(findTreeRow("src/")!.getAttribute("aria-selected")).toBe("true"));
    const dragReadme = () => {
      findTreeRow("README.md")!.dispatchEvent(
        new DragEvent("dragstart", {
          bubbles: true,
          cancelable: true,
          composed: true,
          dataTransfer: new DataTransfer(),
        }),
      );
      return startDrag.mock.lastCall?.[1]();
    };
    expect(dragReadme()).toEqual(["/repo/src", "/repo/README.md"]);

    const insertMentionAtEnd = vi.fn(() => true);
    const composer = makeComposerMentionDragHandlers({
      insertMentionAtEnd,
      insertPullRequestAtEnd: () => true,
      setDragActive: () => {},
      onInsertRejected: () => {},
    });
    const addFiles = vi.fn();
    const chat = makeWorkspaceFileDropHandlers({
      setDragActive: () => {},
      addFiles,
      addFolders: () => {},
    });
    const dropFile = () => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["readme"], "README.md"));
      const event = {
        dataTransfer,
        nativeEvent: { stopPropagation: () => {} },
        relatedTarget: null,
        currentTarget: document.body,
        preventDefault: () => {},
        stopPropagation: () => {},
      };
      composer.onDrop(event);
      chat.onDrop(event);
    };
    // Wayland blurs the window at the start and reports the released pointer before the drop.
    window.dispatchEvent(new FocusEvent("blur"));
    window.dispatchEvent(new DragEvent("dragover"));
    window.dispatchEvent(new PointerEvent("pointermove", { buttons: 0 }));
    window.dispatchEvent(new DragEvent("drop"));
    dropFile();
    expect(insertMentionAtEnd).toHaveBeenCalledExactlyOnceWith(
      "[src](./src) [README.md](README.md) ",
    );
    expect(addFiles).not.toHaveBeenCalled();

    // The drag is over once the pointer moves without a button; the next files come from outside.
    window.dispatchEvent(new PointerEvent("pointermove", { buttons: 0 }));
    dropFile();
    expect(insertMentionAtEnd).toHaveBeenCalledTimes(1);
    expect(addFiles).toHaveBeenCalledTimes(1);

    // The first drag released its rows, so the next one takes only the row it starts on.
    expect(dragReadme()).toEqual(["/repo/README.md"]);
    dropFile();
    expect(insertMentionAtEnd).toHaveBeenLastCalledWith("[README.md](README.md) ");
    window.dispatchEvent(new PointerEvent("pointermove", { buttons: 0 }));
  });

  it("opens a file under a folder literally named ~ as a workspace-relative path", async () => {
    using _listing = withDirectoryListing([
      { path: "~", kind: "directory" },
      { path: "~/notes.txt", kind: "file" },
    ]);
    const onOpenFile = vi.fn();
    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files-tilde")}
        cwd="/repo-tilde"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={onOpenFile}
        workspaceMutationId={null}
      />,
    );
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await userEvent.type(search, "notes");
    await vi.waitFor(() => expect(findTreeRow("~/notes.txt")).not.toBeNull());
    findTreeRow("~/notes.txt")!.click();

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
      expect(downloadFile).toHaveBeenCalledWith("/repo-tilde", "./~/notes.txt"),
    );

    await userEvent.fill(search, "README");
    await vi.waitFor(() => expect(findTreeRow("README.md")).not.toBeNull());
    openContextMenu(findTreeRow("README.md")!);
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalledWith("/repo-tilde", "README.md"));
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
});
