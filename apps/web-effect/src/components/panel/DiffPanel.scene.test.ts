import { EnvironmentId, GitRefName, SourceControlProviderKind, ThreadId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
// oxlint-disable-next-line no-restricted-imports -- a scene stands in for the scope menu's kit child
import { Menu, MenuEvents } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { DraftReviewComments } from "../composer/reviewComments.ts";
import { PersistStoredValue } from "../../lib/storage.ts";
import { compactCount, diffTotal } from "../../lib/diffStats.ts";
import { DiffPanelMessage, DiffPanelNoDeps, RefreshDiff } from "./DiffPanel.ts";
import { DiffWhitespaceOverride } from "./diffSession.ts";

const props = (threadId: string, turnCount = 1) =>
  ({
    cwd: "/repo/codething-mvp",
    threadId: ThreadId.make(threadId),
    turnCount,
    environmentId: EnvironmentId.make("build-box"),
    timelineFiles: [],
    theme: "dark",
  }) as const;

const scene = (p: ReturnType<typeof props>) =>
  Effect.map(HtmlScene.make(DiffPanelNoDeps, p), (s) =>
    s
      .shared(I18n, { locale: "en" })
      .shared(DiffWhitespaceOverride, null)
      .shared(DraftReviewComments, [])
      .keepPending("context")
      .keepPending("vcsStatus"),
  );

it.effect("a turn diff that parses into no files shows its raw patch", () =>
  Effect.gen(function* () {
    const s = yield* scene(props("thread-raw-patch"));
    s.keepPending("gitDiff").childEmit(Menu, MenuEvents.Picked({ value: "turn:1" }));
    // Saving the picked scope is not what this covers.
    s.resolve(PersistStoredValue, Component.noop);
    s.loaded("turnDiff", {
      files: [],
      raw: "Binary files a/logo.png and b/logo.png differ\n",
      repositories: [],
    })
      .expect(Locator.text("Unsupported diff format. Showing raw patch."))
      .toExist()
      .expect(Locator.text("Binary files a/logo.png and b/logo.png differ"))
      .toExist();
  }),
);

it.effect("the scope menu has no empty Turn submenu before any turn completes", () =>
  Effect.gen(function* () {
    const none = yield* scene(props("thread-no-turns", 0));
    none
      .keepPending("gitDiff")
      .childEmit(Menu, MenuEvents.RequestedOpen({ triggerId: null, reason: "trigger-press" }))
      .keepPending("commits")
      .expect(HtmlLocator.role("menuitem", { name: "Turn" }))
      .toBeAbsent();
    const one = yield* scene(props("thread-one-turn"));
    one
      .keepPending("gitDiff")
      .childEmit(Menu, MenuEvents.RequestedOpen({ triggerId: null, reason: "trigger-press" }))
      .keepPending("commits")
      .expect(HtmlLocator.role("menuitem", { name: "Turn" }))
      .toExist();
  }),
);

it.effect("a commit's SHA links to the project's code host", () =>
  Effect.gen(function* () {
    const s = yield* scene(props("thread-commit-link"));
    s.loaded("context", {
      projectId: null,
      projectTitle: "codething-mvp",
      worktreePath: null,
      tracksFolders: false,
      repositoryIdentity: {
        canonicalKey: "github.com/acme/web",
        locator: {
          source: "git-remote",
          remoteName: GitRefName.make("origin"),
          remoteUrl: "https://github.com/acme/web.git",
        },
        provider: SourceControlProviderKind.make("github"),
      },
      changedRepositories: [],
      hasRepositoryChanges: false,
    })
      .keepPending("gitDiff")
      .childEmit(
        Menu,
        MenuEvents.Picked({ value: "commit:a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0" }),
      );
    s.resolve(PersistStoredValue, Component.noop)
      .keepPending("gitDiff")
      .keepPending("commits")
      .expect(HtmlLocator.role("link", { name: "a1b2c3d" }))
      .toHaveAttribute(
        "href",
        "https://github.com/acme/web/commit/a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0",
      );
  }),
);

it.effect("a diff still checking its untracked files shows only the loading skeleton", () =>
  Effect.gen(function* () {
    const s = yield* scene(props("thread-untracked-loading"));
    s.loaded("gitDiff", {
      files: [],
      truncated: false,
      patchesDeferred: false,
      fileStats: true,
      baseRef: "main",
      headRef: "feature",
      mergeBase: "abc123",
      completionToken: "token-1",
      revision: "1",
      untrackedFailed: false,
    })
      .expect(Locator.text("Loading changes..."))
      .toExist()
      .expect(Locator.text("Showing tracked changes. Checking untracked files..."))
      .toBeAbsent();
  }),
);

it("compacts line counts with the app language's decimal separator, rounding half-steps up", () => {
  assert.strictEqual(compactCount(1050, "en"), "1.1k");
  assert.strictEqual(compactCount(1250, "de"), "1,3k");
  assert.strictEqual(compactCount(2000, "en"), "2k");
  assert.strictEqual(compactCount(156_376, "en"), "156k");
  assert.strictEqual(compactCount(156_376, "ar-EG"), "١٥٦k");
});

it("keeps thread details totals exact below 100,000 and shortens larger ones", () => {
  assert.strictEqual(diffTotal(99_999, "en"), "99,999");
  assert.strictEqual(diffTotal(1_234_567, "en"), "1.2m");
});

it.effect(
  "the branch diff reads again when the agent may have changed the workspace, as apps/web",
  () =>
    Effect.gen(function* () {
      const revisioned = { ...props("thread-workspace-revision"), workspaceRevision: "turn-1" };
      const s = yield* scene(revisioned);
      s.keepPending("gitDiff")
        .props({ ...revisioned, workspaceRevision: "turn-2" })
        .subscription(
          'workspace-revision:"turn-2"',
          DiffPanelMessage.ChangedWorkspaceRevision({ revision: "turn-2" }),
        )
        .expectHas(RefreshDiff)
        .resolve(RefreshDiff, Component.noop);
    }),
);

it.effect(
  "hides Collapse all and the file tree button when every file is a hidden test, as apps/web (#59869)",
  () =>
    Effect.gen(function* () {
      const s = yield* scene(props("thread-only-tests"));
      const collapse = HtmlLocator.role("button", { name: /^(Expand|Collapse) all files$/ });
      const tree = HtmlLocator.role("button", { name: "Show file tree" });
      s.loaded("gitDiff", {
        files: [
          {
            path: "src/math.test.ts",
            previousPath: null,
            changeType: "modified",
            additions: 1,
            deletions: 0,
            diffStr: "@@ src/math.test.ts",
          },
        ],
        truncated: false,
        patchesDeferred: false,
        fileStats: true,
        baseRef: "main",
        headRef: "feature",
        mergeBase: "abc123",
        completionToken: null,
        revision: "1",
        untrackedFailed: false,
      })
        .expect(collapse)
        .toExist()
        .expect(tree)
        .toExist()
        .click(HtmlLocator.role("button", { name: "Hide test files" }))
        .resolve(PersistStoredValue, Component.noop)
        .expect(collapse)
        .toBeAbsent()
        .expect(tree)
        .toBeAbsent();
    }),
);
