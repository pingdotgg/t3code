import { hasUnseenPermissionDenial } from "@t3tools/client-runtime/state/thread-settled";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { resolveThreadAlertKinds } from "@t3tools/client-runtime/state/thread-alert-kinds";
import { pendingRequestOf } from "../sidebar/sidebarLogic.ts";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { sameThreadRef } from "../../model.ts";
import { NotificationMode } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { CircleAlert, CircleCheck, MessageCircleQuestion, ShieldQuestion } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { DesktopWindow, isElectron } from "../../lib/desktop.ts";
import { isPopoutFocused } from "../../lib/ownerWindow.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LucideIcon, Toast } from "../../ui/index.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ShellState, type ThreadItem, threadRefOf } from "../../model.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import { tagFilterOf, tagFilterShows } from "./appState.ts";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  SystemNotifications,
  threadNotificationTag,
} from "./systemNotifications.ts";

export const ThreadNotificationKind = Schema.Literals([
  "completion",
  "approval",
  "input",
  "failed",
  "limited",
  "request",
]);
export type ThreadNotificationKind = typeof ThreadNotificationKind.Type;

/** One thread event worth a toast. */
export const ThreadNotification = Schema.Struct({
  thread: ScopedThreadRef,
  projectId: ProjectId,
  title: Schema.String,
  kind: ThreadNotificationKind,
  /** A side chat's parent, whose panel shows it as a tab. */
  sideChatOf: Schema.optional(ThreadId),
  /** When the thread was last visited, so a later visit elsewhere reads the notification. */
  visitedAt: Schema.optional(Schema.String),
});
export type ThreadNotification = typeof ThreadNotification.Type;

const KINDS = ThreadNotificationKind.literals;

// Toast ids carry the kind so the provider's view can draw the leading icon from the id alone,
// and a side chat's parent so its action opens the chat in that thread's panel.
const toastId = (kind: ThreadNotificationKind, thread: ScopedThreadRef, sideChatOf?: ThreadId) =>
  `${kind}|${threadKey(thread)}${sideChatOf === undefined ? "" : `|${sideChatOf}`}`;

/** The thread and kind of a thread notification's toast, or null for any other toast. */
export const parseThreadToastId = (id: string) => {
  const [kind = "", key, sideChatOf] = id.split("|");
  return key === undefined || !(KINDS as ReadonlyArray<string>).includes(kind)
    ? null
    : {
        kind: kind as ThreadNotificationKind,
        thread: parseThreadKey(key),
        ...(sideChatOf === undefined ? {} : { sideChatOf: ThreadId.make(sideChatOf) }),
      };
};

/** apps/web's ThreadNotificationCoordinator leading icons. */
export const threadToastIcon = <M>(h: Html.H<M>, kind: ThreadNotificationKind) =>
  kind === "completion"
    ? LucideIcon(h, CircleCheck).attr("class", "size-4 text-success-foreground")
    : kind === "approval"
      ? LucideIcon(h, ShieldQuestion).attr("class", "size-4 text-warning-foreground")
      : kind === "limited"
        ? LucideIcon(h, CircleAlert).attr("class", "size-4 text-warning-foreground")
        : kind === "failed"
          ? LucideIcon(h, CircleAlert).attr("class", "size-4 text-destructive-foreground")
          : LucideIcon(h, MessageCircleQuestion).attr("class", "size-4 text-info-foreground");

export const ThreadNotificationsMessage = UiSchema.TaggedEnum({
  ReceivedShells: {},
  CheckedPageInView: { notification: ThreadNotification, inView: Schema.Boolean },
  OpenedThread: { thread: ScopedThreadRef },
  ClickedSystemNotification: { thread: ScopedThreadRef, sideChatOf: Schema.optional(ThreadId) },
  FocusedWindow: {},
  Interacted: {},
  LeftProjectScope: { thread: ScopedThreadRef },
  HidThreadByTag: { thread: ScopedThreadRef },
  AppliedNotificationMode: { mode: NotificationMode },
  RestoredNativeNotifications: {},
  ChangedEnvironments: { environments: Schema.Array(EnvironmentId) },
});

/** What a thread showed at the last push: what a new one is compared against. */
const SeenThread = Schema.Struct({
  approval: Schema.Boolean,
  completedAt: Schema.NullOr(Schema.String),
  failed: Schema.Boolean,
  guestMessages: Schema.Number,
  visitedAt: Schema.NullOr(Schema.String),
});
type SeenThread = typeof SeenThread.Type;

const visitedAtMs = (visitedAt: string | null | undefined) =>
  visitedAt ? Date.parse(visitedAt) : Number.NEGATIVE_INFINITY;

/**
 * Visits are only recorded while a window is focused, so a later visit means another client read
 * the thread, and its notification here is stale.
 */
export const readSince = (thread: ThreadItem, prev: SeenThread): boolean =>
  visitedAtMs(thread.lastVisitedAt) > visitedAtMs(prev.visitedAt);

const threadFailed = (thread: ThreadItem) => thread.status === "failed" || !!thread.lastError;

export const notificationKindOf = (
  thread: ThreadItem,
  prev: SeenThread,
): ThreadNotificationKind | null => {
  // A side chat's requests notify through its parent, so only its result is its own.
  const sideChat = thread.sideChatParentId !== undefined;
  const request = sideChat ? null : pendingRequestOf(thread);
  // A wait only the user can finish still asks for them, as apps/web's coordinator announces it.
  if (request !== null && !prev.approval) return request === "action" ? "input" : request;
  // apps/web's coordinator also announces a run that failed or hit a usage limit, and a guest's
  // new message waiting for the host.
  const newRun =
    thread.latestRunCompletedAt != null && thread.latestRunCompletedAt !== prev.completedAt;
  // A run that fails after one that failed is news too, such as a side chat's follow-up.
  if (threadFailed(thread) && (!prev.failed || newRun)) {
    return thread.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  if (!sideChat && (thread.pendingGuestMessageCount ?? 0) > prev.guestMessages) return "request";
  // A run that newly completed, as apps/web's coordinator hears it; marking unread is no news.
  const completed =
    newRun &&
    thread.status !== "interrupted" &&
    thread.status !== "cancelled" &&
    // A run parked on awaited background work is not done yet, as apps/web's coordinator hears it.
    thread.status !== "waiting" &&
    !thread.hasPendingApproval;
  if (!completed) return null;
  // A run that ended on blocked tool calls alerts like a finished one, but asks for the user.
  return hasUnseenPermissionDenial({
    source: thread,
    latestRun: { completedAt: thread.latestRunCompletedAt },
    lastVisitedAt: thread.lastVisitedAt,
  })
    ? "input"
    : "completion";
};

type ThreadNotificationsMessage = typeof ThreadNotificationsMessage.Type;

export const ThreadNotificationsEvents = UiSchema.TaggedEnum({
  /** `sideChatOf` names the thread whose panel shows it as a tab. */
  RequestedOpenThread: { thread: ScopedThreadRef, sideChatOf: Schema.optional(ThreadId) },
});

const notificationTitle = (m: ReturnType<typeof messagesFor>, kind: ThreadNotificationKind) =>
  kind === "completion"
    ? m(msg("Thread completed"))
    : kind === "approval"
      ? m(msg("Approval needed"))
      : kind === "limited"
        ? m(msg("Usage limit reached"))
        : kind === "failed"
          ? m(msg("Thread failed"))
          : kind === "request"
            ? m(msg("Guest request"))
            : m(msg("Input needed"));

class ClearPending extends Command.Service<ClearPending>()("t3/ClearPendingNotifications", {
  args: {},
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      SystemNotifications,
      (notifications) => () => notifications.clearOnFocus.pipe(Effect.as(Component.noop)),
    ),
  );
}

/** apps/web's clearPending: closes every system notification, as turning them off does. */
class CloseAllNotifications extends Command.Service<CloseAllNotifications>()(
  "t3/CloseAllNotifications",
  { args: {}, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SystemNotifications,
      (notifications) => () => notifications.clearPending.pipe(Effect.as(Component.noop)),
    ),
  );
}

/**
 * apps/web's reconcileNativeNotifications: a Windows desktop notification for one of these loaded
 * `environments` stays while `visited` lists its thread (by `threadKey`, with its last visit)
 * unvisited since it showed, also one restored after a restart.
 */
export class ReconcileNativeNotifications extends Command.Service<ReconcileNativeNotifications>()(
  "t3/ReconcileNativeNotifications",
  {
    args: {
      environments: Schema.Array(EnvironmentId),
      visited: Schema.Record(Schema.String, Schema.NullOr(Schema.Number)),
    },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SystemNotifications,
      (notifications) =>
        ({ environments, visited }) =>
          notifications
            .reconcileNative(
              environments,
              new Map(
                Object.entries(visited).map(([key, at]) => [key, at ?? Number.NEGATIVE_INFINITY]),
              ),
            )
            .pipe(Effect.as(Component.noop)),
    ),
  );
}

/** apps/web's pruneRemovedEnvironments: notifications of environments no longer listed close. */
class PruneRemovedEnvironments extends Command.Service<PruneRemovedEnvironments>()(
  "t3/PruneRemovedEnvironments",
  {
    args: { active: Schema.Array(EnvironmentId), removed: Schema.Array(EnvironmentId) },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SystemNotifications,
      (notifications) =>
        ({ active, removed }) =>
          notifications.pruneEnvironments(active, removed).pipe(Effect.as(Component.noop)),
    ),
  );
}

class UnlockAudio extends Command.Service<UnlockAudio>()("t3/UnlockNotificationAudio", {
  args: {},
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      SystemNotifications,
      (notifications) => () => notifications.unlockAudio.pipe(Effect.as(Component.noop)),
    ),
  );
}

export class PlaySound extends Command.Service<PlaySound>()("t3/PlayNotificationSound", {
  args: { kind: Schema.Literals(["completion", "input"]) },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      SystemNotifications,
      (notifications) =>
        ({ kind }) =>
          notifications.playSound(kind).pipe(Effect.as(Component.noop)),
    ),
  );
}

export class CloseThreadNotification extends Command.Service<CloseThreadNotification>()(
  "t3/CloseThreadNotification",
  {
    args: {
      thread: ScopedThreadRef,
      /** Another client read the thread; `active` when it is the thread open here. */
      read: Schema.optional(Schema.Struct({ active: Schema.Boolean })),
    },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SystemNotifications,
      (notifications) =>
        ({ thread, read }) =>
          notifications
            .closeThread(
              threadNotificationTag(thread.environmentId, thread.threadId),
              read === undefined
                ? { _tag: "opened" }
                : {
                    _tag: "read",
                    shownHere:
                      (read.active && document.hasFocus()) || isPopoutFocused(threadKey(thread)),
                  },
            )
            .pipe(Effect.as(Component.noop)),
    ),
  );
}

// A toast only while the page is in view, where it would be seen.
export class CheckPageInView extends Command.Service<CheckPageInView>()("t3/CheckPageInView", {
  args: { notification: ThreadNotification },
  success: Schema.Union([ThreadNotificationsMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      SystemNotifications,
      (notifications) =>
        ({ notification }) =>
          // apps/web: a thread watched in its own focused window needs no toast or notification.
          isPopoutFocused(threadKey(notification.thread))
            ? Effect.succeed(Component.noop)
            : Effect.map(notifications.inBackground, (background) =>
                ThreadNotificationsMessage.CheckedPageInView({ notification, inView: !background }),
              ),
    ),
  );
}

// Settles when the notification is clicked (open its thread) or closed (nothing).
export class ShowSystemNotification extends Command.Service<ShowSystemNotification>()(
  "t3/ShowSystemNotification",
  {
    args: {
      thread: ScopedThreadRef,
      title: Schema.String,
      body: Schema.String,
      kind: ThreadNotificationKind,
      sideChatOf: Schema.optional(ThreadId),
      visitedAt: Schema.optional(Schema.String),
    },
    success: Schema.Union([ThreadNotificationsMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SystemNotifications,
      (notifications) =>
        ({ thread, title, body, kind, sideChatOf, visitedAt }) =>
          Effect.callback<ThreadNotificationsMessage | Component.Noop>((resume) => {
            const shown = notifications.show({
              title,
              body,
              tag: threadNotificationTag(thread.environmentId, thread.threadId),
              thread,
              sideChatOf,
              visitedAt,
              // Windows drops clicks after a toast moves into Notification Center.
              sticky: kind === "completion",
              onClick: () =>
                resume(
                  Effect.succeed(
                    ThreadNotificationsMessage.ClickedSystemNotification({
                      thread,
                      ...(sideChatOf === undefined ? {} : { sideChatOf }),
                    }),
                  ),
                ),
              onClose: () => resume(Effect.succeed(Component.noop)),
            });
            // A Windows desktop notification's click arrives through `activations`.
            if (shown !== "shown") resume(Effect.succeed(Component.noop));
          }),
    ),
  );
}

/**
 * apps/web's ThreadNotificationCoordinator: App's thread notifications become a sound, an
 * in-app toast while the page is in view, or a browser notification (with a favicon badge)
 * while it is not. A thread's toasts and notification close once that thread is open.
 */
const ThreadNotificationsDef = Html.component({
  name: "ThreadNotifications",
  props: Schema.Struct({
    /** The environments whose threads it hears about. */
    environments: Schema.Array(Schema.Struct({ environmentId: EnvironmentId })),
    activeThread: Schema.NullOr(ScopedThreadRef),
    /** The side chat in front of the open thread's panel, which the main window shows too. */
    shownSideChat: Schema.optional(Schema.NullOr(ScopedThreadRef)),
    /** Threads in their own window: the main window has only a placeholder for them. */
    poppedOut: Schema.optional(Schema.Array(ScopedThreadRef)),
    /** The sidebar filter's projects, as apps/web: other projects' threads stay quiet. */
    scopedProjects: Schema.NullOr(Schema.Array(ScopedProjectRef)),
    /** The environments the sidebar hides, whose threads stay quiet too, as apps/web. */
    excludedEnvironmentIds: Schema.optional(Schema.Array(EnvironmentId)),
    inAppNotifications: Schema.Boolean,
    notificationMode: NotificationMode,
    /**
     * Whether the saved settings loaded, until which `notificationMode` is only the default. Only
     * saved settings may close desktop notifications restored after a restart, as apps/web.
     */
    settingsLoaded: Schema.optional(Schema.Boolean),
    /** Sounds and system notifications skip finished turns; toasts are their own setting. */
    notificationsOnlyWhenNeeded: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({
    audioUnlocked: Schema.Boolean,
    /** The notification mode last applied; any change closes the system notifications. */
    appliedMode: Schema.NullOr(NotificationMode),
    /** The environments heard about last, so one no longer listed was removed. */
    watched: Schema.Array(EnvironmentId),
    /** Each listed thread at the last push, by `threadKey`. */
    seen: Schema.Record(Schema.String, SeenThread),
    /** Threads with an open toast, closed when the filter leaves their project. */
    toasted: Schema.Array(
      Schema.Struct({
        thread: ScopedThreadRef,
        projectId: ProjectId,
        /** A side chat's parent, part of its toast's id. */
        sideChatOf: Schema.optional(ThreadId),
        /** A tag filter now hides its thread, so it closes. */
        hidden: Schema.optional(Schema.Boolean),
      }),
    ),
  }),
  message: ThreadNotificationsMessage,
  events: ThreadNotificationsEvents,
  reads: { i18n: I18n, desktop: DesktopWindow },
  // Back starts the comparison over rather than replay what was seen.
  restore: (model) => ({ ...model, seen: {}, toasted: [] }),
  queries: {
    shells: {
      queryMany: LiveShells,
      args: ({ props }) => props.environments,
      restore: false,
      onChange: () => ThreadNotificationsMessage.ReceivedShells(),
    },
  },
});

/** apps/web's inSidebarScope: the sidebar shows the thread's environment and project. */
const inScope = (
  props: {
    readonly scopedProjects: ReadonlyArray<ScopedProjectRef> | null;
    readonly excludedEnvironmentIds?: ReadonlyArray<EnvironmentId> | undefined;
  },
  thread: Pick<ThreadItem, "environmentId" | "projectId">,
) =>
  !(props.excludedEnvironmentIds ?? []).includes(thread.environmentId) &&
  (props.scopedProjects === null ||
    props.scopedProjects.some(
      (ref) => ref.environmentId === thread.environmentId && ref.projectId === thread.projectId,
    ));

/** The threads the loaded shells list, as notifications see them, with the tag filter applied. */
const listedThreads = (
  queries: ReadonlyArray<{
    readonly args: { readonly environmentId: EnvironmentId };
    readonly result: AsyncResult.AsyncResult<ShellState, unknown>;
  }>,
) => {
  const shells = queries.flatMap(({ args, result }) =>
    AsyncResult.isSuccess(result) ? [[args.environmentId, result.value] as const] : [],
  );
  const filter = tagFilterOf(shells);
  // Side chats are no sidebar rows, yet a finished one notifies like any thread, as apps/web.
  const threads = shells.flatMap(([, shell]) => {
    const listed = [
      ...shell.threads,
      ...(shell.unlistedThreads ?? []).filter((thread) => thread.sideChatParentId !== undefined),
    ];
    return filter === null ? listed : listed.filter((thread) => tagFilterShows(filter, thread));
  });
  return { environments: shells.map(([environmentId]) => environmentId), filter, threads };
};

/**
 * Matches the desktop's notifications to the threads listed in the sidebar's scope: one whose
 * thread left (archived, filtered away) or was visited since closes, as apps/web.
 */
const reconcileNative = (
  props: Parameters<typeof inScope>[0],
  environments: ReadonlyArray<EnvironmentId>,
  threads: ReadonlyArray<ThreadItem>,
) =>
  ReconcileNativeNotifications.make({
    environments,
    visited: Object.fromEntries(
      threads
        .filter((thread) => inScope(props, thread))
        .map((thread) => [
          threadKey(threadRefOf(thread)),
          thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : null,
        ]),
    ),
  });

/** The sound and system notification mode for one alert: off for a finished turn when only needed. */
const alertModeFor = (
  props: {
    readonly notificationMode: NotificationMode;
    readonly notificationsOnlyWhenNeeded?: boolean | undefined;
  },
  kind: string,
): NotificationMode =>
  kind === "completion" &&
  !resolveThreadAlertKinds(props.notificationsOnlyWhenNeeded === true).notifyOnCompletion
    ? "off"
    : props.notificationMode;

/** Closes the thread's toasts and system notification. */
const closeThreadToasts = (thread: ScopedThreadRef) =>
  ThreadNotificationsDef.update(($) => {
    const side = $.model.toasted.find((entry) => sameThreadRef(entry.thread, thread))?.sideChatOf;
    return $.evolve({
      toasted: (toasted) => toasted.filter((entry) => !sameThreadRef(entry.thread, thread)),
    })
      .send(Toast.Owner, Toast.close(toastId("completion", thread, side)))
      .send(Toast.Owner, Toast.close(toastId("approval", thread, side)))
      .send(Toast.Owner, Toast.close(toastId("input", thread, side)))
      .send(Toast.Owner, Toast.close(toastId("failed", thread, side)))
      .send(Toast.Owner, Toast.close(toastId("limited", thread, side)))
      .send(Toast.Owner, Toast.close(toastId("request", thread, side)))
      .run(CloseThreadNotification.make({ thread }));
  });

export const ThreadNotificationsNoDeps = ThreadNotificationsDef.make({
  init: ($) =>
    $.set({ audioUnlocked: false, appliedMode: null, watched: [], seen: {}, toasted: [] }),
  update: {
    ReceivedShells: ($) => {
      const { environments, filter, threads } = listedThreads($.queries.shells);
      const seen: Record<string, SeenThread> = {};
      for (const thread of threads) {
        seen[threadKey(threadRefOf(thread))] = {
          approval: pendingRequestOf(thread) !== null,
          completedAt: thread.latestRunCompletedAt ?? null,
          failed: threadFailed(thread),
          guestMessages: thread.pendingGuestMessageCount ?? 0,
          visitedAt: thread.lastVisitedAt ?? null,
        };
      }
      const read = hasDesktopNotifications($.props.notificationMode)
        ? threads.flatMap((thread) => {
            const ref = threadRefOf(thread);
            const prev = $.model.seen[threadKey(ref)];
            return prev !== undefined && readSince(thread, prev)
              ? [
                  CloseThreadNotification.make({
                    thread: ref,
                    read: { active: sameThreadRef(ref, $.props.activeThread) },
                  }),
                ]
              : [];
          })
        : [];
      // A toast shown before the tag filter hid its thread closes; while hiding, so does one
      // whose thread left the live list (archived), which the filter cannot judge, as apps/web.
      const hides = (thread: ScopedThreadRef) =>
        filter !== null &&
        (filter.hidden.has(threadKey(thread)) || !filter.live.has(threadKey(thread)));
      const step = $.evolve({
        seen,
        toasted: (toasted) =>
          filter === null || !toasted.some((entry) => hides(entry.thread))
            ? toasted
            : toasted.map((entry) => (hides(entry.thread) ? { ...entry, hidden: true } : entry)),
      }).run(
        ...read,
        ...($.reads.desktop &&
        $.props.settingsLoaded !== false &&
        hasDesktopNotifications($.props.notificationMode)
          ? [reconcileNative($.props, environments, threads)]
          : []),
      );
      const enabled = $.props.inAppNotifications || $.props.notificationMode !== "off";
      if (!enabled || Object.keys($.model.seen).length === 0) return step;
      // Every thread, other than the open one, that newly finished or started waiting.
      const notifications = threads.flatMap((thread) => {
        const ref = threadRefOf(thread);
        const shownHere =
          (sameThreadRef(ref, $.props.activeThread) ||
            sameThreadRef(ref, $.props.shownSideChat ?? null)) &&
          !($.props.poppedOut ?? []).some((popped) => sameThreadRef(popped, ref));
        if (shownHere || !inScope($.props, thread)) {
          return [];
        }
        const prev = $.model.seen[threadKey(ref)];
        const kind = prev === undefined ? null : notificationKindOf(thread, prev);
        return kind === null
          ? []
          : [
              {
                thread: ref,
                projectId: thread.projectId,
                title: thread.title,
                kind,
                ...(thread.lastVisitedAt ? { visitedAt: thread.lastVisitedAt } : {}),
                ...(thread.sideChatParentId === undefined
                  ? {}
                  : { sideChatOf: thread.sideChatParentId }),
              },
            ];
      });
      return step.run(
        ...notifications.flatMap((notification) => [
          CheckPageInView.make({ notification }),
          ...(hasNotificationSound(alertModeFor($.props, notification.kind))
            ? [
                PlaySound.make({
                  kind: notification.kind === "completion" ? "completion" : "input",
                }),
              ]
            : []),
        ]),
      );
    },
    CheckedPageInView: ($, { notification, inView }) => {
      const m = messagesFor($.reads.i18n.locale);
      const title = notificationTitle(m, notification.kind);
      if ($.props.inAppNotifications && inView) {
        return $.evolve({
          toasted: (toasted) =>
            toasted.some((entry) => sameThreadRef(entry.thread, notification.thread))
              ? toasted
              : [
                  ...toasted,
                  {
                    thread: notification.thread,
                    projectId: notification.projectId,
                    ...(notification.sideChatOf === undefined
                      ? {}
                      : { sideChatOf: notification.sideChatOf }),
                  },
                ],
        }).send(
          Toast.Owner,
          Toast.add({
            id: toastId(notification.kind, notification.thread, notification.sideChatOf),
            variant:
              notification.kind === "completion"
                ? "success"
                : notification.kind === "failed"
                  ? "error"
                  : "warning",
            title,
            description: notification.title,
          }),
        );
      }
      return hasDesktopNotifications(alertModeFor($.props, notification.kind))
        ? $.run(
            ShowSystemNotification.make({
              thread: notification.thread,
              title,
              body: notification.title,
              kind: notification.kind,
              ...(notification.sideChatOf === undefined
                ? {}
                : { sideChatOf: notification.sideChatOf }),
              ...(notification.visitedAt === undefined
                ? {}
                : { visitedAt: notification.visitedAt }),
            }),
          )
        : $;
    },
    ClickedSystemNotification: ($, { thread, sideChatOf }) =>
      $.emit(
        ThreadNotificationsEvents.RequestedOpenThread({
          thread,
          ...(sideChatOf === undefined ? {} : { sideChatOf }),
        }),
      ),
    FocusedWindow: ($) => $.run(ClearPending.make({})),
    Interacted: ($) => $.evolve({ audioUnlocked: true }).run(UnlockAudio.make({})),
    OpenedThread: ($, { thread }) => $.combine(closeThreadToasts(thread)),
    LeftProjectScope: ($, { thread }) => $.combine(closeThreadToasts(thread)),
    HidThreadByTag: ($, { thread }) => $.combine(closeThreadToasts(thread)),
    // apps/web's applyMode: turning system notifications off, or any later change, closes them.
    AppliedNotificationMode: ($, { mode }) => {
      if (mode === $.model.appliedMode) return $;
      const close = $.model.appliedMode !== null || !hasDesktopNotifications(mode);
      const step = $.evolve({ appliedMode: mode });
      return close ? step.run(CloseAllNotifications.make({})) : step;
    },
    // A removed environment's notifications close, as apps/web; its toasts close below.
    ChangedEnvironments: ($, { environments }) =>
      $.evolve({ watched: environments }).run(
        PruneRemovedEnvironments.make({
          active: environments,
          removed: $.model.watched.filter((id) => !environments.includes(id)),
        }),
      ),
    // Ones shown before a restart close while notifications are off, else follow their threads.
    RestoredNativeNotifications: ($) => {
      if (!hasDesktopNotifications($.props.notificationMode)) {
        return $.run(CloseAllNotifications.make({}));
      }
      const { environments, threads } = listedThreads($.queries.shells);
      return $.run(reconcileNative($.props, environments, threads));
    },
  },
  subscriptions: ({ props, model }) => [
    Subscription.make(
      `environments:${props.environments.map(({ environmentId }) => environmentId).join(",")}`,
      Stream.make(
        ThreadNotificationsMessage.ChangedEnvironments({
          environments: props.environments.map(({ environmentId }) => environmentId),
        }),
      ),
    ),
    // A toast whose project or environment the sidebar filter leaves closes, as apps/web.
    ...model.toasted
      .filter(
        ({ thread, projectId }) =>
          !inScope(props, { environmentId: thread.environmentId, projectId }),
      )
      .map(({ thread }) =>
        Subscription.make(
          `left-scope:${threadKey(thread)}`,
          Stream.make(ThreadNotificationsMessage.LeftProjectScope({ thread })),
        ),
      ),
    // So does one whose environment was removed.
    ...model.toasted
      .filter(
        ({ thread }) =>
          !props.environments.some(({ environmentId }) => environmentId === thread.environmentId),
      )
      .map(({ thread }) =>
        Subscription.make(
          `removed-environment:${threadKey(thread)}`,
          Stream.make(ThreadNotificationsMessage.LeftProjectScope({ thread })),
        ),
      ),
    // So does one whose thread a tag filter now hides.
    ...model.toasted
      .filter(({ hidden }) => hidden === true)
      .map(({ thread }) =>
        Subscription.make(
          `tag-hidden:${threadKey(thread)}`,
          Stream.make(ThreadNotificationsMessage.HidThreadByTag({ thread })),
        ),
      ),
    props.activeThread !== null &&
      Subscription.make(
        `active:${threadKey(props.activeThread)}`,
        Stream.make(ThreadNotificationsMessage.OpenedThread({ thread: props.activeThread })),
      ),
    // So does a side chat brought to the front of the open thread's panel.
    props.shownSideChat != null &&
      Subscription.make(
        `side-chat:${threadKey(props.shownSideChat)}`,
        Stream.make(ThreadNotificationsMessage.OpenedThread({ thread: props.shownSideChat })),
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
    // Only saved settings decide notifications, so before they load the mode is no change.
    props.settingsLoaded !== false &&
      Subscription.make(
        `notification-mode:${props.notificationMode}`,
        Stream.make(
          ThreadNotificationsMessage.AppliedNotificationMode({ mode: props.notificationMode }),
        ),
      ),
    // Windows desktop notifications restored after a restart are matched to their threads.
    props.settingsLoaded !== false &&
      Subscription.make(
        "native-restored",
        Stream.unwrap(
          Effect.map(SystemNotifications, (notifications) =>
            notifications.restored.pipe(
              Stream.map(() => ThreadNotificationsMessage.RestoredNativeNotifications()),
            ),
          ),
        ),
      ),
    // A Windows desktop notification opens its thread, also one shown before this page loaded.
    isElectron &&
      Subscription.make(
        "native-activations",
        Stream.unwrap(
          Effect.map(SystemNotifications, (notifications) =>
            notifications.activations.pipe(
              Stream.map(({ environmentId, threadId, sideChatParentId }) =>
                ThreadNotificationsMessage.ClickedSystemNotification({
                  thread: { environmentId, threadId },
                  ...(sideChatParentId === null ? {} : { sideChatOf: sideChatParentId }),
                }),
              ),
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

export const ThreadNotifications = ThreadNotificationsNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      ClearPending.layer,
      CloseAllNotifications.layer,
      ReconcileNativeNotifications.layer,
      PruneRemovedEnvironments.layer,
      UnlockAudio.layer,
      PlaySound.layer,
      CloseThreadNotification.layer,
      CheckPageInView.layer,
      ShowSystemNotification.layer,
    ).pipe(Layer.provideMerge(SystemNotifications.layer)),
  ),
);
