// @effect-diagnostics nodeBuiltinImport:off -- Main-process lifecycle and shutdown deadline.
import * as NodeCrypto from "node:crypto";
import * as NodeStream from "node:stream";
import * as NodeTimersPromises from "node:timers/promises";
import type {
  ComputerUseApproveRequestInput,
  ComputerUseDenyRequestInput,
  ComputerUseHostRequest,
  ComputerUseHostResponse,
  ComputerUsePermissionKind,
  ComputerUseSnapshot,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { COMPUTER_USE_CHANNELS } from "../ipc/channels.ts";
import { isHostStartupError, qualifyHost, startHost } from "./HostClient.ts";
import { unavailable } from "./PrivateChannel.ts";
import { connectServer, type DesktopMethod, type Params } from "./ServerControlClient.ts";

type Host = Awaited<ReturnType<typeof startHost>>;
type HostState = "idle" | "starting" | "ready" | "stopping" | "blocked-unconfirmed";

interface Run {
  readonly closeChannel: () => void;
  readonly signal: AbortController;
  server?: Awaited<ReturnType<typeof connectServer>>;
  host?: Host;
  hostSignal?: AbortController;
  startingHost?: Promise<void>;
  cancelStart?: () => void;
  retiringHost?: Promise<boolean>;
  disabling?: Promise<ComputerUseSnapshot>;
  enabling?: Promise<ComputerUseSnapshot>;
  closing?: Promise<void>;
  snapshot?: ComputerUseSnapshot;
}

const permissionUrls = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
} satisfies Record<ComputerUsePermissionKind, string>;

const stopUnconfirmed = () =>
  new Error(
    "Computer Use worker shutdown could not be verified. Check that the worker has exited, then restart Y3 Code.",
  );

const emptyState = {
  enabled: false,
  supported: false,
  unsupportedReason: null,
  hostConnected: false,
  supportsObserve: false,
  supportsControl: false,
  permissions: null,
  pendingRequest: null,
  activeGrant: null,
  stopPending: false,
  externalPairing: { activeCodeExpiresAt: null, activeConnections: [] },
} satisfies ComputerUseSnapshot;

type Qualification = Awaited<ReturnType<typeof qualifyHost>>;

export class Manager {
  private run: Run | undefined;
  private queue = Promise.resolve();
  private hostState: HostState = "idle";
  private hostGeneration = 0;
  private stopping: Promise<ComputerUseSnapshot> | undefined;
  private hostDiagnostic: string | null = null;
  private awaitingHostExit: Host | undefined;

  private get hostBlocked() {
    return this.hostState === "blocked-unconfirmed";
  }

  private isReady(run: Run) {
    return this.run === run && this.hostState === "ready" && !run.closing && !run.disabling;
  }
  private quitting = false;
  private enabled = false;

  private readonly qualification: Qualification;
  private readonly settings: {
    getEnabled: () => Promise<boolean>;
    setEnabled: (enabled: boolean) => Promise<void>;
  };
  private readonly publish: (snapshot: ComputerUseSnapshot) => void;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly drivers: {
    startHost: typeof startHost;
    connectServer: typeof connectServer;
  };

  constructor(
    qualification: Qualification,
    settings: Manager["settings"],
    publish: Manager["publish"],
    openExternal: Manager["openExternal"],
    drivers = { startHost, connectServer },
  ) {
    this.qualification = qualification;
    this.settings = settings;
    this.publish = publish;
    this.openExternal = openExternal;
    this.drivers = drivers;
  }

  getState(): ComputerUseSnapshot {
    const run = this.run;
    if (!this.qualification.bundle) {
      return { ...emptyState, unsupportedReason: this.qualification.reason ?? null };
    }
    const snapshot = run?.snapshot;
    if (run && snapshot?.hostConnected && this.isReady(run)) {
      return { ...snapshot, unsupportedReason: this.hostDiagnostic };
    }
    return {
      ...emptyState,
      supported: true,
      enabled: this.enabled,
      unsupportedReason: this.hostDiagnostic,
      stopPending: this.hostBlocked || this.hostState === "stopping",
    };
  }

  private emit() {
    this.publish(this.getState());
  }

  private serialize<A>(operation: () => Promise<A>): Promise<A> {
    const next = this.queue.then(operation);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  get backendFactory() {
    return this.qualification.bundle && !this.quitting ? () => this.prepareBackend() : undefined;
  }

  prepareBackend() {
    if (!this.qualification.bundle || this.quitting || this.run || this.hostBlocked) return;
    const [desktop, transport] = NodeStream.duplexPair();
    desktop.once("close", () => transport.destroy());
    transport.once("close", () => desktop.destroy());
    const run: Run = {
      closeChannel: () => {
        desktop.destroy();
        transport.destroy();
      },
      signal: new AbortController(),
    };
    this.run = run;
    let linking = false;
    return {
      transport,
      ready: () => {
        if (linking) return;
        linking = true;
        void this.serialize(async () => {
          if (run.closing || this.quitting) return;
          try {
            const server = await this.drivers.connectServer(desktop, run.signal.signal, {
              stateChanged: (snapshot) => {
                if (!this.isReady(run)) return;
                run.snapshot = snapshot;
                this.emit();
              },
              hostRequest: (request) => this.handleHostRequest(run, request),
              disconnected: () => void this.closeRun(run, false),
            });
            if (run.closing) return server.close();
            run.server = server;
            const enabled = await this.settings.getEnabled();
            if (run.closing || run.disabling) return;
            this.enabled = enabled;
            if (enabled && !this.stopping) await this.ensureHost(run);
            if (!run.closing && !run.disabling && !this.stopping) {
              await server.request("setEnabled", { enabled });
            }
            this.emit();
          } catch {
            if (!run.server) await this.closeRun(run, false);
            this.emit();
          }
        });
      },
      close: (serverAlive = true) => this.closeRun(run, serverAlive),
    };
  }

  private async handleHostRequest(run: Run, request: ComputerUseHostRequest) {
    const failed = {
      type: "response",
      id: request.id,
      method: request.method,
      outcome: { ok: false, code: "UNAVAILABLE_HOST" },
    } satisfies ComputerUseHostResponse;
    if (this.run !== run) return failed;
    const stoppingWorker = request.method === "stopAndResetWorker";
    const host = run.host;
    if (!host) {
      return stoppingWorker && !this.hostBlocked && (await run.retiringHost) !== false
        ? ({ ...failed, method: request.method, outcome: { ok: true, result: null } } as const)
        : failed;
    }
    if (this.hostBlocked || (!stoppingWorker && !this.isReady(run))) return failed;
    const generation = this.hostGeneration;
    const retireOnAck = stoppingWorker && this.stopping && this.hostState === "stopping";
    const response = await host.request(request).catch(() => failed);
    if (generation !== this.hostGeneration || run.host !== host || this.hostBlocked) return failed;
    if (!stoppingWorker && !this.isReady(run)) return failed;
    // Keep the server's Stop barrier pending until the acknowledged host process exits.
    if (retireOnAck && response.outcome.ok) {
      return (await this.retireHost(run)) ? response : failed;
    }
    return response;
  }

  private ensureHost(run: Run) {
    if (run.startingHost) return run.startingHost;
    if (this.isReady(run)) return Promise.resolve();
    const bundle = this.qualification.bundle;
    const server = run.server;
    if (
      !bundle ||
      !server ||
      run.closing ||
      run.disabling ||
      this.quitting ||
      this.hostBlocked ||
      run.host
    ) {
      return Promise.reject(unavailable());
    }
    const lifetime = new AbortController();
    const cancelled = Promise.withResolvers<undefined>();
    run.hostSignal = lifetime;
    run.cancelStart = () => {
      if (!run.host) lifetime.abort();
      cancelled.resolve(undefined);
    };
    this.hostState = "starting";
    this.hostDiagnostic = null;
    const start = async () => {
      for (let attempt = 0; ; attempt++) {
        if (lifetime.signal.aborted) throw unavailable();
        const generation = ++this.hostGeneration;
        const disconnect = () => {
          if (
            this.run !== run ||
            generation !== this.hostGeneration ||
            lifetime.signal.aborted ||
            this.hostBlocked
          )
            return;
          this.hostState = "blocked-unconfirmed";
          const host = run.host;
          delete run.snapshot;
          delete run.host;
          if (host)
            run.retiringHost = host.close().then(
              () => false,
              () => false,
            );
          void server.hostDisconnected().catch(() => undefined);
          this.emit();
        };
        let host: Host;
        try {
          host = await this.drivers.startHost(bundle, lifetime.signal, disconnect);
        } catch (error) {
          if (isHostStartupError(error)) {
            if (error.disposition === "retryable" && attempt === 0 && !lifetime.signal.aborted)
              continue;
            if (error.disposition === "blocked") this.hostState = "blocked-unconfirmed";
            if (error.disposition === "integrity" || error.disposition === "unprotected") {
              this.hostDiagnostic = error.message;
              throw error;
            }
          } else if (!lifetime.signal.aborted) {
            this.hostState = "blocked-unconfirmed";
          }
          throw unavailable();
        }
        if (this.hostBlocked) {
          await host.close();
          throw unavailable();
        }
        run.host = host;
        if (this.hostState !== "starting" || lifetime.signal.aborted) throw unavailable();
        try {
          const snapshot = await Promise.race([
            server.request("hostConnected", {
              supportsObserve: host.supportsObserve,
              supportsControl: host.supportsControl,
            }),
            cancelled.promise,
          ]);
          if (!snapshot || this.hostState !== "starting" || run.host !== host) throw unavailable();
          run.snapshot = snapshot;
          this.hostDiagnostic = host.diagnosticReason ?? null;
          this.hostState = "ready";
        } catch {
          if (!run.closing && !this.stopping && !run.disabling) void this.closeRun(run, false);
          throw unavailable();
        }
        return;
      }
    };
    run.startingHost = start().finally(() => {
      delete run.startingHost;
      delete run.cancelStart;
      if (this.hostState === "starting") this.hostState = "idle";
      this.emit();
    });
    return run.startingHost;
  }

  private async confirmHostExit(host: Host) {
    if (!host.stopAckReceived || !(await host.waitForExit().catch(() => false))) return false;
    if (this.awaitingHostExit === host) this.awaitingHostExit = undefined;
    return true;
  }

  private retireHost(run: Run): Promise<boolean> {
    const host = run.host;
    if (!host) return run.retiringHost ?? Promise.resolve(!this.hostBlocked);
    this.hostState = "stopping";
    this.awaitingHostExit = host;
    delete run.host;
    run.hostSignal?.abort();
    delete run.hostSignal;
    delete run.snapshot;
    run.retiringHost = host
      .close()
      .then(() => this.confirmHostExit(host))
      .catch(() => false)
      .then((confirmed) => {
        if (!confirmed) this.hostState = "blocked-unconfirmed";
        delete run.retiringHost;
        this.emit();
        return confirmed;
      });
    this.emit();
    return run.retiringHost;
  }

  private closeRun(run: Run, serverAlive: boolean) {
    if (run.closing) return run.closing;
    if (this.hostState === "starting" || run.host) this.hostState = "stopping";
    run.closing = Promise.resolve().then(async () => {
      const deadline = new AbortController();
      const withinDeadline = async (operation: Promise<boolean>) =>
        Promise.race([
          operation,
          NodeTimersPromises.setTimeout(1_500, false, { signal: deadline.signal }),
        ]);
      try {
        await run.startingHost?.catch(() => undefined);
        if (run.host) {
          const stoppedByServer =
            serverAlive &&
            run.server &&
            (await withinDeadline(
              run.server.hostDisconnected().then(
                () => true,
                () => false,
              ),
            ));
          if (run.host && (!stoppedByServer || !run.host.stopAckReceived)) {
            await withinDeadline(
              run.host
                .request({
                  type: "request",
                  id: NodeCrypto.randomUUID(),
                  method: "stopAndResetWorker",
                  params: { generation: Number.MAX_SAFE_INTEGER },
                })
                .then(
                  (response) => response.outcome.ok,
                  () => false,
                ),
            );
          }
        }
      } finally {
        deadline.abort();
        await this.retireHost(run);
        run.signal.abort();
        run.server?.close();
        run.closeChannel();
        if (this.run === run) this.run = undefined;
        if (!this.hostBlocked) this.hostState = "idle";
        this.emit();
      }
    });
    run.cancelStart?.();
    if (!serverAlive) run.closeChannel();
    this.emit();
    return run.closing;
  }

  async quit() {
    this.quitting = true;
    if (this.run) await this.closeRun(this.run, true);
  }

  private async request<M extends DesktopMethod>(method: M, params: Params<M>) {
    const run = this.run;
    if (!run?.server || !this.isReady(run) || this.quitting) throw unavailable();
    const generation = this.hostGeneration;
    const result = await run.server.request(method, params);
    if (!this.isReady(run) || generation !== this.hostGeneration) throw unavailable();
    return result;
  }

  setEnabled(enabled: boolean) {
    const run = this.run;
    if (!enabled) {
      if (run?.disabling) return run.disabling;
      this.enabled = false;
      const disabling = this.serialize(async () => {
        try {
          if (run?.server && !run.closing) {
            await run.server.request("setEnabled", { enabled: false });
            await this.retireHost(run);
            await run.server.hostDisconnected();
          }
        } catch {
          if (run) await this.closeRun(run, false);
        } finally {
          if (run) delete run.disabling;
          if (this.hostState === "stopping" && !run?.closing) this.hostState = "idle";
          this.emit();
        }
        await this.settings.setEnabled(false);
        return this.getState();
      });
      if (run) {
        run.disabling = disabling;
        if (run.host || run.startingHost) this.hostState = "stopping";
        run.cancelStart?.();
      }
      this.emit();
      return disabling;
    }
    if (run?.enabling && !run.disabling) return run.enabling;
    const enabling = this.serialize(async () => {
      if (!this.qualification.bundle) throw new Error("UNSUPPORTED_PLATFORM");
      if (!run?.server || run.closing || run.disabling || this.stopping || this.quitting)
        throw unavailable();
      const server = run.server;
      await this.ensureHost(run);
      const generation = this.hostGeneration;
      const previousSnapshot = run.snapshot;
      const snapshot = await server.request("setEnabled", { enabled: true });
      if (!this.isReady(run) || generation !== this.hostGeneration) throw unavailable();
      try {
        await this.settings.setEnabled(true);
      } catch {
        await this.closeRun(run, true);
        throw new Error("Could not save the Computer Use setting.");
      }
      if (!this.isReady(run)) throw unavailable();
      this.enabled = true;
      if (run.snapshot === previousSnapshot) run.snapshot = snapshot;
      this.emit();
      return this.getState();
    }).finally(() => {
      if (run?.enabling === enabling) delete run.enabling;
    });
    if (run) run.enabling = enabling;
    return enabling;
  }

  async refreshPermissions() {
    if (!this.qualification.bundle || !this.enabled) return this.getState();
    await this.request("refreshPermissions", null);
    return this.getState();
  }

  openPermissionSettings(kind: ComputerUsePermissionKind) {
    if (!this.qualification.bundle) throw new Error("UNSUPPORTED_PLATFORM");
    return this.openExternal(permissionUrls[kind]);
  }

  listEligibleWindows() {
    return this.request("listEligibleWindows", null);
  }

  approveRequest(input: ComputerUseApproveRequestInput) {
    return this.request("approveRequest", input);
  }

  denyRequest(input: ComputerUseDenyRequestInput) {
    return this.request("denyRequest", input);
  }

  stop() {
    if (this.stopping) return this.stopping;
    const run = this.run;
    const restart = this.hostState === "ready" || !!this.awaitingHostExit;
    const stopping = this.serialize(async () => {
      try {
        if (this.hostBlocked) {
          if (!this.awaitingHostExit?.stopAckReceived) throw stopUnconfirmed();
          if (!(await this.confirmHostExit(this.awaitingHostExit))) throw unavailable();
          this.hostState = "stopping";
        }
        if (run?.closing) await run.closing;
        if (run?.server && !run.closing) {
          await run.server.request("stop", null);
          if (!(await this.retireHost(run))) throw unavailable();
          await run.server.hostDisconnected();
        }
      } catch (error) {
        if (!this.hostBlocked && run) await this.closeRun(run, false);
        if (this.hostBlocked && !this.awaitingHostExit?.stopAckReceived) throw stopUnconfirmed();
        throw error;
      } finally {
        if (this.hostState === "stopping") this.hostState = "idle";
        this.emit();
      }
      if (restart && this.enabled && run && !run.closing && !run.disabling && !this.quitting) {
        await this.ensureHost(run).catch(() => undefined);
      }
      return this.getState();
    }).finally(() => {
      this.stopping = undefined;
    });
    this.stopping = stopping;
    if (run) {
      if (!this.hostBlocked) this.hostState = "stopping";
      run.cancelStart?.();
    }
    this.emit();
    return stopping;
  }

  mintExternalPairing() {
    return this.request("mintExternalPairing", null);
  }

  revokeExternalSession(sessionId: string) {
    return this.request("revokeExternalSession", { sessionId });
  }
}

// The primary process runner and trusted IPC share one Main-owned manager, installed before startup.
let installed: Manager | undefined;
export const getPrimaryChannelFactory = () => installed?.backendFactory;
export class DesktopComputerUse extends Context.Service<DesktopComputerUse, Manager>()(
  "@t3tools/desktop/computerUse/DesktopComputerUseManager/DesktopComputerUse",
) {}

export const layer = (
  onBeforeQuit: (listener: () => void) => () => void,
  openExternal: (url: string) => Promise<void>,
) =>
  Layer.effect(
    DesktopComputerUse,
    Effect.gen(function* () {
      const settings = yield* DesktopAppSettings.DesktopAppSettings;
      const preference = yield* DesktopAppSettings.DesktopComputerUsePreference;
      const context = yield* Effect.context<never>();
      const runPromise = Effect.runPromiseWith(context);
      const runSync = Effect.runSyncWith(context);
      const window = yield* ElectronWindow.ElectronWindow;
      const platform = yield* HostProcess.Platform;
      const arch = yield* HostProcess.Architecture;
      const qualification = yield* Effect.promise(() =>
        qualifyHost(platform, arch, process.execPath),
      );
      return yield* Effect.acquireRelease(
        Effect.sync(() => {
          const manager = new Manager(
            qualification,
            {
              getEnabled: () =>
                runPromise(Effect.map(settings.get, (value) => value.computerUseEnabled)),
              setEnabled: (enabled) =>
                runPromise(Effect.asVoid(preference.setEnabled(enabled))).catch(() => {
                  throw new Error("Could not save the Computer Use setting.");
                }),
            },
            (snapshot) => {
              const main = runSync(window.main);
              if (Option.isSome(main) && !main.value.webContents.isDestroyed()) {
                try {
                  main.value.webContents.send(COMPUTER_USE_CHANNELS.stateChanged, snapshot);
                } catch {}
              }
            },
            openExternal,
          );
          installed = manager;
          return { manager, removeQuit: onBeforeQuit(() => void manager.quit()) };
        }),
        ({ manager, removeQuit }) =>
          Effect.promise(async () => {
            removeQuit();
            if (installed === manager) installed = undefined;
            await manager.quit();
          }),
      ).pipe(Effect.map(({ manager }) => manager));
    }),
  );
