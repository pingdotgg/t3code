import {
  GitRefName,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ThreadIssueLink,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { DEFAULT_RESOLVED_KEYBINDINGS, isMacPlatform } from "@t3tools/shared/keybindings";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "./components/App.ts";
import { PaletteRowLeases } from "./components/sidebar/sidebarRowLease.ts";
import type { ShellState, ThreadItem } from "./model.ts";
import { AppRoute } from "./routes.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import { SettingsCoreApi } from "./services/SettingsCoreApi.ts";
import * as ThreadApiFixtures from "./services/ThreadApi.test-fixtures.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

const projectId = ProjectId.make("proj-1");

const pullRequest = {
  host: "github.com",
  repository: "acme/api",
  number: 42,
  url: "https://github.com/acme/api/pull/42",
  source: "agent",
  linkedAt: "2026-11-26T01:00:00.000Z",
  snapshot: null,
  stack: null,
} as ThreadPullRequestLink;

const issue = {
  tracker: "github",
  host: "github.com",
  scope: "pingdotgg/t3code",
  key: "98",
  projectId,
  url: "https://github.com/pingdotgg/t3code/issues/98",
  source: "agent",
  linkedAt: "2026-11-26T01:00:00.000Z",
  displayKey: "#98",
  title: "Add @pierre/highlights syntax highlighting to Effect UI markdown",
} as ThreadIssueLink;

const thread = (id: string, title: string, updatedAt: string, extra: Partial<ThreadItem> = {}) =>
  ({
    id: ThreadId.make(id),
    environmentId: memoryEnvironmentId,
    projectId,
    title,
    status: "idle",
    provider: ProviderInstanceId.make("devReplay"),
    model: "showcase",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: "feature/rate-limit",
    updatedAt,
    latestMessagePreview: null,
    hasPendingApproval: false,
    lastError: null,
    ...extra,
  }) satisfies ThreadItem;

const shell: ShellState = {
  projects: [
    {
      id: projectId,
      environmentId: memoryEnvironmentId,
      title: "acme-api",
      workspaceRoot: "/workspace/acme-api",
      defaultProvider: ProviderInstanceId.make("devReplay"),
      defaultModel: "showcase",
    },
  ],
  threads: [
    thread("thread-1", "Try Effect UI", "2026-11-26T03:00:00.000Z"),
    thread("thread-2", "Fix login rate limiter", "2026-11-26T02:00:00.000Z", {
      environmentLabel: "Build box",
      pullRequests: [pullRequest],
      issues: [issue],
    }),
    thread("thread-3", "Hebrew copy", "2026-11-26T01:00:00.000Z", {
      pullRequests: [
        {
          ...pullRequest,
          number: 7,
          url: "https://github.com/acme/api/pull/7",
          snapshot: { state: "open", isDraft: false, title: "תיקון כותרת" },
        } as ThreadPullRequestLink,
      ],
    }),
  ],
};

const testLayer = LayersFixtures.makeTestWith(
  { server: { shell }, url: "/local/thread-1" },
  TestGlobalEvents.layer,
);

const card = HtmlLocator.role("button", { name: /^Fix login rate limiter/ });
const inCard = (locator: Locator.Locator) => Locator.inside(card, locator);

it.effect("thread cards follow the row layout setting", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    // apps/web's default card: the machine on the bottom line, the branch hidden.
    yield* play.expect(inCard(Locator.text("Build box"))).toExist();
    yield* play.expect(inCard(Locator.text("feature/rate-limit"))).toBeAbsent();

    const settings = yield* SettingsCoreApi;
    yield* settings.updateClientSettings({
      sidebarRowLayout: {
        top: ["projectIcon", "spacer", "time"],
        middle: ["title:truncate", "projectName"],
        bottom: ["branch:wide", "spacer", "pullRequest", "issues", "agents"],
        hidden: ["environment:wide"],
      },
    });
    yield* play.expect(inCard(Locator.text("feature/rate-limit"))).toExist();
    yield* play.expect(inCard(Locator.text("Build box"))).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a hidden project icon stays hidden on Settled rows, as apps/web (#61423)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const row = HtmlLocator.role("button", { name: /^Hebrew copy/ });
    yield* play.click(HtmlLocator.role("button", { name: /Settled/ }));
    yield* play.expect(row).toExist();
    // The project's monogram leads the row's text until the layout hides it.
    assert.notMatch(Locator.textOf(play.root.get(row)), /^Hebrew copy/);

    const settings = yield* SettingsCoreApi;
    yield* settings.updateClientSettings({
      sidebarRowLayout: {
        top: ["spacer", "time"],
        middle: ["title:truncate", "projectName"],
        bottom: ["environment:wide", "spacer", "pullRequest", "issues", "agents"],
        hidden: ["projectIcon", "branch:wide"],
      },
    });
    yield* play.expect(row).toHaveText(/^Hebrew copy/);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          server: {
            shell: {
              ...shell,
              threads: shell.threads.map((item) =>
                item.title === "Hebrew copy" ? { ...item, settled: true } : item,
              ),
            },
          },
          url: "/local/thread-1",
        },
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect("cards open their hover card anywhere, and their link badges open the panel", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    // apps/web's ThreadHoverCardTrigger wraps the whole row, not only its title.
    yield* play.expect(card).toHaveAttribute("data-preview-card-trigger", "sidebar-thread-preview");

    // One linked pull request opens in the thread's right panel, as the Pull request tab, even
    // on the thread's first visit; issues open the linked items.
    yield* play.click(inCard(HtmlLocator.role("link", { name: /^PR #42/ })));
    yield* play.expect(HtmlLocator.role("tab", { name: "Pull request" })).toExist();
    // The issue badge takes its tint and state from the issue's live detail, as apps/web's does.
    const issueBadge = inCard(HtmlLocator.role("button", { name: /^Issue #98: .*, Open$/ }));
    yield* play.expect(issueBadge).toHaveAttribute("class", /text-emerald-600/);
    yield* play.click(issueBadge);
    yield* play.expect(HtmlLocator.role("tab", { name: "Linked items" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("the collapsed sidebar's toggle comes after the page header's drag region", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Toggle main sidebar" }));
    yield* play.expect(Locator.attr("data-sidebar-state", "collapsed")).toExist();
    // Electron builds drag regions in document order, so a later header would take its clicks.
    const order: ReadonlyArray<unknown> = Locator.elements(play.root.container);
    const control = order.indexOf(play.root.get(Locator.attr("data-sidebar-control")));
    const header = order.indexOf(play.root.get(Locator.className("workspace-titlebar")));
    assert.isAbove(header, -1);
    assert.isAbove(control, header);
    yield* play.click(HtmlLocator.role("button", { name: "Toggle main sidebar" }));
    yield* play.expect(Locator.attr("data-sidebar-state", "expanded")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "palette thread rows show the pull request status icon and its tooltip, as apps/web (#53601)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.press("k", isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
      const inRow = (name: RegExp, locator: Locator.Locator) =>
        Locator.inside(HtmlLocator.role("option", { name }), locator);
      yield* play
        .expect(inRow(/^Fix login/, HtmlLocator.role("img", { name: "PR #42, status pending" })))
        .toExist();
      const icon = inRow(
        /^Hebrew copy/,
        HtmlLocator.role("img", { name: "PR #7 - Open: תיקון כותרת" }),
      );
      yield* play.expect(icon).toHaveAttribute("class", /text-emerald-600/);
      // A right-to-left title keeps its opening words, truncating at its own end.
      yield* play.fire(icon, "pointerenter");
      yield* play.fire(icon, "pointermove");
      yield* TestClock.adjust("1 second");
      yield* play.expect(Locator.attr("dir", "rtl")).toHaveText("תיקון כותרת");
    }).pipe(
      // A machine that answers its config holds several pull requests per thread.
      Effect.provide(
        Layer.merge(
          testLayer,
          ServerConfigFixtures.makeMemory(
            ServerConfigFixtures.serverConfig({ keybindings: DEFAULT_RESOLVED_KEYBINDINGS }),
          ),
        ),
      ),
    ),
);

it.effect(
  "palette thread rows show the open pull request git status finds for their branch, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.press("k", isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
      const inRow = (name: RegExp, locator: Locator.Locator) =>
        Locator.inside(HtmlLocator.role("option", { name }), locator);
      // The rows' mounts hold their lease in a browser; here the rows near view are named.
      const leases = yield* PaletteRowLeases;
      for (const id of ["thread-2", "thread-3"]) {
        leases.hold(threadKey({ environmentId: memoryEnvironmentId, threadId: ThreadId.make(id) }));
      }
      const branchPr = HtmlLocator.role("img", { name: "PR #9 - Open: Throttle logins" });
      // A machine that has not answered its config holds no links: its rows show what git status
      // found for their branch, and nothing is pending.
      yield* play.expect(inRow(/^Fix login/, branchPr)).toExist();
      yield* play.expect(inRow(/^Hebrew copy/, branchPr)).toExist();
      yield* play.expect(HtmlLocator.role("img", { name: "PR #42, status pending" })).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.merge(
          testLayer,
          ThreadApiFixtures.makeMemory({
            vcs: {
              status: {
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: false,
                refName: GitRefName.make("feature/rate-limit"),
                hasWorkingTreeChanges: false,
                workingTree: { files: [], insertions: 0, deletions: 0 },
                hasUpstream: true,
                aheadCount: 0,
                behindCount: 0,
                pr: {
                  number: 9,
                  title: "Throttle logins",
                  url: "https://github.com/acme/api/pull/9",
                  baseRef: GitRefName.make("main"),
                  headRef: GitRefName.make("feature/rate-limit"),
                  state: "open",
                },
              },
            },
          }),
        ),
      ),
    ),
);
