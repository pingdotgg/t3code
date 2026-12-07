import { afterEach, assert, it, vi } from "@effect/vitest";

import { makeSystemNotifications } from "./systemNotifications.ts";

class TestNotification extends EventTarget {
  static readonly permission = "granted";
  static sent: Array<TestNotification> = [];
  readonly tag: string;
  readonly requireInteraction: boolean;
  closed = false;
  constructor(_title: string, options: NotificationOptions) {
    super();
    this.tag = options.tag ?? "";
    this.requireInteraction = options.requireInteraction ?? false;
    TestNotification.sent.push(this);
  }
  close() {
    this.closed = true;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  TestNotification.sent = [];
  Object.defineProperty(globalThis.navigator, "platform", { value: "MacIntel" });
});

it("gives each Windows notification for a thread its own tag and closes the previous one", () => {
  Object.defineProperty(globalThis.navigator, "platform", { value: "Win32" });
  vi.stubGlobal("Notification", TestNotification);
  vi.stubGlobal("window", { focus: () => undefined });
  vi.stubGlobal("document", {
    visibilityState: "hidden",
    hasFocus: () => false,
    createElement: () => ({ getContext: () => null }),
  });
  const notifications = makeSystemNotifications();
  const clicked: Array<string> = [];
  const show = (body: string) =>
    notifications.show({
      title: "Approval needed",
      body,
      tag: "thread",
      sticky: false,
      onClick: () => clicked.push(body),
      onClose: () => undefined,
    });
  assert.isTrue(show("first"));
  assert.isTrue(show("second"));

  const [first, second] = TestNotification.sent;
  assert.notStrictEqual(second?.tag, first?.tag);
  assert.isTrue(first?.closed);
  second?.dispatchEvent(new Event("click"));
  assert.deepStrictEqual(clicked, ["second"]);
});
