import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { SidebarRowLeases } from "../src/components/sidebar/sidebarRowLease.ts";
import { AppRoute } from "../src/routes.ts";
import { pullRequest, thread } from "../testkit/FakeServer.ts";
import {
  initialMemoryIssues,
  initialMemoryPullRequests,
} from "../testkit/fixtures/SourceControl.ts";
import {
  DEFAULT_CAPABILITIES,
  makePlayApp,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "../testkit/PlayApp.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
const link = (number: number, linkedAt: string) => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
  url: `https://github.com/pingdotgg/t3code/pull/${number}`,
  source: "agent" as const,
  linkedAt,
  snapshot: null,
  stack: null,
});
const issueLink = {
  tracker: "github",
  host: "github.com",
  scope: "pingdotgg/t3code",
  key: "98",
  projectId: "proj-1",
  url: "https://github.com/pingdotgg/t3code/issues/98",
  source: "agent" as const,
  linkedAt: "2026-11-01T00:00:00.000Z",
  displayKey: "#98",
  title: "Add @pierre/highlights syntax highlighting to Effect UI markdown",
};

/** A thread linking three pull requests, the newest last-linked, and an issue. */
const linkedApp = Layer.mergeAll(
  makePlayApp({
    url: "/local/thread-1",
    primary: {
      shell: {
        threads: [
          thread({
            id: "thread-1",
            projectId: "proj-1",
            title: "Fix login rate limiter",
            updatedAt: at("2026-01-01T03:00:00.000Z"),
            pullRequests: [
              link(150, "2026-11-03T00:00:00.000Z"),
              link(120, "2026-11-02T00:00:00.000Z"),
              link(142, "2026-11-01T00:00:00.000Z"),
            ],
            issues: [issueLink],
          }),
        ],
      },
      pullRequests: {
        hosted: initialMemoryPullRequests(),
        entries: [pullRequest({ number: 150 }), pullRequest({ number: 120 })],
      },
      issues: { hosted: initialMemoryIssues() },
    },
  }),
  TestGlobalEvents.layer,
);

it.effect("the thread's linked pull requests and issue list in the panel, sorted as picked", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.press("b", { ...mod(), alt: true });
    yield* play.click(HtmlLocator.role("button", { name: /^Linked items/ }));
    const order = () =>
      Locator.all(play.root.container, Locator.attr("data-linked-pull-request")).map(
        (row) => row.attrs?.["data-linked-pull-request"],
      );
    yield* play.expect(HtmlLocator.role("button", { name: "Actions for #150" })).toExist();
    // Newest-updated first, as apps/web; the sort menu picks number order.
    assert.deepStrictEqual(order(), [
      "github.com:pingdotgg/t3code#150",
      "github.com:pingdotgg/t3code#120",
      "github.com:pingdotgg/t3code#142",
    ]);
    yield* play.click(HtmlLocator.role("button", { name: "Sort pull requests: Recently updated" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Number" }));
    assert.deepStrictEqual(order(), [
      "github.com:pingdotgg/t3code#120",
      "github.com:pingdotgg/t3code#142",
      "github.com:pingdotgg/t3code#150",
    ]);
    // A repository every link shares is named once above them, as in apps/web.
    yield* play
      .expect(Locator.inside(Locator.tag("h2"), Locator.text("pingdotgg/t3code", { exact: false })))
      .toExist();
    const summary = Locator.attr("data-linked-items-summary", "");
    yield* play
      .expect(Locator.inside(summary, Locator.text("3 linked", { exact: false })))
      .toExist();
  }).pipe(Effect.provide(linkedApp)),
);

it.effect("a card opens its hover card anywhere, and its link badges open the panel's tabs", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    // The test host runs no mounts: hold the card's lease as its visibility mount does.
    (yield* SidebarRowLeases).hold(
      threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-2") }),
    );
    const card = HtmlLocator.role("button", { name: /^Port the sidebar/ });
    const inCard = (locator: Locator.Locator) => Locator.inside(card, locator);
    // apps/web's ThreadHoverCardTrigger wraps the whole row, not only its title.
    yield* play.expect(card).toHaveAttribute("data-preview-card-trigger", "sidebar-thread-preview");
    // One linked pull request opens in its thread's right panel, as its own tab.
    yield* play.click(inCard(HtmlLocator.role("link", { name: /^PR #142/ })));
    assert.strictEqual((yield* Router.Router).location().url, "/local/thread-2");
    yield* play.expect(HtmlLocator.role("tab", { name: "#142" })).toExist();
    // The issue badge takes its tint and state from the issue's live detail, as apps/web's.
    const issueBadge = inCard(HtmlLocator.role("button", { name: /^Issue #98: .*, Open$/ }));
    yield* play.expect(issueBadge).toHaveAttribute("class", /text-emerald-600/);
    yield* play.click(issueBadge);
    yield* play.expect(HtmlLocator.role("tab", { name: "Linked items" })).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/local/thread-1",
          primary: {
            shell: {
              threads: [
                thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" }),
                thread({
                  id: "thread-2",
                  projectId: "proj-1",
                  title: "Port the sidebar",
                  updatedAt: at("2026-01-01T02:00:00.000Z"),
                  pullRequests: [link(142, "2026-11-01T00:00:00.000Z")],
                  linkedPullRequest: {
                    projectId: "proj-1",
                    repository: "pingdotgg/t3code",
                    number: 142,
                    url: "https://github.com/pingdotgg/t3code/pull/142",
                  },
                  issues: [issueLink],
                }),
              ],
            },
            pullRequests: { hosted: initialMemoryPullRequests() },
            issues: { hosted: initialMemoryIssues() },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect("a server with GitHub issue summaries reads a badge's issue without its discussion", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    (yield* SidebarRowLeases).hold(
      threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-2") }),
    );
    const card = HtmlLocator.role("button", { name: /^Port the sidebar/ });
    yield* play
      .expect(Locator.inside(card, HtmlLocator.role("button", { name: /^Issue #98: .*, Open$/ })))
      .toExist();
    // apps/web batches GitHub issues through `issues.summaries`, as it does GitLab's.
    const { issues } = (yield* PlayServers).primary;
    assert.deepStrictEqual(
      issues.summaries.map((input) => `${input.tracker} ${input.keys.join(",")}`),
      ["github 98"],
    );
    assert.lengthOf(issues.details, 0);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/local/thread-1",
          primary: {
            capabilities: { ...DEFAULT_CAPABILITIES, gitHubIssueSummaries: true },
            shell: {
              threads: [
                thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" }),
                thread({
                  id: "thread-2",
                  projectId: "proj-1",
                  title: "Port the sidebar",
                  updatedAt: at("2026-01-01T02:00:00.000Z"),
                  issues: [issueLink],
                }),
              ],
            },
            issues: { hosted: initialMemoryIssues() },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);
