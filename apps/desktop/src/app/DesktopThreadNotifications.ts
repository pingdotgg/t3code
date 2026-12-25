import {
  DesktopThreadNotificationTarget,
  type DesktopThreadNotification,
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
import { THREAD_NOTIFICATION_ACTIVATED_CHANNEL } from "../ipc/channels.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

const PREFIX = "t3-thread-v1:";
const MAX_NOTIFICATIONS = 128;
const isTarget = Schema.is(DesktopThreadNotificationTarget);

const xmlText = (value: string) =>
  value
    .toWellFormed()
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

function readActivation(arguments_: string): DesktopThreadNotificationTarget | null {
  if (!arguments_.startsWith(PREFIX) || arguments_.length > 16_384) return null;
  const params = new URLSearchParams(arguments_.slice(PREFIX.length));
  const target = {
    id: params.get("id"),
    environmentId: params.get("environment"),
    threadId: params.get("thread"),
  };
  return isTarget(target) ? target : null;
}

interface PendingNotification {
  readonly target: DesktopThreadNotificationTarget;
  readonly notification: Electron.Notification;
  readonly settle: (shown: boolean) => void;
  shown: boolean;
}

export class DesktopThreadNotifications extends Context.Service<
  DesktopThreadNotifications,
  {
    readonly register: Effect.Effect<void, never, Scope.Scope>;
    readonly show: (input: DesktopThreadNotification) => Effect.Effect<boolean>;
    readonly close: (id: string | null) => Effect.Effect<void>;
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
  let queued: DesktopThreadNotificationTarget | null = null;
  let listening: Electron.WebContents | null = null;
  let detach: (() => void) | null = null;
  let quitting = false;

  const stopListening = () => {
    detach?.();
    detach = null;
    listening = null;
  };
  const remember = (id: string) => {
    activated.add(id);
    if (activated.size > MAX_NOTIFICATIONS) activated.delete(activated.values().next().value!);
  };
  const close = (id: string) => {
    for (const [tag, entry] of pending) {
      if (entry.target.id !== id) continue;
      pending.delete(tag);
      entry.settle(false);
      // Windows still posts a toast closed before its "show", and then nothing can withdraw it.
      if (entry.shown) entry.notification.close();
      else entry.notification.once("show", () => entry.notification.close());
    }
  };
  const flush = () => {
    if (!queued || !listening) return;
    listening.send(THREAD_NOTIFICATION_ACTIVATED_CHANNEL, queued);
    queued = null;
  };
  const activate = (target: DesktopThreadNotificationTarget) => {
    if (activated.has(target.id)) return;
    remember(target.id);
    close(target.id);
    queued = target;
    // A listening renderer raises the window that shows the thread, which can be a pop-out.
    if (listening) {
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
          for (const entry of pending.values()) entry.settle(false);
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
        remember(replaced.target.id);
        close(replaced.target.id);
      }
      const target = {
        id: input.id,
        environmentId: input.environmentId,
        threadId: input.threadId,
      };
      const launch =
        PREFIX +
        new URLSearchParams({
          id: target.id,
          environment: target.environmentId,
          thread: target.threadId,
        }).toString();
      const notification = yield* notifications.create({
        // Windows closes a toast that reuses a shown toast's ID, so each gets its own.
        id: input.id,
        groupId: "t3-threads",
        timeoutType: "default",
        silent: true,
        toastXml: `<toast launch="${xmlText(launch)}"><visual><binding template="ToastGeneric"><text>${xmlText(input.title)}</text><text>${xmlText(input.body)}</text></binding></visual><audio silent="true"/></toast>`,
      });
      return yield* Effect.callback<boolean>((resume) => {
        const settle = (shown: boolean) => resume(Effect.succeed(shown));
        const forget = () => {
          if (pending.get(input.tag)?.target.id === input.id) pending.delete(input.tag);
        };
        const entry: PendingNotification = { target, notification, settle, shown: false };
        pending.set(input.tag, entry);
        notification.once("show", () => {
          entry.shown = true;
          settle(true);
        });
        notification.once("failed", () => {
          forget();
          settle(false);
        });
        // Live WinRT body clicks can bypass the activation handler; both paths share the id.
        notification.on("click", () => activate(target));
        notification.on("close", (event) => {
          if (event.reason === "timedOut") return;
          if (event.reason === "userCanceled") remember(target.id);
          forget();
          settle(false);
        });
        notification.show();
      });
    }),
    close: Effect.fn("DesktopThreadNotifications.close")((id: string | null) =>
      Effect.sync(() => {
        if (quitting) return;
        if (id !== null) close(id);
        else for (const entry of pending.values()) close(entry.target.id);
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
        const onNavigation = (
          event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
        ) => {
          if (event.isMainFrame && !event.isSameDocument) stopListening();
        };
        contents.on("did-start-navigation", onNavigation);
        contents.on("render-process-gone", stopListening);
        contents.once("destroyed", stopListening);
        detach = () => {
          contents.removeListener("did-start-navigation", onNavigation);
          contents.removeListener("render-process-gone", stopListening);
          contents.removeListener("destroyed", stopListening);
        };
      }
      flush();
    }),
  });
});

export const layer = Layer.effect(DesktopThreadNotifications, make);
