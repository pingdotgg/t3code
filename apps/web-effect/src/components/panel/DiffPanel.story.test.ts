import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";

import type { PatchFile } from "../../domain/patch.ts";
import { FilePatchMissingError } from "../../services/FilesApi.ts";
import { DiffPanelMessage, DiffPanelNoDeps } from "./DiffPanel.ts";
import type { GitDiffPreview } from "./diffQueries.ts";

const props = {
  cwd: "/repo/codething-mvp",
  threadId: ThreadId.make("thread-diff"),
  turnCount: 1,
  environmentId: EnvironmentId.make("build-box"),
  timelineFiles: [],
  theme: "dark",
} as const;

const argsOf = (
  s: {
    readonly current: {
      readonly queryInfo: () => ReadonlyArray<{ readonly name: string; readonly args: unknown }>;
    };
  },
  name: string,
) => s.current.queryInfo().find((info) => info.name === name)?.args;

it("the commit list and base refs load for the panel's environment while their menus are open", () => {
  const s = Story.start(DiffPanelNoDeps, props);
  // The first diff read is not what this covers.
  s.keepPending("gitDiff");
  assert.isUndefined(argsOf(s, "commits"));
  assert.isUndefined(argsOf(s, "refs"));

  s.send(DiffPanelMessage.OpenedScopeMenu());
  assert.deepStrictEqual(argsOf(s, "commits"), {
    environmentId: props.environmentId,
    cwd: props.cwd,
    baseRef: "",
  });
  s.loaded("commits", [])
    .send(DiffPanelMessage.DismissedScopeMenu())
    .send(DiffPanelMessage.OpenedBasePicker());
  assert.isUndefined(argsOf(s, "commits"));
  assert.deepStrictEqual(argsOf(s, "refs"), {
    environmentId: props.environmentId,
    cwd: props.cwd,
  });
  s.loaded("refs", []);
});

const file = (path: string, diffStr = `@@ ${path}`): PatchFile => ({
  path,
  previousPath: null,
  changeType: "modified",
  additions: 1,
  deletions: 0,
  diffStr,
});

const preview = (overrides: Partial<GitDiffPreview> = {}): GitDiffPreview => ({
  files: [file("src/a.ts")],
  truncated: false,
  patchesDeferred: false,
  fileStats: true,
  baseRef: "main",
  headRef: "feature",
  mergeBase: "abc123",
  completionToken: null,
  revision: "1",
  untrackedFailed: false,
  ...overrides,
});

const branch = {
  environmentId: props.environmentId,
  cwd: props.cwd,
  source: "branch-range",
  ignoreWhitespace: DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace,
  baseRef: "",
  commitSha: "",
} as const;

it("the branch diff shows its tracked changes, then the untracked files that join them", () => {
  const s = Story.start(DiffPanelNoDeps, props);
  assert.deepStrictEqual(argsOf(s, "gitDiff"), branch);
  assert.isUndefined(argsOf(s, "turnDiff"));

  s.loaded("gitDiff", preview({ completionToken: "token-1" }));
  assert.strictEqual(s.model.shownSelection, JSON.stringify([props.cwd, "branch", ""]));
  s.loaded("gitDiff", preview({ files: [file("src/a.ts"), file("src/new.ts")] })).expectNone();
  // A small diff carries its patches, so no file reads its own.
  assert.deepStrictEqual(argsOf(s, "patches"), []);
});

it("a picked scope reads its own diff, and the refresh button reads it past the cache", () => {
  const s = Story.start(DiffPanelNoDeps, props);
  s.loaded("gitDiff", preview());

  s.send(DiffPanelMessage.PickedScope({ scope: "unstaged" }));
  assert.deepStrictEqual(argsOf(s, "gitDiff"), { ...branch, source: "working-tree" });
  s.loaded("gitDiff", preview({ baseRef: null }));
  // Saving the picked scope is not what this covers.
  for (const pending of s.current.pending) s.keepPending(pending.command);

  s.send(DiffPanelMessage.PressedRefresh());
  const refresh = s.pending.find(({ command }) => command.name === "t3/panel/RefreshDiff");
  assert.deepStrictEqual(refresh?.command.args, {
    git: { ...branch, source: "working-tree" },
    turn: null,
  });
});

it("a turn's diff is its checkpoint range", () => {
  const s = Story.start(DiffPanelNoDeps, { ...props, turnCount: 3 });
  s.loaded("gitDiff", preview()).send(DiffPanelMessage.PickedScope({ scope: "turn:2" }));
  assert.isUndefined(argsOf(s, "gitDiff"));
  assert.deepStrictEqual(argsOf(s, "turnDiff"), {
    environmentId: props.environmentId,
    threadId: props.threadId,
    fromTurnCount: 1,
    toTurnCount: 2,
    ignoreWhitespace: DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace,
  });
  s.loaded("turnDiff", [file("src/a.ts")]);
  assert.strictEqual(s.model.shownSelection, JSON.stringify([props.cwd, "turn:2", ""]));
});

it("a lazy diff reads the first patches, then the next ones as the list nears its end", () => {
  const s = Story.start(DiffPanelNoDeps, props);
  const files = ["a", "b", "c", "d", "e", "f"].map((name) => file(`src/${name}.ts`, ""));
  s.loaded("gitDiff", preview({ files, patchesDeferred: true }));
  const patchArgs = (path: string) => ({
    ...branch,
    baseRef: "main",
    mergeBase: "abc123",
    path,
    previousPath: null,
    reviewChangeType: "",
  });
  const paths = () =>
    (argsOf(s, "patches") as ReadonlyArray<{ readonly path: string }>).map(({ path }) => path);
  assert.deepStrictEqual(paths(), ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);

  s.keepPending("patches").send(DiffPanelMessage.ChangedBoundaryNear({ near: true }));
  // The first batch is still loading, so nothing more is asked for yet.
  assert.strictEqual(paths().length, 4);
  s.loadedMany(
    "patches",
    ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"].map((path) => ({
      args: patchArgs(path),
      value: { diffStr: `@@ ${path}`, truncated: false },
    })),
  );
  assert.deepStrictEqual(
    paths(),
    files.map(({ path }) => path),
  );

  // A failed patch reads again on retry.
  s.loadFailed("patches", patchArgs("src/e.ts"), new FilePatchMissingError({ path: "src/e.ts" }))
    .loaded("patches", patchArgs("src/f.ts"), { diffStr: "@@ f", truncated: false })
    .send(DiffPanelMessage.PressedRetryFilePatch({ path: "src/e.ts" }));
  assert.strictEqual(s.pending[0]?.command.name, "t3/panel/RetryFilePatch");
  assert.deepStrictEqual(s.pending[0]?.command.args, patchArgs("src/e.ts"));
});
