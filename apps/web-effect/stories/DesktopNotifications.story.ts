import type {
  DesktopBridge,
  DesktopThreadNotificationEvent,
  DesktopThreadNotification,
  DesktopThreadNotificationTarget,
} from "@t3tools/contracts/ipc";
import { DEFAULT_CLIENT_SETTINGS, type NotificationMode } from "@t3tools/contracts/settings";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { threadNotificationTag } from "../src/components/app/systemNotifications.ts";
import { AppRoute } from "../src/routes.ts";
import * as Environments from "../src/services/Environments.ts";
import { SettingsCoreApi } from "../src/services/SettingsCoreApi.ts";
import { DESKTOP_WINDOW } from "../testkit/FakeDesktop.ts";
import { thread } from "../testkit/FakeServer.ts";
import { makePlayApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const iso = (time: string) => `2025-12-31T${time}:00.000Z`;
const at = (time: string) => DateTime.makeUnsafe(iso(time));
const ms = (time: string) => Date.parse(iso(time));

/** A Windows desktop that shows thread notifications itself, as apps/desktop does there. */
const windowsDesktop = (notificationMode: NotificationMode) => {
  const closed: Array<string> = [];
  const listeners = new Set<(event: DesktopThreadNotificationEvent) => void>();
  const bridge: Partial<DesktopBridge> = {
    ...DESKTOP_WINDOW,
    getClientPlatform: () => "win32",
    revealWindow: () => Promise.resolve(),
    getClientSettings: async () => ({ ...DEFAULT_CLIENT_SETTINGS, notificationMode }),
    setClientSettings: () => Promise.resolve(),
    threadNotifications: {
      show: async () => true,
      close: async (id) => void closed.push(id),
      setReady: () => Promise.resolve(),
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  return {
    bridge,
    closed,
    /** The user clicks a notification the desktop showed, which opens its thread. */
    activate: (target: Omit<DesktopThreadNotificationTarget, "sideChatParentId">) =>
      Effect.andThen(
        Effect.sync(() => {
          for (const listener of listeners)
            listener({ type: "activated", target: { ...target, sideChatParentId: null } });
        }),
        TestHost.settle,
      ),
    /** The desktop hands back the notifications it kept on screen across a restart. */
    restore: (
      notifications: ReadonlyArray<
        Pick<DesktopThreadNotification, "id" | "tag" | "environmentId" | "threadId" | "visitedAtMs">
      >,
    ) =>
      Effect.andThen(
        Effect.sync(() => {
          for (const listener of listeners) listener({ type: "restore", notifications });
        }),
        TestHost.settle,
      ),
  };
};

/** A notification the desktop kept for a thread, shown when it was last visited at `visited`. */
const kept = (threadId: string, visited: string | null) => ({
  id: `native-${threadId}`,
  tag: threadNotificationTag(PRIMARY_ENVIRONMENT_ID, threadId),
  environmentId: EnvironmentId.make(PRIMARY_ENVIRONMENT_ID),
  threadId: ThreadId.make(threadId),
  visitedAtMs: visited === null ? null : ms(visited),
});

const threads = [
  thread({ id: "thread-1", projectId: "proj-1", title: "Unread", lastVisitedAt: at("20:00") }),
  thread({ id: "thread-2", projectId: "proj-1", title: "Read since", lastVisitedAt: at("21:00") }),
  thread({ id: "thread-3", projectId: "proj-1", title: "Archived later", lastVisitedAt: null }),
];

const desktopApp = (desktop: ReturnType<typeof windowsDesktop>) =>
  Layer.mergeAll(
    makePlayApp({ url: "/", desktop: desktop.bridge, primary: { shell: { threads } } }),
    TestGlobalEvents.layer,
  );

const followDesktop = windowsDesktop("notifications");
it.effect(
  "on Windows, notifications restored after a restart follow their threads: read or gone ones close, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Archived later")).toExist();

      yield* followDesktop.restore([
        kept("thread-1", "20:00"),
        kept("thread-2", "20:00"),
        kept("thread-3", null),
        kept("thread-deleted", null),
      ]);
      // Read on another device since it showed, or no longer listed: those close.
      assert.sameMembers(followDesktop.closed, ["native-thread-2", "native-thread-deleted"]);

      // Archived later, it closes too.
      const { shell } = (yield* PlayServers).primary;
      shell.setRow({ ...shell.thread("thread-3")!, archivedAt: at("22:00") });
      yield* play.expect(Locator.text("Archived later")).toBeAbsent();
      yield* TestHost.settle;
      assert.include(followDesktop.closed, "native-thread-3");

      // Read on another device later, the last one closes.
      assert.notInclude(followDesktop.closed, "native-thread-1");
      shell.setRow({ ...shell.thread("thread-1")!, lastVisitedAt: at("22:30") });
      yield* TestHost.settle;
      assert.include(followDesktop.closed, "native-thread-1");
    }).pipe(Effect.provide(desktopApp(followDesktop))),
);

const offDesktop = windowsDesktop("notifications");
it.effect(
  "on Windows, turning system notifications off closes the ones restored after a restart, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Archived later")).toExist();

      yield* offDesktop.restore([kept("thread-1", "20:00")]);
      assert.deepStrictEqual(offDesktop.closed, []);

      const core = yield* SettingsCoreApi;
      yield* core.updateClientSettings({ notificationMode: "sound" });
      yield* TestHost.settle;
      assert.deepStrictEqual(offDesktop.closed, ["native-thread-1"]);
    }).pipe(Effect.provide(desktopApp(offDesktop))),
);

const savedOffDesktop = windowsDesktop("off");
it.effect(
  "on Windows, notifications restored while the saved setting has them off close, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Archived later")).toExist();

      yield* savedOffDesktop.restore([kept("thread-1", "20:00")]);
      assert.deepStrictEqual(savedOffDesktop.closed, ["native-thread-1"]);
    }).pipe(Effect.provide(desktopApp(savedOffDesktop))),
);

const activatedDesktop = windowsDesktop("notifications");
it.effect(
  "on Windows, a clicked notification tells the desktop once its thread has had frames to open, as apps/web (#70354)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Unread", { exact: false })).toExist();
      const { tag: _tag, visitedAtMs: _visited, ...target } = kept("thread-1", null);
      yield* activatedDesktop.activate(target);
      // Until this, the desktop would open the thread again if the page crashed.
      assert.deepStrictEqual(activatedDesktop.closed, ["native-thread-1"]);
    }).pipe(Effect.provide(desktopApp(activatedDesktop))),
);

const BUILD_BOX = EnvironmentId.make("build-box");
const removedDesktop = windowsDesktop("notifications");
it.effect("on Windows, removing a machine closes its threads' notifications, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("On the build box")).toExist();
    const onBuildBox = {
      ...kept("thread-b", "20:00"),
      id: "native-build-box",
      tag: threadNotificationTag(BUILD_BOX, "thread-b"),
      environmentId: BUILD_BOX,
    };
    // A machine this page has not discovered yet keeps its notification.
    const undiscovered = EnvironmentId.make("not-yet-discovered");
    const elsewhere = {
      ...kept("thread-x", "20:00"),
      id: "native-elsewhere",
      tag: threadNotificationTag(undiscovered, "thread-x"),
      environmentId: undiscovered,
    };
    yield* removedDesktop.restore([onBuildBox, elsewhere]);
    assert.deepStrictEqual(removedDesktop.closed, []);

    yield* (yield* Environments.Environments).remove(BUILD_BOX);
    yield* play.expect(Locator.text("On the build box")).toBeAbsent();
    yield* TestHost.settle;
    assert.deepStrictEqual(removedDesktop.closed, ["native-build-box"]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/",
          desktop: removedDesktop.bridge,
          primary: { shell: { threads } },
          saved: [
            {
              environmentId: BUILD_BOX,
              label: "Build box",
              shell: {
                threads: [
                  thread({
                    id: "thread-b",
                    projectId: "proj-b",
                    title: "On the build box",
                    lastVisitedAt: at("20:00"),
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
