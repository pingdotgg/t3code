import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { project, thread } from "../testkit/FakeServer.ts";
import { initialMemoryIssues } from "../testkit/fixtures/SourceControl.ts";
import { makePlayApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { underI18n } from "../testkit/I18n.ts";
import { IssueLinkCard } from "../src/components/issue/IssueLinkCard.ts";

/** The issues page, over a tracker holding one open issue. */
const issuesApp = Layer.mergeAll(
  makePlayApp({
    url: "/issues",
    primary: {
      shell: {
        threads: [
          thread({
            id: "thread-1",
            projectId: "proj-1",
            title: "Try Effect UI",
            updatedAt: DateTime.makeUnsafe("2026-01-01T03:00:00.000Z"),
          }),
          thread({
            id: "thread-2",
            projectId: "proj-1",
            title: "Port the sidebar",
            updatedAt: DateTime.makeUnsafe("2026-01-01T02:00:00.000Z"),
          }),
        ],
      },
      issues: { hosted: initialMemoryIssues() },
    },
  }),
  TestGlobalEvents.layer,
);

const issue98 = HtmlLocator.role("button", { name: /^#98 / });

it.effect(
  "an issue shows its activity and changes state, labels, comments and reactions, and links to a thread [#52548]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(issue98);
      yield* play
        .expect(Locator.text("Wired up with `pierre-dark` and `pierre-light`!", { exact: false }))
        .toExist();
      yield* play.expect(Locator.text("added the markdown label", { exact: false })).toExist();
      yield* play.expect(Locator.text("Closes this issue", { exact: false })).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Issue state, Open" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Closed" }));
      yield* play.expect(Locator.text("Moved to Closed", { exact: false })).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Change labels" }));
      // Modal, as apps/web's: the panel behind holds still while the picker is open.
      yield* play.expect(Locator.attr("aria-modal", "true")).toExist();
      // The picker is a popover, so its rows are hidden from role queries in the test host.
      yield* play.click(Locator.text("bug", { exact: false }));
      yield* play.expect(Locator.text("Labels updated", { exact: false })).toExist();

      // The comment box follows the direction of its prose, and only Mod+Enter posts.
      const box = HtmlLocator.label("Add a comment");
      yield* play.type(box, "בבקשה בדוק את התיקון לפני המיזוג.");
      yield* play.expect(box).toHaveAttribute("dir", "rtl");
      yield* play.type(box, "On it");
      yield* play.expect(box).toHaveAttribute("dir", "ltr");
      yield* play.keydown(box, "Enter", { ctrl: true, alt: true });
      yield* play.expectIgnored();
      yield* play.keydown(box, "Enter", { meta: true, alt: true });
      yield* play.expectIgnored();
      yield* play.expect(Locator.text("Comment posted", { exact: false })).toBeAbsent();
      yield* play.keydown(box, "Enter", { ctrl: true });
      yield* play.expect(Locator.text("Comment posted", { exact: false })).toExist();
      yield* play.expect(Locator.text("On it", { exact: false })).toExist();

      yield* play.click(
        Locator.inside(
          Locator.attr("aria-label", "Description"),
          HtmlLocator.role("button", { name: "Add a reaction" }),
        ),
      );
      yield* play.click(HtmlLocator.role("button", { name: "rocket" }));
      yield* play.expect(Locator.text("Reaction added", { exact: false })).toExist();

      // apps/web links the issue to a thread picked from the environment's threads: the newest
      // starts highlighted, the arrows move it, and Enter picks.
      yield* play.click(HtmlLocator.role("button", { name: "Link to thread" }));
      const input = HtmlLocator.placeholder("Search threads or projects...");
      const highlighted = (name: string) =>
        Locator.and(
          HtmlLocator.role("option", { name: new RegExp(name) }),
          Locator.attr("data-highlighted"),
        );
      yield* play.expect(highlighted("Try Effect UI")).toExist();
      yield* play.focus(input);
      yield* play.keydown(input, "ArrowDown");
      yield* play.expect(highlighted("Port the sidebar")).toExist();
      yield* play.keydown(input, "Enter");
      yield* play.expect(input).toBeAbsent();
      const { primary } = yield* PlayServers;
      assert.deepStrictEqual(
        primary.shell.thread("thread-2")?.issues?.map((link) => link.displayKey),
        ["#98"],
      );
    }).pipe(Effect.provide(issuesApp)),
);

it.effect(
  "a failed refresh keeps the issue and says why, and the label filter picks several of the tracker's labels found by search",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      // The tracker goes offline: a refresh keeps the issue it showed, and says why.
      yield* play.click(issue98);
      yield* play.expect(Locator.text("Closes this issue", { exact: false })).toExist();
      (yield* PlayServers).primary.issues.failReads();
      yield* play.click(HtmlLocator.role("button", { name: "Refresh issue" }));
      yield* play.expect(Locator.text("Could not refresh this issue", { exact: false })).toExist();
      yield* play
        .expect(
          Locator.text("Issue failed: Issue operation issueDetail failed: tracker offline", {
            exact: false,
          }),
        )
        .toExist();
      yield* play.expect(Locator.text("Closes this issue", { exact: false })).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Filters" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Labels" }));
      // The tracker's labels, not only those the loaded issues carry.
      yield* play.type(HtmlLocator.label("Search labels"), "ui");
      yield* play.expect(HtmlLocator.role("menuitemcheckbox", { name: "bug" })).toBeAbsent();
      yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "effect-ui" }));
      yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "ui" }));
      yield* play
        .expect(HtmlLocator.role("menuitemcheckbox", { name: "effect-ui", checked: true }))
        .toExist();
      yield* play
        .expect(HtmlLocator.role("menuitemcheckbox", { name: "ui", checked: true }))
        .toExist();
    }).pipe(Effect.provide(issuesApp)),
);

const LINEAR = IssueTrackerKind.make("linear");
const linearIssue = (() => {
  const [issue] = initialMemoryIssues();
  return {
    detail: {
      ...issue!.detail,
      tracker: LINEAR,
      host: "linear.app",
      scope: "WEB",
      key: "WEB-17",
      displayKey: "WEB-17",
      title: "Linear links open their card",
      url: "https://linear.app/acme/issue/WEB-17/linear-links",
    },
  };
})();

// The card draws inside the chat's markdown, whose custom elements the test host does not
// render, so it is mounted alone here, over the same services and server.
it.effect("a Linear link's card shows its issue through the project bound to Linear", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(IssueLinkCard), {
      url: "https://linear.app/acme/issue/WEB-17/linear-links",
      anchorId: "linear-link",
      environmentId: PRIMARY_ENVIRONMENT_ID,
    });
    yield* play.expect(Locator.text("Linear links open their card", { exact: false })).toExist();
    yield* play.expect(Locator.text("WEB-17", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/local/thread-1",
          primary: {
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
            },
            issues: {
              hosted: [linearIssue],
              trackers: {
                trackers: [
                  {
                    tracker: LINEAR,
                    displayName: "Linear",
                    host: "linear.app",
                    scopeNoun: "team",
                    credential: { label: "Personal API key", helpUrl: null },
                    connected: true,
                    account: "julius",
                    detail: null,
                    workspace: "acme",
                    scopes: [],
                  },
                ],
                bindings: { [ProjectId.make("proj-1")]: { tracker: LINEAR, scope: "WEB" } },
              },
            },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect("a machine that connects after the issues list opened is listed without Refresh", () => {
  const connected = Deferred.makeUnsafe<void>();
  const buildBox = EnvironmentId.make("build-box");
  const primaryIssue = initialMemoryIssues()[0]!;
  const boxIssue = {
    detail: {
      ...primaryIssue.detail,
      projectId: ProjectId.make("proj-box"),
      projectTitle: "infra",
      scope: "pingdotgg/infra",
      key: "7",
      displayKey: "#7",
      title: "Pin the runner image",
      url: "https://github.com/pingdotgg/infra/issues/7",
    },
  };
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(issue98).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^#7 / })).toBeAbsent();
    yield* Deferred.succeed(connected, undefined);
    yield* play.expect(HtmlLocator.role("button", { name: /^#7 / })).toExist();
    yield* play.expect(issue98).toExist();
    // A machine's name is the user's, so it reads in its own direction.
    yield* play
      .expect(
        Locator.inside(
          HtmlLocator.role("button", { name: /^#7 / }),
          Locator.text("Build box", { exact: false }),
        ),
      )
      .toHaveAttribute("dir", "auto");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/issues",
          primary: {
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
            },
            issues: { hosted: [primaryIssue] },
          },
          saved: [
            {
              environmentId: buildBox,
              label: "Build box",
              shell: {
                projects: [
                  project({ id: "proj-box", title: "infra", workspaceRoot: "/srv/infra" }),
                ],
                threads: [],
              },
              issues: { hosted: [boxIssue] },
              transport: (host) => host.setDeferInitialConfig(connected),
            },
          ],
        }),
        TestGlobalEvents.layer,
      ),
    ),
  );
});

it.effect(
  "a machine that is not connected lists the issues it last read, saved per machine [#62392]",
  () => {
    const buildBox = EnvironmentId.make("build-box");
    const primaryIssue = initialMemoryIssues()[0]!;
    const boxIssue = {
      detail: {
        ...primaryIssue.detail,
        projectId: ProjectId.make("proj-box"),
        projectTitle: "infra",
        scope: "pingdotgg/infra",
        key: "7",
        displayKey: "#7",
        title: "Pin the runner image",
        url: "https://github.com/pingdotgg/infra/issues/7",
      },
    };
    // apps/web's per-query cache, as this browser keeps it.
    const records = new Map<string, string>();
    const store = {
      load: (environmentId: EnvironmentId, key: string) =>
        Effect.sync(() => Option.fromUndefinedOr(records.get(`${environmentId} ${key}`))),
      save: (environmentId: EnvironmentId, key: string, payload: string) =>
        Effect.sync(() => void records.set(`${environmentId} ${key}`, payload)),
    };
    const boxRow = HtmlLocator.role("button", { name: /^#7 / });
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(boxRow).toExist();
      const box = (yield* PlayServers).get(buildBox);
      box.host.endpointBehavior().failSocketOpen = true;
      box.host.dropSockets();
      yield* TestClock.adjust("20 seconds");
      yield* play.click(HtmlLocator.role("button", { name: "Refresh issues" }));
      yield* play.expect(issue98).toExist();
      yield* play.expect(boxRow).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/issues",
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              issues: { hosted: [primaryIssue] },
            },
            saved: [
              {
                environmentId: buildBox,
                label: "Build box",
                shell: {
                  projects: [
                    project({ id: "proj-box", title: "infra", workspaceRoot: "/srv/infra" }),
                  ],
                  threads: [],
                },
                issues: { hosted: [boxIssue] },
              },
            ],
          }).pipe(Layer.provide(Layer.succeed(EnvironmentQueryStore, store))),
          TestGlobalEvents.layer,
        ),
      ),
    );
  },
);

it.effect(
  "a GitLab issue's description edit previews its draft, and Write goes back to it, as apps/web (#66269)",
  () => {
    const github = initialMemoryIssues()[0]!;
    const gitlab = {
      detail: {
        ...github.detail,
        tracker: IssueTrackerKind.make("gitlab"),
        host: "gitlab.com",
        scope: "acme/api",
        url: "https://gitlab.com/acme/api/-/issues/98",
      },
    };
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(issue98);
      yield* play.click(HtmlLocator.role("button", { name: "Edit description" }));
      const draft = HtmlLocator.role("textbox", { name: "Description" });
      yield* play.type(draft, "");
      yield* play.click(HtmlLocator.role("button", { name: "Preview" }));
      yield* play.expect(Locator.text("Nothing to preview.")).toExist();
      yield* play.expect(draft).toBeAbsent();

      yield* play.click(HtmlLocator.role("button", { name: "Write" }));
      yield* play.type(draft, "See ![the crash](/uploads/abc/crash.png)");
      yield* play.click(HtmlLocator.role("button", { name: "Preview" }));
      yield* play.expect(draft).toBeAbsent();
      yield* play.expect(Locator.text("See ![the crash](/uploads/abc/crash.png)")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Write" }));
      yield* play.expect(draft).toHaveValue("See ![the crash](/uploads/abc/crash.png)");
      yield* play.expect(draft).toBeFocused();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({ url: "/issues", primary: { issues: { hosted: [gitlab] } } }),
          TestGlobalEvents.layer,
        ),
      ),
    );
  },
);

it.effect("an issue opened without its host lists the threads that link it, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.role("button", { name: "Linked from 1 thread" })).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: `/issues?tracker=github&scope=pingdotgg%2Ft3code&key=98&selectedEnvironmentId=${PRIMARY_ENVIRONMENT_ID}&selectedProjectId=proj-1`,
          primary: {
            shell: {
              threads: [
                thread({
                  id: "thread-1",
                  projectId: "proj-1",
                  issues: [
                    {
                      tracker: "github",
                      host: "github.com",
                      scope: "pingdotgg/t3code",
                      key: "98",
                      projectId: "proj-1",
                      url: "https://github.com/pingdotgg/t3code/issues/98",
                      source: "manual",
                      linkedAt: "2026-01-01T00:00:00.000Z",
                      displayKey: "#98",
                      title: "Add @pierre/highlights syntax highlighting to Effect UI markdown",
                    },
                  ],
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

it.effect(
  "the assignee picker finds a person past the tracker's first page by search, and assigns them",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(issue98);
      yield* play.click(HtmlLocator.role("button", { name: "Change assignees" }));
      yield* play.expect(Locator.text("theo")).toExist();
      yield* play.type(HtmlLocator.label("Search people"), "ana");
      // The tracker is asked once typing pauses.
      yield* TestClock.adjust("250 millis");
      yield* play.click(Locator.text("ana"));
      yield* play.expect(Locator.text("Assignees updated", { exact: false })).toExist();
      const { primary } = yield* PlayServers;
      assert.deepStrictEqual(
        primary.issues.hosted.get("98")?.assignees.map((person) => person.login),
        ["julius", "ana"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/issues",
            primary: {
              issues: {
                hosted: initialMemoryIssues(),
                people: ["julius", "theo", "maria", "ana"],
                peoplePage: 3,
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "searching a tracker that can't search matches a curly apostrophe to a straight one, as apps/web (#68416)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const issue = HtmlLocator.role("button", { name: /^#98 / });
      yield* play.expect(issue).toExist();
      yield* play.type(HtmlLocator.label("Search issues"), "don’t drop");
      yield* play.expect(issue).toExist();
      yield* play.type(HtmlLocator.label("Search issues"), "keep");
      yield* play.expect(issue).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/issues",
            primary: {
              issues: {
                hosted: initialMemoryIssues().map(({ detail }) => ({
                  detail: {
                    ...detail,
                    title: "Don't drop pasted links",
                    capabilities: { ...detail.capabilities, search: false },
                  },
                })),
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "an input method's Escape in the issue title keeps the draft, and a plain Escape cancels it, as apps/web (#70478)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(issue98);
      yield* play.click(HtmlLocator.role("button", { name: "Edit title" }));
      const title = HtmlLocator.role("textbox", { name: "Issue title" });
      yield* play.type(title, "Draft title");
      yield* play.keydown(title, "Escape", { composing: true });
      yield* play.expectIgnored();
      yield* play.expect(title).toHaveValue("Draft title");
      yield* play.keydown(title, "Escape");
      yield* play.expect(title).toBeAbsent();
    }).pipe(Effect.provide(issuesApp)),
);

it.effect("editing a collapsed description expands it, as apps/web (#71027)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(issue98);
    const section = HtmlLocator.role("button", { name: "Description" });
    yield* play.click(section);
    yield* play.expect(section).toHaveAttribute("aria-expanded", "false");
    yield* play.click(HtmlLocator.role("button", { name: "Edit description" }));
    yield* play.expect(section).toHaveAttribute("aria-expanded", "true");
    yield* play.expect(HtmlLocator.role("textbox", { name: "Description" })).toExist();
  }).pipe(Effect.provide(issuesApp)),
);
