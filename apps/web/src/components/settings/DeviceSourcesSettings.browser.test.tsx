import { EnvironmentId, type DeviceServiceState } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const testState = vi.hoisted(() => ({
  command: vi.fn(),
  states: new Map<string, unknown>(),
  scope: null as unknown,
}));

vi.mock(import("~/state/device"), () => ({
  deviceEnvironment: {
    state: ({ environmentId }: { environmentId: string }) =>
      Atom.make(AsyncResult.success(testState.states.get(environmentId))),
  } as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => testState.command) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => testState.scope) as never,
}));
vi.mock(import("./useHostConnectionChecks"), () => ({
  useHostConnectionChecks: () => ({ checks: {}, testConnection: () => undefined }),
}));

import { DeviceSourcesSettings } from "./DeviceSourcesSettings";

type HostStatus = DeviceServiceState["hostStatuses"][string];

const deviceState = (
  statuses: Record<string, HostStatus>,
  extra: Partial<DeviceServiceState> = {},
): DeviceServiceState => ({
  hosts: Object.keys(statuses).map((id) => ({
    kind: id === "local" ? "local" : "ssh",
    id,
    label: id,
    platforms: [{ platform: "ios", available: true }],
    hubInstalled: true,
    agentDeviceInstalled: true,
  })),
  hostStatus: "ready",
  hostStatuses: statuses,
  devices: [],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/device-hub",
  revision: 1,
  ...extra,
});

function setup(
  environments: ReadonlyArray<{
    id: string;
    label: string;
    state: DeviceServiceState;
    deviceHosts?: ReadonlyArray<{ kind: "ssh"; id: string; label: string; target: string }>;
  }>,
) {
  testState.command.mockReset();
  testState.states.clear();
  const pending = new Map<string, () => void>();
  testState.command.mockImplementation(
    ({ environmentId }: { environmentId: string }) =>
      new Promise((resolve) =>
        pending.set(environmentId, () => resolve({ _tag: "Success", value: undefined })),
      ),
  );
  const scoped = environments.map((environment) => {
    testState.states.set(environment.id, environment.state);
    return {
      environmentId: EnvironmentId.make(environment.id),
      label: environment.label,
      displayUrl: "",
      connection: { phase: "connected" },
      serverConfig: {
        settings: { enableDeviceSupport: true, deviceHosts: environment.deviceHosts ?? [] },
      },
    };
  });
  testState.scope = {
    scope: { kind: "environments" },
    environments: scoped,
    connectedEnvironments: scoped,
    environment: scoped[0],
  };
  return {
    settle: (...ids: ReadonlyArray<string>) => {
      for (const id of ids.length > 0 ? ids : [...pending.keys()]) {
        pending.get(id)?.();
        pending.delete(id);
      }
    },
  };
}

const failed = (detail: string) => deviceState({ local: { status: "failed", detail } });
const issue = (label: string) => page.getByRole("status").filter({ hasText: label });

describe("DeviceSourcesSettings", () => {
  it("refreshes every failed environment from Refresh all and clears each one as it settles", async () => {
    const { settle } = setup([
      { id: "studio", label: "Mark's Mac Studio", state: failed("hub exited with code 1") },
      { id: "mini", label: "Mac Mini VQH0", state: failed("xcrun: not found") },
      { id: "dev-a", label: "dev-c6a2ab4f09", state: failed("spawn ENOENT") },
      { id: "dev-b", label: "dev-f66fee2c21", state: failed("spawn ENOENT") },
      {
        id: "air",
        label: "Mark's MacBook Air",
        state: deviceState({
          local: { status: "ready", incompletePlatforms: ["ios"], detail: "simctl timed out" },
        }),
      },
    ]);
    await using _screen = await render(
      <DeviceSourcesSettings supportsEas={false} supportsSimlock={false} />,
    );

    const refreshAll = page.getByRole("button", { name: "Refresh all" });
    await userEvent.click(refreshAll);

    expect(testState.command.mock.calls.map(([call]) => call)).toEqual([
      { environmentId: "studio", input: {} },
      { environmentId: "mini", input: {} },
      { environmentId: "dev-a", input: {} },
      { environmentId: "dev-b", input: {} },
    ]);
    await expect.element(refreshAll).toBeDisabled();
    await expect.element(issue("Mark's Mac Studio")).toMatchTextContent("Refreshing…");
    await expect
      .element(issue("Mark's Mac Studio").getByRole("button", { name: "Refresh" }))
      .toBeDisabled();
    await expect.element(issue("Mark's MacBook Air")).not.toMatchTextContent("Refreshing…");

    settle("studio");
    await expect.element(issue("Mark's Mac Studio")).toMatchTextContent("Failed");
    await expect
      .element(issue("Mark's Mac Studio").getByRole("button", { name: "Refresh" }))
      .toBeEnabled();
    await expect.element(issue("Mac Mini VQH0")).toMatchTextContent("Refreshing…");
    await expect
      .element(issue("Mac Mini VQH0").getByRole("button", { name: "Refresh" }))
      .toBeDisabled();
    await expect.element(refreshAll).toBeDisabled();

    settle();
    await expect.element(refreshAll).toBeEnabled();
    await expect.element(issue("Mac Mini VQH0")).toMatchTextContent("Failed");
  });

  it("offers no Refresh all when only one environment can be refreshed", async () => {
    setup([
      { id: "solo-a", label: "Mark's Mac Studio", state: failed("hub exited with code 1") },
      { id: "solo-b", label: "Mac Mini VQH0", state: deviceState({ local: { status: "ready" } }) },
    ]);
    await using _screen = await render(
      <DeviceSourcesSettings supportsEas={false} supportsSimlock={false} />,
    );

    await expect.element(issue("Mark's Mac Studio")).toMatchTextContent("Failed");
    await expect.element(page.getByRole("button", { name: "Refresh all" })).not.toBeInTheDocument();
  });

  it("retries a shared SSH host on every environment that cannot reach it", async () => {
    const host = { kind: "ssh" as const, id: "mac", label: "Build Mac", target: "build-mac" };
    const unreachable = deviceState(
      { local: { status: "ready" }, mac: { status: "failed", detail: "Connection refused" } },
      { supportsHostRetry: true },
    );
    setup([
      { id: "ssh-a", label: "Laptop", state: unreachable, deviceHosts: [host] },
      { id: "ssh-b", label: "Desktop", state: unreachable, deviceHosts: [host] },
    ]);
    await using _screen = await render(
      <DeviceSourcesSettings supportsEas={false} supportsSimlock={false} />,
    );

    await userEvent.click(page.getByRole("button", { name: "Retry all" }));
    expect(testState.command.mock.calls.map(([call]) => call)).toEqual([
      { environmentId: "ssh-a", input: { retryHostId: "mac" } },
      { environmentId: "ssh-b", input: { retryHostId: "mac" } },
    ]);
  });
});
