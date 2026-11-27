// @effect-diagnostics nodeBuiltinImport:off - The deferred-close retention test forces garbage collection in Node.
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Electron from "electron";
import { beforeEach, expect, vi } from "vite-plus/test";

interface MockNotificationInstance {
  readonly options: Electron.NotificationConstructorOptions;
  readonly show: ReturnType<typeof vi.fn>;
  readonly close: ReturnType<typeof vi.fn>;
  readonly on: (event: string, listener: (...args: ReadonlyArray<unknown>) => void) => this;
  readonly emit: (event: string, ...args: ReadonlyArray<unknown>) => void;
}

const native = vi.hoisted(() => {
  const callLog: Array<string> = [];
  const notifications: Array<MockNotificationInstance> = [];
  const appListeners = new Map<string, (...args: ReadonlyArray<unknown>) => void>();
  let activationHandler: ((details: Electron.ActivationArguments) => void) | null = null;
  let constructError: Error | null = null;
  let showError: Error | null = null;

  const setToastActivatorCLSID = vi.fn((_clsid: string) => {
    callLog.push("setToastActivatorCLSID");
  });
  const isSupported = vi.fn(() => {
    callLog.push("Notification.isSupported");
    return true;
  });
  const handleActivation = vi.fn((callback: (details: Electron.ActivationArguments) => void) => {
    callLog.push("Notification.handleActivation");
    activationHandler = callback;
  });
  const getFocusedWindow = vi.fn(() => null as object | null);

  class MockNotification implements MockNotificationInstance {
    readonly options: Electron.NotificationConstructorOptions;
    readonly show: ReturnType<typeof vi.fn>;
    readonly close: ReturnType<typeof vi.fn>;
    private readonly listeners = new Map<
      string,
      Array<(...args: ReadonlyArray<unknown>) => void>
    >();

    constructor(options: Electron.NotificationConstructorOptions = {}) {
      if (constructError) {
        const error = constructError;
        constructError = null;
        throw error;
      }
      this.options = options;
      this.show = vi.fn(() => {
        if (showError) {
          const error = showError;
          showError = null;
          throw error;
        }
      });
      this.close = vi.fn();
      notifications.push(this);
    }

    on(event: string, listener: (...args: ReadonlyArray<unknown>) => void): this {
      const existing = this.listeners.get(event) ?? [];
      existing.push(listener);
      this.listeners.set(event, existing);
      return this;
    }

    emit(event: string, ...args: ReadonlyArray<unknown>): void {
      const listeners = this.listeners.get(event);
      if (listeners === undefined) {
        return;
      }
      for (const listener of listeners.slice()) {
        listener(...args);
      }
    }

    static isSupported = isSupported;
    static handleActivation = handleActivation;
  }

  return {
    callLog,
    notifications,
    appListeners,
    setToastActivatorCLSID,
    isSupported,
    handleActivation,
    getFocusedWindow,
    MockNotification,
    getActivationHandler: () => activationHandler,
    resetActivationHandler: () => {
      activationHandler = null;
    },
    setConstructError: (error: Error | null) => {
      constructError = error;
    },
    setShowError: (error: Error | null) => {
      showError = error;
    },
  };
});

vi.mock("electron", () => ({
  app: {
    setToastActivatorCLSID: native.setToastActivatorCLSID,
    on: (event: string, listener: (...args: ReadonlyArray<unknown>) => void) => {
      native.appListeners.set(event, listener);
    },
    removeListener: (event: string) => {
      native.appListeners.delete(event);
    },
  },
  BrowserWindow: {
    getFocusedWindow: native.getFocusedWindow,
  },
  Notification: native.MockNotification,
}));

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  DISMISS_THREAD_NOTIFICATION_CHANNEL,
  SHOW_THREAD_NOTIFICATION_CHANNEL,
  THREAD_NOTIFICATION_ACTIVATE_CHANNEL,
} from "../channels.ts";
import {
  buildWindowsThreadToastXml,
  installThreadNotification,
  parseWindowsThreadNotificationTag,
} from "./threadNotification.ts";

interface RecordedSpawn {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly extendEnv: boolean | undefined;
  readonly stdin: unknown;
  readonly stdout: unknown;
  readonly stderr: unknown;
}

interface RecordedReveal {
  readonly window: Electron.BrowserWindow;
  readonly options: { readonly forceWindowsForeground?: boolean } | undefined;
}

const sampleAlert = (
  overrides?: Partial<{
    environmentId: EnvironmentId;
    threadId: ThreadId;
    title: string;
    body: string;
    actionLabel: string;
  }>,
) => ({
  environmentId: overrides?.environmentId ?? EnvironmentId.make("env-1"),
  threadId: overrides?.threadId ?? ThreadId.make("thread-1"),
  title: overrides?.title ?? "Fix Windows notifications",
  body: overrides?.body ?? "Turn completed with summary.",
  actionLabel: overrides?.actionLabel ?? "Open thread",
});

const ipcEvent = { sender: { id: 1 } };

const makeHarness = Effect.fnUntraced(function* (options?: {
  readonly platform?: NodeJS.Platform;
  readonly appUserModelId?: string;
  readonly isDevelopment?: boolean;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly spawnExitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  readonly spawnError?: unknown;
}) {
  const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
  const spawns = yield* Queue.unbounded<RecordedSpawn>();
  const reveals = yield* Queue.unbounded<RecordedReveal>();
  const spawnedCommands: Array<RecordedSpawn> = [];
  const finalizedSpawns: Array<RecordedSpawn> = [];
  const callOrder: Array<string> = [];
  const sendMock = vi.fn((channel: string, payload: unknown) => {
    callOrder.push(`send:${channel}`);
    return payload;
  });
  const mainWindow = {
    id: 1,
    isDestroyed: vi.fn(() => false),
    webContents: { id: 1, send: sendMock },
  } as unknown as Electron.BrowserWindow;

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const standard = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly options: {
          readonly env?: Record<string, string>;
          readonly extendEnv?: boolean;
          readonly stdin?: unknown;
          readonly stdout?: unknown;
          readonly stderr?: unknown;
        };
      };
      const recorded: RecordedSpawn = {
        command: standard.command,
        args: standard.args,
        env: standard.options.env,
        extendEnv: standard.options.extendEnv,
        stdin: standard.options.stdin,
        stdout: standard.options.stdout,
        stderr: standard.options.stderr,
      };
      spawnedCommands.push(recorded);
      yield* Queue.offer(spawns, recorded);
      if (options?.spawnError !== undefined) {
        return yield* Effect.fail(options.spawnError as never);
      }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          finalizedSpawns.push(recorded);
        }),
      );
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(42),
        exitCode: options?.spawnExitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  const revealMock = vi.fn(
    (
      window: Electron.BrowserWindow,
      revealOptions?: { readonly forceWindowsForeground?: boolean },
    ) =>
      Effect.gen(function* () {
        callOrder.push("reveal");
        yield* Queue.offer(reveals, { window, options: revealOptions });
      }),
  );

  const layer = Layer.mergeAll(
    ElectronApp.layer,
    DesktopIpc.layerTest({
      handle: (channel, handler) => {
        handlers.set(channel, handler);
      },
      removeHandler: (channel) => {
        handlers.delete(channel);
      },
      on: vi.fn(),
      removeAllListeners: vi.fn(),
    }),
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      appUserModelId: options?.appUserModelId ?? "com.t3tools.t3code",
      isDevelopment: options?.isDevelopment ?? false,
    } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
    Layer.mock(ElectronWindow.ElectronWindow, {
      main: Effect.succeedSome(mainWindow),
      reveal: revealMock,
    }),
    Layer.succeed(HostProcess.Platform, options?.platform ?? "win32"),
    Layer.succeed(HostProcess.Environment, options?.hostEnv ?? { SystemRoot: "C:\\Windows" }),
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );

  const invokeShow = (payload: unknown) => {
    const handler = handlers.get(SHOW_THREAD_NOTIFICATION_CHANNEL);
    assert.isDefined(handler);
    return Promise.resolve(handler(ipcEvent, payload));
  };

  const invokeDismiss = (payload?: unknown) => {
    const handler = handlers.get(DISMISS_THREAD_NOTIFICATION_CHANNEL);
    assert.isDefined(handler);
    return Promise.resolve(handler(ipcEvent, payload));
  };

  return {
    layer,
    handlers,
    spawns,
    reveals,
    spawnedCommands,
    finalizedSpawns,
    callOrder,
    sendMock,
    revealMock,
    mainWindow,
    invokeShow,
    invokeDismiss,
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  native.callLog.length = 0;
  native.notifications.length = 0;
  native.appListeners.clear();
  native.resetActivationHandler();
  native.setConstructError(null);
  native.setShowError(null);
  native.isSupported.mockImplementation(() => {
    native.callLog.push("Notification.isSupported");
    return true;
  });
  native.getFocusedWindow.mockReturnValue(null);
});

describe("buildWindowsThreadToastXml", () => {
  it("escapes XML entities, strips invalid XML 1.0 control chars, and omits empty/control-only body", () => {
    const xml = buildWindowsThreadToastXml({
      id: "t3a-1",
      title: `A & <B> "C" 'D'\u0000\u0008\u000B\u000C\u001F\uFFFE\uFFFF\t\n\r`,
      body: `Line 1 <tag> & 'quote' "double"\u0007`,
      actionLabel: `Open & <view> "thread"`,
    });

    expect(xml).toContain(`launch="type=action&amp;action=0&amp;tag=t3a-1"`);
    expect(xml).toContain(`<text>A &amp; &lt;B&gt; &quot;C&quot; &apos;D&apos;\t\n\r</text>`);
    expect(xml).toContain(
      `<text>Line 1 &lt;tag&gt; &amp; &apos;quote&apos; &quot;double&quot;</text>`,
    );
    expect(xml).toContain(`<audio silent="true"/>`);
    expect(xml).toContain(
      `<actions><action activationType="foreground" arguments="type=action&amp;action=0&amp;tag=t3a-1" content="Open &amp; &lt;view&gt; &quot;thread&quot;"/></actions>`,
    );
    expect(xml).not.toContain(`scenario="reminder"`);
    expect(xml).not.toMatch(/Close|Dismiss/i);

    const noBodyXml = buildWindowsThreadToastXml({
      id: "t3a-2",
      title: "Title",
      body: "",
      actionLabel: "Open thread",
    });
    expect(noBodyXml.match(/<text>/g)).toHaveLength(1);

    const controlOnlyBodyXml = buildWindowsThreadToastXml({
      id: "t3a-3",
      title: "Title",
      body: "\u0000\u0007\u001F\uFFFE\uFFFF",
      actionLabel: "Open thread",
    });
    expect(controlOnlyBodyXml.match(/<text>/g)).toHaveLength(1);
  });

  it("preserves valid astral emoji surrogate pairs while stripping unpaired UTF-16 surrogates", () => {
    const loneHigh = "🚀".slice(0, 1);
    const loneLow = "🔧".slice(1);
    const xml = buildWindowsThreadToastXml({
      id: "t3a-emoji",
      title: `Ship 🚀${loneHigh}`,
      body: `${loneLow}Done 🎉 ${loneHigh}🚀 ${loneLow}${loneHigh}`,
      actionLabel: `Open 🚀${loneHigh}`,
    });

    expect(xml).toContain(`<text>Ship 🚀</text>`);
    expect(xml).toContain(`<text>Done 🎉 🚀 </text>`);
    expect(xml).toContain(`content="Open 🚀"`);

    for (const invalidBody of [loneHigh, loneLow, `${loneLow}${loneHigh}`]) {
      const surrogateOnlyBodyXml = buildWindowsThreadToastXml({
        id: "t3a-surrogate-only",
        title: "Title",
        body: invalidBody,
        actionLabel: "Open thread",
      });
      expect(surrogateOnlyBodyXml.match(/<text>/g)).toHaveLength(1);
    }
  });

  it("stays strictly below Windows 5120 UTF-8 byte cap at maximum escaped payload lengths", () => {
    const xml = buildWindowsThreadToastXml({
      id: "t3a-999999999999",
      title: '"'.repeat(200),
      body: '"'.repeat(350),
      actionLabel: '"'.repeat(64),
    });

    expect(Buffer.byteLength(xml, "utf8")).toBeLessThan(5_120);
  });
});

describe("parseWindowsThreadNotificationTag", () => {
  it("extracts trimmed tag parameter and returns null on empty, unrelated, or blank tags", () => {
    expect(parseWindowsThreadNotificationTag("type=action&action=0&tag=t3a-1")).toBe("t3a-1");
    expect(parseWindowsThreadNotificationTag("tag=t3a-42")).toBe("t3a-42");
    expect(parseWindowsThreadNotificationTag("type=action&tag= t3a-7 ")).toBe("t3a-7");

    expect(parseWindowsThreadNotificationTag("")).toBeNull();
    expect(parseWindowsThreadNotificationTag("   ")).toBeNull();
    expect(parseWindowsThreadNotificationTag("type=action&action=0")).toBeNull();
    expect(parseWindowsThreadNotificationTag("type=action&action=0&tag=")).toBeNull();
    expect(parseWindowsThreadNotificationTag("type=action&action=0&tag=%20%20")).toBeNull();
    expect(parseWindowsThreadNotificationTag("unrelated")).toBeNull();
  });
});

describe("installThreadNotification", () => {
  it.effect("registers deterministic CLSID before Notification.isSupported warmup per AUMID", () =>
    Effect.gen(function* () {
      const guidPattern = /^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$/i;

      const installWithAumid = (appUserModelId: string, isDevelopment = false) =>
        Effect.gen(function* () {
          native.callLog.length = 0;
          native.setToastActivatorCLSID.mockClear();
          const harness = yield* makeHarness({ appUserModelId, isDevelopment });
          yield* Effect.scoped(installThreadNotification()).pipe(Effect.provide(harness.layer));
          const clsid = native.setToastActivatorCLSID.mock.calls[0]?.[0];
          return { clsid, callLog: [...native.callLog] };
        });

      const prod = yield* installWithAumid("com.t3tools.t3code", false);
      const prodAgain = yield* installWithAumid("com.t3tools.t3code", false);
      const dev = yield* installWithAumid("com.t3tools.t3code.dev", true);
      const custom = yield* installWithAumid("com.example.custom.t3", false);
      const customAgain = yield* installWithAumid("com.example.custom.t3", false);

      assert.isDefined(prod.clsid);
      assert.isDefined(dev.clsid);
      assert.isDefined(custom.clsid);
      expect(prod.clsid).toMatch(guidPattern);
      expect(dev.clsid).toMatch(guidPattern);
      expect(custom.clsid).toMatch(guidPattern);
      expect(prod.clsid).toBe(prodAgain.clsid);
      expect(custom.clsid).toBe(customAgain.clsid);
      expect(prod.clsid).not.toBe(dev.clsid);
      expect(prod.clsid).not.toBe(custom.clsid);
      expect(dev.clsid).not.toBe(custom.clsid);

      expect(prod.callLog.indexOf("setToastActivatorCLSID")).toBeGreaterThanOrEqual(0);
      expect(prod.callLog.indexOf("Notification.isSupported")).toBeGreaterThan(
        prod.callLog.indexOf("setToastActivatorCLSID"),
      );
    }),
  );

  it.effect("rejects invalid IPC payloads via Effect Schema without showing a toast", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* installThreadNotification();
          for (const invalid of [
            { ...sampleAlert(), title: "" },
            { ...sampleAlert(), title: "a".repeat(201) },
            { ...sampleAlert(), body: "b".repeat(351) },
            { ...sampleAlert(), actionLabel: "" },
            { ...sampleAlert(), actionLabel: "c".repeat(65) },
            { environmentId: "env-1", title: "Missing threadId", body: "", actionLabel: "Open" },
          ]) {
            yield* Effect.promise(() => expect(harness.invokeShow(invalid)).rejects.toBeDefined());
          }
          yield* Effect.promise(() =>
            expect(harness.invokeDismiss({ reason: "bogus" })).rejects.toBeDefined(),
          );
          expect(native.notifications).toHaveLength(0);
        }),
      ).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("settles show asynchronously on show and settles unsupported on failed or throw", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* installThreadNotification();

          let firstResolved = false;
          const firstPromise = harness.invokeShow(sampleAlert()).then((result) => {
            firstResolved = true;
            return result;
          });
          yield* Effect.promise(() => Promise.resolve());
          expect(firstResolved).toBe(false);
          expect(native.notifications).toHaveLength(1);

          const first = native.notifications[0]!;
          expect(first.options.id).toBe("t3a-1");
          expect((first.options.id ?? "").length).toBeLessThanOrEqual(16);
          expect(first.options.silent).toBe(true);
          expect(first.options.toastXml).toContain("tag=t3a-1");
          expect(first.show).toHaveBeenCalledTimes(1);

          first.emit("show");
          expect(yield* Effect.promise(() => firstPromise)).toBe("shown");

          // Async 'failed' settles "unsupported" and spawns no PowerShell for the failed toast.
          const secondPromise = harness.invokeShow(
            sampleAlert({ threadId: ThreadId.make("thread-2") }),
          );
          // Drain the replacement cleanup for t3a-1.
          const firstCleanup = yield* Queue.take(harness.spawns);
          expect(firstCleanup.env?.T3_TOAST_TAG).toBe("t3a-1");

          const second = native.notifications[1]!;
          second.emit("failed", {}, "COM failed");
          expect(yield* Effect.promise(() => secondPromise)).toBe("unsupported");
          expect(harness.spawnedCommands).toHaveLength(1);

          // Synchronous throw on constructor or show settles "unsupported".
          native.setConstructError(new Error("ctor failed"));
          expect(
            yield* Effect.promise(() =>
              harness.invokeShow(sampleAlert({ threadId: ThreadId.make("thread-3") })),
            ),
          ).toBe("unsupported");

          native.setShowError(new Error("show failed"));
          expect(
            yield* Effect.promise(() =>
              harness.invokeShow(sampleAlert({ threadId: ThreadId.make("thread-4") })),
            ),
          ).toBe("unsupported");
        }),
      ).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "defers close and Action Center cleanup until show when replaced or focused pre-show",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* installThreadNotification();

            // Pre-show replacement: first settles "replaced", defers close until its 'show'.
            const firstPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-1") }),
            );
            const first = native.notifications[0]!;

            const secondPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-2") }),
            );
            const second = native.notifications[1]!;

            expect(yield* Effect.promise(() => firstPromise)).toBe("replaced");
            expect(first.close).not.toHaveBeenCalled();
            expect(harness.spawnedCommands).toHaveLength(0);

            first.emit("show");
            expect(first.close).toHaveBeenCalledTimes(1);
            const firstSpawn = yield* Queue.take(harness.spawns);
            expect(firstSpawn.command).toBe(
              "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
            );
            expect(firstSpawn.args.slice(0, 6)).toEqual([
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-WindowStyle",
              "Hidden",
              "-Command",
            ]);
            expect(firstSpawn.env).toEqual({
              T3_TOAST_TAG: "t3a-1",
              T3_TOAST_GROUP: "Notifications",
              T3_TOAST_AUMID: "com.t3tools.t3code",
            });
            expect(firstSpawn.extendEnv).toBe(true);

            // Second stays active and shows normally.
            second.emit("show");
            expect(yield* Effect.promise(() => secondPromise)).toBe("shown");
            expect(second.close).not.toHaveBeenCalled();

            // Pre-show focus: third settles "suppressed", defers close + cleanup until its 'show'.
            const thirdPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-3") }),
            );
            const secondSpawn = yield* Queue.take(harness.spawns);
            expect(secondSpawn.env?.T3_TOAST_TAG).toBe("t3a-2");

            const third = native.notifications[2]!;
            native.appListeners.get("browser-window-focus")!();

            expect(yield* Effect.promise(() => thirdPromise)).toBe("suppressed");
            expect(third.close).not.toHaveBeenCalled();
            expect(harness.spawnedCommands).toHaveLength(2);

            third.emit("show");
            expect(third.close).toHaveBeenCalledTimes(1);
            const thirdSpawn = yield* Queue.take(harness.spawns);
            expect(thirdSpawn.env?.T3_TOAST_TAG).toBe("t3a-3");
          }),
        ).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "retains pre-show deferred-close notifications across GC and releases them on terminal events or disposal",
    () =>
      Effect.gen(function* () {
        NodeV8.setFlagsFromString("--expose-gc");
        const gc = NodeVM.runInNewContext("gc") as () => void;
        const collectGarbage = Effect.promise(async () => {
          // Allow WeakRef creation/deref jobs to end before collecting.
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary, not a wait for time
          await NodeTimersPromises.setImmediate();
          gc();
        });
        const takeLastNotificationWeakRef = (): WeakRef<MockNotificationInstance> => {
          const instance = native.notifications.pop();
          assert.isDefined(instance);
          return new WeakRef(instance);
        };
        const emitOnRef = (
          ref: WeakRef<MockNotificationInstance>,
          event: string,
          ...args: ReadonlyArray<unknown>
        ): number => {
          const instance = ref.deref();
          assert.isDefined(instance);
          instance.emit(event, ...args);
          return instance.close.mock.calls.length;
        };

        const harness = yield* makeHarness();
        let fifthRef!: WeakRef<MockNotificationInstance>;
        let sixthRef!: WeakRef<MockNotificationInstance>;
        let sixthPromise!: Promise<unknown>;

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* installThreadNotification();

            // 1. Pre-show replacement retains the replaced instance across GC until 'show', then releases it.
            const firstPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-1") }),
            );
            const firstRef = takeLastNotificationWeakRef();
            const secondPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-2") }),
            );
            const secondRef = takeLastNotificationWeakRef();
            expect(yield* Effect.promise(() => firstPromise)).toBe("replaced");

            yield* collectGarbage;
            expect(emitOnRef(firstRef, "show")).toBe(1);
            expect((yield* Queue.take(harness.spawns)).env?.T3_TOAST_TAG).toBe("t3a-1");

            yield* collectGarbage;
            expect(firstRef.deref()).toBeUndefined();

            expect(emitOnRef(secondRef, "show")).toBe(0);
            expect(yield* Effect.promise(() => secondPromise)).toBe("shown");

            // 2. Pre-show replaced entry is released when 'failed' fires.
            const thirdPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-3") }),
            );
            yield* Queue.take(harness.spawns);
            const thirdRef = takeLastNotificationWeakRef();
            const fourthPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-4") }),
            );
            const fourthRef = takeLastNotificationWeakRef();
            expect(yield* Effect.promise(() => thirdPromise)).toBe("replaced");

            yield* collectGarbage;
            expect(emitOnRef(thirdRef, "failed", {}, "COM failed")).toBe(0);
            yield* collectGarbage;
            expect(thirdRef.deref()).toBeUndefined();

            // 3. Pre-show focus-dismissed entry superseded by explicit dismiss stays retained until non-timedOut 'close', then releases.
            native.appListeners.get("browser-window-focus")!();
            expect(yield* Effect.promise(() => fourthPromise)).toBe("suppressed");
            yield* Effect.promise(() => harness.invokeDismiss({ reason: "dismiss" }));

            yield* collectGarbage;
            expect(emitOnRef(fourthRef, "close", { reason: "userCanceled" })).toBe(0);
            yield* collectGarbage;
            expect(fourthRef.deref()).toBeUndefined();

            // 4. Pre-show pending-close entries are released when the scope is disposed.
            const fifthPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-5") }),
            );
            fifthRef = takeLastNotificationWeakRef();
            sixthPromise = harness.invokeShow(sampleAlert({ threadId: ThreadId.make("thread-6") }));
            sixthRef = takeLastNotificationWeakRef();
            expect(yield* Effect.promise(() => fifthPromise)).toBe("replaced");
          }),
        ).pipe(Effect.provide(harness.layer));

        expect(yield* Effect.promise(() => sixthPromise)).toBe("suppressed");
        yield* collectGarbage;
        expect(fifthRef.deref()).toBeUndefined();
        expect(sixthRef.deref()).toBeUndefined();
      }),
  );

  it.effect(
    "replaces a live shown toast, cleans up only the old tag, and ignores stale events",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* installThreadNotification();

            const firstPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-1") }),
            );
            const first = native.notifications[0]!;
            first.emit("show");
            expect(yield* Effect.promise(() => firstPromise)).toBe("shown");

            const secondPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-2") }),
            );
            const second = native.notifications[1]!;
            expect(first.close).toHaveBeenCalledTimes(1);
            const cleanup = yield* Queue.take(harness.spawns);
            expect(cleanup.env?.T3_TOAST_TAG).toBe("t3a-1");

            second.emit("show");
            expect(yield* Effect.promise(() => secondPromise)).toBe("shown");

            // Stale click, action, close, and handleActivation for t3a-1 must be ignored.
            first.emit("click");
            first.emit("action", { actionIndex: 0, selectionIndex: -1 }, 0, -1);
            first.emit("close", { reason: "userCanceled" });
            native.getActivationHandler()?.({
              type: "action",
              arguments: "type=action&action=0&tag=t3a-1",
            });

            expect(harness.sendMock).not.toHaveBeenCalled();
            expect(harness.revealMock).not.toHaveBeenCalled();
            expect(second.close).not.toHaveBeenCalled();

            // t3a-2 is still live and activates properly.
            native.getActivationHandler()?.({
              type: "action",
              arguments: "type=action&action=0&tag=t3a-2",
            });
            const reveal = yield* Queue.take(harness.reveals);
            expect(reveal.options).toEqual({ forceWindowsForeground: true });
            expect(harness.sendMock).toHaveBeenCalledWith(THREAD_NOTIFICATION_ACTIVATE_CHANNEL, {
              environmentId: EnvironmentId.make("env-1"),
              threadId: ThreadId.make("thread-2"),
            });
          }),
        ).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("clears a live toast on foreground focus without activating any thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* installThreadNotification();

          const promise = harness.invokeShow(sampleAlert());
          const toast = native.notifications[0]!;
          toast.emit("show");
          expect(yield* Effect.promise(() => promise)).toBe("shown");

          native.appListeners.get("browser-window-focus")!();
          expect(toast.close).toHaveBeenCalledTimes(1);
          const cleanup = yield* Queue.take(harness.spawns);
          expect(cleanup.env?.T3_TOAST_TAG).toBe("t3a-1");
          expect(harness.sendMock).not.toHaveBeenCalled();
          expect(harness.revealMock).not.toHaveBeenCalled();
        }),
      ).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "activates via handleActivation or instance click/action, sends before reveal, and deduplicates",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* installThreadNotification();

            // 1. handleActivation followed by duplicate click/action/handleActivation.
            const firstPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-1") }),
            );
            const first = native.notifications[0]!;
            first.emit("show");
            expect(yield* Effect.promise(() => firstPromise)).toBe("shown");

            native.getActivationHandler()?.({
              type: "action",
              arguments: "type=action&action=0&tag=t3a-1",
            });
            first.emit("click");
            first.emit("action", { actionIndex: 0, selectionIndex: -1 }, 0, -1);
            native.getActivationHandler()?.({
              type: "action",
              arguments: "type=action&action=0&tag=t3a-1",
            });

            const firstReveal = yield* Queue.take(harness.reveals);
            const firstCleanup = yield* Queue.take(harness.spawns);
            expect(firstCleanup.env?.T3_TOAST_TAG).toBe("t3a-1");
            expect(first.close).toHaveBeenCalledTimes(1);
            expect(firstReveal.window).toBe(harness.mainWindow);
            expect(firstReveal.options).toEqual({ forceWindowsForeground: true });
            expect(harness.sendMock).toHaveBeenCalledTimes(1);
            expect(harness.sendMock).toHaveBeenCalledWith(THREAD_NOTIFICATION_ACTIVATE_CHANNEL, {
              environmentId: EnvironmentId.make("env-1"),
              threadId: ThreadId.make("thread-1"),
            });
            expect(harness.callOrder).toEqual([
              `send:${THREAD_NOTIFICATION_ACTIVATE_CHANNEL}`,
              "reveal",
            ]);

            // 2. Instance 'action' followed by handleActivation deduplicates cleanly.
            harness.callOrder.length = 0;
            const secondPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-2") }),
            );
            const second = native.notifications[1]!;
            second.emit("show");
            expect(yield* Effect.promise(() => secondPromise)).toBe("shown");

            second.emit("action", { actionIndex: 0, selectionIndex: -1 }, 0, -1);
            native.getActivationHandler()?.({
              type: "action",
              arguments: "type=action&action=0&tag=t3a-2",
            });

            const secondReveal = yield* Queue.take(harness.reveals);
            yield* Queue.take(harness.spawns);
            expect(second.close).toHaveBeenCalledTimes(1);
            expect(secondReveal.options).toEqual({ forceWindowsForeground: true });
            expect(harness.sendMock).toHaveBeenCalledTimes(2);
            expect(harness.callOrder).toEqual([
              `send:${THREAD_NOTIFICATION_ACTIVATE_CHANNEL}`,
              "reveal",
            ]);

            // 3. Instance 'click' as primary trigger followed by handleActivation deduplicates cleanly.
            harness.callOrder.length = 0;
            const thirdPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-3") }),
            );
            const third = native.notifications[2]!;
            third.emit("show");
            expect(yield* Effect.promise(() => thirdPromise)).toBe("shown");

            third.emit("click");
            native.getActivationHandler()?.({
              type: "action",
              arguments: "type=action&action=0&tag=t3a-3",
            });

            const thirdReveal = yield* Queue.take(harness.reveals);
            yield* Queue.take(harness.spawns);
            expect(third.close).toHaveBeenCalledTimes(1);
            expect(thirdReveal.options).toEqual({ forceWindowsForeground: true });
            expect(harness.sendMock).toHaveBeenCalledTimes(3);
            expect(harness.sendMock).toHaveBeenLastCalledWith(
              THREAD_NOTIFICATION_ACTIVATE_CHANNEL,
              {
                environmentId: EnvironmentId.make("env-1"),
                threadId: ThreadId.make("thread-3"),
              },
            );
            expect(harness.callOrder).toEqual([
              `send:${THREAD_NOTIFICATION_ACTIVATE_CHANNEL}`,
              "reveal",
            ]);
          }),
        ).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "preserves lastFocusDismissed across focus-before-activation race and clears it on explicit dismiss",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* installThreadNotification();

            // Native focus + redundant renderer focus dismiss still allow in-flight activation.
            const firstPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-1") }),
            );
            const first = native.notifications[0]!;
            first.emit("show");
            expect(yield* Effect.promise(() => firstPromise)).toBe("shown");

            native.appListeners.get("browser-window-focus")!();
            first.emit("close", { reason: "applicationHidden" });
            yield* Effect.promise(() => harness.invokeDismiss({ reason: "focus" }));
            yield* Queue.take(harness.spawns);

            native.getActivationHandler()?.({
              type: "action",
              arguments: "type=action&action=0&tag=t3a-1",
            });
            const firstReveal = yield* Queue.take(harness.reveals);
            expect(firstReveal.options).toEqual({ forceWindowsForeground: true });
            expect(harness.sendMock).toHaveBeenCalledTimes(1);
            expect(harness.sendMock).toHaveBeenLastCalledWith(
              THREAD_NOTIFICATION_ACTIVATE_CHANNEL,
              {
                environmentId: EnvironmentId.make("env-1"),
                threadId: ThreadId.make("thread-1"),
              },
            );

            // Renderer dismiss({ reason: "focus" }) alone also allows in-flight activation.
            const secondPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-2") }),
            );
            const second = native.notifications[1]!;
            second.emit("show");
            expect(yield* Effect.promise(() => secondPromise)).toBe("shown");

            yield* Effect.promise(() => harness.invokeDismiss({ reason: "focus" }));
            yield* Queue.take(harness.spawns);

            native.getActivationHandler()?.({
              type: "action",
              arguments: "type=action&action=0&tag=t3a-2",
            });
            yield* Queue.take(harness.reveals);
            expect(harness.sendMock).toHaveBeenCalledTimes(2);
            expect(harness.sendMock).toHaveBeenLastCalledWith(
              THREAD_NOTIFICATION_ACTIVATE_CHANNEL,
              {
                environmentId: EnvironmentId.make("env-1"),
                threadId: ThreadId.make("thread-2"),
              },
            );

            // Explicit dismiss({ reason: "dismiss" }) supersedes lastFocusDismissed.
            const thirdPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-3") }),
            );
            const third = native.notifications[2]!;
            third.emit("show");
            expect(yield* Effect.promise(() => thirdPromise)).toBe("shown");

            native.appListeners.get("browser-window-focus")!();
            yield* Queue.take(harness.spawns);
            yield* Effect.promise(() => harness.invokeDismiss({ reason: "dismiss" }));

            native.getActivationHandler()?.({
              type: "action",
              arguments: "type=action&action=0&tag=t3a-3",
            });
            expect(harness.sendMock).toHaveBeenCalledTimes(2);
            expect(harness.revealMock).toHaveBeenCalledTimes(2);
          }),
        ).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "handles userCanceled without close/PowerShell and retains timedOut for native Action Center removal",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* installThreadNotification();

            // userCanceled (×) clears active without close(), without PowerShell, without activation.
            const firstPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-1") }),
            );
            const first = native.notifications[0]!;
            first.emit("show");
            expect(yield* Effect.promise(() => firstPromise)).toBe("shown");

            first.emit("close", { reason: "userCanceled" });
            expect(first.close).not.toHaveBeenCalled();
            expect(harness.spawnedCommands).toHaveLength(0);
            expect(harness.sendMock).not.toHaveBeenCalled();

            // Subsequent focus does nothing because userCanceled already cleared active.
            native.appListeners.get("browser-window-focus")!();
            expect(first.close).not.toHaveBeenCalled();
            expect(harness.spawnedCommands).toHaveLength(0);

            // timedOut keeps active without calling close() inside 'close'; focus closes natively without PowerShell.
            const secondPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-2") }),
            );
            const second = native.notifications[1]!;
            second.emit("show");
            expect(yield* Effect.promise(() => secondPromise)).toBe("shown");

            second.emit("close", { reason: "timedOut" });
            expect(second.close).not.toHaveBeenCalled();
            expect(harness.spawnedCommands).toHaveLength(0);

            native.appListeners.get("browser-window-focus")!();
            expect(second.close).toHaveBeenCalledTimes(1);
            expect(harness.spawnedCommands).toHaveLength(0);
            expect(harness.sendMock).not.toHaveBeenCalled();

            // Clicking a timedOut toast in Action Center activates it and closes natively without PowerShell.
            const thirdPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-3") }),
            );
            const third = native.notifications[2]!;
            third.emit("show");
            expect(yield* Effect.promise(() => thirdPromise)).toBe("shown");

            third.emit("close", { reason: "timedOut" });
            native.getActivationHandler()?.({
              type: "action",
              arguments: "type=action&action=0&tag=t3a-3",
            });
            const reveal = yield* Queue.take(harness.reveals);
            expect(reveal.options).toEqual({ forceWindowsForeground: true });
            expect(third.close).toHaveBeenCalledTimes(1);
            expect(harness.spawnedCommands).toHaveLength(0);
            expect(harness.sendMock).toHaveBeenCalledWith(THREAD_NOTIFICATION_ACTIVATE_CHANNEL, {
              environmentId: EnvironmentId.make("env-1"),
              threadId: ThreadId.make("thread-3"),
            });
          }),
        ).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "suppresses show while focused, cleans up on before-quit and scope disposal, and bounds Action Center timeout",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          spawnExitCode: Effect.never,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* installThreadNotification();

            // Show toast 1, then focus window before show toast 2 -> toast 2 suppresses and clears toast 1.
            const firstPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-1") }),
            );
            const first = native.notifications[0]!;
            first.emit("show");
            expect(yield* Effect.promise(() => firstPromise)).toBe("shown");

            native.getFocusedWindow.mockReturnValue({});
            expect(
              yield* Effect.promise(() =>
                harness.invokeShow(sampleAlert({ threadId: ThreadId.make("thread-2") })),
              ),
            ).toBe("suppressed");
            expect(native.notifications).toHaveLength(1);
            expect(first.close).toHaveBeenCalledTimes(1);
            yield* Queue.take(harness.spawns);
            // Hung Action Center spawn scope stays open at 4s and finalizes at the 5s timeout.
            expect(harness.finalizedSpawns).toHaveLength(0);
            yield* TestClock.adjust("4 seconds");
            expect(harness.finalizedSpawns).toHaveLength(0);
            yield* TestClock.adjust("1 second");
            expect(harness.finalizedSpawns.map((spawn) => spawn.env?.T3_TOAST_TAG)).toEqual([
              "t3a-1",
            ]);

            // Show toast 3 while unfocused, then before-quit closes it.
            native.getFocusedWindow.mockReturnValue(null);
            const thirdPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-3") }),
            );
            const third = native.notifications[1]!;
            third.emit("show");
            expect(yield* Effect.promise(() => thirdPromise)).toBe("shown");

            native.appListeners.get("before-quit")!();
            expect(third.close).toHaveBeenCalledTimes(1);
            yield* Queue.take(harness.spawns);

            // Show toast 4 and leave it live when scope closes -> closes synchronously without spawning PowerShell.
            const fourthPromise = harness.invokeShow(
              sampleAlert({ threadId: ThreadId.make("thread-4") }),
            );
            const fourth = native.notifications[2]!;
            fourth.emit("show");
            expect(yield* Effect.promise(() => fourthPromise)).toBe("shown");
          }),
        ).pipe(Effect.provide(harness.layer));

        const fourth = native.notifications[2]!;
        expect(fourth.close).toHaveBeenCalledTimes(1);
        expect(harness.spawnedCommands).toHaveLength(2);
        expect(harness.finalizedSpawns.map((spawn) => spawn.env?.T3_TOAST_TAG)).toEqual([
          "t3a-1",
          "t3a-2",
        ]);
        expect(native.appListeners.size).toBe(0);
        expect(harness.handlers.size).toBe(0);

        // Activation handler was replaced with a no-op on scope disposal.
        native.getActivationHandler()?.({
          type: "action",
          arguments: "type=action&action=0&tag=t3a-4",
        });
        expect(harness.sendMock).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "returns unsupported on darwin, linux, and win32 when Notification.isSupported is false",
    () =>
      Effect.gen(function* () {
        for (const platform of ["darwin", "linux"] as const) {
          vi.clearAllMocks();
          native.callLog.length = 0;
          native.notifications.length = 0;
          native.appListeners.clear();
          native.resetActivationHandler();

          const harness = yield* makeHarness({ platform });
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* installThreadNotification();
              expect(yield* Effect.promise(() => harness.invokeShow(sampleAlert()))).toBe(
                "unsupported",
              );
              expect(
                yield* Effect.promise(() => harness.invokeDismiss({ reason: "dismiss" })),
              ).toBeUndefined();
              expect(native.setToastActivatorCLSID).not.toHaveBeenCalled();
              expect(native.isSupported).not.toHaveBeenCalled();
              expect(native.handleActivation).not.toHaveBeenCalled();
              expect(native.appListeners.size).toBe(0);
              expect(native.notifications).toHaveLength(0);
            }),
          ).pipe(Effect.provide(harness.layer));
        }

        // win32 when Notification.isSupported() is false.
        vi.clearAllMocks();
        native.notifications.length = 0;
        native.isSupported.mockReturnValue(false);
        const winHarness = yield* makeHarness({ platform: "win32" });
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* installThreadNotification();
            expect(yield* Effect.promise(() => winHarness.invokeShow(sampleAlert()))).toBe(
              "unsupported",
            );
            expect(native.notifications).toHaveLength(0);
          }),
        ).pipe(Effect.provide(winHarness.layer));
      }),
  );
});
