import { EnvironmentId, ProviderInstanceId, ThreadId, ProjectId } from "@t3tools/contracts";
import { Router } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

import { AppNoDeps } from "./components/App.ts";
import type { ShellState } from "./model.ts";
import { AppRoute } from "./routes.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import * as SidebarApiFixtures from "./services/SidebarApi.test-fixtures.ts";
import * as T3ServerFixtures from "./services/T3Server.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

const rect = { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 };

// TestHost has no element operations; the rename dialog's focus handling needs one.
const FakeHtmlHost = Layer.succeed(Html.Host, {
  focus: () => {},
  blur: () => {},
  scrollIntoView: () => {},
  measure: () => rect,
  select: () => {},
  requestSubmit: () => true,
  showPicker: () => true,
});

// One repository, cloned on this machine and on the build box.
const repository = {
  canonicalKey: "github.com/pingdotgg/t3code",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "git@github.com:pingdotgg/t3code.git",
  },
  displayName: "t3code",
};

const shellOn = (
  environmentId: EnvironmentId,
  project: string,
  title: string,
  threadTitle: string,
): ShellState => ({
  projects: [
    {
      id: ProjectId.make(project),
      environmentId,
      title,
      repositoryIdentity: repository,
      workspaceRoot: `/workspace/${title}`,
      defaultProvider: ProviderInstanceId.make("devReplay"),
      defaultModel: "showcase",
    },
  ],
  threads: [
    {
      id: ThreadId.make(`${project}-thread`),
      environmentId,
      projectId: ProjectId.make(project),
      title: threadTitle,
      status: "idle",
      provider: ProviderInstanceId.make("devReplay"),
      model: "showcase",
      interactionMode: "default",
      runtimeMode: "full-access",
      branch: "main",
      updatedAt: "2026-11-25T21:00:00.000Z",
      latestMessagePreview: null,
      hasPendingApproval: false,
      lastError: null,
    },
  ],
});

it.effect("groups one repository across machines and filters pull requests by server", () => {
  const updates: Array<Parameters<Parameters<typeof SidebarApiFixtures.makeMemory>[0]>[0]> = [];
  return Effect.gen(function* () {
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    yield* settings.updateClientSettings({ boringSidebarEnabled: true });
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    // Both machines' clones are one project folder, holding both threads.
    yield* play.expect(Locator.text("Local thread")).toExist();
    yield* play.expect(Locator.text("Build box thread")).toExist();
    const folder = HtmlLocator.role("button", { name: "t3code (2)" });
    yield* play.expect(folder).toExist();

    // Renaming the group renames every member, each on its own machine.
    yield* play.fire(folder, "contextmenu", {
      button: 2,
      x: 40,
      y: 40,
      shift: false,
      ctrl: false,
      alt: false,
      meta: false,
    });
    yield* play.click(HtmlLocator.role("menuitem", { name: "Rename project" }));
    yield* play.expect(HtmlLocator.label("Project name")).toExist();
    yield* play.type(HtmlLocator.label("Project name"), "T3 Code");
    yield* play.keydown(HtmlLocator.label("Project name"), "Enter");
    assert.deepStrictEqual(updates.map((update) => [update.projectId, update.title]).toSorted(), [
      ["proj-box", "T3 Code"],
      ["proj-local", "T3 Code"],
    ]);

    // Pull requests merge both servers (rows named by theirs); the Server filter narrows to one.
    yield* router.push(AppRoute.PullRequests());
    yield* play
      .expect(Locator.text("feat(web-effect): port T3 Code web app to @effect/ui"))
      .toExist();
    const pullRequest = HtmlLocator.role("button", {
      name: "#142 feat(web-effect): port T3 Code web app to @effect/ui",
    });
    // Reachable from both, it is listed once, as the primary's.
    yield* play.expect(Locator.inside(pullRequest, Locator.text("Local"))).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /Filters/ }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Server" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Build box" }));
    yield* play.expect(Locator.inside(pullRequest, Locator.text("Build box"))).toExist();
    yield* play.expect(Locator.inside(pullRequest, Locator.text("Local"))).toBeAbsent();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        LayersFixtures.makeMemory(
          [
            LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
            {
              environmentId: EnvironmentId.make("remote-env"),
              label: "Build box",
              primary: false,
              phase: "connected",
              error: null,
              address: "https://build-box.example",
            },
          ],
          {
            "remote-env": {
              shell: shellOn(
                EnvironmentId.make("remote-env"),
                "proj-box",
                "t3code-box",
                "Build box thread",
              ),
            },
          },
          SidebarApiFixtures.makeMemory((input) => updates.push(input)),
        ).pipe(
          Layer.provideMerge(
            T3ServerFixtures.makeMemory({
              shell: shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread"),
            }),
          ),
        ),
        Router.memory({ routes: AppRoute, url: "/" }),
        FakeHtmlHost,
      ).pipe(Layer.provideMerge(TestHost.layer())),
    ),
  );
});
