import { parseDiffFromFile } from "@pierre/diffs";
import type { CodeViewHandle } from "@pierre/diffs/react";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import { useState, type Ref } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

vi.mock(import("../../hooks/useTheme"), async (original) => ({
  ...(await original()),
  useRenderedAppearance: (() => "dark") as never,
}));

import { buildFileDiffEntries, getRenderablePatch } from "../../lib/diffRendering";
import { getDiffHeaderClickAction } from "./diffHeaderClick";
import { StyledDiffCodeView } from "./StyledDiffCodeView";

/** Records each worker pool's initialization so the test can wait for highlighting. */
function captureWorkerPools() {
  const pools = new Map<WorkerPoolManager, Promise<void>>();
  const initialize = WorkerPoolManager.prototype.initialize;
  const spy = vi.spyOn(WorkerPoolManager.prototype, "initialize").mockImplementation(function (
    this: WorkerPoolManager,
    ...args
  ) {
    const pending = initialize.apply(this, args);
    pools.set(this, pending);
    return pending;
  });
  return { pools, [Symbol.dispose]: () => spy.mockRestore() };
}

// Exercises the production click helper against Pierre's real shadow DOM.
function RepeatedDiffs({
  entries,
  viewerRef,
  onOpen,
}: {
  entries: ReturnType<typeof buildFileDiffEntries>;
  viewerRef: Ref<CodeViewHandle<undefined, undefined>>;
  onOpen: (path: string) => void;
}) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  return (
    <div
      onClickCapture={(event) => {
        const action = getDiffHeaderClickAction(event.nativeEvent);
        if (action?.type === "open") onOpen(action.filePath);
        else if (action?.type === "toggle") toggle(action.fileKey);
      }}
    >
      <StyledDiffCodeView
        viewerRef={viewerRef}
        className="h-[600px] w-[800px]"
        items={entries.map(({ fileDiff, fileKey, fileVersion }) => ({
          type: "diff",
          id: fileKey,
          fileDiff,
          version: fileVersion + Number(collapsed.has(fileKey)),
          collapsed: collapsed.has(fileKey),
        }))}
        options={{ theme: "pierre-dark", diffStyle: "unified" }}
        renderHeaderPrefix={(item) => (
          <button data-diff-file-key={item.id} onClick={() => toggle(item.id)}>
            Chevron
          </button>
        )}
      />
    </div>
  );
}

describe("repeated diff blocks", () => {
  it("renders every repeated block and collapses only the clicked one", async () => {
    const parsed = getRenderablePatch(
      ["first", "second", "second"]
        .map((content) =>
          [
            "diff --git a/same.ts b/same.ts",
            "--- a/same.ts",
            "+++ b/same.ts",
            "@@ -1 +1 @@",
            "-before",
            `+${content}`,
            "",
          ].join("\n"),
        )
        .join(""),
    );
    if (parsed?.kind !== "files") throw new Error("Expected file diffs");
    using captured = captureWorkerPools();
    const { pools } = captured;
    const entries = buildFileDiffEntries(parsed.files);
    const onOpen = vi.fn();
    let viewer: CodeViewHandle<undefined, undefined> | null = null;
    await using _screen = await render(
      <RepeatedDiffs
        entries={entries}
        viewerRef={(value) => {
          viewer = value;
        }}
        onOpen={onOpen}
      />,
      // This viewer fixture does not navigate or read router state.
      { router: false },
    );
    const pool = [...pools.keys()][0]!;
    await act(async () => {
      await pools.get(pool);
      await Promise.all(parsed.files.map((file) => pool.primeDiffHighlightCache(file)));
    });
    const flush = () => act(async () => viewer?.getInstance()?.render(true));
    await flush();
    const blocks = () => [...document.querySelectorAll("diffs-container")];
    const body = (index: number) => blocks()[index]!.shadowRoot!.querySelector("[data-diff]");
    const click = async (element: Element) => {
      await act(async () =>
        element.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true })),
      );
      await flush();
    };
    const expectExpanded = async (expanded: boolean[]) => {
      await vi.waitFor(() => {
        expect(blocks()).toHaveLength(3);
        expect(blocks().map((_, index) => body(index) !== null)).toEqual(expanded);
      });
    };
    await expectExpanded([true, true, true]);
    await vi.waitFor(() => {
      expect(body(0)?.textContent).toContain("first");
      expect(body(1)?.textContent).toContain("second");
      expect(body(2)?.textContent).toContain("second");
    });

    await click(blocks()[1]!.shadowRoot!.querySelector("[data-diffs-header]")!);
    await expectExpanded([true, false, true]);
    await click(blocks()[1]!.shadowRoot!.querySelector("[data-title] bdi")!);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("same.ts");
    await expectExpanded([true, false, true]);
    await click(blocks()[1]!.querySelector("button")!);
    await expectExpanded([true, true, true]);
    await click(blocks()[0]!.shadowRoot!.querySelector("[data-diffs-header]")!);
    await expectExpanded([false, true, true]);
  });
});

/** The text Chromium's accessibility tree gives a screen reader, in reading order. */
async function screenReaderText() {
  const session = cdp();
  const { frameTree } = await session.send("Page.getFrameTree");
  const frame = [frameTree, ...(frameTree.childFrames ?? [])].find(
    (tree) => tree.frame.url === location.href,
  );
  const { nodes } = await session.send("Accessibility.getFullAXTree", {
    frameId: frame!.frame.id,
  });
  return nodes
    .filter((node) => !node.ignored && node.role?.value === "StaticText")
    .map((node) => String(node.name?.value ?? ""))
    .join("");
}

it("tells a screen reader which lines were removed and which were added", async () => {
  const parsed = getRenderablePatch(
    [
      "diff --git a/limits.ts b/limits.ts",
      "--- a/limits.ts",
      "+++ b/limits.ts",
      "@@ -1,2 +1,2 @@",
      " export const name = 1;",
      "-const limit = 10;",
      "+const limit = 20;",
      "",
    ].join("\n"),
  );
  if (parsed?.kind !== "files") throw new Error("Expected file diffs");
  await using _screen = await render(
    <StyledDiffCodeView
      className="h-[600px] w-[800px]"
      items={buildFileDiffEntries(parsed.files).map(({ fileDiff, fileKey, fileVersion }) => ({
        type: "diff",
        id: fileKey,
        fileDiff,
        version: fileVersion,
      }))}
      options={{ theme: "pierre-dark", diffStyle: "unified" }}
    />,
    // This viewer fixture does not navigate or read router state.
    { router: false },
  );
  await vi.waitFor(async () => {
    const text = await screenReaderText();
    expect(text).toContain("export const name = 1;Removedconst limit = 10;Addedconst limit = 20;");
  });
});

it("hides a wrapped line too long for screen readers behind a note on its number", async () => {
  const parsed = getRenderablePatch(
    [
      "diff --git a/data.txt b/data.txt",
      "--- a/data.txt",
      "+++ b/data.txt",
      "@@ -1 +1,2 @@",
      "-before",
      "+short",
      `+${"x".repeat(100_001)}`,
      "",
    ].join("\n"),
  );
  if (parsed?.kind !== "files") throw new Error("Expected file diffs");
  const [entry] = buildFileDiffEntries(parsed.files);
  let viewer: CodeViewHandle<undefined, undefined> | null = null;
  await using screen = await render(
    <StyledDiffCodeView
      viewerRef={(value) => {
        viewer = value;
      }}
      className="h-[600px] w-[800px]"
      items={[{ type: "diff", id: entry!.fileKey, fileDiff: entry!.fileDiff }]}
      options={{ theme: "pierre-dark", diffStyle: "unified", overflow: "wrap" }}
    />,
    { router: false },
  );
  await act(async () => viewer?.getInstance()?.render(true));

  const shadow = [...screen.container.querySelectorAll("*")].find((element) =>
    element.shadowRoot?.querySelector("[data-line]"),
  )!.shadowRoot!;
  const lines = [...shadow.querySelectorAll<HTMLElement>("[data-line]")];
  expect(lines.map((line) => line.ariaHidden)).toEqual([null, null, "true"]);
  const notes = [...shadow.querySelectorAll('[role="note"]')];
  expect(notes.map((note) => note.ariaLabel)).toEqual([
    "Added. This line is too long for screen readers. Disable line wrapping to read it.",
  ]);
});

it("finds a header's file when its shadow root belongs to a pop-out's window", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  using _frame = { [Symbol.dispose]: () => frame.remove() };
  const view = frame.contentWindow as Window & typeof globalThis;
  const host = document.createElement("div");
  host.innerHTML = '<button data-diff-file-key="a.ts"></button>';
  const header = document.createElement("div");
  header.toggleAttribute("data-diffs-header", true);
  const root = host.attachShadow({ mode: "open" });
  root.append(header);
  // After a garbage collection, a pop-out's event recreates the root as its own window's class.
  Object.setPrototypeOf(root, view.ShadowRoot.prototype);

  const actions: ReturnType<typeof getDiffHeaderClickAction>[] = [];
  header.addEventListener("click", (event) => actions.push(getDiffHeaderClickAction(event)));
  header.click();
  expect(actions).toEqual([{ type: "toggle", fileKey: "a.ts" }]);
});

it("opens the file when a header parsed from HTML belongs to a pop-out's window", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  using _frame = { [Symbol.dispose]: () => frame.remove() };
  const popout = frame.contentDocument!;
  const host = popout.createElement("div");
  host.innerHTML = '<button data-diff-file-key="a.ts"></button>';
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = "<div data-diffs-header><span data-title>a.ts</span></div>";
  popout.body.append(host);
  const actions: ReturnType<typeof getDiffHeaderClickAction>[] = [];
  popout.addEventListener("click", (event) => actions.push(getDiffHeaderClickAction(event)));

  root.querySelector<HTMLElement>("[data-title]")!.click();
  root.querySelector<HTMLElement>("[data-diffs-header]")!.click();

  expect(actions).toEqual([
    { type: "open", filePath: "a.ts" },
    { type: "toggle", fileKey: "a.ts" },
  ]);
});

/** Chromium before 137 has no composed ranges, and Safari 16.4 no shadow selection at all. */
function withoutSelectionApis(shadowSelection: boolean) {
  const { getComposedRanges } = Selection.prototype;
  Reflect.deleteProperty(Selection.prototype, "getComposedRanges");
  const own = Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "getSelection");
  if (!shadowSelection) Reflect.deleteProperty(ShadowRoot.prototype, "getSelection");
  return {
    [Symbol.dispose]: () => {
      Selection.prototype.getComposedRanges = getComposedRanges;
      if (own) Object.defineProperty(ShadowRoot.prototype, "getSelection", own);
    },
  };
}

it.each([
  ["with composed ranges", () => null],
  ["without composed ranges", () => withoutSelectionApis(true)],
  ["without shadow selections", () => withoutSelectionApis(false)],
])("copies split diff rows after their whole file has scrolled away, %s", async (_, engine) => {
  using _engine = engine();
  const contents = (prefix: string) =>
    Array.from({ length: 60 }, (_, index) =>
      index === 1 || index === 40 ? `${prefix} ${index}\n` : `same ${index}\n`,
    ).join("");
  const diff = (name: string, before: string, after: string) =>
    parseDiffFromFile({ name, contents: before }, { name, contents: after });
  const added = Array.from({ length: 400 }, (_, index) => `line ${index}\n`).join("");
  await using screen = await render(
    <StyledDiffCodeView
      style={{ height: 300, width: 800, overflow: "auto" }}
      items={[
        { type: "diff", id: "short", fileDiff: diff("a.txt", contents("old"), contents("new")) },
        { type: "diff", id: "long", fileDiff: diff("b.txt", "", added) },
      ]}
      options={{ theme: "pierre-dark", diffStyle: "split" }}
    />,
    // This viewer fixture does not navigate or read router state.
    { router: false },
  );
  const row = (column: string, text: string) =>
    [...screen.container.querySelectorAll("diffs-container")]
      .flatMap((host) => [
        ...host.shadowRoot!.querySelectorAll<HTMLElement>(`[data-${column}] [data-line]`),
      ])
      .find((candidate) => candidate.textContent.trimEnd() === text);
  await vi.waitFor(() => expect(row("additions", "new 40")).toBeDefined());
  // A drag, because Safari 16.4 leaves only the pointer to go by.
  await userEvent.dragAndDrop(row("additions", "new 1")!, row("additions", "same 5")!, {
    sourcePosition: { x: 1, y: 8 },
    targetPosition: { x: 200, y: 8 },
  });
  screen.container.querySelector(".diff-render-surface")!.scrollTop = 5000;
  await vi.waitFor(() => expect(row("additions", "new 1")).toBeUndefined());

  const clipboardData = new DataTransfer();
  document.activeElement!.dispatchEvent(
    new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }),
  );
  expect(clipboardData.getData("text/plain")).toBe("new 1\nsame 2\nsame 3\nsame 4\nsame 5");
});
