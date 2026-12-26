import { AuthOrchestrationOperateScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { missingWorkspaceMessage } from "@t3tools/contracts/orchestrationV2";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { project, thread } from "../testkit/FakeServer.ts";
import * as Timeline from "../testkit/fixtures/Timeline.ts";
import { DEFAULT_CAPABILITIES, type PlayAppOptions, PlayServers } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";

const HEBREW = "פרויקט";
const shell = {
  projects: [
    project({ id: "proj-1", title: "codething-mvp", workspaceRoot: "/repo" }),
    project({ id: "proj-2", title: "docs-site", workspaceRoot: "/docs" }),
    project({ id: "proj-3", title: "café", workspaceRoot: "/notes" }),
    project({ id: "proj-4", title: HEBREW, workspaceRoot: "/hebrew" }),
  ],
  threads: [
    thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" }),
    thread({ id: "thread-2", projectId: "proj-1", title: "Port the sidebar" }),
  ],
};
const appWith = (primary: NonNullable<PlayAppOptions["primary"]> = {}) =>
  threadApp({ url: "/local/thread-1", primary: { shell, ...primary } });

const row = (title: string) => HtmlLocator.role("button", { name: new RegExp(`^${title}`) });
const pointer = { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false };
const moveItem = HtmlLocator.role("menuitem", { name: "Move to project…" });
const dialogTitle = Locator.text("Move thread to project", { exact: false });

const openThreadMenu = Effect.fn("openThreadMenu")(function* (title: string) {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.fire(row(title), "contextmenu", pointer);
  yield* play.expect(HtmlLocator.role("menuitem", { name: "Rename…" })).toExist();
  return play;
});

it.effect(
  "a thread moves to another project from the sidebar's dialog, which searches by name or folder however accented, and closes when its thread leaves the screen",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* openThreadMenu("Port the sidebar");
      yield* play.click(moveItem);
      yield* play.expect(dialogTitle).toExist();
      yield* play.expect(Locator.text(HEBREW, { exact: false })).toHaveAttribute("dir", "rtl");

      const search = HtmlLocator.role("searchbox", { name: "Search projects" });
      yield* play.expect(HtmlLocator.role("radio", { name: "No project" })).toExist();
      yield* play.type(search, "/DOCS");
      yield* play.expect(HtmlLocator.role("radio", { name: "docs-site" })).toExist();
      yield* play.expect(HtmlLocator.role("radio", { name: "No project" })).toBeAbsent();
      yield* play.expect(HtmlLocator.role("radio", { name: "café" })).toBeAbsent();
      yield* play.type(search, "café");
      yield* play.expect(HtmlLocator.role("radio", { name: "café" })).toExist();
      // Typed without its accent, as apps/web.
      yield* play.type(search, "cafe");
      yield* play.expect(HtmlLocator.role("radio", { name: "café" })).toExist();
      yield* play.type(search, "nothing here");
      yield* play.expect(Locator.text("No matching projects.", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Move thread" })).toBeDisabled();
      // Escape clears the search before it closes the dialog, as apps/web.
      yield* play.keydown(search, "Escape");
      yield* play.expect(HtmlLocator.role("radio", { name: "No project" })).toExist();

      yield* play.click(HtmlLocator.role("radio", { name: "docs-site" }));
      yield* play.click(HtmlLocator.role("button", { name: "Move thread" }));
      yield* play.expect(Locator.text("Thread workspace updated", { exact: false })).toExist();
      yield* play.expect(dialogTitle).toBeAbsent();
      assert.deepStrictEqual(server.commands.workspaceMoves, [
        {
          threadId: ThreadId.make("thread-2"),
          target: { type: "project", projectId: ProjectId.make("proj-2") },
        },
      ]);
      assert.strictEqual(server.shell.thread("thread-2")?.projectId, "proj-2");

      // The dialog belongs to the thread on screen: leaving that thread's route closes it.
      yield* play.fire(row("Try Effect UI"), "contextmenu", pointer);
      yield* play.click(moveItem);
      yield* play.expect(dialogTitle).toExist();
      const router = yield* Router.Router;
      yield* router.navigate("/local/thread-2");
      yield* play.expect(dialogTitle).toBeAbsent();
    }).pipe(Effect.provide(appWith())),
);

it.effect("a server that cannot move workspaces offers no Move to project…", () =>
  Effect.gen(function* () {
    const play = yield* openThreadMenu("Port the sidebar");
    yield* play.expect(moveItem).toBeAbsent();
  }).pipe(
    Effect.provide(
      appWith({ capabilities: { ...DEFAULT_CAPABILITIES, threadWorkspaceMoves: false } }),
    ),
  ),
);

it.effect("a session that may not change threads is offered no Move to project…", () =>
  Effect.gen(function* () {
    const play = yield* openThreadMenu("Port the sidebar");
    yield* play.expect(moveItem).toBeAbsent();
  }).pipe(
    Effect.provide(
      appWith({
        transport: (host) =>
          host.setGrantedScopes(
            AuthStandardClientScopes.filter((scope) => scope !== AuthOrchestrationOperateScope),
          ),
      }),
    ),
  ),
);

it.effect(
  "a missing workspace folder pauses sending, and a new folder picked in the palette repoints the project",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Workspace folder missing", { exact: false })).toExist();
      yield* play.expect(Locator.text("/repo", { exact: false })).toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Workspace folder missing" }))
        .toBeDisabled();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Continue without project" }))
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Check again" })).toExist();

      // The picker belongs to the thread on screen: leaving that thread's route closes it.
      const changeFolder = HtmlLocator.role("button", { name: "Change project folder" });
      const search = HtmlLocator.label("Command palette search");
      yield* play.click(changeFolder);
      yield* play.expect(search).toHaveAttribute("placeholder", "Choose a workspace folder");
      const router = yield* Router.Router;
      yield* router.navigate("/new");
      yield* play.expect(search).toBeAbsent();
      yield* router.navigate("/local/thread-1");

      yield* play.click(changeFolder);
      yield* play.type(search, "/repo-restored");
      yield* play.keydown(search, "Enter");
      yield* play.expect(Locator.text("Project folder updated", { exact: false })).toExist();
      assert.deepStrictEqual(server.commands.workspaceMoves, [
        {
          threadId: ThreadId.make("thread-1"),
          target: { type: "project-directory", path: "/repo-restored" },
        },
      ]);
      yield* play.expect(Locator.text("Workspace folder missing", { exact: false })).toBeAbsent();
    }).pipe(
      Effect.provide(
        appWith({
          workspace: { folders: ["/repo-restored"] },
          threads: {
            timelines: {
              "thread-1": {
                projection: {
                  runs: [
                    Timeline.run("thread-1", "run-1", 1, "failed", "msg-user", {
                      completedAt: Timeline.at(1),
                    }),
                  ],
                  providerSessions: [
                    Timeline.providerSession({
                      driver: "codex",
                      providerInstanceId: "codex",
                      lastError: missingWorkspaceMessage("/repo"),
                    }),
                  ],
                },
              },
            },
          },
        }),
      ),
    ),
);
