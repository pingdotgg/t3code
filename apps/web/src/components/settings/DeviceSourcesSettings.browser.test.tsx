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

const deviceState = (statuses: Record<string, HostStatus>): DeviceServiceState => ({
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
});

function setup(
  environments: ReadonlyArray<{
    id: string;
    label: string;
    state: DeviceServiceState;
  }>,
) {
  testState.command.mockReset();
  testState.states.clear();
  testState.command.mockResolvedValue({ _tag: "Success", value: undefined });
  const scoped = environments.map((environment) => {
    testState.states.set(environment.id, environment.state);
    return {
      environmentId: EnvironmentId.make(environment.id),
      label: environment.label,
      displayUrl: "",
      connection: { phase: "connected" },
      serverConfig: {
        settings: { enableDeviceSupport: true, deviceHosts: [] },
      },
    };
  });
  testState.scope = {
    scope: { kind: "environments" },
    environments: scoped,
    connectedEnvironments: scoped,
    environment: scoped[0],
  };
}

const failed = (detail: string) => deviceState({ local: { status: "failed", detail } });

describe("DeviceSourcesSettings", () => {
  it("reveals each failed environment's error through Details when several are listed", async () => {
    setup([
      { id: "studio", label: "Mac Studio", state: failed("hub exited with code 1") },
      { id: "mini", label: "Mac Mini", state: failed("xcrun: not found") },
    ]);
    await using _screen = await render(
      <DeviceSourcesSettings supportsEas={false} supportsSimlock={false} />,
    );

    const studio = page.getByRole("status").filter({ hasText: "Mac Studio" });
    await expect.element(page.getByText("hub exited with code 1")).not.toBeInTheDocument();
    await userEvent.click(studio.getByRole("button", { name: "Details" }));
    await expect.element(page.getByText("hub exited with code 1")).toBeVisible();
  });
});
