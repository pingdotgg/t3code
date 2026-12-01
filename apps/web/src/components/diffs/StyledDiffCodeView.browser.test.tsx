import type { CodeViewHandle } from "@pierre/diffs/react";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import { useState, type CSSProperties, type Ref } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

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

const LIMIT_CHANGE_PATCH = [
  "diff --git a/limits.ts b/limits.ts",
  "--- a/limits.ts",
  "+++ b/limits.ts",
  "@@ -1,2 +1,2 @@",
  " export const name = 1;",
  "-const limit = 10;",
  "+const limit = 20;",
  "",
].join("\n");

it("tells a screen reader which lines were removed and which were added", async () => {
  const parsed = getRenderablePatch(LIMIT_CHANGE_PATCH);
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

const colorContext = document.createElement("canvas").getContext("2d")!;

/** Distance in sRGB bytes between two computed colours, via canvas so any colour syntax resolves. */
function colorDistance(left: string, right: string): number {
  const channels = (color: string) => {
    colorContext.fillStyle = color;
    colorContext.fillRect(0, 0, 1, 1);
    return colorContext.getImageData(0, 0, 1, 1).data;
  };
  const [a, b] = [channels(left), channels(right)];
  return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
}

it.each([
  { name: "dark", background: "#0d1117", theme: "pierre-dark" },
  { name: "light", background: "#ffffff", theme: "pierre-light" },
] as const)(
  "tints $name changed line numbers more strongly than their rows",
  async ({ background, theme }) => {
    const parsed = getRenderablePatch(LIMIT_CHANGE_PATCH);
    if (parsed?.kind !== "files") throw new Error("Expected file diffs");
    await using _screen = await render(
      <div
        style={
          {
            "--background": background,
            "--code-background": background,
            "--diff-addition": "#2ea043",
            "--diff-deletion": "#f85149",
            "--appearance-contrast-boost": "0%",
          } as CSSProperties
        }
      >
        <StyledDiffCodeView
          className="h-[600px] w-[800px]"
          items={buildFileDiffEntries(parsed.files).map(({ fileDiff, fileKey, fileVersion }) => ({
            type: "diff",
            id: fileKey,
            fileDiff,
            version: fileVersion,
          }))}
          options={{ theme, diffStyle: "unified" }}
        />
      </div>,
      // This viewer fixture does not navigate or read router state.
      { router: false },
    );
    const tint = (selector: string) => {
      const cell = document.querySelector("diffs-container")?.shadowRoot?.querySelector(selector);
      if (!cell) throw new Error(`Expected ${selector}`);
      return colorDistance(getComputedStyle(cell).backgroundColor, background);
    };
    await vi.waitFor(
      () => {
        for (const type of ["change-addition", "change-deletion"]) {
          const row = tint(`[data-line][data-line-type="${type}"]`);
          expect(row).toBeGreaterThan(5);
          expect(tint(`[data-column-number][data-line-type="${type}"]`)).toBeGreaterThan(
            row * 1.15,
          );
        }
      },
      { timeout: 10_000 },
    );
  },
);
