import { EnvironmentId, type ProjectEntry } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { isMacPlatform } from "~/lib/utils";
import { render } from "../../../test/render";
import FileBrowserPanel from "./FileBrowserPanel";

const entries: readonly ProjectEntry[] = [
  { path: "src", kind: "directory" },
  { path: "README.md", kind: "file" },
];
const loadingDirectories: ReadonlySet<string> = new Set();
const loadDirectory = vi.fn(() => Promise.resolve());
const searchQueries = vi.hoisted(() => [] as string[]);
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
  load: loadDirectory,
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
vi.mock("~/state/queries", () => ({
  useProjectPathSearch: (input: { query: string }) => {
    searchQueries.push(input.query);
    return pathSearch;
  },
}));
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

  it.each(["./src/index.ts", "/src/index.ts"])(
    "search finds a path pasted with a leading prefix: $query",
    async (query) => {
      loadDirectory.mockClear();
      searchQueries.length = 0;
      using _listing = withDirectoryListing([
        { path: "src", kind: "directory" },
        { path: "src/index.ts", kind: "file" },
      ]);
      await using _screen = await render(
        <FileBrowserPanel
          environmentId={EnvironmentId.make("env-files-search-prefix")}
          cwd="/repo-search-prefix"
          projectName="repo"
          selectedPath={null}
          selectedPathRevealId={0}
          onOpenFile={() => {}}
          workspaceMutationId={null}
        />,
      );
      const search = page.getByRole("searchbox", { name: "Search repo files" });
      await userEvent.fill(search, query);

      await expect.element(search).toHaveValue(query);
      await vi.waitFor(() => expect(searchQueries).toContain("src/index.ts"));
      await vi.waitFor(() => expect(findTreeRow("src/index.ts")).not.toBeNull());
    },
  );

  it.each(["/", "./"])(
    "closes a search made only of a path prefix so folders can expand: $query",
    async (query) => {
      loadDirectory.mockClear();
      searchQueries.length = 0;
      await using _screen = await render(
        <FileBrowserPanel
          environmentId={EnvironmentId.make("env-files-search-prefix-only")}
          cwd="/repo-search-prefix-only"
          projectName="repo"
          selectedPath={null}
          selectedPathRevealId={0}
          onOpenFile={() => {}}
          workspaceMutationId={null}
        />,
      );
      const search = page.getByRole("searchbox", { name: "Search repo files" });
      await userEvent.fill(search, query);

      await expect.element(search).toHaveValue(query);
      await vi.waitFor(() => expect(searchQueries.at(-1)).toBe(""));
      await vi.waitFor(() => expect(findTreeRow("src/")).not.toBeNull());
      findTreeRow("src/")!.click();
      await vi.waitFor(() => expect(loadDirectory).toHaveBeenCalledWith("src"));
    },
  );

  it.each([
    ["  .env  ", ".env"],
    ["  .github/  ", ".github/"],
    ["  ../  ", "../"],
  ])("trims search paths without changing the field value: $0", async (query, normalizedQuery) => {
    loadDirectory.mockClear();
    searchQueries.length = 0;
    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files-search-dot-path")}
        cwd="/repo-search-dot-path"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await userEvent.fill(search, query);

    await expect.element(search).toHaveValue(query);
    await vi.waitFor(() => expect(searchQueries.at(-1)).toBe(normalizedQuery));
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
