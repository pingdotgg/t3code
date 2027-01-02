import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Component from "effect/ui/Component";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { DesktopCopyFile, DesktopWindow } from "../../lib/desktop.ts";
import { DraftReviewComments } from "../composer/reviewComments.ts";
import { PersistStoredValue } from "../../lib/storage.ts";
import { DiffPanelMessage, DiffPanelNoDeps, RefreshDiff, TrackDiffTop } from "./DiffPanel.ts";
import { DiffViewSession, DiffWhitespaceOverride, EMPTY_DIFF_VIEW_SESSION } from "./diffSession.ts";
import { AppClock } from "../../lib/appClock.ts";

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
      .shared(DesktopWindow, false)
      .shared(DesktopCopyFile, false)
      .shared(DiffWhitespaceOverride, null)
      .shared(DiffViewSession, EMPTY_DIFF_VIEW_SESSION)
      .shared(AppClock, "2026-01-01T00:00:00.000Z")
      .shared(DraftReviewComments, [])
      .keepPending("context")
      .keepPending("vcsStatus"),
  );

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
        .expectMount(
          TrackDiffTop({
            restore: null,
            panelKey: "build-box:thread-only-tests",
            scope: "branch",
          }),
        )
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
