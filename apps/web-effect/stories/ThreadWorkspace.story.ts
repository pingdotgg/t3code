import { AuthOrchestrationOperateScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { missingWorkspaceMessage } from "@t3tools/contracts/orchestrationV2";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AppMessage, AppNoDeps } from "../src/components/App.ts";
import {
  ThreadPopoutArgs,
  ThreadPopoutResult,
  ThreadPopoutWindow,
} from "../src/components/app/threadPopout.ts";
import { CommandPaletteEvents } from "../src/components/palette/commandPaletteSchema.ts";
import { ThreadViewEvents } from "../src/components/ThreadView.ts";
import { AppRoute } from "../src/routes.ts";
import { project, thread } from "../testkit/FakeServer.ts";
import * as Timeline from "../testkit/fixtures/Timeline.ts";
import {
  DEFAULT_CAPABILITIES,
  type PlayAppOptions,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "../testkit/PlayApp.ts";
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
const picker = HtmlLocator.label("Command palette search");
const option = (name: string) => HtmlLocator.role("option", { name: new RegExp(`^${name}`) });

const openThreadMenu = Effect.fn("openThreadMenu")(function* (title: string) {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.fire(row(title), "contextmenu", pointer);
  yield* play.expect(HtmlLocator.role("menuitem", { name: "Rename…" })).toExist();
  return play;
});

it.effect(
  "a thread moves to another project from the sidebar's picker, which searches only its projects however accented, and closes when its thread leaves the screen",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* openThreadMenu("Port the sidebar");
      yield* play.click(moveItem);
      yield* play.expect(picker).toHaveAttribute("placeholder", "Move to project…");
      yield* play.expect(Locator.text("Files don't move", { exact: false })).toExist();
      yield* play.expect(Locator.text(HEBREW, { exact: false })).toHaveAttribute("dir", "rtl");
      yield* play.expect(option("No project")).toExist();
      // Its own project is no destination while the thread works in the project's folder.
      yield* play.expect(option("codething-mvp")).toBeAbsent();

      // The folder matches by its name, as apps/web.
      yield* play.type(picker, "DOCS");
      yield* play.expect(option("docs-site")).toExist();
      yield* play.expect(option("No project")).toBeAbsent();
      yield* play.expect(option("café")).toBeAbsent();
      // Typed without its accent, as apps/web.
      yield* play.type(picker, "cafe");
      yield* play.expect(option("café")).toExist();
      // No match lists nothing else: the picker never falls back to the palette's search.
      yield* play.type(picker, "nothing here");
      yield* play.expect(Locator.text("No matching projects.", { exact: false })).toExist();
      yield* play.type(picker, "");

      yield* play.click(option("docs-site"));
      yield* play.expect(picker).toBeAbsent();
      yield* play.expect(Locator.text("Thread moved", { exact: false })).toExist();
      assert.deepStrictEqual(server.commands.workspaceMoves, [
        {
          threadId: ThreadId.make("thread-2"),
          target: { type: "project", projectId: ProjectId.make("proj-2") },
        },
      ]);
      assert.strictEqual(server.shell.thread("thread-2")?.projectId, "proj-2");

      // The picker belongs to the thread on screen: leaving that thread's route closes it.
      yield* play.fire(row("Try Effect UI"), "contextmenu", pointer);
      yield* play.click(moveItem);
      yield* play.expect(picker).toHaveAttribute("placeholder", "Move to project…");
      const router = yield* Router.Router;
      yield* router.navigate("/local/thread-2");
      yield* play.expect(picker).toBeAbsent();
    }).pipe(Effect.provide(appWith())),
);

it.effect("Enter in the picker moves the thread to its first row, Escape closes it", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* openThreadMenu("Port the sidebar");
    yield* play.click(moveItem);
    yield* play.keydown(picker, "Escape");
    yield* play.expect(picker).toBeAbsent();
    assert.deepStrictEqual(server.commands.workspaceMoves, []);

    yield* play.fire(row("Port the sidebar"), "contextmenu", pointer);
    yield* play.click(moveItem);
    yield* play.type(picker, "no project");
    yield* play.keydown(picker, "Enter");
    yield* play.expect(Locator.text("Thread moved", { exact: false })).toExist();
    assert.deepStrictEqual(server.commands.workspaceMoves, [
      { threadId: ThreadId.make("thread-2"), target: { type: "scratch" } },
    ]);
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

it.effect(
  "a started thread in a folder of repositories keeps the composer context strip, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const strip = Locator.attr("data-slot", "composer-context-strip");
      yield* play.expect(Locator.inside(strip, Locator.text("Local checkout"))).toExist();
    }).pipe(
      Effect.provide(
        threadApp({
          url: "/local/thread-1",
          storage: {
            local: {
              "t3code:client-settings:v1": JSON.stringify({ persistComposerContextStrip: true }),
            },
          },
          primary: {
            shell: {
              projects: [
                project({
                  id: "proj-1",
                  title: "workspace",
                  workspaceRoot: "/workspace",
                  trackedFolders: [{ path: "/workspace/api", name: "api", discovered: true }],
                }),
              ],
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
            },
            // The folder holds repositories but is none itself.
            sourceControl: {
              vcs: {
                _tag: "snapshot",
                local: {
                  isRepo: false,
                  hasPrimaryRemote: false,
                  isDefaultRef: false,
                  refName: null,
                  hasWorkingTreeChanges: false,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                },
                remote: null,
              },
            },
            answers: {
              [WS_METHODS.workspaceListFolders]: () => ({
                folders: [{ name: "api", path: "/workspace/api", state: "git" as const }],
              }),
            },
          },
        }),
      ),
    ),
);

/** App's pop-out args for the popped-out thread, which the test host never opens. */
const popoutArgs = Effect.map(TestHost.TestHost, (test) => {
  const popout = test.host.mounts().find((entry) => entry.mount.name === "ThreadPopoutWindow");
  return popout?.mount.args as ThreadPopoutArgs | undefined;
});

/** The palette App hands the thread's pop-out window. */
const popoutPalette = Effect.map(popoutArgs, (args) => args?.palette);

it.effect(
  "Move to project… in a thread's pop-out opens the picker in that window and keeps it there closed, so focus returns there, as apps/web (#68269)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const popped = { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-2") };
      // Desktop only: the sidebar's "Pop out into window" item.
      play.root.send(AppMessage.RequestedThreadPopout({ thread: popped, open: true }));
      yield* play.mounted(
        ThreadPopoutWindow,
        ThreadPopoutResult.Opened({ name: "t3-thread-popout:1" }),
      );
      yield* play.mounted(
        ThreadPopoutWindow,
        ThreadPopoutResult.Emitted({
          event: ThreadViewEvents.RequestedMoveThreadWorkspace({ mode: "project" }),
        }),
      );
      // Not over the main window's thread.
      yield* play.expect(picker).toBeAbsent();
      const opened = yield* popoutPalette;
      assert.strictEqual(opened?.open, true);
      assert.strictEqual(opened?.mode, "move-thread");
      assert.deepStrictEqual(opened?.moveThread?.thread, popped);

      yield* play.mounted(
        ThreadPopoutWindow,
        ThreadPopoutResult.EmittedFromPalette({ event: CommandPaletteEvents.RequestedClose() }),
      );
      // Its dialog closes in place in the pop-out's document, which takes focus back.
      assert.strictEqual((yield* popoutPalette)?.open, false);
      yield* play.expect(picker).toBeAbsent();

      // Asked again, then the window closes under it: the picker goes with it.
      yield* play.mounted(
        ThreadPopoutWindow,
        ThreadPopoutResult.Emitted({
          event: ThreadViewEvents.RequestedMoveThreadWorkspace({ mode: "project" }),
        }),
      );
      assert.strictEqual((yield* popoutPalette)?.open, true);
      yield* play.mounted(ThreadPopoutWindow, ThreadPopoutResult.Closed());
      yield* play.expect(picker).toBeAbsent();
      assert.strictEqual(play.root.model()?.commandPaletteOpen, false);
    }).pipe(Effect.provide(appWith())),
);

it.effect(
  "Continue without project in a thread's pop-out asks in that window, and goes when the window closes, as apps/web's DialogWindow",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const popped = { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-2") };
      const dialog = HtmlLocator.role("dialog", { name: "Continue without project" });
      play.root.send(AppMessage.RequestedThreadPopout({ thread: popped, open: true }));
      yield* play.mounted(
        ThreadPopoutWindow,
        ThreadPopoutResult.Opened({ name: "t3-thread-popout:1" }),
      );
      const askScratch = ThreadPopoutResult.Emitted({
        event: ThreadViewEvents.RequestedMoveThreadWorkspace({ mode: "scratch" }),
      });
      yield* play.mounted(ThreadPopoutWindow, askScratch);
      // Not over the main window's thread.
      yield* play.expect(dialog).toBeAbsent();
      assert.strictEqual((yield* popoutArgs)?.workspaceDialog, true);

      yield* play.mounted(ThreadPopoutWindow, ThreadPopoutResult.ClosedWorkspaceDialog());
      assert.strictEqual((yield* popoutArgs)?.workspaceDialog, undefined);
      assert.strictEqual(play.root.model()?.threadWorkspaceDialog, null);

      // Asked again, then the window closes under it: the dialog is cancelled with it.
      yield* play.mounted(ThreadPopoutWindow, askScratch);
      assert.strictEqual((yield* popoutArgs)?.workspaceDialog, true);
      yield* play.mounted(ThreadPopoutWindow, ThreadPopoutResult.Closed());
      yield* play.expect(dialog).toBeAbsent();
      assert.strictEqual(play.root.model()?.threadWorkspaceDialog, null);
    }).pipe(Effect.provide(appWith())),
);
