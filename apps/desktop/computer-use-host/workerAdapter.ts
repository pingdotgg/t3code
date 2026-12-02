// @effect-diagnostics nodeBuiltinImport:off -- Standalone Node adapter for the native worker.
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import {
  isComputerUseDenylisted as deniedTarget,
  type ComputerUseActionEffect,
  type ComputerUseTargetWindow,
} from "../../../packages/contracts/src/computerUse.ts";
import { HostFailure, type Element, type HostWorker } from "./session.ts";

const hostBundleId = "io.github.yaoshining.y3code.computer-use-host";
type WindowIdentity = [pid: number, processStartTimeMs: number, windowId: number, bundleId: string];

export interface NativeHost {
  inspect(
    pid: number,
  ):
    | { bundleId: string; appName: string; processStartTimeMs: number; parentPid: number }
    | undefined;
  windowOwner(windowId: number): Promise<number>;
  listWindows(): Promise<readonly Pick<ComputerUseTargetWindow, "pid" | "windowId" | "title">[]>;
  cancelAxActions(): void;
  children(): number[];
  terminateWorker(pid: number, processStartTimeMs: number): boolean;
  ax_snapshot(...target: WindowIdentity): Promise<readonly Element[] | undefined>;
  ax_press(...args: [...WindowIdentity, locator: unknown]): Promise<ComputerUseActionEffect>;
  ax_set_value(
    ...args: [...WindowIdentity, locator: unknown, text: string]
  ): Promise<ComputerUseActionEffect>;
}

interface Result {
  isError?: boolean;
  degraded?: boolean;
  structuredJson?: string;
  images?: readonly { mimeType: string; dataBase64: string }[];
}

interface Driver {
  callTool(method: string, input: string): Promise<Result>;
  shutdown(): Promise<void>;
  uniffiDestroy(): void;
}

export interface Sdk {
  CuaDriver: { createPrivateWorker(options: object): Driver };
  SessionPermissionMode: { Standard: number };
}

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};

const identityArgs = (target: ComputerUseTargetWindow): WindowIdentity => [
  target.pid,
  target.processStartTimeMs,
  target.windowId,
  target.bundleId,
];

export function spawnPrivateWorker(
  sdk: Sdk,
  native: NativeHost,
  hostPid: number,
  resources: string,
  runtimeDir: string,
): HostWorker {
  if (native.children().length !== 0) throw new HostFailure("UNAVAILABLE_HOST");
  const driver = sdk.CuaDriver.createPrivateWorker({
    binaryPath: NodePath.join(resources, "worker-launcher"),
    hostBundleId,
    startupTimeoutMs: 4000n,
    shutdownTimeoutMs: 700n,
    environment: Object.entries({
      HOME: runtimeDir,
      CUA_DRIVER_RS_HOME: runtimeDir,
      CUA_LOG: "off",
      CUA_TELEMETRY_ENABLED: "0",
      CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
      CUA_DRIVER_RS_UPDATE_CHECK: "0",
      CUA_DRIVER_DISABLE_SCREENCAPTURE: "1",
    }).map(([name, value]) => ({ name, value })),
    inheritStderr: false,
    configuredDriver: {
      claudeCodeCompatibility: false,
      authorization: {
        allowedModes: [sdk.SessionPermissionMode.Standard],
        compatibilityMode: sdk.SessionPermissionMode.Standard,
        unrestrictedAcknowledged: false,
        maxSessionTtlSeconds: 600n,
        maxIdleTtlSeconds: 120n,
      },
    },
  });
  const children = native.children();
  const pid = children[0];
  const identity = pid === undefined ? undefined : native.inspect(pid);
  const validWorker =
    children.length === 1 && identity?.parentPid === process.pid && identity.processStartTimeMs > 0;

  async function call(method: "check_permissions" | "get_window_state", params: object) {
    if (!validWorker) throw new HostFailure("UNAVAILABLE_HOST");
    const result = await driver.callTool(method, JSON.stringify(params));
    if (result.isError || result.degraded) throw new HostFailure("UNAVAILABLE_HOST");
    return {
      data: object(JSON.parse(result.structuredJson ?? "null") as unknown),
      images: result.images,
    };
  }

  async function verifyWindow(target: ComputerUseTargetWindow): Promise<boolean> {
    const live = native.inspect(target.pid);
    return (
      !!live &&
      live.processStartTimeMs === target.processStartTimeMs &&
      live.bundleId === target.bundleId &&
      !deniedTarget({ ...target, appName: live.appName }) &&
      (await native.windowOwner(target.windowId)) === target.pid
    );
  }

  return {
    verifyWindow,
    async checkPermissions() {
      const { data } = await call("check_permissions", { prompt: false });
      const source = object(data.source);
      if (source.responsible_bundle_id !== hostBundleId || source.responsible_pid !== hostPid) {
        throw new HostFailure("UNAVAILABLE_HOST");
      }
      return {
        accessibility: data.accessibility === true,
        screenRecording: data.screen_recording === true,
        responsibleBundleId: hostBundleId,
        responsiblePid: hostPid,
        // @effect-diagnostics-next-line globalDate:off -- The Node worker stamps the result outside the Effect runtime.
        checkedAt: new Date().toISOString(),
      };
    },
    async listWindows() {
      const targets = [];
      for (const window of await native.listWindows()) {
        const owner = native.inspect(window.pid);
        if (!owner?.bundleId || owner.processStartTimeMs <= 0) continue;
        targets.push({
          ...window,
          bundleId: owner.bundleId,
          processStartTimeMs: owner.processStartTimeMs,
          appName: owner.appName,
        });
      }
      return targets;
    },
    async observe(target, screenshot, signal) {
      const elements = await native.ax_snapshot(...identityArgs(target));
      signal.throwIfAborted();
      if (!elements) throw new HostFailure("STALE_TARGET");
      if (!screenshot) return { elements };
      const { data, images } = await call("get_window_state", {
        pid: target.pid,
        window_id: target.windowId,
        include_accessibility_tree: false,
        include_screenshot: true,
        max_dimension: 960,
      });
      if (data.pid !== target.pid || data.window_id !== target.windowId)
        throw new HostFailure("STALE_TARGET");
      const png = images?.[0];
      if (
        data.screenshot_frame_valid !== true ||
        images?.length !== 1 ||
        png?.mimeType !== "image/png" ||
        !png.dataBase64.startsWith("iVBORw0KGgo") ||
        png.dataBase64.length > 3_000_000
      )
        throw new HostFailure("UNAVAILABLE_HOST");
      return { elements, screenshotBase64: png.dataBase64 };
    },
    async prepareAction(action, element) {
      const args = identityArgs(action.params.target);
      return async (signal) => {
        signal.throwIfAborted();
        const cancel = () => native.cancelAxActions();
        signal.addEventListener("abort", cancel, { once: true });
        try {
          const outcome = await (action.method === "clickControl"
            ? native.ax_press(...args, element.token)
            : native.ax_set_value(...args, element.token, action.params.text));
          if (outcome === "refused") throw new HostFailure("UNSUPPORTED_BACKGROUND_ACTION");
          return outcome;
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      };
    },
    async stop() {
      const timer = new AbortController();
      const shutdown = driver.shutdown().catch(() => {});
      try {
        await Promise.race([
          shutdown,
          NodeTimersPromises.setTimeout(850, undefined, { signal: timer.signal }),
        ]);
      } finally {
        timer.abort();
      }
      const alive = () =>
        pid !== undefined &&
        identity !== undefined &&
        native.children().includes(pid) &&
        native.inspect(pid)?.processStartTimeMs === identity.processStartTimeMs;
      if (alive() && pid !== undefined && identity !== undefined)
        native.terminateWorker(pid, identity.processStartTimeMs);
      for (let attempt = 0; attempt < 40 && alive(); attempt++)
        await NodeTimersPromises.setTimeout(25);
      if (native.children().length !== 0) throw new HostFailure("UNAVAILABLE_HOST");
      await shutdown;
      driver.uniffiDestroy();
    },
  };
}
