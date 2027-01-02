import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { GitRefName, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Router from "effect/ui/Router";
import * as TestHtmlHost from "effect/ui/html/testing/TestHtmlHost";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AppMessage, AppNoDeps } from "../src/components/App.ts";
import {
  type ThreadPopoutArgs,
  ThreadPopoutResult,
  ThreadPopoutWindow,
} from "../src/components/app/threadPopout.ts";
import { ThreadHandoffDialogEvents } from "../src/components/thread/ThreadHandoff.ts";
import {
  type PopoutDialogArgs,
  type PopoutMenuArgs,
  PopoutMenuResult,
  SidebarPopoutDialog,
  SidebarPopoutMenu,
} from "../src/components/sidebar/popoutMenu.ts";
import { SidebarMessage } from "../src/components/sidebar/sidebarSchema.ts";
import { ThreadViewEvents } from "../src/components/ThreadView.ts";
import { FitDetailsDensity } from "../src/components/thread/details/detailsDensity.ts";
import { TrackChatCanvas } from "../src/components/thread/mounts.ts";
import { AppRoute } from "../src/routes.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import { thread } from "../testkit/FakeServer.ts";
import * as Timeline from "../testkit/fixtures/Timeline.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { type PlayHost, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";

const THREAD = "thread-1";
const { thread: _clampThread, ...clampTurn } = Turns.projection;
const secondTurn = Turns.item(4, {
  id: "user-2",
  type: "user_message",
  messageId: "msg-user-2",
  inputIntent: "turn_start",
  text: "أضف الاختبارات",
  attachments: [],
  createdBy: "user",
  creationSource: "web",
});
// The minimap shows from a thread's second message.
const twoTurns = {
  ...clampTurn,
  visibleTurnItems: [...clampTurn.visibleTurnItems, secondTurn],
  turnItems: [...clampTurn.visibleTurnItems, secondTurn].map((row) => row.item),
};

it.effect(
  "the header renames the thread, and the details card shows the branch and hides and restores its items",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const host = yield* TestHtmlHost.TestHtmlHost;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      const field = HtmlLocator.label("Thread title");
      const focused = () => host.activeElement()?.attrs["aria-label"];

      // Escape leaves the title as it was and hands focus back to the title's menu.
      yield* play.fire(HtmlLocator.role("heading", { name: "Timeline thread" }), "dblclick", {});
      assert.strictEqual(focused(), "Thread title");
      yield* play.keydown(field, "Escape");
      yield* play.expect(field).toBeAbsent();
      assert.strictEqual(focused(), "Thread actions for Timeline thread");

      yield* play.fire(HtmlLocator.role("heading", { name: "Timeline thread" }), "dblclick", {});
      yield* play.type(field, "Clamp helper");
      yield* play.keydown(field, "Enter");
      yield* play.expect(HtmlLocator.role("heading", { name: "Clamp helper" })).toExist();
      assert.strictEqual(focused(), "Thread actions for Clamp helper");
      const renames = server.commands.log.flatMap((command) =>
        command.type === "thread.metadata.update" ? [command.title] : [],
      );
      assert.deepStrictEqual(renames, ["Clamp helper"]);

      // Another header button saves the title on its way out, as apps/web.
      yield* play.fire(HtmlLocator.role("heading", { name: "Clamp helper" }), "dblclick", {});
      yield* play.type(field, "Clamp tests");
      yield* play.click(HtmlLocator.role("button", { name: "Toggle thread details panel" }));
      yield* play.expect(HtmlLocator.role("heading", { name: "Clamp tests" })).toExist();

      // Test hosts run no mounts; the canvas reports that the inline card fits, as in a browser.
      yield* play.mounted(TrackChatCanvas, { fits: true, tall: true });
      const branch = HtmlLocator.role("button", { name: "Branch: t3/feature" });
      yield* play.expect(branch).toExist();
      yield* play.expect(Locator.text("Detached HEAD", { exact: false })).toBeAbsent();

      const pointer = {
        button: 2,
        x: 40,
        y: 40,
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
      };
      yield* play.fire(branch, "contextmenu", pointer);
      yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "Branch and pull request" }));
      yield* play.expect(branch).toBeAbsent();
      yield* play.fire(HtmlLocator.role("button", { name: /^Open in/ }), "contextmenu", pointer);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Reset to default" }));
      yield* play.expect(branch).toExist();
    }).pipe(
      Effect.provide(
        threadApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: { timelines: { [THREAD]: { projection: clampTurn } } },
            sourceControl: {
              vcs: {
                _tag: "snapshot",
                local: {
                  isRepo: true,
                  hasPrimaryRemote: true,
                  isDefaultRef: false,
                  refName: GitRefName.make("t3/feature"),
                  hasWorkingTreeChanges: false,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                },
                remote: { hasUpstream: true, aheadCount: 0, behindCount: 0, pr: null },
              },
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a worktree's folder reads left to right, and the minimap's message preview in its own direction",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      yield* play.mounted(TrackChatCanvas, { fits: true, tall: true });
      yield* play
        .expect(Locator.inside(HtmlLocator.label("clamp"), Locator.text("clamp", { exact: false })))
        .toHaveAttribute("dir", "ltr");

      // Someone's message can be right to left whatever the interface language.
      yield* play.fire(HtmlLocator.role("button", { name: /^Jump to message: أضف/ }), "focus", {});
      yield* play
        .expect(
          Locator.inside(
            HtmlLocator.role("navigation", { name: "Timeline" }),
            Locator.text("أضف الاختبارات", { exact: false }),
          ),
        )
        .toHaveAttribute("dir", "auto");
    }).pipe(
      Effect.provide(
        threadApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [
                thread({
                  id: THREAD,
                  projectId: "proj-1",
                  title: "Timeline thread",
                  worktreePath: "/repo/.t3/worktrees/clamp",
                }),
              ],
            },
            threads: { timelines: { [THREAD]: { projection: twoTurns } } },
            // A single checkout, not a multi-repository task folder.
            answers: { [WS_METHODS.workspaceTaskFolder]: () => ({ taskFolder: null }) },
          },
        }),
      ),
    ),
);

it.effect(
  "a compact details card keeps the machine, checkout and Open in rows, as apps/web (#61679)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      yield* play.mounted(TrackChatCanvas, { fits: true, tall: true });
      // A short canvas steps the card down to compact.
      yield* play.mounted(FitDetailsDensity, "compact");
      yield* play.expect(Locator.text("Local checkout", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: /^Open in/ })).toExist();
    }).pipe(
      Effect.provide(
        threadApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: { timelines: { [THREAD]: { projection: clampTurn } } },
            sourceControl: {
              vcs: {
                _tag: "snapshot",
                local: {
                  isRepo: true,
                  hasPrimaryRemote: true,
                  isDefaultRef: false,
                  refName: GitRefName.make("t3/feature"),
                  hasWorkingTreeChanges: false,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                },
                remote: { hasUpstream: true, aheadCount: 0, behindCount: 0, pr: null },
              },
            },
          },
        }),
      ),
    ),
);

it.effect(
  "right-clicking the parent in the header opens the parent's menu, and the rest of the header the thread's",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const parent = HtmlLocator.role("button", { name: "Open parent thread: Release notes" });
      const pointer = {
        button: 2,
        x: 40,
        y: 40,
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
      };
      yield* play.fire(parent, "contextmenu", pointer);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Archive" }));
      yield* play.expect(HtmlLocator.role("button", { name: /^Release notes/ })).toBeAbsent();
      assert.isNotNull(server.shell.thread("parent-1")?.archivedAt ?? null);
      assert.isNull(server.shell.thread(THREAD)?.archivedAt ?? null);

      const title = HtmlLocator.role("button", { name: "Thread actions for Clamp audit" });
      yield* play.fire(title, "contextmenu", pointer);
      yield* play
        .expect(HtmlLocator.role("menu", { name: "Thread actions for Clamp audit" }))
        .toExist();
    }).pipe(Effect.provide(withParent())),
);

it.effect(
  "right-clicking the parent in a popped-out thread's header opens the parent's menu in that window, as apps/web",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const popped = { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(THREAD) };
      play.root.send(AppMessage.RequestedThreadPopout({ thread: popped, open: true }));
      yield* play.mounted(
        ThreadPopoutWindow,
        ThreadPopoutResult.Opened({ name: "t3-thread-popout:1" }),
      );
      yield* play.mounted(
        ThreadPopoutWindow,
        ThreadPopoutResult.Emitted({
          event: ThreadViewEvents.RequestedThreadMenu({
            threadId: ThreadId.make("parent-1"),
            x: 40,
            y: 40,
          }),
        }),
      );
      // Not over the main window.
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Archive" })).toBeAbsent();
      const menu = yield* Effect.map(TestHost.TestHost, (test) => {
        const entry = test.host.mounts().find((item) => item.mount.name === "SidebarPopoutMenu");
        return entry?.mount.args as PopoutMenuArgs | undefined;
      });
      assert.deepStrictEqual(menu?.popout, popped);
      assert.deepStrictEqual(menu?.menu.target === "thread" ? menu.menu.thread : null, {
        environmentId: PRIMARY_ENVIRONMENT_ID,
        threadId: ThreadId.make("parent-1"),
      });
      assert.isTrue(menu?.items.some((item) => item.id === "archive"));

      // Its choice runs in the main window's sidebar, on the parent.
      yield* play.mounted(SidebarPopoutMenu, PopoutMenuResult.Picked({ menuItemId: "archive" }));
      yield* play.expect(HtmlLocator.role("button", { name: /^Release notes/ })).toBeAbsent();
      assert.isNotNull(server.shell.thread("parent-1")?.archivedAt ?? null);
      assert.isNull(server.shell.thread(THREAD)?.archivedAt ?? null);
    }).pipe(Effect.provide(withParent())),
);

it.effect(
  "the parent's menu in a popped-out thread asks its delete and custom snooze in that window, and has no Rename, as apps/web",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const popped = { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(THREAD) };
      play.root.send(AppMessage.RequestedThreadPopout({ thread: popped, open: true }));
      yield* play.mounted(
        ThreadPopoutWindow,
        ThreadPopoutResult.Opened({ name: "t3-thread-popout:1" }),
      );
      const openParentMenu = play.mounted(
        ThreadPopoutWindow,
        ThreadPopoutResult.Emitted({
          event: ThreadViewEvents.RequestedThreadMenu({
            threadId: ThreadId.make("parent-1"),
            x: 40,
            y: 40,
          }),
        }),
      );
      const mountArgs = <A>(name: string) =>
        Effect.map(TestHost.TestHost, (test) => {
          const entry = test.host.mounts().find((item) => item.mount.name === name);
          return entry?.mount.args as A | undefined;
        });

      yield* openParentMenu;
      // apps/web's origin menu draws no title editor, so its Rename is off.
      const menu = yield* mountArgs<PopoutMenuArgs>("SidebarPopoutMenu");
      assert.isTrue(menu?.items.find((item) => item.id === "rename")?.disabled);

      yield* play.mounted(SidebarPopoutMenu, PopoutMenuResult.Picked({ menuItemId: "delete" }));
      // Not over the main window.
      yield* play.expect(HtmlLocator.role("alertdialog")).toBeAbsent();
      const asked = yield* mountArgs<PopoutDialogArgs>("SidebarPopoutDialog");
      assert.deepStrictEqual(asked?.popout, popped);
      assert.strictEqual(asked?.confirm?.kind, "delete-threads");
      assert.strictEqual(asked?.confirm?.title, "Release notes");
      // Cancelled there, nothing is deleted and the dialog goes.
      yield* play.mounted(SidebarPopoutDialog, SidebarMessage.CancelledDialog());
      assert.isUndefined(yield* mountArgs<PopoutDialogArgs>("SidebarPopoutDialog"));

      yield* openParentMenu;
      yield* play.mounted(
        SidebarPopoutMenu,
        PopoutMenuResult.Picked({ menuItemId: "snooze:custom" }),
      );
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
      const snooze = yield* mountArgs<PopoutDialogArgs>("SidebarPopoutDialog");
      assert.deepStrictEqual(snooze?.popout, popped);
      assert.isDefined(snooze?.customSnoozeOpenedAt);
      assert.isUndefined(snooze?.confirm);
      yield* play.mounted(SidebarPopoutDialog, SidebarMessage.CancelledDialog());

      // Its answer there runs in the main window's sidebar, on the parent.
      yield* openParentMenu;
      yield* play.mounted(SidebarPopoutMenu, PopoutMenuResult.Picked({ menuItemId: "delete" }));
      yield* play.mounted(SidebarPopoutDialog, SidebarMessage.ConfirmedDialog());
      yield* play.expect(HtmlLocator.role("button", { name: /^Release notes/ })).toBeAbsent();
      assert.isUndefined(server.shell.thread("parent-1"));
      assert.isDefined(server.shell.thread(THREAD));
    }).pipe(Effect.provide(withParent())),
);

it.effect(
  "the parent's menu in a popped-out thread opens its guest share and group dialogs in that window, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const popped = { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(THREAD) };
      play.root.send(AppMessage.RequestedThreadPopout({ thread: popped, open: true }));
      yield* play.mounted(
        ThreadPopoutWindow,
        ThreadPopoutResult.Opened({ name: "t3-thread-popout:1" }),
      );
      const openParentMenu = play.mounted(
        ThreadPopoutWindow,
        ThreadPopoutResult.Emitted({
          event: ThreadViewEvents.RequestedThreadMenu({
            threadId: ThreadId.make("parent-1"),
            x: 40,
            y: 40,
          }),
        }),
      );
      const dialogArgs = Effect.map(TestHost.TestHost, (test) => {
        const entry = test.host.mounts().find((item) => item.mount.name === "SidebarPopoutDialog");
        return entry?.mount.args as PopoutDialogArgs | undefined;
      });
      const parent = { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("parent-1") };

      yield* openParentMenu;
      yield* play.mounted(
        SidebarPopoutMenu,
        PopoutMenuResult.Picked({ menuItemId: "share-guest" }),
      );
      // Not over the main window.
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
      const share = yield* dialogArgs;
      assert.deepStrictEqual(share?.popout, popped);
      assert.deepStrictEqual(share?.guestShare?.thread, parent);
      yield* play.mounted(SidebarPopoutDialog, SidebarMessage.CancelledDialog());
      assert.isUndefined(yield* dialogArgs);

      yield* openParentMenu;
      yield* play.mounted(SidebarPopoutMenu, PopoutMenuResult.Picked({ menuItemId: "group" }));
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
      const group = yield* dialogArgs;
      assert.deepStrictEqual(group?.popout, popped);
      assert.deepStrictEqual(group?.group?.dialog.threads, [parent]);
      // Its window closing closes it.
      yield* play.mounted(SidebarPopoutDialog, SidebarMessage.CancelledDialog());
      assert.isUndefined(yield* dialogArgs);
    }).pipe(
      Effect.provide(
        withParent({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            guestSharingEnabled: true,
            threadGroupsEnabled: true,
          },
        }),
      ),
    ),
);

it.effect("Continue elsewhere asked in a popped-out thread opens in that window, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const popped = { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(THREAD) };
    play.root.send(AppMessage.RequestedThreadPopout({ thread: popped, open: true }));
    yield* play.mounted(
      ThreadPopoutWindow,
      ThreadPopoutResult.Opened({ name: "t3-thread-popout:1" }),
    );
    const handoff = Effect.map(TestHost.TestHost, (test) => {
      const entry = test.host.mounts().find((item) => item.mount.name === "ThreadPopoutWindow");
      return (entry?.mount.args as ThreadPopoutArgs | undefined)?.handoffDialog;
    });
    yield* play.mounted(
      ThreadPopoutWindow,
      ThreadPopoutResult.Emitted({ event: ThreadViewEvents.RequestedThreadHandoff() }),
    );
    // Not over the main window.
    yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
    assert.deepStrictEqual((yield* handoff)?.thread, popped);
    yield* play.mounted(
      ThreadPopoutWindow,
      ThreadPopoutResult.EmittedFromHandoffDialog({ event: ThreadHandoffDialogEvents.Closed() }),
    );
    assert.isUndefined(yield* handoff);
  }).pipe(Effect.provide(withParent())),
);

function withParent(serverConfig?: PlayHost["serverConfig"]) {
  return threadApp({
    url: `/local/${THREAD}`,
    primary: {
      ...(serverConfig === undefined ? {} : { serverConfig }),
      shell: {
        threads: [
          thread({ id: "parent-1", projectId: "proj-1", title: "Release notes" }),
          thread({
            id: THREAD,
            projectId: "proj-1",
            title: "Clamp audit",
            lineage: {
              rootThreadId: "parent-1",
              parentThreadId: "parent-1",
              relationshipToParent: "fork",
            },
          }),
        ],
      },
      threads: { timelines: { [THREAD]: { projection: clampTurn } } },
    },
  });
}

// Replay's conversation, a quarter into its context window.
const replayConversation = Timeline.providerThread(THREAD, "provider-thread-1", {
  contextUsage: { usedTokens: 50_000, maxTokens: 200_000 },
});

it.effect(
  "the context meter drops Replay's window once Codex is picked, before any message is sent, as apps/web (#67340)",
  () =>
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* core.updateClientSettings({ threadDetailsItems: { context: true } });
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Toggle thread details panel" }));
      yield* play.mounted(TrackChatCanvas, { fits: true, tall: true });
      const replayContext = HtmlLocator.label("Context window");
      yield* play.expect(replayContext).toExist();

      yield* play.click(Locator.attr("data-chat-provider-model-picker", "true"));
      yield* play.type(HtmlLocator.label("Search models"), "GPT-5");
      yield* play.keydown(HtmlLocator.label("Search models"), "Enter");
      yield* play.expect(replayContext).toBeAbsent();
      // The handoff shows once it happens; no row announces it before the message is sent.
      yield* play.expect(Locator.text("Context handoff", { exact: false })).toBeAbsent();
    }).pipe(
      Effect.provide(
        threadApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [
                thread({
                  id: THREAD,
                  projectId: "proj-1",
                  title: "Timeline thread",
                  modelSelection: { instanceId: "devReplay", model: "showcase" },
                }),
              ],
            },
            threads: {
              timelines: {
                [THREAD]: {
                  projection: {
                    ...clampTurn,
                    providerThreads: [replayConversation],
                  },
                  record: { activeProviderThreadId: replayConversation.id },
                },
              },
            },
          },
        }),
      ),
    ),
);

it.effect(
  "holding Shift with the mouse over the Open-in group names Cursor, as apps/web (#66669)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      // Test hosts run no mounts; the canvas reports that the inline card fits, as in a browser.
      yield* play.mounted(TrackChatCanvas, { fits: true, tall: true });
      const group = HtmlLocator.role("group", { name: "Open in editor" });
      const grok = HtmlLocator.role("button", { name: "Open in Grok Build" });
      yield* play.expect(grok).toExist();

      yield* play.fire(group, "pointerenter", { pointerType: "mouse", shift: true });
      yield* play.expect(HtmlLocator.role("button", { name: "Open in Cursor" })).toExist();
      yield* play.fire(group, "pointerleave", { pointerType: "mouse", shift: true });
      yield* play.expect(grok).toExist();
      // A touch never hovers, so Shift on a hardware keyboard leaves the name as it is.
      yield* play.fire(group, "pointerenter", { pointerType: "touch", shift: true });
      yield* play.expectIgnored();
      yield* play.expect(grok).toExist();
    }).pipe(
      Effect.provide(
        threadApp({
          url: `/local/${THREAD}`,
          primary: {
            // A loopback server runs editors on this machine, so the card lists the server's own.
            origin: "http://127.0.0.1:3773",
            serverConfig: { availableEditors: ["cursor"] },
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: { timelines: { [THREAD]: { projection: clampTurn } } },
          },
        }),
      ),
    ),
);
