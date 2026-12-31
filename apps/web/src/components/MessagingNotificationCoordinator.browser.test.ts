import type { PingStateEntries } from "@t3tools/contracts/pingState";
import type { PingNotifySynced } from "@t3tools/client-runtime/state/ping-notify";
import type { TeamRelayIncomingState } from "@t3tools/client-runtime/state/team-relay";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
} from "@t3tools/contracts/teamRelayChat";
import type { AnyRouter } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../../test/render";

import { useSidebarModeStore } from "../sidebarModeStore";
import {
  startMessagingNotifications,
  type MessagingNotifierDeps,
} from "./MessagingNotificationCoordinator";
import { markMessagingConversationOnScreen } from "./teamRelay/messagingOnScreen";

const key = (char: string) => char.repeat(64);
const ME = key("a");
const ANN = key("b");
const NOW = 1_800_000_000;

const environmentIdAtom = Atom.make<EnvironmentId | null>(EnvironmentId.make("one"));
const statusAtom = Atom.make(AsyncResult.success({ state: "connected" }));
const overview: TeamRelayChatOverview = {
  me: ME,
  confidentialMode: false,
  people: [
    { pubkey: ME, displayName: "Me" },
    { pubkey: ANN, displayName: "Ann" },
  ],
  confidentialPeers: [],
  channels: [
    {
      groupId: "general",
      name: "general",
      kind: "public",
      member: true,
      members: [ME, ANN],
      lastActivityAt: NOW - 60,
    },
    {
      groupId: "ann",
      name: "ann",
      kind: "dm",
      member: true,
      members: [ME, ANN],
      lastActivityAt: NOW - 60,
      unreadCount: 2,
    },
  ],
};
const overviewAtom = Atom.make(AsyncResult.success(overview));
const incomingAtom = Atom.make(
  AsyncResult.success<TeamRelayIncomingState>({ sequence: 0, events: [] }),
);

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

function message(id: string, extra: Partial<TeamRelayChatMessage> = {}): TeamRelayChatMessage {
  return {
    id,
    author: ANN,
    createdAt: NOW,
    content: "Lunch?",
    edited: false,
    attachments: [],
    ...extra,
  };
}

function setup(
  options: {
    readonly doNotDisturb?: boolean;
    readonly synced?: PingNotifySynced | "loading" | null;
    readonly overviewLoading?: boolean;
  } = {},
) {
  const stack = new AsyncDisposableStack();
  const registry = AtomRegistry.make();
  stack.defer(() => registry.dispose());
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => true));
  stack.use(vi.spyOn(document, "visibilityState", "get").mockImplementation(() => "visible"));
  useSidebarModeStore.getState().setMode("messaging");
  const navigate = vi.fn();
  const badge = vi.fn();
  const syncedAtom = Atom.make<PingNotifySynced | "loading" | null>(options.synced ?? null);
  let doNotDisturb = options.doNotDisturb === true;
  let messagingNotifications: "dms-and-mentions" | "off" = "dms-and-mentions";
  let settingsChanged = () => {};
  const loadingOverview = Atom.make<AsyncResult.AsyncResult<TeamRelayChatOverview>>(
    AsyncResult.initial(true),
  );
  const later = Atom.make<PingStateEntries<"later">>({});
  const scheduled = Atom.make<PingStateEntries<"scheduled">>({});
  const subscribedAt = Atom.make((NOW - 10) * 1000);
  const deps: MessagingNotifierDeps = {
    getSettings: () => ({
      notificationMode: "notifications",
      inAppNotificationsEnabled: false,
      messagingNotifications,
      messagingConversationNotify: {},
    }),
    subscribeSettings: (listener) => {
      settingsChanged = listener;
      return () => undefined;
    },
    environmentIdAtom,
    status: () => statusAtom as never,
    overview: () => (options.overviewLoading ? loadingOverview : overviewAtom),
    subscribedAt: () => subscribedAt,
    later: () => later,
    scheduled: () => scheduled,
    incoming: () => incomingAtom,
    setBadge: badge,
    playSound: () => undefined,
    toast: { add: vi.fn(), close: vi.fn() } as never,
    now: () => NOW,
    doNotDisturb: (environmentId) => doNotDisturb && environmentId === "one",
    synced: () => syncedAtom,
  };
  const router = { navigate } as unknown as AnyRouter;
  let sequence = 0;
  const events: Array<TeamRelayIncomingState["events"][number]> = [];
  return {
    navigate,
    badge,
    sync: (synced: PingNotifySynced) => registry.set(syncedAtom, synced),
    loadOverview: () => registry.set(loadingOverview, AsyncResult.success(overview)),
    setDoNotDisturb: (on: boolean) => {
      doNotDisturb = on;
    },
    turnNotifications: (mode: typeof messagingNotifications) => {
      messagingNotifications = mode;
      settingsChanged();
    },
    later,
    scheduled,
    subscribedAt,
    registry,
    start: () => stack.defer(startMessagingNotifications(registry, router, deps)),
    show: (conversationKey: string) =>
      stack.defer(markMessagingConversationOnScreen(conversationKey, false)),
    receive: (conversationKey: string, incoming: TeamRelayChatMessage) => {
      sequence += 1;
      events.push({
        sequence,
        key: conversationKey,
        message: incoming,
        inThread: false,
        groupMentioned: false,
      });
      registry.set(incomingAtom, AsyncResult.success({ sequence, events: [...events] }));
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it("notifies for a DM while another conversation is on screen, and opens it on click", async () => {
  await using app = setup();
  app.start();
  app.show("g:general");

  app.receive("g:ann", message(key("1")));
  expect(TestNotification.sent.map(({ title, options }) => [title, options.body])).toEqual([
    ["Ann", "Lunch?"],
  ]);
  // The overview's two unread plus the one that just arrived.
  expect(app.badge).toHaveBeenLastCalledWith(3);

  // A burst in the same conversation replaces the notification and counts.
  app.receive("g:ann", message(key("2"), { content: "", attachments: [image] }));
  const [first, second] = TestNotification.sent;
  expect(first!.close).toHaveBeenCalled();
  expect([second!.title, second!.options.body]).toEqual(["Ann (2)", "Sent an image"]);

  second!.dispatchEvent(new Event("click"));
  expect(app.navigate).toHaveBeenCalledWith({
    to: "/ping/chat",
    search: { c: "g:ann", m: key("2") },
  });
  expect(useSidebarModeStore.getState().mode).toBe("messaging");
});

it("stays quiet under Do Not Disturb but still counts the message", async () => {
  await using app = setup({ doNotDisturb: true });
  app.start();
  app.show("g:general");
  app.receive("g:ann", message(key("1")));
  expect(TestNotification.sent).toEqual([]);
  expect(app.badge).toHaveBeenLastCalledWith(3);
});

it("follows a mute and a pause made on another computer", async () => {
  await using app = setup({ synced: { muted: new Map(), prefs: null } });
  app.start();
  app.show("g:general");
  expect(app.badge).toHaveBeenLastCalledWith(2);

  // Muted there: the unread messages leave the badge, a mention still adds to it.
  app.sync({ muted: new Map([["g:ann", true]]), prefs: null });
  expect(app.badge).toHaveBeenLastCalledWith(0);
  app.receive("g:ann", message(key("1")));
  app.receive("g:ann", message(key("2"), { mentions: [ME] }));
  expect(app.badge).toHaveBeenLastCalledWith(1);

  app.sync({ muted: new Map(), prefs: { keywords: [], pausedUntil: (NOW + 60) * 1000 } });
  app.receive("g:ann", message(key("3")));
  expect(app.badge).toHaveBeenLastCalledWith(4);
  expect(TestNotification.sent).toEqual([]);
  app.sync({ muted: new Map(), prefs: { keywords: [], pausedUntil: (NOW - 60) * 1000 } });
  app.receive("g:ann", message(key("4")));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Ann"]);
});

it("decides what arrived before the synced choices once they are here", async () => {
  await using app = setup({ synced: "loading" });
  app.start();
  app.show("g:other");
  app.receive("g:ann", message(key("1")));
  app.receive("g:general", message(key("2"), { mentions: [ME] }));
  expect(TestNotification.sent).toEqual([]);

  // The DM turns out to be muted; the mention was waiting, not lost.
  app.sync({ muted: new Map([["g:ann", true]]), prefs: null });
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Ann · #general"]);
});

it("keeps what arrived until the conversations are here too", async () => {
  await using app = setup({ synced: "loading", overviewLoading: true });
  app.start();
  app.show("g:other");
  app.receive("g:ann", message(key("1")));
  app.sync({ muted: new Map(), prefs: null });
  expect(TestNotification.sent).toEqual([]);
  app.loadOverview();
  app.loadOverview();
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Ann"]);
});

it("doesn't announce a message again when notifications are turned off and on", async () => {
  await using app = setup({ doNotDisturb: true });
  app.start();
  app.show("g:general");
  app.receive("g:ann", message(key("1")));
  app.turnNotifications("off");
  app.turnNotifications("dms-and-mentions");
  expect(TestNotification.sent).toEqual([]);

  // Do Not Disturb ended meanwhile: the old message is still old, the next one isn't.
  app.turnNotifications("off");
  app.setDoNotDisturb(false);
  app.turnNotifications("dms-and-mentions");
  expect(TestNotification.sent).toEqual([]);
  app.receive("g:ann", message(key("2"), { content: "Now?" }));
  expect(TestNotification.sent.map(({ options }) => options.body)).toEqual(["Now?"]);
});

it("stays quiet for the conversation on screen and for plain channel messages", async () => {
  await using app = setup();
  app.start();
  app.show("g:ann");
  app.receive("g:ann", message(key("1")));
  app.receive("g:general", message(key("2")));
  expect(TestNotification.sent).toEqual([]);

  app.receive("g:general", message(key("3"), { mentions: [ME] }));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Ann · #general"]);
});

it("notifies for the conversation on screen once the sidebar shows another mode", async () => {
  await using app = setup();
  app.start();
  app.show("g:ann");
  useSidebarModeStore.getState().setMode("code");
  app.receive("g:ann", message(key("1")));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Ann"]);
});

const image = { sha256: key("9"), name: "photo.png", mime: "image/png", size: 10 };

it("announces newly delivered reminders and real send failures outside Ping without replaying history", async () => {
  // A pause and a mute don't hold back what the person asked to be told.
  await using app = setup({
    synced: { muted: new Map(), prefs: { keywords: [], pausedUntil: (NOW + 60) * 1000 } },
  });
  const reminder = {
    id: "old",
    updatedAt: 1,
    value: { state: "in_progress", createdAt: 1, remindAt: 2, notifiedBy: ME, text: "old" },
  } as const;
  app.start();
  // The connection dropped and came back after these two; both are still news here.
  app.registry.set(app.subscribedAt, (NOW - 1) * 1000);
  app.registry.set(app.later, {
    old: reminder,
    next: {
      ...reminder,
      id: "next",
      updatedAt: (NOW - 5) * 1000,
      value: { ...reminder.value, text: "Review" },
    },
  });
  app.registry.set(app.scheduled, {
    failed: {
      id: "failed",
      updatedAt: (NOW - 5) * 1000,
      value: {
        hostKey: ME,
        sendAt: 1,
        content: "test",
        attachments: [],
        groupId: "general",
        state: "failed",
        error: "no such channel",
      },
    },
  });
  expect(TestNotification.sent.map((n) => n.options.body)).toEqual(["Review", "no such channel"]);
});
