import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { afterEach, assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeSystemNotifications } from "./systemNotifications.ts";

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
) =>
  notifications.show({
    title: "Approval needed",
    body: "thread",
    tag,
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
      assert.isTrue(show(notifications, "one", () => (clicked += 1)));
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
