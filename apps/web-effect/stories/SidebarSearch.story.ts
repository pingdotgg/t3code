import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Option from "effect/Option";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { threadPreviewTriggerId } from "../src/components/sidebar/SidebarRows.ts";
import { AppRoute } from "../src/routes.ts";
import { project, thread } from "../testkit/FakeServer.ts";
import { makePlayApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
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

const buildBox = EnvironmentId.make("build-box");

/** This machine's three threads, one with two linked pull requests, and the build box's two. */
const searchApp = Layer.mergeAll(
  makePlayApp({
    url: "/local/thread-3",
    primary: {
      shell: {
        threads: [
          thread({
            id: "thread-1",
            projectId: "proj-1",
            title: "Port the sidebar",
            updatedAt: at("2026-01-01T01:00:00.000Z"),
            pullRequests: [
              link(142, "2026-01-01T00:10:00.000Z"),
              link(143, "2026-01-01T00:20:00.000Z"),
            ],
          }),
          thread({
            id: "thread-2",
            projectId: "proj-1",
            title: "Port the palette",
            updatedAt: at("2026-01-01T02:00:00.000Z"),
            settledOverride: "settled",
          }),
          thread({
            id: "thread-3",
            projectId: "proj-1",
            title: "Wire keybindings",
            updatedAt: at("2026-01-01T03:00:00.000Z"),
          }),
        ],
      },
    },
    saved: [
      {
        environmentId: buildBox,
        label: "Build box",
        shell: {
          projects: [project({ id: "proj-box", title: "infra", workspaceRoot: "/srv/infra" })],
          threads: [
            thread({
              id: "box-1",
              projectId: "proj-box",
              title: "Tune the cache",
              updatedAt: at("2026-01-01T00:30:00.000Z"),
            }),
            // Its project is gone from the machine.
            thread({
              id: "box-2",
              projectId: "missing-project",
              title: "Scratchpad investigation",
              updatedAt: at("2026-01-01T00:20:00.000Z"),
            }),
          ],
        },
      },
    ],
  }),
  TestGlobalEvents.layer,
);

const option = (name: RegExp) => HtmlLocator.role("option", { name });
const search = HtmlLocator.label("Search threads");

it.effect(
  "search results are options named by title and project; the pointer takes the highlight, and a searched number shows the pull request",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.type(search, "port");
      const sidebarResult = option(/^Port the sidebar, codething-mvp$/);
      yield* play
        .expect(option(/^Port the palette, codething-mvp$/))
        .toHaveAttribute("aria-selected", "true");
      yield* play.expect(sidebarResult).toHaveAttribute("aria-selected", "false");
      // No pull request until the query names one.
      assert.notMatch(Locator.textOf(play.root.get(sidebarResult)), /#142/);

      // The pointer takes the highlight, and focus stays in the search box.
      yield* play.fire(sidebarResult, "pointermove", {
        button: 0,
        x: 40,
        y: 40,
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
      });
      yield* play.expect(sidebarResult).toHaveAttribute("aria-selected", "true");
      yield* play.expect(search).toHaveAttribute(
        "aria-activedescendant",
        threadPreviewTriggerId({
          environmentId: PRIMARY_ENVIRONMENT_ID,
          threadId: ThreadId.make("thread-1"),
        }),
      );

      // Named by the query, the linked pull request shows, with a count of the others. Their
      // statuses aren't known, so the badge stays neutral and its label counts them.
      yield* play.click(HtmlLocator.role("button", { name: "Clear thread search" }));
      yield* play.type(search, "#142");
      // A number searches the machines' messages too, which the results wait for.
      yield* TestClock.adjust("1 second");
      yield* play.expect(option(/^Port the sidebar/)).toExist();
      yield* play
        .expect(HtmlLocator.role("img", { name: "Pull requests: 2" }))
        .toHaveText("#142+1");
    }).pipe(Effect.provide(searchApp)),
);

it.effect(
  "search matches a thread's machine, and the palette names the machine of a thread whose project is gone",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.type(search, "build box");
      yield* play.expect(option(/^Tune the cache/)).toExist();
      yield* play.expect(option(/^Port the sidebar/)).toBeAbsent();
      yield* play.keydown(search, "Escape");

      yield* play.press("k", isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
      yield* play.type(HtmlLocator.label("Command palette search"), "Scratchpad");
      const scratchpad = option(/Scratchpad investigation/);
      yield* play
        .expect(Locator.inside(scratchpad, Locator.text("Build box", { exact: false })))
        .toExist();
    }).pipe(Effect.provide(searchApp)),
);

it.effect(
  "holding Enter after the clone URL leaves the proposed destination to confirm, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const palette = HtmlLocator.label("Command palette search");
      yield* play.press("k", isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
      yield* play.type(palette, "Add project");
      yield* play.keydown(palette, "Enter");
      yield* play.type(palette, "Clone from a remote URL");
      yield* play.keydown(palette, "Enter");
      yield* play.expect(Locator.text("Continue")).toExist();
      yield* play.type(palette, "https://github.com/acme/gadgets.git");
      yield* play.keydown(palette, "Enter");
      yield* play.expect(Locator.text("Clone", { exact: true })).toExist();
      // The key is still down from the URL step; its repeats must not clone into the proposal.
      yield* play.keydown(palette, "Enter", { repeat: true });
      yield* play.keydown(palette, "Enter", { repeat: true });
      yield* play.expect(palette).toExist();
      yield* play.expect(Locator.text("Clone", { exact: true })).toExist();
    }).pipe(Effect.provide(makePlayApp({ url: "/" }))),
);

it.effect(
  "a held Escape clears the search once and keeps it focused; another press is left to the page, as apps/web (#69234, #71161)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(search);
      yield* play.type(search, "build box");
      yield* play.expect(option(/^Tune the cache/)).toExist();
      yield* play.keydown(search, "Escape");
      yield* play.expect(search).toHaveValue("");
      // The held key's repeats leave the cleared field alone.
      yield* play.keydown(search, "Escape", { repeat: true });
      yield* play.keydown(search, "Escape", { repeat: true });
      yield* play.expect(search).toBeFocused();
      // The threads are back, so the field leaves a new press to the sheet or page behind it.
      yield* play.expect(HtmlLocator.role("listbox", { name: "Recent searches" })).toBeAbsent();
      yield* play.keydown(search, "Escape");
      yield* play.expectIgnored();
      yield* play.expect(search).toBeFocused();
    }).pipe(Effect.provide(searchApp)),
);

it.effect(
  "Mod+C in the palette copies the highlighted thread, unless search text is selected, as apps/web (#69007)",
  () =>
    Effect.gen(function* () {
      const copied: Array<string> = [];
      vi.stubGlobal("navigator", {
        ...globalThis.navigator,
        clipboard: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const mod = isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true };
      yield* play.press("k", mod);
      const input = HtmlLocator.label("Command palette search");
      yield* play.type(input, "palette");
      yield* play.expect(option(/Port the palette/)).toHaveAttribute("aria-selected", "true");
      yield* play.expect(Locator.text("Copy thread")).toExist();

      // Selected search text copies as usual and leaves the palette open.
      yield* play.keydown(input, "c", { ...mod, selectionStart: 1, selectionEnd: 4 });
      yield* play.expectIgnored();
      yield* play.expect(Locator.text("Thread copied")).toBeAbsent();
      yield* play.expect(input).toExist();

      yield* play.keydown(input, "c", { ...mod, selectionStart: 7, selectionEnd: 7 });
      yield* play.expect(input).toBeAbsent();
      yield* play.expect(Locator.text("Thread copied")).toExist();
      assert.lengthOf(copied, 1);
      assert.include(copied[0], "thread-2");
    }).pipe(Effect.scoped, Effect.provide(searchApp)),
);

it.effect(
  "a new project can be created with a private repository on the signed-in host, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      const palette = HtmlLocator.label("Command palette search");
      yield* play.press("k", isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
      yield* play.type(palette, "Add project");
      yield* play.keydown(palette, "Enter");
      yield* play.type(palette, "New project");
      yield* play.keydown(palette, "Enter");
      const publish = HtmlLocator.role("option", { name: "Create private repository on GitHub" });
      yield* play.expect(Locator.inside(publish, Locator.text("octocat"))).toExist();
      yield* play.type(palette, "My App");
      yield* play.expect(Locator.inside(publish, Locator.text("octocat/my-app"))).toExist();
      yield* play.expect(publish).toHaveAttribute("aria-checked", "false");
      yield* play.click(publish);
      yield* play.expect(publish).toHaveAttribute("aria-checked", "true");
      yield* play.keydown(palette, "Enter");

      yield* play.expect(Locator.text("Published to GitHub", { exact: false })).toExist();
      assert.deepStrictEqual(
        server.projects.newProjects.map(({ name }) => name),
        ["My App"],
      );
      assert.deepStrictEqual(
        server.sourceControl.publishes.map(({ cwd, provider, repository, visibility }) => ({
          cwd,
          provider,
          repository,
          visibility,
        })),
        [
          {
            cwd: "/home/me/projects/my-app",
            provider: "github",
            repository: "octocat/my-app",
            visibility: "private",
          },
        ],
      );
    }).pipe(
      Effect.provide(
        makePlayApp({
          url: "/",
          primary: { serverConfig: { newProjectsRoot: "/home/me/projects" } },
        }),
      ),
    ),
);

const gitlabSignedIn = {
  kind: SourceControlProviderKind.make("gitlab"),
  label: "GitLab",
  executable: "glab",
  status: "available" as const,
  version: Option.some("1.50.0"),
  installHint: "Install the GitLab CLI",
  detail: Option.none(),
  auth: {
    status: "authenticated" as const,
    account: Option.some("tanuki"),
    host: Option.some("gitlab.com"),
    detail: Option.none(),
  },
};

it.effect(
  "a new project's private repository goes on the host picked beside it, after a Created toast, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      const palette = HtmlLocator.label("Command palette search");
      yield* play.press("k", isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
      yield* play.type(palette, "New project");
      yield* play.keydown(palette, "Enter");
      const publish = HtmlLocator.role("option", { name: "Create private repository" });
      yield* play.expect(Locator.inside(publish, Locator.text("octocat"))).toExist();
      yield* play.click(HtmlLocator.label("Host for the new repository"));
      yield* play.click(HtmlLocator.role("option", { name: "GitLab" }));
      yield* play.expect(Locator.inside(publish, Locator.text("tanuki"))).toExist();
      yield* play.click(publish);
      yield* play.type(palette, "My App");
      yield* play.expect(Locator.inside(publish, Locator.text("tanuki/my-app"))).toExist();
      yield* play.keydown(palette, "Enter");

      yield* play.expect(Locator.text("Created My App")).toExist();
      yield* play.expect(Locator.text("/home/me/projects/my-app")).toExist();
      yield* play.expect(Locator.text("Published to GitLab", { exact: false })).toExist();
      assert.deepStrictEqual(
        server.sourceControl.publishes.map(({ provider, repository }) => ({
          provider,
          repository,
        })),
        [{ provider: "gitlab", repository: "tanuki/my-app" }],
      );
    }).pipe(
      Effect.provide(
        makePlayApp({
          url: "/",
          primary: {
            serverConfig: {
              newProjectsRoot: "/home/me/projects",
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                offeredSourceControlProviders: { github: true, gitlab: true },
              },
            },
            sourceControl: { providers: [gitlabSignedIn] },
          },
        }),
      ),
    ),
);

it.effect(
  "a new project lists the machines it can go on and offers to add an existing one, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      const palette = HtmlLocator.label("Command palette search");
      yield* play.press("k", isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
      yield* play.type(palette, "New project");
      yield* play.keydown(palette, "Enter");
      const box = HtmlLocator.role("option", { name: "Build box" });
      yield* play.expect(Locator.text("This device")).toExist();
      yield* play.expect(Locator.inside(box, Locator.text(buildBox))).toExist();
      yield* play.click(box);
      yield* play.type(palette, "Tools");
      yield* play.keydown(palette, "Enter");
      yield* play.expect(Locator.text("Created Tools")).toExist();
      assert.deepStrictEqual(
        servers.get(buildBox).projects.newProjects.map(({ name }) => name),
        ["Tools"],
      );
      assert.lengthOf(servers.primary.projects.newProjects, 0);

      yield* play.press("k", isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
      yield* play.type(palette, "New project");
      yield* play.keydown(palette, "Enter");
      yield* play.click(HtmlLocator.role("option", { name: "Add existing project" }));
      yield* play.expect(HtmlLocator.role("option", { name: "Local folder" })).toExist();
    }).pipe(
      Effect.provide(
        makePlayApp({
          url: "/",
          primary: { serverConfig: { newProjectsRoot: "/home/me/projects" } },
          saved: [
            {
              environmentId: buildBox,
              label: "Build box",
              serverConfig: { newProjectsRoot: "/srv/projects" },
            },
          ],
        }),
      ),
    ),
);

it.effect("a new project goes in the folder set for Add project, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const server = (yield* PlayServers).primary;
    const palette = HtmlLocator.label("Command palette search");
    yield* play.press("k", isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
    yield* play.type(palette, "Add project");
    yield* play.keydown(palette, "Enter");
    yield* play.type(palette, "New project");
    yield* play.keydown(palette, "Enter");
    yield* play.type(palette, "My App");
    yield* play.keydown(palette, "Enter");
    yield* play.expect(palette).toBeAbsent();
    assert.deepStrictEqual(
      server.projects.newProjects.map(({ name, useProjectsFolder }) => ({
        name,
        useProjectsFolder,
      })),
      [{ name: "My App", useProjectsFolder: true }],
    );
  }).pipe(
    Effect.provide(
      makePlayApp({
        url: "/",
        primary: {
          serverConfig: {
            newProjectsRoot: "/home/me/.t3/projects",
            newProjectDestination: "/home/me/code",
          },
        },
      }),
    ),
  ),
);

it.effect(
  "search finds a delegated task whose parent moved to another machine, but not one still under its parent",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.type(search, "refit");
      yield* play.expect(option(/^Refit the kitchen/)).toExist();
      yield* play.expect(option(/^Refit the garage/)).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/",
            primary: {
              shell: {
                threads: [
                  thread({
                    id: "moved-parent",
                    projectId: "proj-1",
                    title: "Plan the house",
                    updatedAt: at("2026-01-01T01:00:00.000Z"),
                    handoff: {
                      state: "departed",
                      handoffId: "handoff-1",
                      environmentId: buildBox,
                      label: "Build box",
                      threadId: ThreadId.make("continued"),
                    },
                  }),
                  thread({
                    id: "staying-parent",
                    projectId: "proj-1",
                    title: "Plan the yard",
                    updatedAt: at("2026-01-01T02:00:00.000Z"),
                  }),
                ],
              },
            },
            saved: [
              {
                environmentId: buildBox,
                label: "Build box",
                shell: {
                  projects: [
                    project({ id: "proj-box", title: "infra", workspaceRoot: "/srv/infra" }),
                  ],
                  threads: [
                    thread({
                      id: "left-task",
                      projectId: "proj-box",
                      title: "Refit the kitchen",
                      updatedAt: at("2026-01-01T00:30:00.000Z"),
                      delegatedFrom: {
                        environmentId: PRIMARY_ENVIRONMENT_ID,
                        threadId: ThreadId.make("moved-parent"),
                        title: "Plan the house",
                      },
                    }),
                    thread({
                      id: "kept-task",
                      projectId: "proj-box",
                      title: "Refit the garage",
                      updatedAt: at("2026-01-01T00:20:00.000Z"),
                      delegatedFrom: {
                        environmentId: PRIMARY_ENVIRONMENT_ID,
                        threadId: ThreadId.make("staying-parent"),
                        title: "Plan the yard",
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
