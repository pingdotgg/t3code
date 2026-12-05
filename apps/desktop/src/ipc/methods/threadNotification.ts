import {
  DesktopThreadNotificationDismissSchema,
  DesktopThreadNotificationResultSchema,
  DesktopThreadNotificationSchema,
  type DesktopThreadNotificationActivation,
  type DesktopThreadNotificationResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  DISMISS_THREAD_NOTIFICATION_CHANNEL,
  SHOW_THREAD_NOTIFICATION_CHANNEL,
  THREAD_NOTIFICATION_ACTIVATE_CHANNEL,
} from "../channels.ts";

const PROD_APP_USER_MODEL_ID = "com.t3tools.t3code";
const DEV_APP_USER_MODEL_ID = "com.t3tools.t3code.dev";
const PROD_TOAST_ACTIVATOR_CLSID = "{A3D7F1E2-8C4B-4E9A-B6D1-2F8E4C7A9B01}";
const DEV_TOAST_ACTIVATOR_CLSID = "{B4E8A2F3-9D5C-4F0B-A7E2-3A9F5D8B0C02}";
const WINDOWS_TOAST_GROUP = "Notifications";
const ACTION_CENTER_REMOVE_TIMEOUT = "5 seconds";

const REMOVE_ACTION_CENTER_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "[Windows.UI.Notifications.ToastNotificationManager]::History.Remove($env:T3_TOAST_TAG, $env:T3_TOAST_GROUP, $env:T3_TOAST_AUMID)",
].join("\n");

class ThreadNotificationInteropError extends Schema.TaggedError<
  ThreadNotificationInteropError,
  { readonly brand: unique symbol }
>()("ThreadNotificationInteropError", {
  operation: Schema.Literals(["setToastActivatorCLSID", "handleActivation", "sendActivation"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Windows thread notification interop operation ${this.operation} failed.`;
  }
}

interface ActiveThreadNotification {
  readonly id: string;
  readonly token: number;
  readonly target: DesktopThreadNotificationActivation;
  readonly notification: Electron.Notification;
  shown: boolean;
  timedOut: boolean;
  pendingClose: boolean;
  closed: boolean;
  superseded: boolean;
  activated: boolean;
  readonly settleShow: (result: DesktopThreadNotificationResult) => void;
}

function stripInvalidXmlChars(value: string): string {
  let result = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[i]! + value[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      (code >= 0xdc00 && code <= 0xdfff) ||
      code === 0xfffe ||
      code === 0xffff
    ) {
      continue;
    }
    result += value[i]!;
  }
  return result;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function resolveWindowsToastActivatorClsid(appUserModelId: string): string {
  if (appUserModelId === PROD_APP_USER_MODEL_ID) {
    return PROD_TOAST_ACTIVATOR_CLSID;
  }
  if (appUserModelId === DEV_APP_USER_MODEL_ID) {
    return DEV_TOAST_ACTIVATOR_CLSID;
  }
  const seeds = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  for (let i = 0; i < appUserModelId.length; i += 1) {
    const code = appUserModelId.charCodeAt(i);
    for (let lane = 0; lane < seeds.length; lane += 1) {
      seeds[lane] = Math.imul((seeds[lane]! ^ (code + lane * 31)) >>> 0, 0x01000193) >>> 0;
    }
  }
  const bytes = new Uint8Array(16);
  for (let lane = 0; lane < 4; lane += 1) {
    let mixed = seeds[lane]!;
    mixed = Math.imul(mixed ^ (mixed >>> 16), 0x85ebca6b) >>> 0;
    mixed = Math.imul(mixed ^ (mixed >>> 13), 0xc2b2ae35) >>> 0;
    mixed = (mixed ^ (mixed >>> 16)) >>> 0;
    bytes[lane * 4] = (mixed >>> 24) & 0xff;
    bytes[lane * 4 + 1] = (mixed >>> 16) & 0xff;
    bytes[lane * 4 + 2] = (mixed >>> 8) & 0xff;
    bytes[lane * 4 + 3] = mixed & 0xff;
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join(
    "",
  );
  return `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}}`;
}

export function buildWindowsThreadToastXml({
  id,
  title,
  body,
  actionLabel,
}: {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly actionLabel: string;
}): string {
  const escapedId = escapeXml(stripInvalidXmlChars(id));
  const escapedTitle = escapeXml(stripInvalidXmlChars(title));
  const sanitizedBody = stripInvalidXmlChars(body);
  const bodyNode = sanitizedBody.length > 0 ? `<text>${escapeXml(sanitizedBody)}</text>` : "";
  const escapedActionLabel = escapeXml(stripInvalidXmlChars(actionLabel));

  return (
    `<toast scenario="reminder" launch="type=action&amp;action=0&amp;tag=${escapedId}">` +
    `<visual><binding template="ToastGeneric"><text>${escapedTitle}</text>${bodyNode}</binding></visual>` +
    `<audio silent="true"/>` +
    `<actions><action activationType="foreground" arguments="type=action&amp;action=0&amp;tag=${escapedId}" content="${escapedActionLabel}"/></actions>` +
    `</toast>`
  );
}

export function parseWindowsThreadNotificationTag(rawArguments: string): string | null {
  if (rawArguments.trim().length === 0) {
    return null;
  }
  const tag = new URLSearchParams(rawArguments).get("tag")?.trim();
  return tag && tag.length > 0 ? tag : null;
}

export const installThreadNotification = Effect.fn("desktop.ipc.installThreadNotification")(
  function* () {
    const ipc = yield* DesktopIpc.DesktopIpc;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const app = yield* ElectronApp.ElectronApp;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const platform = yield* HostProcess.Platform;
    const hostEnv = yield* HostProcess.Environment;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const context = yield* Effect.context<never>();
    const runSync = Effect.runSyncWith(context);
    const runFork = yield* FiberSet.makeRuntime<never, void, never>();

    let nextToken = 0;
    let disposed = false;
    let active: ActiveThreadNotification | null = null;
    let lastFocusDismissed: ActiveThreadNotification | null = null;
    const pendingCloseEntries = new Set<ActiveThreadNotification>();

    const logWarning = (message: string, details?: Record<string, unknown>): void => {
      runSync(
        details === undefined ? Effect.logWarning(message) : Effect.logWarning(message, details),
      );
    };

    const isNotificationSupported = (): boolean => {
      try {
        return Electron.Notification.isSupported();
      } catch (error) {
        logWarning("Failed to query Electron notification support", { error });
        return false;
      }
    };

    const removeFromActionCenter = Effect.fn(
      "desktop.ipc.threadNotification.removeFromActionCenter",
    )(function* (tag: string) {
      const root = hostEnv.SystemRoot ?? hostEnv.WINDIR;
      const executable = root
        ? `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
        : "powershell.exe";
      const command = ChildProcess.make(
        executable,
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-Command",
          REMOVE_ACTION_CENTER_TOAST_SCRIPT,
        ],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          env: {
            T3_TOAST_TAG: tag,
            T3_TOAST_GROUP: WINDOWS_TOAST_GROUP,
            T3_TOAST_AUMID: environment.appUserModelId,
          },
          extendEnv: true,
        },
      );
      const outcome = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(command);
          return yield* handle.exitCode;
        }),
      ).pipe(
        Effect.timeoutOption(ACTION_CENTER_REMOVE_TIMEOUT),
        Effect.map((exitCode) =>
          Option.isNone(exitCode)
            ? ({ _tag: "timedOut" } as const)
            : ({ _tag: "exited", exitCode: exitCode.value } as const),
        ),
        Effect.catch((error) => Effect.succeed({ _tag: "failed", error } as const)),
      );
      if (outcome._tag === "timedOut") {
        yield* Effect.logWarning(
          "Timed out removing Windows thread notification from Action Center",
          { tag },
        );
      } else if (outcome._tag === "failed") {
        yield* Effect.logWarning(
          "Failed to remove Windows thread notification from Action Center",
          { tag, error: outcome.error },
        );
      } else if (outcome.exitCode !== 0) {
        yield* Effect.logWarning(
          "PowerShell failed to remove Windows thread notification from Action Center",
          { tag, exitCode: outcome.exitCode },
        );
      }
    });

    const activateWindowForTarget = Effect.fn("desktop.ipc.threadNotification.activateWindow")(
      function* (target: DesktopThreadNotificationActivation) {
        const mainWindow = yield* electronWindow.main;
        if (Option.isNone(mainWindow) || mainWindow.value.isDestroyed()) {
          return;
        }
        yield* Effect.try({
          try: () => {
            mainWindow.value.webContents.send(THREAD_NOTIFICATION_ACTIVATE_CHANNEL, target);
          },
          catch: (cause) =>
            new ThreadNotificationInteropError({ operation: "sendActivation", cause }),
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Failed to forward Windows thread notification activation", {
              threadId: target.threadId,
              error: error.cause,
            }),
          ),
        );
        yield* electronWindow.reveal(mainWindow.value, { forceWindowsForeground: true }).pipe(
          Effect.catchDefect((defect) =>
            Effect.logWarning("Failed to reveal window for Windows thread notification", {
              threadId: target.threadId,
              defect,
            }),
          ),
        );
      },
    );

    const clearEntryReferences = (entry: ActiveThreadNotification): void => {
      if (active?.token === entry.token) {
        active = null;
      }
      if (lastFocusDismissed?.token === entry.token) {
        lastFocusDismissed = null;
      }
    };

    const closeNotificationSafely = (entry: ActiveThreadNotification): void => {
      try {
        entry.notification.close();
      } catch (error) {
        logWarning("Failed to close Windows thread notification", { tag: entry.id, error });
      }
    };

    const closeEntry = (entry: ActiveThreadNotification): void => {
      if (entry.closed) {
        return;
      }
      // Electron drops pre-'show' close calls and does not self-pin Notification across async Show().
      if (!entry.shown) {
        entry.pendingClose = true;
        if (!disposed) {
          pendingCloseEntries.add(entry);
        }
        return;
      }
      pendingCloseEntries.delete(entry);
      entry.closed = true;
      closeNotificationSafely(entry);
      if ((!entry.timedOut || entry.superseded) && !disposed) {
        runFork(removeFromActionCenter(entry.id));
      }
    };

    const supersedeEntry = (entry: ActiveThreadNotification): void => {
      entry.superseded = true;
      if (entry.timedOut && !disposed) {
        runFork(removeFromActionCenter(entry.id));
      }
    };

    const dismissCurrent = (
      mode: "focus" | "dismiss",
      settlement: "replaced" | "suppressed" = "suppressed",
    ): void => {
      if (mode === "focus") {
        if (!active) {
          return;
        }
        if (lastFocusDismissed) {
          supersedeEntry(lastFocusDismissed);
        }
        const previous = active;
        active = null;
        lastFocusDismissed = previous;
        previous.settleShow("suppressed");
        closeEntry(previous);
        return;
      }

      if (lastFocusDismissed) {
        supersedeEntry(lastFocusDismissed);
        lastFocusDismissed = null;
      }
      if (!active) {
        return;
      }
      const previous = active;
      active = null;
      previous.superseded = true;
      previous.settleShow(settlement);
      closeEntry(previous);
    };

    const activateEntry = (entry: ActiveThreadNotification): void => {
      if (entry.superseded || entry.activated || disposed) {
        return;
      }
      entry.activated = true;
      clearEntryReferences(entry);
      closeEntry(entry);
      runFork(activateWindowForTarget(entry.target));
    };

    const resetActivationHandlerSafely = (): void => {
      try {
        Electron.Notification.handleActivation?.(() => {});
      } catch (error) {
        logWarning("Failed to clear Windows thread notification activation handler", { error });
      }
    };

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        disposed = true;
        dismissCurrent("dismiss", "suppressed");
        pendingCloseEntries.clear();
        if (platform === "win32") {
          resetActivationHandlerSafely();
        }
      }),
    );

    if (platform === "win32") {
      // Set a stable CLSID before isSupported() warms Electron's WinRT presenter and COM activator.
      const clsid = resolveWindowsToastActivatorClsid(environment.appUserModelId);
      yield* Effect.try({
        try: () => {
          Electron.app.setToastActivatorCLSID?.(clsid);
        },
        catch: (cause) =>
          new ThreadNotificationInteropError({ operation: "setToastActivatorCLSID", cause }),
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to configure Windows toast activator CLSID", {
            error: error.cause,
          }),
        ),
      );
      isNotificationSupported();

      yield* Effect.try({
        try: () => {
          Electron.Notification.handleActivation?.((details) => {
            const tag = parseWindowsThreadNotificationTag(details.arguments ?? "");
            if (tag === null) {
              return;
            }
            const candidate =
              active?.id === tag
                ? active
                : lastFocusDismissed?.id === tag
                  ? lastFocusDismissed
                  : null;
            if (candidate !== null) {
              activateEntry(candidate);
            }
          });
        },
        catch: (cause) =>
          new ThreadNotificationInteropError({ operation: "handleActivation", cause }),
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to register Windows thread notification activation handler", {
            error: error.cause,
          }),
        ),
      );

      yield* app.on("browser-window-focus", () => {
        dismissCurrent("focus", "suppressed");
      });
      yield* app.on("before-quit", () => {
        dismissCurrent("dismiss", "suppressed");
      });
    }

    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: SHOW_THREAD_NOTIFICATION_CHANNEL,
        payload: DesktopThreadNotificationSchema,
        result: DesktopThreadNotificationResultSchema,
        handler: (input) =>
          Effect.suspend(() => {
            if (platform !== "win32" || !isNotificationSupported()) {
              return Effect.succeed("unsupported" as const);
            }
            if (Electron.BrowserWindow.getFocusedWindow()) {
              dismissCurrent("focus");
              return Effect.succeed("suppressed" as const);
            }
            dismissCurrent("dismiss", "replaced");

            const token = ++nextToken;
            const id = `t3a-${token}`;
            const toastXml = buildWindowsThreadToastXml({
              id,
              title: input.title,
              body: input.body,
              actionLabel: input.actionLabel,
            });

            return Effect.callback<DesktopThreadNotificationResult>((resume) => {
              let settled = false;
              const settleShow = (result: DesktopThreadNotificationResult): void => {
                if (settled) {
                  return;
                }
                settled = true;
                resume(Effect.succeed(result));
              };

              let notification: Electron.Notification;
              try {
                notification = new Electron.Notification({
                  id,
                  toastXml,
                  silent: true,
                });
              } catch (error) {
                logWarning("Failed to create Windows thread notification", { tag: id, error });
                settleShow("unsupported");
                return;
              }

              const entry: ActiveThreadNotification = {
                id,
                token,
                target: {
                  environmentId: input.environmentId,
                  threadId: input.threadId,
                },
                notification,
                shown: false,
                timedOut: false,
                pendingClose: false,
                closed: false,
                superseded: false,
                activated: false,
                settleShow,
              };

              notification.on("show", () => {
                entry.shown = true;
                pendingCloseEntries.delete(entry);
                if (entry.pendingClose) {
                  entry.pendingClose = false;
                  closeEntry(entry);
                  entry.settleShow("suppressed");
                  return;
                }
                entry.settleShow("shown");
              });

              notification.on("failed", (_event, error) => {
                logWarning("Windows thread notification failed to show", { tag: entry.id, error });
                entry.pendingClose = false;
                pendingCloseEntries.delete(entry);
                clearEntryReferences(entry);
                entry.closed = true;
                entry.settleShow("unsupported");
              });

              notification.on("click", () => {
                activateEntry(entry);
              });

              notification.on("action", () => {
                activateEntry(entry);
              });

              // Never call notification.close() synchronously inside Electron's 'close' callback.
              notification.on("close", (details) => {
                if (details?.reason === "timedOut") {
                  entry.timedOut = true;
                  return;
                }
                entry.pendingClose = false;
                pendingCloseEntries.delete(entry);
                entry.closed = true;
                entry.settleShow("suppressed");
                if (active?.token === entry.token) {
                  active = null;
                }
              });

              active = entry;

              try {
                notification.show();
              } catch (error) {
                logWarning("Failed to display Windows thread notification", {
                  tag: entry.id,
                  error,
                });
                entry.pendingClose = false;
                pendingCloseEntries.delete(entry);
                clearEntryReferences(entry);
                entry.closed = true;
                entry.settleShow("unsupported");
              }
            });
          }),
      }),
    );

    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: DISMISS_THREAD_NOTIFICATION_CHANNEL,
        payload: DesktopThreadNotificationDismissSchema,
        result: Schema.Void,
        handler: (input) =>
          Effect.sync(() => {
            if (platform !== "win32") {
              return;
            }
            dismissCurrent(input?.reason === "focus" ? "focus" : "dismiss", "suppressed");
          }),
      }),
    );
  },
);
