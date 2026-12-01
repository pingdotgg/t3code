import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html, HtmlSubscription } from "@effect/ui/html";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { ScopedThreadRef } from "@t3tools/contracts";
import { NotificationMode } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { CircleCheck, MessageCircleQuestion, ShieldQuestion } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { isElectron } from "../../lib/desktop.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LucideIcon, Toast } from "../../ui/index.ts";
import {
  clearPendingNotifications,
  closeThreadNotification,
  hasDesktopNotifications,
  hasNotificationSound,
  pageInBackground,
  playNotificationSound,
  showSystemNotification,
  threadNotificationTag,
  unlockNotificationAudio,
} from "./systemNotifications.ts";

export const ThreadNotificationKind = Schema.Literals(["completion", "approval", "input"]);
export type ThreadNotificationKind = typeof ThreadNotificationKind.Type;

/** One thread event worth a toast; `seq` tells two equal events apart. */
export const ThreadNotification = Schema.Struct({
  seq: Schema.Number,
  thread: ScopedThreadRef,
  title: Schema.String,
  kind: ThreadNotificationKind,
});
export type ThreadNotification = typeof ThreadNotification.Type;

const KINDS = ThreadNotificationKind.literals;

// Toast ids carry the kind so the provider's view can draw the leading icon from the id alone.
const toastId = (kind: ThreadNotificationKind, thread: ScopedThreadRef) =>
  `${kind}|${threadKey(thread)}`;

/** The thread and kind of a thread notification's toast, or null for any other toast. */
export const parseThreadToastId = (id: string) => {
  const at = id.indexOf("|");
  const kind = id.slice(0, at);
  return at === -1 || !(KINDS as ReadonlyArray<string>).includes(kind)
    ? null
    : { kind: kind as ThreadNotificationKind, thread: parseThreadKey(id.slice(at + 1)) };
};

/** apps/web's ThreadNotificationCoordinator leading icons. */
export const threadToastIcon = <M>(h: Html.H<M>, kind: ThreadNotificationKind) =>
  kind === "completion"
    ? LucideIcon(h, CircleCheck).attr("class", "size-4 text-success-foreground")
    : kind === "approval"
      ? LucideIcon(h, ShieldQuestion).attr("class", "size-4 text-warning-foreground")
      : LucideIcon(h, MessageCircleQuestion).attr("class", "size-4 text-info-foreground");

const ThreadNotificationsMessage = UiSchema.TaggedEnum({
  ReceivedNotification: { notification: ThreadNotification },
  OpenedThread: { thread: ScopedThreadRef },
  ClickedSystemNotification: { thread: ScopedThreadRef },
  FocusedWindow: {},
  Interacted: {},
});

export const ThreadNotificationsEvents = UiSchema.TaggedEnum({
  RequestedOpenThread: { thread: ScopedThreadRef },
});

const notificationTitle = (m: ReturnType<typeof messagesFor>, kind: ThreadNotificationKind) =>
  kind === "completion"
    ? m(msg("Thread completed"))
    : kind === "approval"
      ? m(msg("Approval needed"))
      : m(msg("Input needed"));

const runSync = (name: string, effect: () => void) =>
  Command.make(name, { args: {} }, () =>
    Effect.sync(() => {
      effect();
      return Component.noop;
    }),
  );
const ClearPending = runSync("ClearPendingNotifications", clearPendingNotifications);
const UnlockAudio = runSync("UnlockNotificationAudio", unlockNotificationAudio);

const PlaySound = Command.make(
  "PlayNotificationSound",
  { args: { kind: Schema.Literals(["completion", "input"]) } },
  ({ kind }) =>
    Effect.sync(() => {
      void playNotificationSound(kind);
      return Component.noop;
    }),
);

const CloseThreadNotification = Command.make(
  "CloseThreadNotification",
  { args: { thread: ScopedThreadRef } },
  ({ thread }) =>
    Effect.sync(() => {
      closeThreadNotification(threadNotificationTag(thread.environmentId, thread.threadId));
      return Component.noop;
    }),
);

// Settles when the notification is clicked (open its thread) or closed (nothing).
const ShowSystemNotification = Command.make(
  "ShowSystemNotification",
  { args: { thread: ScopedThreadRef, title: Schema.String, body: Schema.String } },
  ({ thread, title, body }) =>
    Effect.callback<
      ReturnType<typeof ThreadNotificationsMessage.ClickedSystemNotification> | Component.Noop
    >((resume) => {
      const shown = showSystemNotification({
        title,
        body,
        tag: threadNotificationTag(thread.environmentId, thread.threadId),
        onClick: () =>
          resume(Effect.succeed(ThreadNotificationsMessage.ClickedSystemNotification({ thread }))),
        onClose: () => resume(Effect.succeed(Component.noop)),
      });
      if (!shown) resume(Effect.succeed(Component.noop));
    }),
);

/**
 * apps/web's ThreadNotificationCoordinator: App's thread notifications become a sound, an
 * in-app toast while the page is in view, or a browser notification (with a favicon badge)
 * while it is not. A thread's toasts and notification close once that thread is open.
 */
export const ThreadNotifications = Html.component({
  name: "ThreadNotifications",
  props: Schema.Struct({
    notification: Schema.NullOr(ThreadNotification),
    activeThread: Schema.NullOr(ScopedThreadRef),
    inAppNotifications: Schema.Boolean,
    notificationMode: NotificationMode,
  }),
  model: Schema.Struct({ audioUnlocked: Schema.Boolean }),
  message: ThreadNotificationsMessage,
  events: ThreadNotificationsEvents,
  reads: { i18n: { owner: I18n, optional: true } },
}).make({
  init: ($) => $.set({ audioUnlocked: false }),
  update: {
    ReceivedNotification: ($, { notification }) => {
      const m = messagesFor($.reads.i18n?.locale);
      const mode = $.props.notificationMode;
      const title = notificationTitle(m, notification.kind);
      const withSound = hasNotificationSound(mode)
        ? $.run(
            PlaySound.make({ kind: notification.kind === "completion" ? "completion" : "input" }),
          )
        : $;
      if ($.props.inAppNotifications && !pageInBackground()) {
        return withSound.send(
          Toast.Owner,
          Toast.add({
            id: toastId(notification.kind, notification.thread),
            variant: notification.kind === "completion" ? "success" : "warning",
            title,
            description: notification.title,
          }),
        );
      }
      return hasDesktopNotifications(mode)
        ? withSound.run(
            ShowSystemNotification.make({
              thread: notification.thread,
              title,
              body: notification.title,
            }),
          )
        : withSound;
    },
    ClickedSystemNotification: ($, { thread }) =>
      $.emit(ThreadNotificationsEvents.RequestedOpenThread({ thread })),
    FocusedWindow: ($) => $.run(ClearPending.make({})),
    Interacted: ($) => $.evolve({ audioUnlocked: true }).run(UnlockAudio.make({})),
    OpenedThread: ($, { thread }) =>
      $.send(Toast.Owner, Toast.close(toastId("completion", thread)))
        .send(Toast.Owner, Toast.close(toastId("approval", thread)))
        .send(Toast.Owner, Toast.close(toastId("input", thread)))
        .run(CloseThreadNotification.make({ thread })),
  },
  subscriptions: ({ props, model }) => [
    props.notification !== null &&
      Subscription.make(
        `notification:${props.notification.seq}`,
        Stream.make(
          ThreadNotificationsMessage.ReceivedNotification({ notification: props.notification }),
        ),
      ),
    props.activeThread !== null &&
      Subscription.make(
        `active:${threadKey(props.activeThread)}`,
        Stream.make(ThreadNotificationsMessage.OpenedThread({ thread: props.activeThread })),
      ),
    // Returning to the window reads what the notifications said, so they and the badge clear.
    hasDesktopNotifications(props.notificationMode) &&
      HtmlSubscription.onWindow("focus", () => ThreadNotificationsMessage.FocusedWindow()),
    // So does macOS activating the app, which clears the dock badge itself.
    hasDesktopNotifications(props.notificationMode) &&
      Subscription.make(
        "badge-cleared",
        Stream.unwrap(
          Effect.map(DesktopShell.DesktopShell, (shell) =>
            shell.notificationBadgeCleared.pipe(
              Stream.map(() => ThreadNotificationsMessage.FocusedWindow()),
            ),
          ),
        ),
      ),
    // Electron's autoplay policy needs no gesture, so sound is ready from the start.
    isElectron &&
      hasNotificationSound(props.notificationMode) &&
      !model.audioUnlocked &&
      Subscription.make("desktop-audio", Stream.make(ThreadNotificationsMessage.Interacted())),
    // Browsers play audio only after a gesture; the first one unlocks it for later alerts.
    hasNotificationSound(props.notificationMode) &&
      !model.audioUnlocked &&
      HtmlSubscription.onDocument("pointerup", () => ThreadNotificationsMessage.Interacted()),
    hasNotificationSound(props.notificationMode) &&
      !model.audioUnlocked &&
      HtmlSubscription.onDocument("keydown", () => ThreadNotificationsMessage.Interacted()),
  ],
  view: (h) => h.span.attr("hidden", "").class("hidden"),
});
