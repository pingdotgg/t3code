import {
  EnvironmentId,
  GitRefName,
  IssueTrackerKind,
  ProjectId,
  ThreadId,
  type ThreadIssueLink,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
// oxlint-disable-next-line no-restricted-imports -- a scene stands in for the machine menu's kit child
import { Menu, MenuEvents } from "effect/ui/kit";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { CollapseContextStripLabels } from "../newThread/contextStripLabels.ts";
import { ThreadContextStrip, ThreadContextStripEvents } from "./ThreadContextStrip.ts";

const issue = (key: string): ThreadIssueLink => ({
  tracker: IssueTrackerKind.make("linear"),
  host: "linear.app",
  scope: "example",
  key,
  projectId: ProjectId.make("proj-1"),
  url: `https://linear.app/example/issue/${key}`,
  source: "manual",
  linkedAt: "2026-11-26T01:00:00.000Z",
  displayKey: key,
  title: "Rate limit the relay",
});

const status: VcsStatusResult = {
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: GitRefName.make("feature/relay"),
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
};

const strip = (issues: ReadonlyArray<ThreadIssueLink>) =>
  HtmlScene.make(ThreadContextStrip, {
    environmentId: LOCAL_ENVIRONMENT_ID,
    threadId: ThreadId.make("thread-1"),
    cwd: "/work/app",
    worktreePath: null,
    branch: "feature/relay",
    machine: null,
    pullRequests: [],
    issues,
  }).pipe(
    Effect.map((s) =>
      s
        .shared(I18n, { locale: "en" })
        .expectMount(CollapseContextStripLabels({}))
        .loaded("vcs", status)
        .keepPending("facts")
        .keepPending("issueStates"),
    ),
  );

it.effect(
  "a started thread's strip shows its linked issue, which opens Linked items, as apps/web",
  () =>
    Effect.gen(function* () {
      const s = yield* strip([issue("ABC-12")]);
      s.expect(HtmlLocator.role("button", { name: "Local checkout" }))
        .toExist()
        .click(HtmlLocator.role("button", { name: "Issue ABC-12: Rate limit the relay" }))
        .emitted(ThreadContextStripEvents.RequestedOpenLinkedItems());

      const several = yield* strip([issue("ABC-12"), issue("ABC-13")]);
      several.expect(HtmlLocator.role("button", { name: "2 linked issues" })).toHaveText("+2");
    }),
);

it.effect(
  "a git project that could be cloned onto another machine names its machine, a menu that adds it there, as apps/web",
  () =>
    Effect.gen(function* () {
      const buildBox = EnvironmentId.make("build-box");
      const cloneable = (granted: ReadonlyArray<EnvironmentId>) =>
        HtmlScene.make(ThreadContextStrip, {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: ThreadId.make("thread-1"),
          cwd: "/work/app",
          worktreePath: null,
          branch: "feature/relay",
          machine: null,
          addToMachine: {
            project: {
              id: ProjectId.make("proj-1"),
              environmentId: LOCAL_ENVIRONMENT_ID,
              title: "app",
              workspaceRoot: "/work/app",
              repositoryIdentity: {
                canonicalKey: "github.com/pingdotgg/app",
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: "git@github.com:pingdotgg/app.git",
                },
              },
              defaultProvider: null,
              defaultModel: null,
            },
            source: { label: "This Mac", kind: "desktop" },
            candidates: [{ environmentId: buildBox, label: "Build box", machine: "server" }],
          },
          pullRequests: [],
          issues: [],
        }).pipe(
          Effect.map((s) =>
            s
              .shared(I18n, { locale: "en" })
              .expectMount(CollapseContextStripLabels({}))
              .loaded("vcs", status)
              .loaded("cloneAccess", granted)
              .keepPending("facts"),
          ),
        );
      // A session that may not clone there keeps the strip as it was.
      const refused = yield* cloneable([]);
      refused.expect(HtmlLocator.role("button", { name: "This Mac" })).toBeAbsent();

      const s = yield* cloneable([buildBox]);
      s.expect(HtmlLocator.role("button", { name: "This Mac" }))
        .toExist()
        .childEmit(
          Menu,
          "machine-menu",
          MenuEvents.RequestedOpen({ triggerId: null, reason: "trigger-press" }),
        )
        .expect(HtmlLocator.role("menuitemradio", { name: "This Mac" }))
        .toExist()
        .expect(HtmlLocator.role("menuitem", { name: "Add to another machine" }))
        .toExist();
    }),
);
