import { EnvironmentId, type DeviceDetail, type DeviceSummary } from "@t3tools/contracts";
import type { DeviceHubAccess } from "@t3tools/client-runtime/device/hub-access";
import type { AtomCommandConcurrency } from "@t3tools/client-runtime/state/runtime";
import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import type { Effect } from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { useEffect } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";

type Result =
  | { _tag: "Success"; value: DeviceDetail }
  | { _tag: "Failure"; cause: Cause.Cause<Error> };
const { read, action, subscribe } = vi.hoisted(() => ({
  read: vi.fn<() => Promise<Result>>(),
  action: vi.fn<() => Promise<Result>>(),
  subscribe:
    vi.fn<(_target: unknown, onChange: (app: { id: string } | null) => void) => () => void>(),
}));
// Stubs only the transport; the device atoms' real scheduler and lanes decide ordering.
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const runtime = await original();
  const Effects = await import("effect/Effect");
  const createEnvironmentRpcCommand = (
    _runtime: unknown,
    options: {
      readonly label: string;
      readonly scheduler?: {
        readonly schedule: (
          registry: AtomRegistry.AtomRegistry,
          concurrency: AtomCommandConcurrency<unknown>,
          input: unknown,
          effect: Effect<DeviceDetail, Error>,
        ) => Effect<DeviceDetail, Error>;
      };
      readonly concurrency?: AtomCommandConcurrency<unknown>;
    },
  ) => {
    const send = options.label === "environment-data:device:detail" ? read : action;
    const sent = Effects.promise(() => send()).pipe(
      Effects.flatMap((result) =>
        result._tag === "Success" ? Effects.succeed(result.value) : Effects.failCause(result.cause),
      ),
    );
    return {
      label: options.label,
      run: (registry: AtomRegistry.AtomRegistry, input: unknown) =>
        options.scheduler && options.concurrency
          ? options.scheduler.schedule(registry, options.concurrency, input, sent)
          : sent,
    };
  };
  return { ...runtime, createEnvironmentRpcCommand: createEnvironmentRpcCommand as never };
});
vi.mock(import("./deviceHubApi"), async (original) => ({
  ...(await original()),
  subscribeDeviceForeground: subscribe as never,
}));

import { deviceDetailReadAtom } from "~/state/device";
import { useDeviceControls, type DeviceControls } from "./useDeviceControls";

const offline = Cause.fail(new Error("Device offline"));
const device: DeviceSummary = {
  hostId: "remote",
  id: "phone",
  name: "Phone",
  platform: "ios",
  version: "iOS",
  booted: true,
  physical: false,
};
const snapshot = (appearance: "light" | "dark"): Result => ({
  _tag: "Success",
  value: {
    hostId: "remote",
    deviceId: "phone",
    settings: { appearance },
    foregroundApp: null,
    readAt: "2026-09-20T00:00:00Z",
  },
});
function deferred() {
  let resolve!: (value: Result) => void;
  const promise = new Promise<Result>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
let controls: DeviceControls;
const environmentId = EnvironmentId.make("environment");
function Probe({
  visible,
  access = null,
  target = device,
  followForeground = false,
}: {
  visible: boolean;
  access?: DeviceHubAccess | null;
  target?: DeviceSummary;
  followForeground?: boolean;
}) {
  const next = useDeviceControls({
    environmentId,
    device: target,
    access,
    visible,
    followForeground,
  });
  useEffect(() => {
    controls = next;
  }, [next]);
  return null;
}
function setup() {
  read.mockReset();
  action.mockReset();
  subscribe.mockReset();
  subscribe.mockReturnValue(() => {});
  read.mockResolvedValue(snapshot("light"));
  // No idle TTL, as in the app: hiding the panel ends its read.
  const registry = AtomRegistry.make();
  const view = (visible: boolean) => (
    <RegistryContext.Provider value={registry}>
      <Probe visible={visible} />
    </RegistryContext.Provider>
  );
  const readAtom = deviceDetailReadAtom({ environmentId, hostId: "remote", deviceId: "phone" });
  const hide = async (screen: { rerender: (element: React.ReactElement) => Promise<unknown> }) => {
    await screen.rerender(view(false));
    await vi.waitFor(() => expect(registry.getNodes().has(readAtom)).toBe(false));
  };
  return { view, hide };
}

it("serializes rapid actions and retains confirmed settings while pending or after failure", async () => {
  const { view } = setup();
  await using _screen = await render(view(true));
  await vi.waitFor(() => expect(controls.detail?.settings.appearance).toBe("light"));
  const response = deferred();
  action.mockReturnValueOnce(response.promise);
  let pending!: Promise<boolean>;
  await act(async () => {
    pending = controls.act({ type: "setAppearance", value: "dark" });
    expect(await controls.act({ type: "setAppearance", value: "light" })).toBe(false);
  });
  expect(action).toHaveBeenCalledOnce();
  expect(controls.disabled).toBe(true);
  expect(controls.detail?.settings.appearance).toBe("light");
  await act(async () => {
    response.resolve(snapshot("dark"));
    expect(await pending).toBe(true);
  });
  expect(controls.detail?.settings.appearance).toBe("dark");
  action.mockResolvedValueOnce({ _tag: "Failure", cause: offline });
  await act(async () => {
    expect(await controls.act({ type: "setAppearance", value: "light" })).toBe(false);
  });
  expect(controls.detail?.settings.appearance).toBe("dark");
  expect(controls.error).toBe("Device offline");
  expect(controls.disabled).toBe(false);
});

it("rereads an Android device while following its foreground app, keeping action errors and settings", async () => {
  setup();
  const android: DeviceSummary = { ...device, platform: "android" };
  const withApp = (id: string): Result => {
    const result = snapshot("light");
    return result._tag === "Success"
      ? { ...result, value: { ...result.value, foregroundApp: { id } } }
      : result;
  };
  read.mockResolvedValueOnce(withApp("com.first"));
  const registry = AtomRegistry.make();
  // Installed before mounting so the poll schedules on the fake clock.
  using _timers = fakeTimers();
  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <Probe visible target={android} followForeground />
    </RegistryContext.Provider>,
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(controls.foregroundApp?.id).toBe("com.first");
  action.mockResolvedValueOnce({ _tag: "Failure", cause: offline });
  await act(async () => {
    expect(await controls.act({ type: "setAppearance", value: "dark" })).toBe(false);
  });
  read.mockResolvedValueOnce(withApp("com.second"));
  await act(() => vi.advanceTimersByTimeAsync(3_000));
  expect(controls.foregroundApp?.id).toBe("com.second");
  expect(controls.error).toBe("Device offline");
  read.mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error("Read failed")) });
  await act(() => vi.advanceTimersByTimeAsync(3_000));
  expect(controls.foregroundApp?.id).toBe("com.second");
  expect(controls.error).toBe("Device offline");
});
