import {
  GitRefName,
  IssueTrackerKind,
  ProjectId,
  ThreadId,
  type ThreadIssueLink,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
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
    environmentId: memoryEnvironmentId,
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
