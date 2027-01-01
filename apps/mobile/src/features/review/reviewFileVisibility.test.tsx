import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { buildReviewParsedDiff, type ReviewRenderableFile } from "./reviewModel";
import { useReviewFileVisibility } from "./reviewFileVisibility";

const stored = vi.hoisted(() => ({
  expanded: undefined as ReadonlyArray<string> | undefined,
  viewed: undefined as ReadonlyArray<string> | undefined,
}));
vi.mock("./reviewState", () => ({
  updateReviewExpandedFileIds: (
    _threadKey: string,
    _sectionId: string,
    update: (current: ReadonlyArray<string> | undefined) => ReadonlyArray<string> | undefined,
  ) => {
    stored.expanded = update(stored.expanded);
  },
  updateReviewViewedFileIds: (
    _threadKey: string,
    _sectionId: string,
    update: (current: ReadonlyArray<string> | undefined) => ReadonlyArray<string> | undefined,
  ) => {
    stored.viewed = update(stored.viewed);
  },
}));

function patch(path: string, line: string) {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`;
}

function files(diff: string): ReadonlyArray<ReviewRenderableFile> {
  const parsed = buildReviewParsedDiff(diff, "turn:3");
  if (parsed.kind !== "files") throw new Error("Expected structured diff");
  return parsed.files;
}

function visibility(
  current: ReadonlyArray<ReviewRenderableFile>,
  section: ReadonlyArray<ReviewRenderableFile> = current,
  opening: { readonly startsFolded: boolean; readonly openedPath?: string } = {
    startsFolded: false,
  },
) {
  let result: ReturnType<typeof useReviewFileVisibility> | undefined;
  function Probe({ report }: { report: (value: typeof result) => void }) {
    report(
      useReviewFileVisibility({
        threadKey: "thread",
        sectionId: "turn:3",
        files: current,
        sectionFiles: section,
        cachedExpandedFileIds: stored.expanded,
        cachedViewedFileIds: stored.viewed,
        ...opening,
      }),
    );
    return null;
  }
  renderToStaticMarkup(<Probe report={(value) => (result = value)} />);
  return result!;
}

it("keeps files the reader left open expanded when the section's diff changes", () => {
  stored.expanded = undefined;
  const before = files(patch("a.ts", "one") + patch("b.ts", "two"));
  visibility(before).toggleExpandedFile(before[0]!.id);
  expect(visibility(before).collapsedFileIds).toEqual([before[0]!.id]);

  const after = files(patch("a.ts", "changed") + patch("b.ts", "two"));
  const collapsedPaths = visibility(after).collapsedFileIds.map(
    (id) => after.find((file) => file.id === id)!.path,
  );
  expect(collapsedPaths).not.toContain("b.ts");
});

it.each([true, false])(
  "opens the file a link names after other files were toggled (starts folded: %s)",
  (startsFolded) => {
    stored.expanded = undefined;
    const current = files(patch("a.ts", "one") + patch("b.ts", "two") + patch("c.ts", "three"));
    const [, b, c] = current;
    const first = visibility(current, current, { startsFolded, openedPath: "a.ts" });
    first.toggleExpandedFile(startsFolded ? b!.id : c!.id);

    const second = visibility(current, current, { startsFolded, openedPath: "c.ts" });
    expect(second.expandedFileIds).toContain(c!.id);
  },
);

it("lets the reader fold the file a link opened", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  stored.expanded = ["0:a.ts"];
  const current = files(patch("a.ts", "one") + patch("b.ts", "two"));
  const [a, b] = current;
  let result: ReturnType<typeof useReviewFileVisibility>;
  function Probe() {
    result = useReviewFileVisibility({
      threadKey: "thread",
      sectionId: "turn:3",
      files: current,
      sectionFiles: current,
      cachedExpandedFileIds: stored.expanded,
      cachedViewedFileIds: undefined,
      startsFolded: true,
      openedPath: "b.ts",
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  expect(result!.expandedFileIds).toEqual([a!.id, b!.id]);

  act(() => result.toggleExpandedFile(b!.id));
  expect(result!.expandedFileIds).toEqual([a!.id]);
  act(() => root.unmount());
});
