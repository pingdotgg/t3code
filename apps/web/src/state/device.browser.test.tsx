import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DeviceServiceState } from "@t3tools/contracts/device";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useEffect } from "react";

import { act, render } from "../../test/render";
import {
  startAgentOpenedPreviews,
  resetDeviceSessionBaselinesForTests,
} from "../components/preview/agentOpenedPreviews";
import { usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { deviceEnvironment, useDeviceState } from "./device";

vi.mock(import("./presentation"), async (original) => ({
  ...(await original()),
  environmentSummaries: {
    ...(await original()).environmentSummaries,
    connectedEnvironmentIdsAtom: Atom.make([EnvironmentId.make("device-loading")]),
  },
}));
vi.mock(import("./server"), async (original) => ({
  ...(await original()),
  environmentServerConfigsAtom: Atom.make(
    new Map([
      [
        EnvironmentId.make("device-loading"),
        {
          settings: {
            enableDeviceSupport: true,
            enableAgentDeviceAccess: true,
          },
        } as never,
      ],
    ]),
  ),
}));
vi.mock(import("../hooks/useSettings"), () => ({
  getClientSettings: (() => ({ browserAutoShowFloatingPreview: true })) as never,
  useClientSettings: ((
    select: (settings: { browserAutoShowFloatingPreview: boolean }) => unknown,
  ) => select({ browserAutoShowFloatingPreview: true })) as never,
}));
vi.mock(import("./use-atom-command"), () => {
  const run = () => Promise.resolve({ _tag: "Success", value: {} });
  return { useAtomCommand: (() => run) as never };
});
vi.mock(import("../components/device/DeviceHostUpdates"), () => ({
  DeviceHostUpdates: () => null,
}));

it("baselines the first device snapshot without reopening dismissed devices", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const threadRef = {
    environmentId: EnvironmentId.make("device-loading"),
    threadId: ThreadId.make("thread"),
  };
  const threadKey = scopedThreadKey(threadRef);
  const snapshot: DeviceServiceState = {
    hosts: [],
    hostStatus: "ready",
    hostStatuses: {},
    devices: [
      {
        hostId: "local",
        id: "phone",
        platform: "ios",
        name: "Phone",
        version: "26",
        booted: true,
        physical: false,
      },
    ],
    sessions: [
      {
        threadId: threadRef.threadId,
        hostId: "local",
        deviceId: "phone",
        platform: "ios",
        openedAt: "2026-10-01T00:00:00Z",
      },
    ],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 1,
  };
  const registry = appAtomRegistry;
  resetDeviceSessionBaselinesForTests();
  using _baselines = { [Symbol.dispose]: resetDeviceSessionBaselinesForTests };
  const stateAtom = Atom.make<AsyncResult.AsyncResult<DeviceServiceState>>(AsyncResult.initial());
  using _subscription = vi.spyOn(deviceEnvironment, "state").mockReturnValue(stateAtom);
  using _store = {
    [Symbol.dispose]: () => usePreviewMiniPlayerStore.getState().removeThread(threadRef),
  };
  using _following = { [Symbol.dispose]: startAgentOpenedPreviews() };
  let loaded = false;
  function Probe() {
    const device = useDeviceState(threadRef.environmentId);
    useEffect(() => {
      loaded = device.loaded;
    }, [device.loaded]);
    return null;
  }
  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <Probe />
    </RegistryContext.Provider>,
  );
  const initiallyLoaded = loaded;
  await act(() => registry.set(stateAtom, AsyncResult.success(snapshot)));
  expect(usePreviewMiniPlayerStore.getState().byThreadKey[threadKey]).toBeUndefined();
  expect(initiallyLoaded).toBe(false);
  expect(loaded).toBe(true);

  await act(() => registry.set(stateAtom, AsyncResult.waiting(AsyncResult.success(snapshot))));
  expect(loaded).toBe(true);

  const nextDevice = { ...snapshot.devices[0]!, id: "tablet", name: "Tablet" };
  await act(() =>
    registry.set(
      stateAtom,
      AsyncResult.success({
        ...snapshot,
        devices: [...snapshot.devices, nextDevice],
        sessions: [...snapshot.sessions, { ...snapshot.sessions[0]!, deviceId: nextDevice.id }],
        revision: 2,
      }),
    ),
  );
  expect(usePreviewMiniPlayerStore.getState().byThreadKey[threadKey]?.source).toEqual({
    kind: "device",
    hostId: "local",
    deviceId: "tablet",
    platform: "ios",
    name: "Tablet",
  });
});
