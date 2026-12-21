import { RegistryContext } from "@effect/atom-react";
import type { ReviewDiffPreviewSource } from "@t3tools/contracts";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";

type PatchAtom = Atom.Writable<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>;
const state = vi.hoisted(() => ({ patches: new Map<string, PatchAtom>(), lookups: 0 }));
vi.mock("~/state/review", async (original) => {
  const actual = await original<typeof import("~/state/review")>();
  return {
    ...actual,
    reviewEnvironment: {
      diffFilePatch: (target: {
        input: { cacheKey: string; request: { file: { path: string } } };
      }) => {
        state.lookups += 1;
        const key = JSON.stringify([target.input.cacheKey, target.input.request.file.path]);
        let atom = state.patches.get(key);
        if (!atom) {
          atom = Atom.make<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>(
            AsyncResult.initial(),
          );
          state.patches.set(key, atom);
        }
        return atom;
      },
    },
  };
});

import { useReviewFilePatches } from "./useReviewFilePatches";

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
  theme = "dark",
  onFiles,
}: {
  source: ReviewDiffPreviewSource;
  theme?: "light" | "dark";
  onFiles?: (files: ReadonlyArray<{ readonly hunks: ReadonlyArray<unknown> }>) => void;
}) {
  const files = useReviewFilePatches({
    environmentId: EnvironmentId.make("environment"),
    cwd: "/project",
    source,
    baseRef: "HEAD",
    ignoreWhitespace: false,
    theme,
    previewInput: { cwd: "/project", metadataOnly: true },
    preview: null,
  });
  onFiles?.(files.renderableFiles);
  return (
    <>
      <button onClick={() => files.requestFile("f.txt")}>Open f</button>
      <button onClick={() => files.requestFile("g.txt")}>Open g</button>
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

it("retains automatic and explicitly opened files through metadata insertion, refresh failure and retry", async () => {
  state.patches.clear();
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const tracked = source(["b.txt", "c.txt", "d.txt", "e.txt", "f.txt"], "tracked");
  const view = (source: ReviewDiffPreviewSource) => (
    <RegistryContext.Provider value={registry}>
      <Probe source={source} />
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

it("reuses patch lookups and placeholders across requests and theme switches", async () => {
  state.patches.clear();
  state.lookups = 0;
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const large = source(["b.txt", "c.txt", "d.txt", "e.txt", "f.txt", "g.txt"], "reuse");
  const placeholders = new Set<object>();
  const view = (theme: "light" | "dark") => (
    <RegistryContext.Provider value={registry}>
      <Probe
        source={large}
        theme={theme}
        onFiles={(files) => {
          for (const file of files) if (!file.hunks.length) placeholders.add(file);
        }}
      />
    </RegistryContext.Provider>
  );
  await using screen = await render(view("dark"));
  await userEvent.click(screen.getByRole("button", { name: "Open f" }));
  await userEvent.click(screen.getByRole("button", { name: "Open g" }));
  await screen.rerender(view("light"));
  expect(state.lookups, "diffFilePatch lookups").toBe(6);
  expect(placeholders.size, "pending placeholder objects").toBe(6);
});
