import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { buildReviewParsedDiff, type ReviewRenderableFile } from "./reviewModel";
import {
  createInitialReviewFileJump,
  resolveNativeInitialFileId,
  useReviewFileVisibility,
} from "./reviewFileVisibility";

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

it("folds only the selected entry when a file becomes a symlink", () => {
  stored.expanded = undefined;
  const current = files(
    "diff --git a/a.ts b/a.ts\ndeleted file mode 100644\n--- a/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n" +
      "diff --git a/a.ts b/a.ts\nnew file mode 120000\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+b.ts\n\\ No newline at end of file\n",
  );
  expect(current).toHaveLength(2);
  visibility(current).toggleExpandedFile(current[0]!.id);
  expect(visibility(current).collapsedFileIds).toEqual([current[0]!.id]);
});

it("keeps the marks of files a repository filter hides", () => {
  stored.expanded = undefined;
  stored.viewed = undefined;
  const all = files(
    patch("web/a.ts", "one") + patch("api/b.ts", "two") + patch("api/c.ts", "three"),
  );
  const [webFile, apiFile, otherApiFile] = all;
  visibility(all).toggleViewedFile(webFile!.id);

  const apiOnly = all.slice(1);
  visibility(apiOnly).toggleViewedFile(apiFile!.id);
  visibility(apiOnly).toggleExpandedFile(otherApiFile!.id);

  expect(visibility(all).viewedFileIds).toEqual([webFile!.id, apiFile!.id]);
  expect(visibility(all).collapsedFileIds).toEqual(all.map((file) => file.id));
  visibility(apiOnly).toggleViewedFile(apiFile!.id);
  expect(visibility(all).viewedFileIds).toEqual([webFile!.id]);

  stored.expanded = undefined;
  visibility(apiOnly, all).toggleExpandedFile(apiFile!.id);
  expect(visibility(all).collapsedFileIds).toEqual([apiFile!.id]);
  stored.expanded = undefined;
  stored.viewed = undefined;
  visibility(apiOnly, all).toggleViewedFile(otherApiFile!.id);
  expect(visibility(all).collapsedFileIds).toEqual([otherApiFile!.id]);
});

it("opens a timeline target after the diff loads and lets the reader collapse it until a new selection", () => {
  stored.expanded = undefined;
  stored.viewed = undefined;
  const current = files(patch("a.ts", "one") + patch("b.ts", "two"));
  const [targetFile, otherFile] = current;
  visibility(current).toggleViewedFile(targetFile!.id);
  visibility(current).toggleExpandedFile(otherFile!.id);

  const jump = createInitialReviewFileJump();
  const request = { sectionId: "turn:3", path: "a.ts" };
  const select = vi.fn((fileId: string) => {
    const state = visibility(current);
    if (state.collapsedFileIds.includes(fileId)) state.toggleExpandedFile(fileId);
  });

  jump(request, () => undefined, select);
  expect(select).not.toHaveBeenCalled();
  jump(request, () => targetFile!.id, select);
  expect(visibility(current).collapsedFileIds).toEqual([otherFile!.id]);
  expect(visibility(current).viewedFileIds).toEqual([targetFile!.id]);

  visibility(current).toggleExpandedFile(targetFile!.id);
  const resolveAgain = vi.fn(() => targetFile!.id);
  jump(request, resolveAgain, select);
  expect(resolveAgain).not.toHaveBeenCalled();
  expect(visibility(current).collapsedFileIds).toEqual(current.map((file) => file.id));
  expect(select).toHaveBeenCalledOnce();

  jump({ ...request }, () => targetFile!.id, select);
  expect(visibility(current).collapsedFileIds).toEqual([otherFile!.id]);
  expect(select).toHaveBeenCalledTimes(2);
});

it("reveals hidden test files before jumping and consumes missing files once loaded", () => {
  const jump = createInitialReviewFileJump();
  const testRequest = { sectionId: "turn:3", path: "src/foo.test.ts" };
  const reveal = vi.fn();
  const select = vi.fn();
  const missing = vi.fn();

  // While hidden by hideTestFiles, asks to show all once without consuming the target.
  jump(testRequest, () => undefined, select, {
    isHiddenByFilter: true,
    onRevealHidden: reveal,
    canConsumeMissing: false,
    onMissing: missing,
  });
  jump(testRequest, () => undefined, select, {
    isHiddenByFilter: true,
    onRevealHidden: reveal,
    canConsumeMissing: false,
    onMissing: missing,
  });
  expect(reveal).toHaveBeenCalledOnce();
  expect(select).not.toHaveBeenCalled();
  expect(missing).not.toHaveBeenCalled();

  // Once revealed, jumps to the file and consumes the target.
  jump(testRequest, () => "file:src/foo.test.ts", select, {
    isHiddenByFilter: false,
    onRevealHidden: reveal,
    canConsumeMissing: false,
    onMissing: missing,
  });
  expect(select).toHaveBeenCalledExactlyOnceWith("file:src/foo.test.ts", testRequest);

  // If a loaded diff does not contain the target path at all, consume it so it never fires later.
  const absentRequest = { sectionId: "turn:3", path: "src/deleted.ts" };
  jump(absentRequest, () => undefined, select, {
    isHiddenByFilter: false,
    canConsumeMissing: true,
    onMissing: missing,
  });
  expect(missing).toHaveBeenCalledExactlyOnceWith(absentRequest);
  jump(absentRequest, () => "file:src/deleted.ts", select, {
    isHiddenByFilter: false,
    canConsumeMissing: false,
    onMissing: missing,
  });
  expect(select).toHaveBeenCalledOnce();
});

it("resets native initialFileId to empty string when stale, filtered, or cleared", () => {
  const target = { sectionId: "turn:3", path: "a.ts" };
  const firstFiles = [
    { id: "hash-1:a.ts", path: "a.ts" },
    { id: "hash-1:b.ts", path: "b.ts" },
  ];
  const refreshedFiles = [
    { id: "hash-2:a.ts", path: "a.ts" },
    { id: "hash-2:b.ts", path: "b.ts" },
  ];

  // Before consumption, resolves directly from visible files.
  expect(
    resolveNativeInitialFileId({
      targetIsSelectedTurn: true,
      target,
      scopeKey: "turn:3::0",
      files: firstFiles,
      selection: null,
    }),
  ).toBe("hash-1:a.ts");

  // While selection matches current scope and file still exists, preserves its id.
  const selection = { target, fileId: "hash-1:a.ts", scopeKey: "turn:3::0" };
  expect(
    resolveNativeInitialFileId({
      targetIsSelectedTurn: true,
      target,
      scopeKey: "turn:3::0",
      files: firstFiles,
      selection,
    }),
  ).toBe("hash-1:a.ts");

  // After pull-to-refresh renames file ids, does not pass a stale id or re-jump.
  expect(
    resolveNativeInitialFileId({
      targetIsSelectedTurn: true,
      target,
      scopeKey: "turn:3::0",
      files: refreshedFiles,
      selection,
    }),
  ).toBe("");

  // After toggling filter or switching repository/section, resets to empty string.
  expect(
    resolveNativeInitialFileId({
      targetIsSelectedTurn: true,
      target,
      scopeKey: "turn:3::1",
      files: firstFiles,
      selection,
    }),
  ).toBe("");

  expect(
    resolveNativeInitialFileId({
      targetIsSelectedTurn: true,
      target,
      scopeKey: "turn:3::0",
      files: firstFiles,
      selection: { target, fileId: null, scopeKey: "turn:3::0" },
    }),
  ).toBe("");

  expect(
    resolveNativeInitialFileId({
      targetIsSelectedTurn: false,
      target,
      scopeKey: "working-tree::0",
      files: firstFiles,
      selection,
    }),
  ).toBe("");
});

it("reads the stored expansion list a bounded number of times when folding a file", () => {
  const many = files(
    Array.from({ length: 2_000 }, (_, index) => patch(`generated/${index}.txt`, "x")).join(""),
  );
  let reads = 0;
  stored.expanded = new Proxy(
    many.map((file) => `0:${file.path}`),
    {
      get(target, property, receiver) {
        if (typeof property === "string" && /^\d+$/.test(property)) reads += 1;
        return Reflect.get(target, property, receiver);
      },
    },
  );

  visibility(many).toggleExpandedFile(many[0]!.id);
  expect(reads).toBeLessThan(many.length * 10);
  expect(stored.expanded).toHaveLength(many.length - 1);
  expect(visibility(many).collapsedFileIds).toEqual([many[0]!.id]);
});
