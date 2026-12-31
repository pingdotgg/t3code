import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopBridge,
  DesktopThreadNotification,
  DesktopThreadNotificationEvent,
} from "@t3tools/contracts/ipc";
import { afterEach, assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import { makeSystemNotifications, threadNotificationTag } from "./systemNotifications.ts";

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: Array<TestNotification> = [];
  closed = 0;
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
  get tag() {
    return this.options.tag ?? "";
  }
  close() {
    this.closed += 1;
  }
}

afterEach(() => {
  TestNotification.sent = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const macDesktop = () => {
  const badges: Array<number> = [];
  const bridge = {
    getClientPlatform: () => "darwin",
    setNotificationBadge: async ({ count }: { count: number }) => void badges.push(count),
    revealWindow: async () => {},
  } as unknown as DesktopBridge;
  vi.stubGlobal("Notification", TestNotification);
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  return { notifications: makeSystemNotifications(bridge), badges };
};

const show = (
  notifications: ReturnType<typeof makeSystemNotifications>,
  tag: string,
  onClick = () => {},
  threadId = tag,
) =>
  notifications.show({
    title: "Approval needed",
    body: "thread",
    tag,
    thread: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make(threadId) },
    sticky: false,
    onClick,
    onClose: () => {},
  });

it.effect(
  "clears the macOS badge on focus without withdrawing the clickable banner, as apps/web (#63629)",
  () =>
    Effect.gen(function* () {
      const { notifications, badges } = macDesktop();
      let clicked = 0;
      assert.strictEqual(
        show(notifications, "one", () => (clicked += 1)),
        "shown",
      );
      const first = TestNotification.sent[0]!;
      yield* notifications.clearOnFocus;
      assert.strictEqual(badges.at(-1), 0);
      assert.strictEqual(first.closed, 0);

      show(notifications, "two");
      assert.strictEqual(badges.at(-1), 1);
      yield* notifications.clearOnFocus;
      assert.strictEqual(first.closed, 0);
      first.dispatchEvent(new Event("click"));
      assert.strictEqual(first.closed, 1);
      assert.strictEqual(clicked, 1);

      // A new banner for the thread gets its own native ID, so closing the last keeps it.
      const second = TestNotification.sent[1]!;
      show(notifications, "two");
      const replacement = TestNotification.sent[2]!;
      assert.notStrictEqual(replacement.tag, second.tag);
      assert.strictEqual(second.closed, 1);
      second.dispatchEvent(new Event("close"));
      assert.strictEqual(badges.at(-1), 1);

      // Opening the thread while the badge still counts it keeps it; once focus cleared it, closes.
      yield* notifications.closeThread("two", { _tag: "opened" });
      assert.strictEqual(replacement.closed, 0);
      yield* notifications.clearOnFocus;
      yield* notifications.closeThread("two", { _tag: "read", shownHere: true });
      assert.strictEqual(replacement.closed, 0);
      yield* notifications.closeThread("two", { _tag: "opened" });
      assert.strictEqual(replacement.closed, 1);
    }),
);

it.effect(
  "on Windows the desktop shows thread notifications, falls back to the browser's, and opens a clicked one's thread, as apps/web (#64944)",
  () =>
    Effect.gen(function* () {
      const badges: Array<number> = [];
      const shown: Array<DesktopThreadNotification> = [];
      const closed: Array<string> = [];
      let accept = true;
      let lastShow = Promise.resolve(true);
      let emit: (event: DesktopThreadNotificationEvent) => void = () => {};
      const bridge = {
        getClientPlatform: () => "win32",
        setNotificationBadge: async ({ count }: { count: number }) => void badges.push(count),
        revealWindow: async () => {},
        threadNotifications: {
          show: (notification: DesktopThreadNotification) => {
            shown.push(notification);
            lastShow = Promise.resolve(accept);
            return lastShow;
          },
          close: async (id: string) => void closed.push(id),
          setReady: async () => {},
          onEvent: (listener: (event: DesktopThreadNotificationEvent) => void) => {
            emit = listener;
            return () => {};
          },
        },
      } as unknown as DesktopBridge;
      vi.stubGlobal("Notification", TestNotification);
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      const notifications = makeSystemNotifications(bridge);
      const opened = yield* notifications.activations.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;

      const tag = threadNotificationTag("env-1", "one");
      assert.strictEqual(show(notifications, tag, undefined, "one"), "native");
      // The desktop's answer settles first, as the page waits on it before anything else.
      yield* Effect.promise(() => lastShow.then(() => undefined));
      assert.lengthOf(TestNotification.sent, 0);
      assert.deepInclude(shown[0], {
        tag,
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("one"),
      });
      assert.strictEqual(badges.at(-1), 1);
      emit({
        type: "activated",
        target: {
          id: shown[0]!.id,
          environmentId: shown[0]!.environmentId,
          threadId: shown[0]!.threadId,
          sideChatParentId: null,
        },
      });
      assert.strictEqual(badges.at(-1), 0);

      // One Windows refuses shows in the browser instead, and its click opens the thread too.
      accept = false;
      const other = threadNotificationTag("env-1", "two");
      show(notifications, other, undefined, "two");
      yield* Effect.promise(() => lastShow.then(() => undefined));
      assert.lengthOf(TestNotification.sent, 1);
      TestNotification.sent[0]!.dispatchEvent(new Event("click"));
      assert.deepStrictEqual(
        (yield* Fiber.join(opened)).map((target) => target.threadId),
        ["one", "two"],
      );

      // Ones shown before this page loaded count on the badge once matched to a listed thread,
      // and close with their thread.
      emit({
        type: "restore",
        notifications: [
          {
            id: "native-old",
            tag: other,
            environmentId: EnvironmentId.make("env-1"),
            threadId: ThreadId.make("two"),
            visitedAtMs: null,
          },
        ],
      });
      yield* notifications.reconcileNative(
        [EnvironmentId.make("env-1")],
        new Map([
          [
            threadKey({
              environmentId: EnvironmentId.make("env-1"),
              threadId: ThreadId.make("two"),
            }),
            -Infinity,
          ],
        ]),
      );
      assert.strictEqual(badges.at(-1), 1);
      assert.notInclude(closed, "native-old");
      yield* notifications.closeThread(other, { _tag: "opened" });
      assert.include(closed, "native-old");
    }),
);
