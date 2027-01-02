import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { projectKey } from "@t3tools/client-runtime/state/entities";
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
import { AppRoute, threadRoute } from "../src/routes.ts";
import * as ComposerApi from "../src/services/ComposerApi.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import {
  codex,
  CODEX_ENCODED,
  project,
  provider,
  PULL_REQUESTS,
  pullRequest,
  thread,
} from "../testkit/FakeServer.ts";
import { makePlayApp, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const buildBox = EnvironmentId.make("build-box");

/** One repository, cloned on this machine and on the build box. */
const t3code = {
  canonicalKey: "github.com/pingdotgg/t3code",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "git@github.com:pingdotgg/t3code.git",
  },
  displayName: "t3code",
};

/**
 * This machine's clone, renamed "T3" here; the build box's clone of it, and an api project only
 * the build box has.
 */
const machinesApp = Layer.mergeAll(
  makePlayApp({
    url: "/",
    primary: {
      shell: {
        projects: [
          project({
            id: "proj-local",
            title: "T3",
            hasCustomTitle: true,
            workspaceRoot: "/workspace/t3code",
            repositoryIdentity: t3code,
          }),
        ],
        threads: [
          thread({
            id: "local-thread",
            projectId: "proj-local",
            title: "Local thread",
            updatedAt: at("2026-01-01T03:00:00.000Z"),
          }),
        ],
      },
      pullRequests: { entries: [pullRequest({ ...PULL_REQUESTS[0]!, projectId: "proj-local" })] },
    },
    saved: [
      {
        environmentId: buildBox,
        label: "Build box",
        shell: {
          projects: [
            project({
              id: "proj-box",
              title: "t3code-box",
              workspaceRoot: "/srv/t3code",
              repositoryIdentity: t3code,
            }),
            project({ id: "proj-api", title: "api", workspaceRoot: "/srv/api" }),
          ],
          threads: [
            thread({
              id: "box-thread",
              projectId: "proj-box",
              title: "Build box thread",
              updatedAt: at("2026-01-01T02:00:00.000Z"),
            }),
          ],
        },
        pullRequests: { entries: [pullRequest({ ...PULL_REQUESTS[0]!, projectId: "proj-box" })] },
      },
    ],
  }),
  TestGlobalEvents.layer,
);

const row = (title: string) => HtmlLocator.role("button", { name: new RegExp(`^${title}`) });

it.effect(
  "one repository is one folder across machines, under the name given here, and pull requests merge both servers",
  () =>
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi.SettingsCoreApi;
      yield* settings.updateClientSettings({ boringSidebarEnabled: true });
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;

      yield* play.expect(row("Local thread")).toExist();
      yield* play.expect(row("Build box thread")).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "T3 (2)" })).toExist();

      // The build box's clone was added after the rename; its thread heads with the name too.
      yield* router.push(
        threadRoute({ environmentId: buildBox, threadId: ThreadId.make("box-thread") }),
      );
      yield* play.expect(HtmlLocator.role("button", { name: "New thread in T3" })).toExist();

      // Reachable from both, a pull request is listed once, as the primary's; the Server filter
      // narrows the list to the other.
      yield* router.push(AppRoute.PullRequests());
      const listed = HtmlLocator.role("button", { name: `#142 ${PULL_REQUESTS[0]!.title}` });
      yield* play.expect(Locator.inside(listed, Locator.text("Local", { exact: false }))).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /Filters/ }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Server" }));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "Build box" }));
      yield* play
        .expect(Locator.inside(listed, Locator.text("Build box", { exact: false })))
        .toExist();
      yield* play
        .expect(Locator.inside(listed, Locator.text("Local", { exact: false })))
        .toBeAbsent();
    }).pipe(Effect.provide(machinesApp)),
);

it.effect(
  "the project picker hides a machine's threads and drafts until shown again, and offers them back when nothing is left",
  () =>
    Effect.gen(function* () {
      const composer = yield* ComposerApi.ComposerApi;
      yield* composer.saveDraft(
        `new:${projectKey({ environmentId: buildBox, projectId: ProjectId.make("proj-api") })}`,
        { text: "Unsent on the build box", attachments: [], previews: {}, imageBytes: {} },
      );
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const draft = Locator.text("Unsent on the build box", { exact: false });
      yield* play.expect(draft).toExist();
      yield* play.expect(row("Build box thread")).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Projects" }));
      yield* play.click(HtmlLocator.role("button", { name: "All environments" }));
      yield* play.click(HtmlLocator.role("checkbox", { name: "Build box" }));
      yield* play.expect(row("Local thread")).toExist();
      yield* play.expect(row("Build box thread")).toBeAbsent();
      yield* play.expect(draft).toBeAbsent();
      // The trigger names the machines left while it hides one.
      const trigger = HtmlLocator.role("button", { name: "Projects · Local" });
      yield* play.expect(trigger).toExist();

      // With one project left in view, New starts there instead of asking which project.
      yield* play.keydown(HtmlLocator.label("Search projects"), "Escape");
      yield* play.click(HtmlLocator.role("button", { name: "New thread" }));
      assert.match((yield* Router.Router).location().url, /^\/draft\//);

      // Archiving this machine's last thread leaves nothing shown: the sidebar offers the rest.
      yield* play.fire(row("Local thread"), "contextmenu", {
        button: 2,
        x: 40,
        y: 40,
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
      });
      yield* play.click(HtmlLocator.role("menuitem", { name: "Archive" }));
      yield* play
        .expect(Locator.text("No threads in the selected environments", { exact: false }))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Show all environments" }));
      yield* play.expect(row("Build box thread")).toExist();
      yield* play.expect(draft).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Projects" })).toExist();
    }).pipe(Effect.provide(machinesApp)),
);

it.effect(
  "a moved thread is listed once while its old machine still lists the copy it left, as apps/web (#67617)",
  () =>
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi.SettingsCoreApi;
      yield* settings.updateClientSettings({ boringSidebarEnabled: true });
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(row("Fix the login flow")).toHaveCount(1);
      yield* play.expect(row("Local thread")).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/",
            primary: {
              shell: {
                projects: [project({ id: "proj-local", title: "T3" })],
                threads: [
                  thread({
                    id: "local-thread",
                    projectId: "proj-local",
                    title: "Local thread",
                    updatedAt: at("2026-01-01T03:00:00.000Z"),
                  }),
                  // The copy the move left: this machine had not yet recorded the move.
                  thread({
                    id: "moved-thread",
                    projectId: "proj-local",
                    title: "Fix the login flow",
                    updatedAt: at("2026-01-01T01:00:00.000Z"),
                  }),
                ],
              },
            },
            saved: [
              {
                environmentId: buildBox,
                label: "Build box",
                shell: {
                  projects: [project({ id: "proj-box", title: "t3code-box" })],
                  threads: [
                    thread({
                      id: "continued-thread",
                      projectId: "proj-box",
                      title: "Fix the login flow",
                      updatedAt: at("2026-01-01T02:00:00.000Z"),
                      movedFrom: {
                        environmentId: PRIMARY_ENVIRONMENT_ID,
                        threadId: "moved-thread",
                      },
                    }),
                  ],
                },
              },
            ],
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

const demoRepository = {
  canonicalKey: "github.com/example-org/demo-repo",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example-org/demo-repo.git",
  },
  displayName: "example-org/demo-repo",
  owner: "example-org",
  name: "demo-repo",
  rootPath: "/projects/demo-repo",
};

it.effect(
  "a thread row names its subfolder project, not its repository group, and search finds it by that name",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(HtmlLocator.role("button", { name: "Thread 0, storefront" })).toExist();
      yield* play.type(HtmlLocator.label("Search threads"), "storefront");
      yield* play.expect(HtmlLocator.role("option", { name: /^Thread 0, storefront$/ })).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/",
            primary: {
              shell: {
                projects: [
                  project({
                    id: "proj-1",
                    title: "demo-repo",
                    workspaceRoot: "/projects/demo-repo",
                    repositoryIdentity: demoRepository,
                  }),
                  project({
                    id: "proj-storefront",
                    title: "storefront",
                    workspaceRoot: "/projects/demo-repo/apps/storefront",
                    repositoryIdentity: demoRepository,
                  }),
                ],
                threads: [
                  thread({
                    id: "thread-0",
                    projectId: "proj-storefront",
                    title: "Thread 0",
                    updatedAt: at("2026-01-01T03:00:00.000Z"),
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

/** The repository on both machines, where this one's only provider is signed out. */
const signedOutHereApp = Layer.mergeAll(
  makePlayApp({
    url: "/threads/local-thread",
    primary: {
      serverConfig: {
        providers: [
          provider({
            ...CODEX_ENCODED,
            status: "error",
            auth: { status: "unauthenticated" },
          }),
        ],
      },
      shell: {
        projects: [
          project({
            id: "proj-local",
            title: "T3",
            hasCustomTitle: true,
            workspaceRoot: "/workspace/t3code",
            repositoryIdentity: t3code,
          }),
        ],
        threads: [thread({ id: "local-thread", projectId: "proj-local", title: "Local thread" })],
      },
    },
    saved: [
      {
        environmentId: buildBox,
        label: "Build box",
        serverConfig: { providers: [codex] },
        shell: {
          projects: [
            project({
              id: "proj-box",
              title: "t3code-box",
              workspaceRoot: "/srv/t3code",
              repositoryIdentity: t3code,
            }),
          ],
        },
      },
    ],
  }),
  TestGlobalEvents.layer,
);

it.effect("a new thread opens on the machine with a usable provider when this one has none", () =>
  Effect.gen(function* () {
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    yield* settings.updateClientSettings({ boringSidebarEnabled: true });
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const onBuildBox = Locator.inside(
      HtmlLocator.role("button", { name: "Run on" }),
      Locator.text("Build box", { exact: false }),
    );
    const backToThread = router.push(
      threadRoute({
        environmentId: PRIMARY_ENVIRONMENT_ID,
        threadId: ThreadId.make("local-thread"),
      }),
    );

    yield* play.expect(row("Local thread")).toExist();
    yield* play.click(
      Locator.inside(
        HtmlLocator.role("complementary", { name: "Sidebar" }),
        HtmlLocator.role("button", { name: "New thread in T3" }),
      ),
    );
    yield* play.expect(onBuildBox).toExist();

    // The thread header's project button.
    yield* backToThread;
    yield* play.click(
      Locator.inside(
        Locator.attr("data-chat-header", "true"),
        HtmlLocator.role("button", { name: "New thread in T3" }),
      ),
    );
    yield* play.expect(onBuildBox).toExist();

    // Mod+Shift+O starts in the last used project, which is this machine's.
    yield* backToThread;
    yield* play.press("o", {
      ...(isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true }),
      shift: true,
    });
    yield* play.expect(onBuildBox).toExist();
  }).pipe(Effect.provide(signedOutHereApp)),
);

it.effect("the palette's New thread in names the machine the thread opens on, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(row("Local thread")).toExist();
    yield* play.press("k", isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
    yield* play.type(HtmlLocator.label("Command palette search"), "New thread in");
    yield* play.click(HtmlLocator.role("option", { name: "New thread in..." }));
    yield* play.expect(HtmlLocator.role("option", { name: "T3" })).toHaveText(/Build box · /);
  }).pipe(Effect.provide(signedOutHereApp)),
);

/** The repository on this machine only, and a build box that could clone it. */
const cloneTargetApp = Layer.mergeAll(
  makePlayApp({
    url: "/",
    primary: {
      shell: {
        projects: [
          project({
            id: "proj-local",
            title: "T3",
            hasCustomTitle: true,
            workspaceRoot: "/workspace/t3code",
            repositoryIdentity: t3code,
          }),
        ],
        threads: [thread({ id: "local-thread", projectId: "proj-local", title: "Local thread" })],
      },
    },
    saved: [
      {
        environmentId: buildBox,
        label: "Build box",
        serverConfig: { providers: [codex] },
        shell: { projects: [] },
      },
    ],
  }),
  TestGlobalEvents.layer,
);

it.effect(
  "Mod+Shift+H opens Run on when the project is on one machine and another can clone it, as apps/web (#71034)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const mod = isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true };
      yield* play.expect(row("Local thread")).toExist();
      yield* play.press("o", { ...mod, shift: true });
      yield* play.expect(HtmlLocator.role("button", { name: "Run on" })).toExist();
      yield* play.press("h", { ...mod, shift: true });
      yield* play
        .expect(HtmlLocator.role("menuitem", { name: "Add to another machine" }))
        .toExist();
    }).pipe(Effect.provide(cloneTargetApp)),
);
