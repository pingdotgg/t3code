import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../../test/render";

const state = vi.hoisted(() => ({
  heads: new Map<
    string,
    Map<string | null, Atom.Atom<AsyncResult.AsyncResult<PullRequestDiffResult>>>
  >(),
  pages: new Map<string | null, Atom.Atom<AsyncResult.AsyncResult<PullRequestDiffResult>>>(),
}));
vi.mock("~/state/pullRequests", () => ({
  pullRequestEnvironment: {
    diff: ({ input }: { input: { cursor?: string; cacheHeadSha?: string } }) =>
      (state.heads.get(input.cacheHeadSha ?? "") ?? state.pages).get(input.cursor ?? null)!,
  },
}));

import { useGuideDiffFiles } from "./useGuideDiffFiles";

function Probe({ wantedPaths }: { wantedPaths: string[] }) {
  const diff = useGuideDiffFiles({
    environmentId: EnvironmentId.make("test"),
    reference: { projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 },
    headSha: "new-head",
    wantedPaths,
  });
  return (
    <output>
      {JSON.stringify({
        loading: diff.loading,
        files: [...diff.files].map(([path, file]) => [path, file.additionLines.join("")]),
      })}
    </output>
  );
}

function setup() {
  state.pages.clear();
  state.heads.clear();
}

function page(path: string, value: string, nextCursor: string | null): PullRequestDiffResult {
  return {
    patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${value}\n`,
    truncated: false,
    nextCursor,
  };
}

it.each([{ name: "contains the requested file", path: "wanted.ts", cursor: null }])(
  "waits for a cached page that $name to settle",
  async ({ path, cursor }) => {
    setup();
    await using stack = new AsyncDisposableStack();
    const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
    const first = Atom.make<AsyncResult.AsyncResult<PullRequestDiffResult>>(
      AsyncResult.success(page(path, "STALE", cursor), { waiting: true }),
    );
    state.pages.set(null, first);
    state.pages.set(
      "old-next",
      Atom.make<AsyncResult.AsyncResult<PullRequestDiffResult>>(AsyncResult.initial(true)),
    );
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <Probe wantedPaths={["wanted.ts"]} />
      </RegistryContext.Provider>,
    );
    const result = () => JSON.parse(screen.container.querySelector("output")!.textContent!);
    expect(result()).toEqual({ loading: true, files: [] });

    await act(() => registry.set(first, AsyncResult.success(page("wanted.ts", "FRESH", null))));
    expect(result()).toEqual({ loading: false, files: [["wanted.ts", "FRESH\n"]] });
  },
);

it("reads the guide head's pages instead of the previous push's cached ones", async () => {
  setup();
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  state.pages.set(null, Atom.make(AsyncResult.success(page("wanted.ts", "OLD_HEAD", null))));
  state.heads.set(
    "new-head",
    new Map([[null, Atom.make(AsyncResult.success(page("wanted.ts", "NEW_HEAD", null)))]]),
  );
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <Probe wantedPaths={["wanted.ts"]} />
    </RegistryContext.Provider>,
  );
  expect(JSON.parse(screen.container.querySelector("output")!.textContent!).files).toEqual([
    ["wanted.ts", "NEW_HEAD\n"],
  ]);
});
