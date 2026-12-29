import type { DiffDestination } from "@t3tools/client-runtime/state/pipelineReadingPath";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  Inspection,
  WorkbenchDocument,
  WorkspaceSnapshot,
} from "@t3tools/contracts/pipelineReadingPath";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";
import DiffPanel from "./DiffPanel";
import { COMPOSER_MENTION_DRAG_TYPE } from "./chat/composerMentionDrag";
import { client } from "./workbench/common";

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("project");
const threadRef = { environmentId, threadId: ThreadId.make("review") };
const path = "src/price.ts";
const caller = "src/order.ts";
const head = [
  "export function price(qty: number) {",
  "  const tax = 2;",
  "  const cost = qty * 10;",
  "  return cost + tax;",
  "}",
].join("\n");
const doc: WorkbenchDocument = {
  head,
  base: head.replace("tax = 2", "tax = 1").replace("cost + tax", "cost"),
  hunks: [2, 4].map((first) => ({
    first,
    oldFirst: first,
    added: 1,
    removed: 1,
    additions: [],
    deletions: [],
  })),
};
const inspection: Inspection = {
  name: "price",
  titleSignature: "Function price(number)",
  declarationPath: path,
  signature: "function price(qty: number): number",
  documentation: "",
  engine: "TypeScript",
  definition: null,
  vision: [{ line: 1, column: 17, name: "price", count: 2, author: "Alex Chen" }],
  references: [
    {
      path: caller,
      line: 1,
      column: 10,
      snippet: 'import { price } from "./price";',
      imported: true,
      kind: "import",
    },
    {
      path: caller,
      line: 3,
      column: 15,
      snippet: "const total = price(2);",
      imported: false,
      kind: "call",
    },
    {
      path: "README.md",
      line: 1,
      column: 5,
      snippet: "Use price(qty)",
      imported: false,
      kind: "comment",
    },
  ],
};

function setup(multiple = false) {
  const stack = new DisposableStack();
  const services = [{ name: "careera", branch: "feature", pullNumber: 17 }];
  const roots: WorkspaceSnapshot["services"] = multiple
    ? [...services, { name: "api", branch: "main" }]
    : services;
  const workspace: WorkspaceSnapshot = {
    active: "careera",
    branch: "feature",
    pull: { number: 17, title: "Pricing" },
    baseRef: "main",
    mergeBase: "abc",
    head: "def",
    snapshot: "a".repeat(64),
    services: roots,
    files: [path, caller, "README.md", "api/local.ts", "docs/guide/book.pdf"],
    changes: [{ path, status: "M", add: 2, del: 2 }],
  };
  const main = Atom.make(AsyncResult.success(workspace));
  const api = Atom.make(
    AsyncResult.success<WorkspaceSnapshot>({
      ...workspace,
      active: "api",
      branch: "main",
      pull: null,
      snapshot: "b".repeat(64),
      files: ["index.ts", path],
      changes: [],
    }),
  );
  const file = Atom.make(AsyncResult.success(doc));
  const source = inspection.references
    .slice(0, 2)
    .map((hit) => hit.snippet)
    .join("\n\n");
  const other = Atom.make(
    AsyncResult.success<WorkbenchDocument>({ head: source, base: source, hunks: [] }),
  );
  const info = Atom.make(AsyncResult.success(inspection));
  stack.use(
    vi
      .spyOn(client, "workspace")
      .mockImplementation(({ input }) => (input.service === "api" ? api : main)),
  );
  stack.use(
    vi
      .spyOn(client, "document")
      .mockImplementation(({ input }) => (input.path === path ? file : other)),
  );
  stack.use(vi.spyOn(client, "inspect").mockReturnValue(info));
  const key = "pipeline:code-theme";
  const previous = localStorage.getItem(key);
  stack.defer(() => {
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  });
  return stack;
}

function panel(
  destination?: DiffDestination,
  overrides: Partial<React.ComponentProps<typeof DiffPanel>> = {},
) {
  return (
    <div className="flex h-screen w-screen flex-col">
      <DiffPanel
        threadRef={threadRef}
        environmentId={environmentId}
        projectId={projectId}
        workspaceMutationId={null}
        visible
        maximized
        onRestore={vi.fn()}
        destination={destination}
        reveal={1}
        onInsert={undefined}
        {...overrides}
      />
    </div>
  );
}

function editorAt(file: string, line: number) {
  return vi.waitFor(() => {
    const editor = document.querySelector("[data-workbench-editor]");
    expect(editor?.getAttribute("data-workbench-editor")).toBe(file);
    expect(editor?.getAttribute("data-line")).toBe(String(line));
  });
}

it("reviews changed files with aligned line numbers, hunk navigation, Base and composer references", async () => {
  using _queries = setup();
  const onInsert = vi.fn(() => true);
  await using screen = await render(panel({ path: caller, mode: "source" }, { onInsert }));
  await editorAt(caller, 1);
  expect(screen.container.querySelector("[data-service-root]")).toBeNull();
  const header = screen.container.querySelector("[data-tree-header]")!;
  expect(header.textContent).toBe("");
  expect(header.querySelectorAll('[role="tab"] svg')).toHaveLength(2);
  await expect
    .element(screen.getByRole("tab", { name: "Files" }))
    .toHaveAttribute("aria-selected", "true");
  await screen.getByRole("tab", { name: "Changes" }).click();
  const row = screen.getByRole("button", { name: /price\.ts/ });
  const dataTransfer = new DataTransfer();
  row.element().dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer }));
  const link = serializeComposerFileLink(path);
  expect(dataTransfer.getData("text/plain")).toBe(link);
  expect(dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE)).toBe(link);
  await screen.getByRole("button", { name: "Reference file", exact: true }).click();
  expect(onInsert).toHaveBeenCalledExactlyOnceWith(link);
  onInsert.mockClear();
  await editorAt(caller, 1);
  await row.click();
  await editorAt(path, 2);
  await expect.element(screen.getByRole("button", { name: "In-Editor Review" })).toBeVisible();
  await screen.getByRole("button", { name: "Next change" }).click();
  await editorAt(path, 4);
  await screen.getByRole("button", { name: "Previous change" }).click();
  await editorAt(path, 2);
  const edges = [...screen.container.querySelectorAll("[data-source-line] [data-line-number]")].map(
    (number) => number.getBoundingClientRect().right,
  );
  expect(edges).toHaveLength(5);
  expect(Math.max(...edges) - Math.min(...edges)).toBe(0);
  await screen.getByRole("button", { name: "Show base at line 2" }).click();
  expect(screen.container.querySelector("[data-base-peek]")?.textContent).toContain(
    "const tax = 1;",
  );
  await screen.getByRole("button", { name: "Reference line 2" }).click();
  expect(onInsert).toHaveBeenCalledExactlyOnceWith(serializeComposerFileLink(path + ":2"));
});

it("reveals a folder in the compact tree and sends documents to their preview", async () => {
  using _queries = setup();
  const onOpenFile = vi.fn();
  await using screen = await render(
    panel({ folder: "docs/guide" }, { maximized: false, onOpenFile }),
  );
  await expect
    .element(screen.getByRole("tab", { name: "Files" }))
    .toHaveAttribute("aria-selected", "true");
  for (const name of ["docs", "guide"]) {
    const row = screen.getByRole("button", { name, exact: true });
    await expect.element(row).toHaveAttribute("aria-expanded", "true");
    expect(row.element().getAttribute("draggable")).toBe("false");
  }
  await screen.getByRole("button", { name: /book\.pdf/ }).click();
  expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("docs/guide/book.pdf");
});

it("switches mounted repositories and resolves service prefixes only for missing paths", async () => {
  using _queries = setup(true);
  await using screen = await render(panel());
  await editorAt(path, 2);
  const root = () => screen.container.querySelector("[data-service-root]")?.textContent;
  expect(root()).toBe("careera");
  await screen.getByRole("button", { name: "Switch repository" }).click();
  await page.getByRole("menuitem", { name: /api/ }).click();
  await editorAt("index.ts", 1);
  expect(root()).toBe("api");
  await screen.rerender(panel({ path: "api/local.ts", mode: "source" }));
  await editorAt("api/local.ts", 1);
  expect(root()).toBe("careera");
  await screen.rerender(panel({ path: "api/" + path, line: 1, mode: "review" }));
  await editorAt(path, 1);
  expect(root()).toBe("api");
});

it("filters Code Vision usages and follows an occurrence with Back and Forward", async () => {
  using _queries = setup();
  await using screen = await render(panel());
  await editorAt(path, 2);
  const vision = screen.getByRole("button", { name: "Show usages" });
  const line = screen.container.querySelector('[data-source-line="1"]')!;
  expect(line.contains(vision.element())).toBe(true);
  expect(line.textContent).toContain("Alex Chen");
  expect(vision.element().getBoundingClientRect().left).toBeGreaterThan(
    line.querySelector('[data-symbol="price"]')!.getBoundingClientRect().right,
  );
  await vision.click();
  const popup = screen.getByRole("dialog", { name: "Usages" });
  await expect.element(popup).toBeVisible();
  const title = popup.getByText("Function price(number)");
  const imports = popup.getByRole("button", { name: "Show import statements" });
  const list = popup.getByRole("listbox");
  expect(title.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    imports.element().getBoundingClientRect().top,
  );
  expect(imports.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    list.element().getBoundingClientRect().top,
  );
  await imports.click();
  await popup.getByRole("button", { name: "Show comments and docs" }).click();
  await expect.element(imports).toHaveAttribute("aria-pressed", "false");
  await popup.getByRole("option", { name: "2 usages were filtered out" }).click();
  await expect.element(imports).toHaveAttribute("aria-pressed", "true");
  await popup.getByRole("button", { name: "All Places" }).click();
  await page.getByRole("menuitem", { name: "Changed Files" }).click();
  await popup.getByRole("option", { name: "3 usages were filtered out" }).click();
  await expect.element(popup.getByRole("button", { name: "All Places" })).toBeVisible();
  await popup.getByRole("option", { name: /total/ }).click();
  await editorAt(caller, 3);
  await screen.getByRole("button", { name: "Back", exact: true }).click();
  await editorAt(path, 1);
  await screen.getByRole("button", { name: "Forward", exact: true }).click();
  await editorAt(caller, 3);
});

it("persists editor themes independently of the app appearance", async () => {
  using _queries = setup();
  await using screen = await render(panel());
  await editorAt(path, 2);
  const appearance = document.documentElement.className;
  const trigger = screen.getByRole("button", { name: "Code theme" });
  expect(trigger.element().hasAttribute("data-code-theme-trigger")).toBe(true);
  await trigger.click();
  await page.getByRole("menuitem", { name: "IntelliJ Dark" }).click();
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[data-code-theme="intellij-dark"]')).not.toBeNull(),
  );
  expect(localStorage.getItem("pipeline:code-theme")).toBe("intellij-dark");
  await trigger.click();
  await page.getByRole("menuitem", { name: "IntelliJ Light" }).click();
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[data-code-theme="intellij-light"]')).not.toBeNull(),
  );
  expect(localStorage.getItem("pipeline:code-theme")).toBe("intellij-light");
  expect(document.documentElement.className).toBe(appearance);
});

it("offers restore but never queries a repository without a project", async () => {
  using _queries = setup();
  const onRestore = vi.fn();
  await using screen = await render(panel(undefined, { projectId: null, onRestore }));
  await expect.element(screen.getByText("Choose a project to inspect code.")).toBeVisible();
  await screen.getByRole("button", { name: "Restore panel" }).click();
  expect(onRestore).toHaveBeenCalledOnce();
  await screen.rerender(panel(undefined, { projectId: null, maximized: false }));
  expect(screen.container.querySelector("button")).toBeNull();
  expect(client.workspace).not.toHaveBeenCalled();
});

it("supports tab pinning, context menu actions, and middle-click close", async () => {
  using _queries = setup();
  const onInsert = vi.fn(() => true);
  await using screen = await render(panel({ path, mode: "review" }, { onInsert }));
  await editorAt(path, 2);
  await screen.getByRole("tab", { name: "Files" }).click();
  await screen.getByRole("button", { name: /README\.md/ }).click();
  await editorAt("README.md", 1);
  await screen.getByRole("button", { name: /order\.ts/ }).click();
  await editorAt(caller, 1);

  const tabPaths = () =>
    [...screen.container.querySelectorAll("[data-editor-tab]")].map((el) =>
      el.getAttribute("data-editor-tab"),
    );
  expect(tabPaths()).toEqual([path, "README.md", caller]);

  // Pin README.md via context menu -> moves to front and survives Close Unmodified Tabs.
  screen.container
    .querySelector('[data-editor-tab="README.md"]')!
    .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await page.getByRole("menuitem", { name: "Pin Tab" }).click();
  expect(tabPaths()).toEqual(["README.md", path, caller]);

  // Add to Agent Context from tab context menu.
  screen.container
    .querySelector(`[data-editor-tab="${caller}"]`)!
    .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await page.getByRole("menuitem", { name: "Add to Agent Context" }).click();
  expect(onInsert).toHaveBeenCalledExactlyOnceWith(serializeComposerFileLink(caller));

  // Close Unmodified Tabs keeps pinned README.md and modified src/price.ts, closes src/order.ts.
  screen.container
    .querySelector(`[data-editor-tab="${path}"]`)!
    .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await page.getByRole("menuitem", { name: "Close Unmodified Tabs" }).click();
  expect(tabPaths()).toEqual(["README.md", path]);

  // Middle-click closes src/price.ts.
  await act(() => {
    screen.container
      .querySelector(`[data-editor-tab="${path}"]`)!
      .dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
  });
  expect(tabPaths()).toEqual(["README.md"]);
});

it("keeps tree scroll on folder toggle, jumps editor instantly, and preserves workbench across revisions", async () => {
  const stack = new DisposableStack();
  const manyFiles = [
    ...Array.from({ length: 30 }, (_, i) => `a-top/file-${String(i).padStart(2, "0")}.ts`),
    ...Array.from({ length: 40 }, (_, i) => `m-mid/file-${String(i).padStart(2, "0")}.ts`),
    "z-last/target.ts",
  ];
  const workspace: WorkspaceSnapshot = {
    active: "careera",
    branch: "main",
    pull: null,
    baseRef: "main",
    mergeBase: "abc",
    head: "def",
    snapshot: "c".repeat(64),
    services: [{ name: "careera", branch: "main" }],
    files: manyFiles,
    changes: [],
  };
  const longCode = Array.from(
    { length: 220 },
    (_, i) => `export const line${i + 1} = ${i + 1};`,
  ).join("\n");
  const workspaceAtom = Atom.make(AsyncResult.success(workspace));
  const docAtom = Atom.make(
    AsyncResult.success<WorkbenchDocument>({ head: longCode, base: longCode, hunks: [] }),
  );
  const infoAtom = Atom.make(AsyncResult.success(inspection));
  stack.use(vi.spyOn(client, "workspace").mockReturnValue(workspaceAtom));
  stack.use(vi.spyOn(client, "document").mockReturnValue(docAtom));
  stack.use(vi.spyOn(client, "inspect").mockReturnValue(infoAtom));
  using _cleanup = stack;

  await using screen = await render(
    panel(
      { path: "z-last/target.ts", line: 160, mode: "source" },
      { workspaceMutationId: "rev-1" },
    ),
  );
  await editorAt("z-last/target.ts", 160);

  // Instant jump: viewport is already scrolled down to line 160 immediately.
  const editorScroller = screen.container.querySelector("[data-workbench-editor]")!;
  expect(editorScroller.scrollTop).toBeGreaterThan(2000);
  expect(screen.container.querySelector('[data-source-line="160"]')).not.toBeNull();

  // Scroll the file tree back to the top and expand a folder above the opened file: must not jump back down.
  const treeScroller = screen.container.querySelector("[data-workbench-tree] .overflow-auto")!;
  treeScroller.scrollTop = 0;
  treeScroller.dispatchEvent(new Event("scroll"));
  await screen.getByRole("button", { name: "a-top", exact: true }).click();
  expect(treeScroller.scrollTop).toBe(0);

  // Open a second tab and bump workspaceMutationId: workbench stays mounted with no Loading repository flash.
  await screen.getByRole("button", { name: /file-00\.ts/ }).click();
  await editorAt("a-top/file-00.ts", 1);
  await screen.rerender(
    panel(
      { path: "z-last/target.ts", line: 160, mode: "source" },
      { workspaceMutationId: "rev-2" },
    ),
  );
  expect(screen.container.textContent).not.toContain("Loading repository");
  expect(screen.container.querySelectorAll("[data-editor-tab]")).toHaveLength(2);
});

it("renders Markdown files in preview by default and toggles to source", async () => {
  const stack = new DisposableStack();
  const markdown = [
    "---",
    "title: Guide",
    "---",
    "# Welcome",
    "",
    "Read **carefully**.",
    "",
    "| Col | Val |",
    "| --- | --- |",
    "| A | 1 |",
  ].join("\n");
  const workspace: WorkspaceSnapshot = {
    active: "careera",
    branch: "main",
    pull: null,
    baseRef: "main",
    mergeBase: "abc",
    head: "def",
    snapshot: "d".repeat(64),
    services: [{ name: "careera", branch: "main" }],
    files: ["README.md"],
    changes: [],
  };
  stack.use(
    vi.spyOn(client, "workspace").mockReturnValue(Atom.make(AsyncResult.success(workspace))),
  );
  stack.use(
    vi
      .spyOn(client, "document")
      .mockReturnValue(
        Atom.make(
          AsyncResult.success<WorkbenchDocument>({ head: markdown, base: markdown, hunks: [] }),
        ),
      ),
  );
  stack.use(
    vi.spyOn(client, "inspect").mockReturnValue(Atom.make(AsyncResult.success(inspection))),
  );
  using _cleanup = stack;

  await using screen = await render(panel({ path: "README.md" }));
  await editorAt("README.md", 1);
  expect(screen.container.querySelector("[data-workbench-markdown]")).not.toBeNull();
  await expect.element(screen.getByRole("heading", { name: "Welcome" })).toBeVisible();
  expect(screen.container.querySelector("table")).not.toBeNull();
  expect(screen.container.textContent).not.toContain("title: Guide");

  await screen.getByRole("button", { name: "Show markdown source" }).click();
  await vi.waitFor(() =>
    expect(
      screen.container.querySelector("[data-workbench-editor]")?.getAttribute("data-mode"),
    ).toBe("source"),
  );
  expect(screen.container.querySelector('[data-source-line="4"]')?.textContent).toContain(
    "# Welcome",
  );

  await screen.getByRole("button", { name: "Show rendered markdown" }).click();
  await vi.waitFor(() =>
    expect(screen.container.querySelector("[data-workbench-markdown]")).not.toBeNull(),
  );
});
