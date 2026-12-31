import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import type { PingStateEntries } from "@t3tools/contracts/pingState";
import {
  pingConversationLevel,
  pingNotify,
  type PingNotifySynced,
} from "@t3tools/client-runtime/state/ping-notify";
import {
  displayName,
  messagingNotificationPreview,
  parseConversationKey,
  type MessagingAttachmentSummary,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import type { TeamRelayIncomingState } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatMessage, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import type { TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import type { ClientSettings } from "@t3tools/contracts/settings";
import type { AnyRouter } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, type M, mSource, msg, type Msg, onLocaleChange } from "gt-react";
import { MessageSquareIcon } from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { isWindowsPlatform } from "../lib/utils";
import { syncSidebarModeForSection } from "../sidebarModeStore";
import { environmentPresentations } from "../state/presentation";
import { teamRelayEnvironment } from "../state/teamRelay";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  notificationTag,
  setNotificationBadge,
} from "../threadNotifications";
import {
  isMessagingConversationOnScreen,
  onMessagingConversationShown,
} from "./teamRelay/messagingOnScreen";
import { teamRelayChatEnvironmentIdAtom } from "./teamRelay/teamRelayAvailability";
import { toastManager } from "./ui/toast";

// Upstream dropped the global resolver; this one follows the active locale once it has loaded.
let m: M = mSource;
const refreshMessages = () =>
  void getMessages().then((resolved) => {
    m = resolved;
  });

const ATTACHMENT_LINES = {
  image: msg("Sent an image"),
  video: msg("Sent a video"),
  audio: msg("Sent an audio file"),
  file: msg("Sent a file"),
  files: msg("Sent files"),
} satisfies Record<MessagingAttachmentSummary, string | Msg>;

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
  AsyncResult.isSuccess(result) ? result.value : null;

/** The notification for one conversation: bursts replace it, and its count grows. */
interface PendingConversation {
  readonly notification: Notification | null;
  readonly count: number;
  /** The newest message it announces, in seconds, for closing it once read elsewhere. */
  readonly at: number;
}

/** Opens a conversation, scrolled to (or into the thread of) one message. */
function openMessagingConversation(
  router: AnyRouter,
  overview: TeamRelayChatOverview,
  key: string,
  messageId: string,
) {
  const conversation = parseConversationKey(key);
  if (
    conversation?._tag === "group" &&
    overview.channels.some(
      (channel) => channel.groupId === conversation.groupId && channel.kind === "t3_thread",
    )
  ) {
    syncSidebarModeForSection("code");
    void router.navigate({ to: "/shared/$groupId", params: { groupId: conversation.groupId } });
    return;
  }
  syncSidebarModeForSection("messaging");
  void router.navigate({ to: "/ping/chat", search: { c: key, m: messageId } });
}

/** What the notification says: who, where, and the message or what it carried. */
function messagingNotificationContent(
  overview: TeamRelayChatOverview,
  key: string,
  message: TeamRelayChatMessage,
  count: number,
): { readonly title: string; readonly body: string } {
  const sender = displayName(message.author, overview.people);
  const conversation = parseConversationKey(key);
  const channel =
    conversation?._tag === "group"
      ? overview.channels.find((candidate) => candidate.groupId === conversation.groupId)
      : undefined;
  const where =
    channel !== undefined && (channel.kind === "public" || channel.kind === "private")
      ? ` · #${channel.name}`
      : channel?.kind === "t3_thread"
        ? ` · ${channel.name}`
        : "";
  const title = `${sender}${where}${count > 1 ? ` (${count})` : ""}`;
  // Confidential DMs are end-to-end encrypted; their text stays out of the OS notification log.
  if (conversation?._tag === "confidential")
    return { title, body: m(msg("New end-to-end encrypted message")) };
  const preview = messagingNotificationPreview(message);
  return {
    title,
    body: preview._tag === "text" ? preview.text : m(ATTACHMENT_LINES[preview.summary]),
  };
}

type IncomingEvent = TeamRelayIncomingState["events"][number];
type Result<A> = AsyncResult.AsyncResult<A, unknown>;

/** What the notifier reads and drives; tests pass their own instead of mocking modules. */
export interface MessagingNotifierDeps {
  readonly getSettings: () => Pick<
    ClientSettings,
    | "notificationMode"
    | "inAppNotificationsEnabled"
    | "messagingNotifications"
    | "messagingConversationNotify"
  >;
  readonly subscribeSettings: (listener: () => void) => () => void;
  readonly environmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly status: (environmentId: EnvironmentId) => Atom.Atom<Result<TeamRelayStatus>>;
  readonly overview: (environmentId: EnvironmentId) => Atom.Atom<Result<TeamRelayChatOverview>>;
  readonly incoming: (environmentId: EnvironmentId) => Atom.Atom<Result<TeamRelayIncomingState>>;
  readonly subscribedAt?: (id: EnvironmentId) => Atom.Atom<number | undefined>;
  readonly later?: (environmentId: EnvironmentId) => Atom.Atom<PingStateEntries<"later"> | null>;
  readonly scheduled?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<PingStateEntries<"scheduled"> | null>;
  readonly setBadge: (count: number) => void;
  readonly playSound: () => void;
  readonly toast: Pick<typeof toastManager, "add" | "close">;
  /** Seconds since the epoch. */
  readonly now: () => number;
  /** Mutes, pause, schedule and keywords; null while that server's `notifications` flag is off. */
  readonly synced: (environmentId: EnvironmentId) => Atom.Atom<PingNotifySynced | "loading" | null>;
  /** That server's Do Not Disturb: messages still count, but nothing pops up or sounds. */
  readonly doNotDisturb?: (environmentId: EnvironmentId) => boolean;
}

const defaultDeps: MessagingNotifierDeps = {
  getSettings: getClientSettings,
  subscribeSettings: subscribeClientSettings,
  environmentIdAtom: teamRelayChatEnvironmentIdAtom,
  status: (environmentId) => teamRelayEnvironment.status({ environmentId, input: {} }),
  overview: (environmentId) => teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
  incoming: (environmentId) =>
    teamRelayEnvironment.chatIncoming({
      environmentId,
      input: { conversation: null, incoming: true },
    }),
  subscribedAt: (id) =>
    Atom.make((get) => {
      const config = get(environmentPresentations.serverConfigsAtom).get(id);
      return isPingFeatureOn(config, "later") || isPingFeatureOn(config, "scheduledSend")
        ? get(teamRelayEnvironment.pingSubscribedAt(id))
        : undefined;
    }),
  later: (id) =>
    Atom.make((get) =>
      isPingFeatureOn(get(environmentPresentations.serverConfigsAtom).get(id), "later")
        ? get(teamRelayEnvironment.pingDocument(id, "later"))
        : null,
    ),
  scheduled: (id) =>
    Atom.make((get) =>
      isPingFeatureOn(get(environmentPresentations.serverConfigsAtom).get(id), "scheduledSend")
        ? get(teamRelayEnvironment.pingDocument(id, "scheduled"))
        : null,
    ),
  setBadge: (count) => setNotificationBadge(count, "messaging"),
  playSound: () =>
    void playNotificationSound("input", () =>
      hasNotificationSound(getClientSettings().notificationMode),
    ),
  toast: toastManager,
  now: () => Date.now() / 1000,
  synced: teamRelayEnvironment.pingNotifySynced,
};

let notificationSequence = 0;

/** How many decided messages to remember, so that hearing of one again doesn't announce it twice. */
const HANDLED_LIMIT = 500;

/**
 * Shows one Ping notice the way the person set up: a sound, then a toast here or a system
 * notification, which it returns. Whether to show it is up to the caller: `pingNotify` for a
 * message. A mute, a pause and the schedule don't hold back what the person asked to be told.
 */
function showPingNotice(
  notice: {
    readonly type?: "error" | "info";
    readonly title: string;
    readonly body: string;
    /** A new system notification replaces the one with the same tag. */
    readonly tag: string;
    readonly onOpen: () => void;
  },
  deps: Pick<MessagingNotifierDeps, "getSettings" | "playSound" | "toast"> = defaultDeps,
): Notification | null {
  const { type = "info", title, body, onOpen } = notice;
  const settings = deps.getSettings();
  const mode = settings.notificationMode;
  if (hasNotificationSound(mode)) deps.playSound();
  const focused = document.visibilityState === "visible" && document.hasFocus();
  if (focused && settings.inAppNotificationsEnabled) {
    const toastId = deps.toast.add({
      type,
      title,
      description: body,
      data: {
        hideCopyButton: true,
        leadingIcon: <MessageSquareIcon aria-hidden className="size-4 text-info-foreground" />,
      },
      actionProps: {
        children: m(msg({ context: "open a Messaging conversation" })`Open`),
        onClick: () => {
          deps.toast.close(toastId);
          onOpen();
        },
      },
    });
    return null;
  }
  if (
    !hasDesktopNotifications(mode) ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  )
    return null;
  const windows = isWindowsPlatform(navigator.platform);
  const tag = notificationTag(notice.tag);
  try {
    const notification = new Notification(title, {
      body,
      // Windows closes a toast that reuses a tag as soon as it shows, so its click never fires.
      tag: windows ? `${tag}-${(notificationSequence += 1)}` : tag,
      silent: true,
    });
    notification.addEventListener("click", () => {
      notification.close();
      window.focus();
      void window.desktopBridge?.revealWindow().catch(() => undefined);
      onOpen();
    });
    return notification;
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
    return null;
  }
}

/**
 * Turns new Messaging messages into the same sounds, toasts and system notifications threads
 * use, and adds Messaging's unread count to the dock badge. Message text is never logged.
 */
export function startMessagingNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
  deps: MessagingNotifierDeps = defaultDeps,
): () => void {
  const getSettings = deps.getSettings;
  const doNotDisturb =
    deps.doNotDisturb ??
    ((environmentId: EnvironmentId) =>
      registry.get(environmentPresentations.serverConfigsAtom).get(environmentId)?.settings
        .messagingDoNotDisturb === true);
  refreshMessages();
  const stopObservingLocale = onLocaleChange(refreshMessages);
  const pending = new Map<string, PendingConversation>();
  let watching: { environmentId: EnvironmentId; stop: () => void } | null = null;
  let overview: TeamRelayChatOverview | null = null;
  let synced: PingNotifySynced | "loading" | null = null;
  /** What arrived, and when, before the conversations and synced choices were here to decide by. */
  let waiting: Array<{
    readonly environmentId: EnvironmentId;
    readonly event: IncomingEvent;
    readonly now: number;
  }> = [];
  // Kept while notifications are off: turning them on hears of recent messages again.
  const handled = new Set<string>();
  /**
   * Messages that notified after the overview counted unread: conversation key → message id →
   * sent at. The overview's next count covers those up to its newest activity.
   */
  const arrivedSinceCount = new Map<string, Map<string, number>>();
  let lastSequence = 0;

  const enabled = () => {
    const settings = getSettings();
    return (
      settings.messagingNotifications !== "off" &&
      (settings.notificationMode !== "off" || settings.inAppNotificationsEnabled)
    );
  };

  const updateBadge = () => {
    // Which conversations are muted isn't known yet, so the badge stays as it is.
    if (synced === "loading") return;
    const settings = getSettings();
    if (
      overview === null ||
      !hasDesktopNotifications(settings.notificationMode) ||
      settings.messagingNotifications === "off"
    ) {
      deps.setBadge(0);
      return;
    }
    let total = 0;
    for (const channel of overview.channels) {
      if (!channel.member || channel.archived === true) continue;
      const key = `g:${channel.groupId}`;
      const level = pingConversationLevel({
        key,
        kind: channel.kind,
        global: settings.messagingNotifications,
        overrides: settings.messagingConversationNotify,
        muted: synced?.muted.get(key),
        mutesImported: true,
      });
      const arrived = arrivedSinceCount.get(key)?.size ?? 0;
      if (level !== "nothing") total += (channel.unreadCount ?? 0) + arrived;
      else if (synced !== null) total += (channel.mentionCount ?? 0) + arrived;
    }
    for (const [key, ids] of arrivedSinceCount) if (key.startsWith("c:")) total += ids.size;
    deps.setBadge(total);
  };

  const close = (key: string) => {
    const entry = pending.get(key);
    if (entry === undefined) return;
    entry.notification?.close();
    pending.delete(key);
  };

  // Read on another device, or in this one: its notification is stale.
  const closeRead = () => {
    if (overview === null) return;
    for (const [key, entry] of pending) {
      const conversation = parseConversationKey(key);
      if (conversation?._tag !== "group") continue;
      const channel = overview.channels.find((c) => c.groupId === conversation.groupId);
      if (channel?.readCursor !== undefined && channel.readCursor.at >= entry.at) close(key);
    }
  };

  const present = (key: string, message: TeamRelayChatMessage) => {
    const current = overview;
    if (current === null) return;
    const previous = pending.get(key);
    const count = (previous?.count ?? 0) + 1;
    // One notification per conversation: a burst replaces it with the newest and a count.
    previous?.notification?.close();
    const notification = showPingNotice(
      {
        ...messagingNotificationContent(current, key, message, count),
        tag: `messaging:${key}`,
        onOpen: () => {
          pending.delete(key);
          openMessagingConversation(router, current, key, message.id);
        },
      },
      deps,
    );
    if (notification) pending.set(key, { notification, count, at: message.createdAt });
  };

  const decide = (
    environmentId: EnvironmentId,
    event: IncomingEvent,
    now: number,
    choices: PingNotifySynced | null,
  ) => {
    if (overview === null || !enabled()) return;
    const isNew = !handled.has(event.message.id);
    handled.add(event.message.id);
    for (const id of handled) {
      if (handled.size <= HANDLED_LIMIT) break;
      handled.delete(id);
    }
    const settings = getSettings();
    const decision = pingNotify({
      overview,
      event,
      settings: {
        global: settings.messagingNotifications,
        overrides: settings.messagingConversationNotify,
        doNotDisturb: doNotDisturb(environmentId),
        mutesImported: true,
        synced: choices,
      },
      now,
    });
    if (decision === null || isMessagingConversationOnScreen(event.key)) return;
    const counted = overview.channels.find((c) => `g:${c.groupId}` === event.key);
    if (counted === undefined || event.message.createdAt > counted.lastActivityAt) {
      const arrived = arrivedSinceCount.get(event.key) ?? new Map<string, number>();
      arrived.set(event.message.id, event.message.createdAt);
      arrivedSinceCount.set(event.key, arrived);
    }
    if (decision.alert && isNew) present(event.key, event.message);
  };

  const decideWaiting = () => {
    if (overview === null || synced === "loading") return;
    const held = waiting;
    waiting = [];
    for (const { environmentId, event, now } of held) decide(environmentId, event, now, synced);
  };

  const onIncoming = (environmentId: EnvironmentId, state: TeamRelayIncomingState) => {
    // A new subscription after a reconnect numbers from zero again.
    if (state.sequence < lastSequence) lastSequence = 0;
    for (const event of state.events) {
      if (event.sequence <= lastSequence) continue;
      lastSequence = event.sequence;
      waiting.push({ environmentId, event, now: deps.now() });
    }
    decideWaiting();
    updateBadge();
  };

  const onSynced = (next: PingNotifySynced | "loading" | null) => {
    synced = next;
    decideWaiting();
    updateBadge();
  };

  const onOverview = (next: TeamRelayChatOverview) => {
    overview = next;
    // The overview's counts now include whatever arrived before its newest activity.
    for (const channel of next.channels) {
      const arrived = arrivedSinceCount.get(`g:${channel.groupId}`);
      if (arrived === undefined) continue;
      for (const [id, at] of arrived) if (at <= channel.lastActivityAt) arrived.delete(id);
      if (arrived.size === 0) arrivedSinceCount.delete(`g:${channel.groupId}`);
    }
    decideWaiting();
    closeRead();
    updateBadge();
  };

  const watch = (environmentId: EnvironmentId) => {
    const stops: Array<() => void> = [];
    let subscribed = false;
    stops.push(
      registry.subscribe(
        deps.status(environmentId),
        (result) => {
          const connected = valueOf(result)?.state === "connected";
          if (!connected || subscribed) return;
          subscribed = true;
          const subscribedAt = deps.subscribedAt?.(environmentId);
          // The first one, on the server's clock. A reconnect subscribes again, and what happened
          // while the connection was down is still news here.
          let started: number | undefined;
          let watchingAlerts = false;
          const watchAlerts = () => {
            const seen = new Map<string, number>();
            const alert = (
              key: string,
              stamp: number,
              at: number,
              body: string,
              failed: boolean,
            ) => {
              if (seen.get(key) === stamp) return;
              seen.set(key, stamp);
              started ??= subscribedAt && registry.get(subscribedAt);
              if (
                started === undefined ||
                at < started ||
                doNotDisturb(environmentId) ||
                !enabled()
              )
                return;
              pending.get(key)?.notification?.close();
              const notification = showPingNotice(
                {
                  type: failed ? "error" : "info",
                  title: failed ? m(msg("Scheduled message failed")) : m(msg("Ping reminder")),
                  body,
                  tag: `messaging:${key}`,
                  onOpen: () => {
                    pending.delete(key);
                    syncSidebarModeForSection("messaging");
                    void router.navigate(
                      failed ? { to: "/ping/drafts", hash: "scheduled" } : { to: "/ping/later" },
                    );
                  },
                },
                deps,
              );
              if (notification) pending.set(key, { notification, count: 1, at: at / 1000 });
            };
            if (subscribedAt)
              stops.push(
                registry.subscribe(subscribedAt, (at) => (started ??= at), { immediate: true }),
              );
            if (deps.later)
              stops.push(
                registry.subscribe(
                  deps.later(environmentId),
                  (entries) => {
                    for (const { id, value, updatedAt } of Object.values(entries ?? {})) {
                      if (
                        value?.state === "in_progress" &&
                        value.notifiedBy &&
                        value.notifiedBy === overview?.me &&
                        value.remindAt !== undefined &&
                        !value.conversationKey?.startsWith("c:")
                      )
                        alert(
                          "later:" + id,
                          value.remindAt,
                          updatedAt,
                          value.text || m(msg("Open Later to see your saved message.")),
                          false,
                        );
                    }
                  },
                  { immediate: true },
                ),
              );
            if (deps.scheduled)
              stops.push(
                registry.subscribe(
                  deps.scheduled(environmentId),
                  (entries) => {
                    for (const { id, value, updatedAt } of Object.values(entries ?? {})) {
                      if (value?.state === "failed" && value.hostKey === overview?.me)
                        alert(
                          "scheduled:" + id,
                          updatedAt,
                          updatedAt,
                          value.error || m(msg("No room to send.")),
                          true,
                        );
                    }
                  },
                  { immediate: true },
                ),
              );
          };
          stops.push(
            // Before the messages, so the first one already knows what is muted.
            registry.subscribe(deps.synced(environmentId), onSynced, { immediate: true }),
            registry.subscribe(
              deps.overview(environmentId),
              (overviewResult) => {
                const value = valueOf(overviewResult);
                if (value !== null) {
                  onOverview(value);
                  if (!watchingAlerts) {
                    watchingAlerts = true;
                    watchAlerts();
                  }
                }
              },
              { immediate: true },
            ),
            registry.subscribe(
              deps.incoming(environmentId),
              (incomingResult) => {
                const value = valueOf(incomingResult);
                if (value !== null) onIncoming(environmentId, value);
              },
              { immediate: true },
            ),
          );
        },
        { immediate: true },
      ),
    );
    return () => {
      for (const stop of stops) stop();
    };
  };

  const clearAll = () => {
    for (const key of pending.keys()) close(key);
    arrivedSinceCount.clear();
    overview = null;
    synced = null;
    waiting = [];
    lastSequence = 0;
    deps.setBadge(0);
  };

  const sync = () => {
    const environmentId = enabled() ? registry.get(deps.environmentIdAtom) : null;
    if (watching?.environmentId === environmentId) {
      updateBadge();
      return;
    }
    watching?.stop();
    watching = null;
    clearAll();
    if (environmentId !== null) watching = { environmentId, stop: watch(environmentId) };
  };

  const unsubscribeShown = onMessagingConversationShown((key) => {
    close(key);
    arrivedSinceCount.delete(key);
    updateBadge();
  });
  const unsubscribeSettings = deps.subscribeSettings(sync);
  const unsubscribeEnvironment = registry.subscribe(deps.environmentIdAtom, sync);
  sync();

  return () => {
    unsubscribeShown();
    unsubscribeSettings();
    unsubscribeEnvironment();
    stopObservingLocale();
    watching?.stop();
    watching = null;
    clearAll();
  };
}
