import {
  DesktopNotificationTarget,
  type DesktopNotification,
  type DesktopThreadNotificationEvent,
} from "@t3tools/contracts/ipc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type * as Electron from "electron";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronNotification from "../electron/ElectronNotification.ts";
import { THREAD_NOTIFICATION_EVENT_CHANNEL } from "../ipc/channels.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

const PREFIX = "t3-thread-v1:";
const MAX_NOTIFICATIONS = 128;
const REDELIVERY_WINDOW_MS = 10_000;
const isTarget = Schema.is(DesktopNotificationTarget);

const xmlText = (value: string) =>
  value
    .toWellFormed()
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

function readActivation(arguments_: string): DesktopNotificationTarget | null {
  if (!arguments_.startsWith(PREFIX) || arguments_.length > 16_384) return null;
  const params = new URLSearchParams(arguments_.slice(PREFIX.length));
  const id = params.get("id");
  const environmentId = params.get("environment");
  const target = params.has("repository")
    ? {
        id,
        environmentId,
        reference: {
          projectId: params.get("project"),
          host: params.get("host") ?? undefined,
          repository: params.get("repository"),
          number: Number(params.get("number")),
        },
      }
    : {
        id,
        environmentId,
        threadId: params.get("thread"),
        sideChatParentId: params.get("parent"),
      };
  return isTarget(target) ? target : null;
}

function toTarget(input: DesktopNotification): DesktopNotificationTarget {
  const { id, environmentId } = input;
  return "reference" in input
    ? { id, environmentId, reference: input.reference }
    : { id, environmentId, threadId: input.threadId, sideChatParentId: input.sideChatParentId };
}

function launchArguments(target: DesktopNotificationTarget): string {
  const destination: Record<string, string> =
    "reference" in target
      ? {
          project: target.reference.projectId,
          repository: target.reference.repository,
          number: String(target.reference.number),
          ...(target.reference.host ? { host: target.reference.host } : {}),
        }
      : {
          thread: target.threadId,
          ...(target.sideChatParentId ? { parent: target.sideChatParentId } : {}),
        };
  return (
    PREFIX +
    new URLSearchParams({
      id: target.id,
      environment: target.environmentId,
      ...destination,
    }).toString()
  );
}

interface PendingNotification {
  readonly input: DesktopNotification;
  readonly notification: Electron.Notification;
  state: "sending" | "shown" | "failed";
}

export class DesktopThreadNotifications extends Context.Service<
  DesktopThreadNotifications,
  {
    readonly register: Effect.Effect<void, never, Scope.Scope>;
    readonly show: (input: DesktopNotification) => Effect.Effect<boolean>;
    readonly close: (id: string) => Effect.Effect<void>;
    readonly setRendererReady: (ready: boolean) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopThreadNotifications") {}

const { logWarning } = makeComponentLogger("desktop-thread-notifications");

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const windows = yield* ElectronWindow.ElectronWindow;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const app = yield* ElectronApp.ElectronApp;
  const notifications = yield* ElectronNotification.ElectronNotification;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const pending = new Map<string, PendingNotification>();
  const activated = new Set<string>();
  let queued: DesktopNotificationTarget | null = null;
  let delivered: { target: DesktopNotificationTarget; atMs: number } | null = null;
  let listening: Electron.WebContents | null = null;
  let detach: (() => void) | null = null;
  let quitting = false;

  const stopListening = () => {
    detach?.();
    detach = null;
    listening = null;
  };
  // A renderer can die after send() but before it shows the thread and closes the notification, and
  // recovery loads the home route. Redeliver only once, so a thread that crashes the renderer is not
  // reopened forever.
  const rendererGone = () => {
    if (delivered && performance.now() - delivered.atMs < REDELIVERY_WINDOW_MS) {
      queued ??= delivered.target;
    }
    stopListening();
  };
  // A crashed renderer's frame is disposed before "render-process-gone" fires, and send() then
  // drops the event without throwing.
  const liveRenderer = () => {
    if (listening && (listening.isDestroyed() || listening.mainFrame.isDestroyed())) {
      rendererGone();
    }
    return listening;
  };
  const remember = (id: string) => {
    activated.add(id);
    if (activated.size > MAX_NOTIFICATIONS) activated.delete(activated.values().next().value!);
  };
  const close = (id: string) => {
    for (const [tag, entry] of pending) {
      if (entry.input.id !== id) continue;
      pending.delete(tag);
      // Windows still posts a toast closed before its "show", and then nothing can withdraw it.
      if (entry.state === "shown") entry.notification.close();
      else if (entry.state === "sending")
        entry.notification.once("show", () => entry.notification.close());
    }
  };
  const send = (event: DesktopThreadNotificationEvent) =>
    listening?.send(THREAD_NOTIFICATION_EVENT_CHANNEL, event);
  const reportFailure = (entry: PendingNotification) => {
    if (pending.get(entry.input.tag) !== entry || !liveRenderer()) return;
    pending.delete(entry.input.tag);
    send({ type: "failed", notification: entry.input });
  };
  const flush = () => {
    if (!queued || !liveRenderer()) return;
    send({ type: "activated", target: queued });
    delivered = delivered?.target === queued ? null : { target: queued, atMs: performance.now() };
    queued = null;
  };
  const activate = (target: DesktopNotificationTarget) => {
    if (activated.has(target.id)) return;
    remember(target.id);
    close(target.id);
    queued = target;
    // A listening renderer raises the window that shows the thread, which can be a pop-out.
    if (liveRenderer()) {
      flush();
      return;
    }
    void runPromise(
      desktopWindow.activate.pipe(
        Effect.catchCause((cause) => logWarning("failed to focus the desktop window", { cause })),
      ),
    );
  };

  return DesktopThreadNotifications.of({
    register: Effect.gen(function* () {
      if (environment.platform !== "win32" || !(yield* notifications.isSupported)) return;
      yield* notifications.onActivation((details) => {
        if (details.type !== "click") return;
        const target = readActivation(details.arguments);
        if (target) activate(target);
      });
      yield* app.on("before-quit", () => {
        quitting = true;
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          stopListening();
          // Timed-out notices stay in Action Center and carry their own restart destination.
          pending.clear();
        }),
      );
    }),
    show: Effect.fn("DesktopThreadNotifications.show")(function* (input) {
      if (quitting || environment.platform !== "win32" || !(yield* notifications.isSupported)) {
        return false;
      }
      const replaced =
        pending.get(input.tag) ??
        (pending.size >= MAX_NOTIFICATIONS ? pending.values().next().value : undefined);
      if (replaced) {
        remember(replaced.input.id);
        close(replaced.input.id);
      }
      const target = toTarget(input);
      const notification = yield* notifications.create({
        // Windows closes a toast that reuses a shown toast's ID, so each gets its own.
        id: input.id,
        groupId: "t3-threads",
        timeoutType: "default",
        silent: true,
        toastXml: `<toast launch="${xmlText(launchArguments(target))}"><visual><binding template="ToastGeneric"><text>${xmlText(input.title)}</text><text>${xmlText(input.body)}</text></binding></visual><audio silent="true"/></toast>`,
      });
      const entry: PendingNotification = { input, notification, state: "sending" };
      pending.set(input.tag, entry);
      notification.once("show", () => {
        entry.state = "shown";
      });
      // WinRT can fail asynchronously after Show succeeds and Electron emits "show".
      notification.once("failed", () => {
        entry.state = "failed";
        reportFailure(entry);
      });
      // Live WinRT body clicks can bypass the activation handler; both paths share the id.
      notification.on("click", () => activate(target));
      notification.on("close", (event) => {
        if (event.reason === "timedOut") return;
        if (event.reason === "userCanceled") remember(target.id);
        if (pending.get(input.tag) === entry) pending.delete(input.tag);
      });
      notification.show();
      return true;
    }),
    close: Effect.fn("DesktopThreadNotifications.close")((id: string) =>
      Effect.sync(() => {
        if (delivered?.target.id === id) delivered = null;
        if (!quitting) close(id);
      }),
    ),
    setRendererReady: Effect.fn("DesktopThreadNotifications.setRendererReady")(function* (ready) {
      if (!ready) {
        stopListening();
        return;
      }
      const window = yield* windows.main;
      if (Option.isNone(window) || window.value.webContents.isDestroyed()) return;
      const contents = window.value.webContents;
      if (contents !== listening) {
        stopListening();
        listening = contents;
        if (pending.size > 0) {
          send({
            type: "restore",
            notifications: Array.from(pending.values()).flatMap(({ input }) =>
              "reference" in input
                ? []
                : [
                    {
                      id: input.id,
                      tag: input.tag,
                      environmentId: input.environmentId,
                      threadId: input.threadId,
                      visitedAtMs: input.visitedAtMs,
                    },
                  ],
            ),
          });
          for (const entry of pending.values()) {
            if (entry.state === "failed") reportFailure(entry);
          }
        }
        const onNavigation = (
          event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
        ) => {
          if (event.isMainFrame && !event.isSameDocument) stopListening();
        };
        contents.on("did-start-navigation", onNavigation);
        contents.on("render-process-gone", rendererGone);
        contents.once("destroyed", stopListening);
        detach = () => {
          contents.removeListener("did-start-navigation", onNavigation);
          contents.removeListener("render-process-gone", rendererGone);
          contents.removeListener("destroyed", stopListening);
        };
      }
      flush();
    }),
  });
});

export const layer = Layer.effect(DesktopThreadNotifications, make);
