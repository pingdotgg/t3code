import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { DiffFileTree } from "./DiffFileTree";

function findTreeRow(path: string): HTMLElement | null {
  for (const host of document.querySelectorAll("*")) {
    const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
    if (row) return row;
  }
  return null;
}

const tree = (
  <div className="flex h-[400px] w-[300px]">
    <DiffFileTree
      ariaLabel="Files"
      expansionKey="pull-request"
      entries={[
        { path: "src/alpha/one.ts", status: "modified" },
        { path: "src/beta/two.ts", status: "modified" },
      ]}
      onSelectFile={() => {}}
    />
  </div>
);

it("comes back with the folders it left collapsed when remounted under the same key", async () => {
  {
    await using _screen = await render(tree);
    await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).not.toBeNull());
    findTreeRow("src/beta/")!.click();
    await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).toBeNull());
  }

  await using _screen = await render(tree);
  await vi.waitFor(() => expect(findTreeRow("src/alpha/one.ts")).not.toBeNull());
  expect(findTreeRow("src/beta/")).not.toBeNull();
  expect(findTreeRow("src/beta/two.ts")).toBeNull();
});

it("keeps a collapsed parent folder from a later page collapsed after a remount and when it gains a folder", async () => {
  const firstPage = [
    { path: "early/one.ts", status: "modified" as const },
    { path: "other/two.ts", status: "modified" as const },
  ];
  const allPages = [
    ...firstPage,
    { path: "late/a/one.ts", status: "modified" as const },
    { path: "late/b/two.ts", status: "modified" as const },
  ];
  const paged = (entries: typeof allPages) => (
    <div className="flex h-[400px] w-[300px]">
      <DiffFileTree
        ariaLabel="Files"
        expansionKey="paged-pull-request"
        entries={entries}
        onSelectFile={() => {}}
      />
    </div>
  );
  {
    await using screen = await render(paged(firstPage));
    await vi.waitFor(() => expect(findTreeRow("early/one.ts")).not.toBeNull());
    await screen.rerender(paged(allPages));
    await vi.waitFor(() => expect(findTreeRow("late/a/one.ts")).not.toBeNull());
    findTreeRow("late/")!.click();
    await vi.waitFor(() => expect(findTreeRow("late/a/one.ts")).toBeNull());
  }

  await using screen = await render(paged(firstPage));
  await vi.waitFor(() => expect(findTreeRow("early/one.ts")).not.toBeNull());
  await screen.rerender(paged(allPages));
  await vi.waitFor(() => expect(findTreeRow("late/")).not.toBeNull());
  expect(findTreeRow("late/a/")).toBeNull();

  await screen.rerender(paged([...allPages, { path: "late/c/three.ts", status: "modified" }]));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Files5"));
  expect(findTreeRow("late/")).not.toBeNull();
  expect(findTreeRow("late/c/")).toBeNull();
});

it("does not re-expand a collapsed selected folder after a remount", async () => {
  const selectedTree = () => (
    <div className="flex h-[400px] w-[300px]">
      <DiffFileTree
        ariaLabel="Files"
        expansionKey="selected-remount"
        entries={[
          { path: "src/alpha/one.ts", status: "modified" },
          { path: "src/beta/two.ts", status: "modified" },
        ]}
        selectedPath="src/beta/two.ts"
        revealRequestId="remount-reveal-id"
        onSelectFile={() => {}}
      />
    </div>
  );

  {
    await using _screen = await render(selectedTree());
    await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).not.toBeNull());
    findTreeRow("src/beta/")!.click();
    await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).toBeNull());
  }

  await using _screen = await render(selectedTree());
  await vi.waitFor(() => expect(findTreeRow("src/alpha/one.ts")).not.toBeNull());
  expect(findTreeRow("src/beta/")).not.toBeNull();
  expect(findTreeRow("src/beta/two.ts")).toBeNull();
});

it("re-applies a string reveal after the selected file temporarily disappears", async () => {
  const selectedTree = (selectedPath: string | null) => (
    <div className="flex h-[400px] w-[300px]">
      <DiffFileTree
        ariaLabel="Files"
        expansionKey="selected-reveal-retry"
        entries={[
          { path: "src/alpha/one.ts", status: "modified" },
          { path: "src/beta/two.ts", status: "modified" },
        ]}
        selectedPath={selectedPath}
        revealRequestId="fresh-reveal-id"
        onSelectFile={() => {}}
      />
    </div>
  );

  await using screen = await render(selectedTree("src/beta/two.ts"));
  await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).not.toBeNull());
  findTreeRow("src/beta/")!.click();
  await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).toBeNull());

  await screen.rerender(selectedTree(null));
  await screen.rerender(selectedTree("src/beta/two.ts"));
  await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).not.toBeNull());
});
