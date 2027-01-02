import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as TestHost from "effect/ui/testing/TestHost";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { SidebarRowLeases } from "../src/components/sidebar/sidebarRowLease.ts";
import { AppRoute } from "../src/routes.ts";
import { pullRequest, thread } from "../testkit/FakeServer.ts";
import { makePlayApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const branchPullRequest = (number: number) => ({
  projectId: ProjectId.make("proj-1"),
  repository: "pingdotgg/t3code",
  number,
  url: `https://github.com/pingdotgg/t3code/pull/${number}`,
});

/** thread-1 open, whose branch pull request is merged; thread-2, whose branch one is open. */
const pullRequestsApp = Layer.mergeAll(
  makePlayApp({
    url: "/threads/thread-1",
    primary: {
      shell: {
        threads: [
          thread({
            id: "thread-1",
            projectId: "proj-1",
            title: "Try Effect UI",
            updatedAt: at("2026-01-01T03:00:00.000Z"),
            branchPullRequest: branchPullRequest(143),
          }),
          thread({
            id: "thread-2",
            projectId: "proj-1",
            title: "Port the sidebar",
            updatedAt: at("2026-01-01T02:00:00.000Z"),
            branchPullRequest: branchPullRequest(144),
          }),
        ],
      },
      pullRequests: {
        entries: [
          pullRequest({ number: 143, title: "Port the sidebar", state: "merged" }),
          pullRequest({ number: 144, title: "Wire keybindings", state: "open" }),
        ],
      },
    },
  }),
  TestGlobalEvents.layer,
);

const row = (title: string) => HtmlLocator.role("button", { name: new RegExp(`^${title}`) });

it.effect(
  "a row's pull request shows its live status; a merged one is final, an open one is polled while its row is in view",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const { primary } = yield* PlayServers;
      const asked = (number: number) =>
        primary.pullRequests.summaries.filter((ref) => ref.number === number).length;

      // The test host runs no mounts: hold thread-2's lease as its row's visibility mount does.
      const leases = yield* SidebarRowLeases;
      const listed = threadKey({
        environmentId: PRIMARY_ENVIRONMENT_ID,
        threadId: ThreadId.make("thread-2"),
      });
      leases.hold(listed);
      yield* play.expect(HtmlLocator.role("link", { name: /^PR #143 - Merged/ })).toExist();
      yield* play.expect(HtmlLocator.role("link", { name: /^PR #144 - Open/ })).toExist();
      assert.strictEqual(asked(143), 1);
      assert.strictEqual(asked(144), 1);

      // apps/web polls an open one every minute; a merged one never again.
      yield* TestClock.adjust("60 seconds");
      yield* play.expect(HtmlLocator.role("link", { name: /^PR #143 - Merged/ })).toExist();
      assert.strictEqual(asked(143), 1);
      assert.strictEqual(asked(144), 2);

      // Scrolled out of view, the row releases its lease and stops asking, though still listed.
      leases.release(listed);
      yield* TestHost.settle;
      yield* TestClock.adjust("5 minutes");
      yield* play.expect(row("Port the sidebar")).toExist();
      assert.strictEqual(asked(144), 2);
    }).pipe(Effect.provide(pullRequestsApp)),
);

const linked = (number: number, state: "open" | "merged") => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
  url: `https://github.com/pingdotgg/t3code/pull/${number}`,
  source: "agent" as const,
  linkedAt: "2026-01-01T00:10:00.000Z",
  snapshot: {
    state,
    title: `Change ${number}`,
    headBranch: `fix/${number}`,
    baseBranch: "main",
    isDraft: false,
    updatedAt: "2026-01-01T00:10:00.000Z",
    syncedAt: "2026-01-01T00:10:00.000Z",
  },
  stack: null,
});

it.effect(
  "a row whose linked pull requests differ in status shows a neutral count, and one whose links agree shows their status (#69387)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(HtmlLocator.role("button", { name: "Pull requests: 2" })).toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: /and 1 more linked; overall merged$/ }))
        .toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/threads/thread-1",
            primary: {
              shell: {
                threads: [
                  thread({
                    id: "thread-1",
                    projectId: "proj-1",
                    title: "Try Effect UI",
                    updatedAt: at("2026-01-01T03:00:00.000Z"),
                    pullRequests: [linked(1, "merged"), linked(2, "open")],
                  }),
                  thread({
                    id: "thread-2",
                    projectId: "proj-1",
                    title: "Port the sidebar",
                    updatedAt: at("2026-01-01T02:00:00.000Z"),
                    pullRequests: [linked(11, "merged"), linked(12, "merged")],
                  }),
                ],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);
