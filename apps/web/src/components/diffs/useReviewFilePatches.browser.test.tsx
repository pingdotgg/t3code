import { RegistryContext } from "@effect/atom-react";
import type { ReviewDiffPreviewSource } from "@t3tools/contracts";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";

type PatchAtom = Atom.Writable<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>;
const state = vi.hoisted(() => ({ patches: new Map<string, PatchAtom>() }));
vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffFilePatch: (target: {
      input: { cacheKey: string; background?: boolean; request: { file: { path: string } } };
    }) => {
      const key = JSON.stringify([
        target.input.cacheKey,
        target.input.request.file.path,
        target.input.background === true,
      ]);
      let atom = state.patches.get(key);
      if (!atom) {
        // Kept alive like the real patch cache, which outlives its readers.
        atom = Atom.keepAlive(
          Atom.make<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>(AsyncResult.initial()),
        );
        state.patches.set(key, atom);
      }
      return atom;
    },
  },
}));

import { type ReviewPatchPrefetch, useReviewFilePatches } from "./useReviewFilePatches";

function source(paths: string[], hash: string): ReviewDiffPreviewSource {
  return {
    id: "working-tree",
    kind: "working-tree",
    title: "Uncommitted",
    baseRef: "HEAD",
    headRef: null,
    diff: "",
    diffHash: hash,
    truncated: false,
    patchesDeferred: true,
    files: paths.map((path) => ({ path, previousPath: null, additions: 1, deletions: 1 })),
  };
}

function Probe({
  source,
  prefetch = null,
}: {
  source: ReviewDiffPreviewSource;
  prefetch?: ReviewPatchPrefetch | null;
}) {
  const files = useReviewFilePatches({
    environmentId: EnvironmentId.make("environment"),
    cwd: "/project",
    source,
    baseRef: "HEAD",
    ignoreWhitespace: false,
    theme: "dark",
    previewInput: { cwd: "/project", metadataOnly: true },
    preview: null,
    prefetch,
  });
  return (
    <>
      <button onClick={() => files.requestFile("f.txt")}>Open f</button>
      <button onClick={() => files.requestFile("a")}>Open a</button>
      {files.renderableFiles.map((file) => (
        <div key={`${file.name}:${file.type}`}>
          <span>
            {file.name}:{file.hunks.length ? "loaded" : "pending"}
          </span>
          <span>{file.type}</span>
        </div>
      ))}
    </>
  );
}

it("retains on-screen and explicitly opened files through metadata insertion, refresh failure and retry", async () => {
  state.patches.clear();
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const tracked = source(["b.txt", "c.txt", "d.txt", "e.txt", "f.txt"], "tracked");
  const view = (source: ReviewDiffPreviewSource) => (
    <RegistryContext.Provider value={registry}>
      <Probe
        source={source}
        prefetch={{
          visible: source.files!.map((file) => file.path),
          hovered: null,
          includes: () => true,
        }}
      />
    </RegistryContext.Provider>
  );
  await using screen = await render(view(tracked));
  await userEvent.click(screen.getByRole("button", { name: "Open f" }));
  const atom = [...state.patches].find(([key]) => JSON.parse(key)[1] === "f.txt")![1];
  const loaded = AsyncResult.success({
    ...tracked,
    diff: "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-old\n+new\n",
    files: tracked.files!.filter((f) => f.path === "f.txt"),
  });
  await act(() => registry.set(atom, loaded));
  await expect.element(screen.getByText("f.txt:loaded")).toBeVisible();
  const automatic = [...state.patches].find(([key]) => JSON.parse(key)[1] === "e.txt")![1];
  await act(() =>
    registry.set(
      automatic,
      AsyncResult.success({
        ...loaded.value,
        diff: loaded.value.diff.replaceAll("f.txt", "e.txt"),
        files: tracked.files!.filter((file) => file.path === "e.txt"),
      }),
    ),
  );
  await expect.element(screen.getByText("e.txt:loaded")).toBeVisible();
  const complete = source(["a-new.txt", ...tracked.files!.map((f) => f.path)], "complete");
  await screen.rerender(
    view({
      ...complete,
      files: complete.files!.map((file) =>
        file.path === "a-new.txt" ? { ...file, changeType: "new" } : file,
      ),
    }),
  );
  await expect.element(screen.getByText("a-new.txt:pending")).toBeVisible();
  await expect.element(screen.getByText("new", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("e.txt:loaded")).toBeVisible();
  await expect.element(screen.getByText("f.txt:loaded")).toBeVisible();
  await act(() =>
    registry.set(
      atom,
      AsyncResult.fail(new Error("refresh failed"), { previousSuccess: Option.some(loaded) }),
    ),
  );
  await expect.element(screen.getByText("f.txt:loaded")).toBeVisible();
  await act(() => registry.set(atom, loaded));
  await expect.element(screen.getByText("f.txt:loaded")).toBeVisible();
});

it("preserves deletion and addition patches for a file replaced by a symlink", async () => {
  state.patches.clear();
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const metadata = source(["entry"], "type-change");
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <Probe source={metadata} />
    </RegistryContext.Provider>,
  );
  const atom = [...state.patches.values()][0]!;
  await act(() =>
    registry.set(
      atom,
      AsyncResult.success({
        ...metadata,
        diff: "diff --git a/entry b/entry\ndeleted file mode 100644\n--- a/entry\n+++ /dev/null\n@@ -1 +0,0 @@\n-before\ndiff --git a/entry b/entry\nnew file mode 120000\n--- /dev/null\n+++ b/entry\n@@ -0,0 +1 @@\n+target\n\\ No newline at end of file\n",
      }),
    ),
  );
  await expect.element(screen.getByText("deleted", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("new", { exact: true })).toBeVisible();
});

const reads = () =>
  [...state.patches.keys()].map((key) => JSON.parse(key) as [string, string, boolean]);
const readPaths = () => [...new Set(reads().map(([, path]) => path))].toSorted();
const atomFor = (path: string, background: boolean) =>
  state.patches.get(
    JSON.stringify([reads().find(([, candidate]) => candidate === path)![0], path, background]),
  )!;

function patchFor(path: string, metadata: ReviewDiffPreviewSource) {
  return AsyncResult.success({
    ...metadata,
    diff: `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -1 +1 @@
-old
+new
`,
    files: metadata.files!.filter((file) => file.path === path),
  });
}

it("reads only on-screen files in the background, behind the user's reads, and unloads them off screen", async () => {
  state.patches.clear();
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const listed = source(["a", "b", "c", "d", "e", "f", "g", "h", "huge", "test"], "many");
  const metadata = {
    ...listed,
    files: listed.files!.map((file) =>
      file.path === "huge" ? { ...file, additions: 5_000 } : file,
    ),
  };
  const view = (visible: string[], hovered: string | null = null) => (
    <RegistryContext.Provider value={registry}>
      <Probe
        source={metadata}
        prefetch={{ visible, hovered, includes: (path) => path !== "test" }}
      />
    </RegistryContext.Provider>
  );
  const onScreen = ["e", "f", "g", "h", "huge", "test"];
  await using screen = await render(view([]));
  expect(readPaths()).toEqual(["a", "b", "c", "d"]);

  // Every read slot is taken, so the hovered file waits too.
  await screen.rerender(view(onScreen, "g"));
  expect(readPaths()).toEqual(["a", "b", "c", "d"]);

  // "a" never answers; the others free their slots and the hovered file goes first.
  for (const path of ["b", "c", "d"]) {
    await act(() => registry.set(atomFor(path, true), patchFor(path, metadata)));
  }
  await expect.poll(readPaths).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
  for (const path of ["e", "f", "g"]) {
    await act(() => registry.set(atomFor(path, true), patchFor(path, metadata)));
  }
  await expect.poll(readPaths).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
  expect(reads().every(([, , background]) => background)).toBe(true);
  await act(() => registry.set(atomFor("h", true), patchFor("h", metadata)));
  await expect.element(screen.getByText("e:loaded")).toBeVisible();

  // Off screen, finished background patches unload; back on screen they come from cache.
  await screen.rerender(view([]));
  await expect.element(screen.getByText("e:pending")).toBeVisible();
  await expect.element(screen.getByText("b:loaded")).toBeVisible();
  await screen.rerender(view(onScreen));
  await expect.element(screen.getByText("e:loaded")).toBeVisible();
  expect(readPaths()).not.toContain("huge");
  expect(readPaths()).not.toContain("test");

  // Opening the stuck file reads it again as the user's, with the longer timeout.
  await screen.rerender(view(onScreen));
  await userEvent.click(screen.getByRole("button", { name: "Open a" }));
  await expect
    .poll(() => reads().some(([, path, background]) => path === "a" && !background))
    .toBe(true);
});
