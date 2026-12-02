// @effect-diagnostics-next-line nodeBuiltinImport:off -- The host uses Node directly for private snapshot IDs.
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";
import {
  ComputerUseHostResponse,
  isComputerUseDenylisted as deniedTarget,
  isComputerUseSecureElement as secureElement,
  type ComputerUseHostRequest,
  type ComputerUseErrorCode,
  type ComputerUseActionEffect,
  type ComputerUseElementSummary,
  type ComputerUsePermissionsState,
  type ComputerUseTargetWindow,
} from "../../../packages/contracts/src/computerUse.ts";

import type { VerifiedMode } from "./peerAuth.ts";

// @effect-diagnostics-next-line extendsNativeError:off -- The host handles failures at its Promise-based wire boundary.
export class HostFailure extends Error {
  readonly code: ComputerUseErrorCode;

  constructor(code: ComputerUseErrorCode) {
    super(code);
    this.code = code;
  }
}

type Action = Extract<ComputerUseHostRequest, { method: "clickControl" | "enterText" }>;
export type Element = ComputerUseElementSummary & {
  readonly token: unknown;
  readonly value?: string;
};

export interface HostWorker {
  checkPermissions(): Promise<ComputerUsePermissionsState>;
  listWindows(): Promise<readonly ComputerUseTargetWindow[]>;
  verifyWindow(target: ComputerUseTargetWindow): Promise<boolean>;
  observe(
    target: ComputerUseTargetWindow,
    screenshot: boolean,
    signal: AbortSignal,
  ): Promise<{
    elements: readonly Element[];
    screenshotBase64?: string;
  }>;
  prepareAction(
    action: Action,
    element: Element,
  ): Promise<((signal: AbortSignal) => Promise<ComputerUseActionEffect>) | undefined>;
  stop(): Promise<void>;
}

const decodeResponse = Schema.decodeUnknownSync(ComputerUseHostResponse);
const sameTarget = (a: ComputerUseTargetWindow, b: ComputerUseTargetWindow) =>
  a.pid === b.pid &&
  a.processStartTimeMs === b.processStartTimeMs &&
  a.bundleId === b.bundleId &&
  a.windowId === b.windowId;

export class HostSession {
  private worker: HostWorker | undefined;
  private stopping: Promise<void> | undefined;
  private failed = false;
  private active: AbortController | undefined;
  private inFlightAction: Promise<ComputerUseActionEffect> | undefined;
  private currentGeneration = -1;
  private stoppedGeneration = -1;
  private snapshot:
    | {
        id: string;
        generation: number;
        target: ComputerUseTargetWindow;
        elements: ReadonlyMap<string, Element>;
      }
    | undefined;

  private readonly start: () => HostWorker;
  private readonly verifiedMode: VerifiedMode;

  constructor(start: () => HostWorker, verifiedMode: VerifiedMode = "developer-id") {
    this.start = start;
    this.verifiedMode = verifiedMode;
  }

  private get permissionsOnly() {
    return this.verifiedMode === "probe-only";
  }

  get supportsObserve() {
    return !this.permissionsOnly;
  }

  get supportsControl() {
    return !this.permissionsOnly;
  }

  ping(id: string) {
    return {
      type: "response",
      id,
      method: "ping",
      outcome: {
        ok: true,
        result: {
          pong: true,
          generation: Math.max(0, this.currentGeneration, this.stoppedGeneration),
          verifiedMode: this.verifiedMode,
        },
      },
    } as const satisfies ComputerUseHostResponse;
  }

  async respond(request: ComputerUseHostRequest): Promise<ComputerUseHostResponse> {
    if (request.method === "ping") return this.ping(request.id);
    const envelope = { type: "response", id: request.id, method: request.method } as const;
    try {
      const result = await this.execute(request);
      return decodeResponse({ ...envelope, outcome: { ok: true, result } });
    } catch (error) {
      return decodeResponse({
        ...envelope,
        outcome: {
          ok: false,
          code: error instanceof HostFailure ? error.code : "UNAVAILABLE_HOST",
        },
      });
    }
  }

  stop(generation: number): Promise<void> {
    this.stoppedGeneration = Math.max(this.stoppedGeneration, generation);
    if (this.currentGeneration > this.stoppedGeneration)
      return Promise.reject(new HostFailure("REVOKED_OR_STOPPED"));
    this.snapshot = undefined;
    this.active?.abort();
    this.active = undefined;
    if (this.stopping) return this.stopping;
    if (this.failed) return Promise.reject(new HostFailure("UNAVAILABLE_HOST"));
    const worker = this.worker;
    this.worker = undefined;
    if (!worker) return Promise.resolve();
    const drain = this.inFlightAction?.catch(() => {});
    this.stopping = Promise.resolve()
      .then(async () => {
        await drain;
        await worker.stop();
      })
      .catch(() => {
        this.failed = true;
        throw new HostFailure("UNAVAILABLE_HOST");
      })
      .finally(() => {
        this.stopping = undefined;
      });
    return this.stopping;
  }

  private assertCurrent(worker: HostWorker, generation?: number) {
    if (
      worker !== this.worker ||
      (generation !== undefined && generation <= this.stoppedGeneration)
    ) {
      throw new HostFailure("REVOKED_OR_STOPPED");
    }
  }

  private async execute(request: Exclude<ComputerUseHostRequest, { method: "ping" }>) {
    if (request.method === "stopAndResetWorker") {
      await this.stop(request.params.generation);
      return null;
    }
    const generation = request.params?.generation;
    if (
      generation !== undefined &&
      (generation <= this.stoppedGeneration || generation < this.currentGeneration)
    ) {
      throw new HostFailure("REVOKED_OR_STOPPED");
    }
    if (this.permissionsOnly && request.method !== "checkPermissions")
      throw new HostFailure("UNAVAILABLE_HOST");
    if (this.failed) throw new HostFailure("UNAVAILABLE_HOST");
    if (this.active || this.stopping) throw new HostFailure("BUSY_IN_FLIGHT");
    if (generation !== undefined && generation > this.currentGeneration) {
      this.currentGeneration = generation;
      this.snapshot = undefined;
    }
    const active = new AbortController();
    this.active = active;
    const revoked = new Promise<never>((_, reject) => {
      active.signal.addEventListener("abort", () => reject(new HostFailure("REVOKED_OR_STOPPED")), {
        once: true,
      });
    });
    try {
      return await Promise.race([this.executeCurrent(request, active.signal, generation), revoked]);
    } finally {
      if (this.active === active) this.active = undefined;
    }
  }

  private async executeCurrent(
    request: Exclude<ComputerUseHostRequest, { method: "stopAndResetWorker" | "ping" }>,
    signal: AbortSignal,
    generation?: number,
  ) {
    const worker = (this.worker ??= this.start());
    const permissions = await worker.checkPermissions();
    this.assertCurrent(worker, generation);
    if (request.method === "checkPermissions") return permissions;
    if (!permissions.accessibility || !permissions.screenRecording) {
      this.snapshot = undefined;
      throw new HostFailure("PERMISSION_DENIED");
    }
    if (request.method === "listWindows") {
      const candidates = await worker.listWindows();
      const windows = [];
      for (const target of candidates) {
        this.assertCurrent(worker);
        if (!deniedTarget(target) && (await worker.verifyWindow(target))) windows.push(target);
      }
      this.assertCurrent(worker);
      return windows;
    }
    const { target } = request.params;
    const requireWindow = async () => {
      if (deniedTarget(target)) throw new HostFailure("DENYLISTED_TARGET");
      if (!(await worker.verifyWindow(target))) throw new HostFailure("STALE_TARGET");
    };
    await requireWindow();
    this.assertCurrent(worker, generation);
    if (request.method === "getWindowState") {
      this.snapshot = undefined;
      const observed = await worker.observe(target, request.params.screenshot, signal);
      this.assertCurrent(worker, generation);
      await requireWindow();
      this.assertCurrent(worker, generation);
      const elements = observed.elements.filter((item) => !secureElement(item));
      const snapshotId = NodeCrypto.randomUUID();
      this.snapshot = {
        id: snapshotId,
        generation: request.params.generation,
        target,
        elements: new Map(elements.map((item) => [item.refId, item])),
      };
      return {
        snapshotId,
        target,
        elements: elements.map(({ token: _token, value: _value, ...element }) => element),
        ...(observed.screenshotBase64 === undefined
          ? {}
          : {
              screenshotBase64: observed.screenshotBase64,
              screenshotMimeType: "image/png",
            }),
      };
    }
    const snapshot = this.snapshot;
    const element = snapshot?.elements.get(request.params.refId);
    this.snapshot = undefined;
    if (
      !snapshot ||
      snapshot.id !== request.params.snapshotId ||
      snapshot.generation !== request.params.generation ||
      !sameTarget(snapshot.target, target) ||
      !element
    ) {
      throw new HostFailure("STALE_ELEMENT");
    }
    if (
      secureElement(element) ||
      !element.enabled ||
      (request.method === "clickControl"
        ? element.role !== "AXButton" || !element.actionNames.includes("AXPress")
        : !element.editable ||
          !["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].includes(element.role))
    ) {
      throw new HostFailure("UNSUPPORTED_BACKGROUND_ACTION");
    }
    const dispatch = await worker.prepareAction(request, element);
    this.assertCurrent(worker, generation);
    await requireWindow();
    if (!dispatch) throw new HostFailure("UNSUPPORTED_BACKGROUND_ACTION");
    this.assertCurrent(worker, generation);
    const inFlight = dispatch(signal);
    this.inFlightAction = inFlight;
    try {
      const outcome = await inFlight;
      this.assertCurrent(worker, generation);
      return outcome;
    } finally {
      if (this.inFlightAction === inFlight) this.inFlightAction = undefined;
    }
  }
}
