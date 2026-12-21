import { EnvironmentId, type ProjectEntry } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { render } from "../../../test/render";
import FileBrowserPanel from "./FileBrowserPanel";

const entries: readonly ProjectEntry[] = [
  { path: "src", kind: "directory" },
  { path: "README.md", kind: "file" },
];
const loadingDirectories: ReadonlySet<string> = new Set();
const directory: {
  entries: readonly ProjectEntry[];
  load: (path?: string) => Promise<void>;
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

const EXPANDED_DIRECTORIES_KEY = "t3code.fileTreeExpandedDirectories";

function storedExpandedPaths(root: string): readonly string[] | undefined {
  const stored: { root: string; paths: string[] }[] = JSON.parse(
    localStorage.getItem(EXPANDED_DIRECTORIES_KEY) ?? "[]",
  );
  return stored.find((entry) => entry.root === root)?.paths;
}

function withLoadSpy(): { calls: string[] } & Disposable {
  const calls: string[] = [];
  const original = directory.load;
  directory.load = (path?: string) => {
    calls.push(path ?? "");
    return Promise.resolve();
  };
  return { calls, [Symbol.dispose]: () => void (directory.load = original) };
}

function renderExpansionPanel(cwd: string) {
  return render(
    <FileBrowserPanel
      environmentId={EnvironmentId.make("env-files")}
      cwd={cwd}
      projectName="repo"
      selectedPath={null}
      selectedPathRevealId={0}
      onOpenFile={() => {}}
      workspaceMutationId={null}
    />,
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

  it("expand and collapse all save the expanded folders once per click", async () => {
    const folders = Array.from(
      { length: 40 },
      (_, index) => `dir-${String(index).padStart(2, "0")}`,
    );
    using _listing = withDirectoryListing(
      folders.flatMap((path): ProjectEntry[] => [
        { path, kind: "directory" },
        { path: `${path}/file.ts`, kind: "file" },
      ]),
    );
    await using _screen = await renderExpansionPanel("/repo-expand-all-writes");
    await vi.waitFor(() => expect(findTreeRow("dir-00/")).not.toBeNull());
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const writes = () =>
      setItem.mock.calls.filter(([key]) => key === EXPANDED_DIRECTORIES_KEY).length;
    try {
      await page.getByRole("button", { name: "Expand all folders" }).click();
      await expect
        .element(page.getByRole("button", { name: "Collapse all folders" }))
        .toBeVisible();
      expect(writes(), "expanded folder writes for one expand all").toBe(1);
      await page.getByRole("button", { name: "Collapse all folders" }).click();
      await expect.element(page.getByRole("button", { name: "Expand all folders" })).toBeVisible();
      expect(writes(), "expanded folder writes for one expand and one collapse all").toBe(2);
    } finally {
      setItem.mockRestore();
    }
  });

  it("expand and collapse all open, load and save the same folders", async () => {
    const root = "env-files:/repo-expand-all-parity";
    localStorage.setItem(
      EXPANDED_DIRECTORIES_KEY,
      JSON.stringify([{ root: "env-files:/other", paths: ["kept/"] }]),
    );
    using loads = withLoadSpy();
    using _listing = withDirectoryListing([
      { path: "src", kind: "directory" },
      { path: "src/a", kind: "directory" },
      { path: "src/index.ts", kind: "file" },
      { path: "src/a/b", kind: "directory" },
      { path: "src/a/b/x.ts", kind: "file" },
      { path: "node_modules", kind: "directory", ignored: true },
      { path: "node_modules/pkg", kind: "directory", ignored: true },
      { path: "node_modules/pkg/i.js", kind: "file", ignored: true },
      { path: "node_modules/top.js", kind: "file", ignored: true },
      { path: "docs", kind: "directory" },
      { path: "docs/guide.md", kind: "file" },
      { path: "README.md", kind: "file" },
    ]);
    await using _screen = await renderExpansionPanel("/repo-expand-all-parity");
    await vi.waitFor(() => expect(findTreeRow("docs/")).not.toBeNull());

    await page.getByRole("button", { name: "Expand all folders" }).click();
    await vi.waitFor(() => expect(findTreeRow("src/a/b/x.ts")).not.toBeNull());
    expect(findTreeRow("docs/guide.md")).not.toBeNull();
    expect(findTreeRow("node_modules/pkg/")).toBeNull();
    expect(loads.calls).toEqual(["src", "src/a", "src/a/b", "docs"]);
    expect(storedExpandedPaths(root)).toEqual(["src/", "src/a/", "src/a/b/", "docs/"]);

    findTreeRow("node_modules/")!.click();
    await vi.waitFor(() => expect(findTreeRow("node_modules/pkg/")).not.toBeNull());
    expect(loads.calls.at(-1)).toBe("node_modules");

    await page.getByRole("button", { name: "Collapse all folders" }).click();
    await vi.waitFor(() => expect(findTreeRow("src/index.ts")).toBeNull());
    expect(findTreeRow("node_modules/pkg/")).toBeNull();
    expect(storedExpandedPaths(root)).toBeUndefined();
    expect(storedExpandedPaths("env-files:/other")).toEqual(["kept/"]);
  });
});
