import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Scene from "effect/ui/testing/Scene";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { PullRequestChecksPopover } from "../pullRequest/PullRequestChecksPopover.ts";
import { INLINE_META } from "./detailsStyles.ts";
import { WatchedPullRequests } from "./WatchedPullRequests.ts";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const projectId = ProjectId.make("project-1");

const link = (
  number: number,
  title: string,
  extra: Partial<NonNullable<ThreadPullRequestLink["snapshot"]>> = {},
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
  url: `https://github.com/pingdotgg/t3code/pull/${number}`,
  source: "agent",
  linkedAt: "2026-12-01T00:00:00.000Z",
  snapshot: {
    state: "open",
    title,
    headBranch: `feature-${number}`,
    baseBranch: "main",
    isDraft: false,
    updatedAt: null,
    syncedAt: "2026-12-01T00:00:00.000Z",
    additions: 10,
    deletions: 2,
    ...extra,
  },
  stack: null,
});

const task = (number: number) => ({
  taskId: `pull-request-watch:github.com/pingdotgg/t3code#${number}`,
  kind: "monitor" as const,
  description: `Watching pull request #${number}`,
});

describe("WatchedPullRequests", () => {
  it.effect("an open watch with checks has apps/web's count popover beside it (#55901)", () =>
    Effect.gen(function* () {
      const links = [
        link(1, "Docs tweak"),
        link(2, "Ready to go", { checksState: "failing" }),
        link(3, "Shipped", { state: "merged", checksState: "passing" }),
      ];
      const s = yield* HtmlScene.make(WatchedPullRequests, {
        environmentId,
        threadId,
        tasks: links.map((entry) => task(entry.number)),
      });
      s.shared(I18n, { locale: "en" })
        .loaded("relations", {
          projectId,
          current: links[0] ?? null,
          others: links.slice(1),
          lineage: [],
          runningCount: 0,
          issues: [],
        })
        .keepPending("summaries");
      assert.deepStrictEqual(
        Scene.children(s.view, PullRequestChecksPopover).map((child) => child.props),
        [
          {
            checksState: "failing",
            checks: null,
            reference: {
              environmentId,
              projectId,
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 2,
            },
            stale: false,
            variant: "count",
            label: null,
            align: "end",
            triggerClass: INLINE_META,
          },
        ],
      );
    }),
  );
});
