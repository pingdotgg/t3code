import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ThreadIssueLink,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AppNoDeps } from "./components/App.ts";
import type { ShellState, ThreadItem } from "./model.ts";
import { AppRoute } from "./routes.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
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
