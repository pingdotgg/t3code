import { EnvironmentId, type DeviceServiceState } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const testState = vi.hoisted(() => ({
  command: vi.fn(),
  clipboard: vi.fn(),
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
vi.mock(import("~/hooks/useCopyToClipboard"), async (original) => ({
  ...(await original()),
  useCopyToClipboard: (() => ({
    copyToClipboard: (value: string) => testState.clipboard(value),
    copyPngToClipboard: () => {},
    isCopied: false,
  })) as never,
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
  testState.clipboard.mockReset();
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
  it("lists several environments' issues in rows with copyable error details", async () => {
    setup([
      { id: "studio", label: "Mark's Mac Studio", state: failed("hub exited with code 1") },
      { id: "mini", label: "Mac Mini VQH0", state: failed("xcrun: not found") },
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

    const air = page.getByRole("listitem").filter({ hasText: "Mark's MacBook Air" });
    await expect.element(air.getByText("iOS list may be incomplete")).toBeVisible();
    await expect.element(air.getByRole("button", { name: "Details" })).toBeVisible();
    await expect.element(air.getByRole("button", { name: "Refresh" })).not.toBeInTheDocument();

    const studio = page.getByRole("listitem").filter({ hasText: "Mark's Mac Studio" });
    const mini = page.getByRole("listitem").filter({ hasText: "Mac Mini VQH0" });
    await expect.element(studio.getByText("Failed")).toBeVisible();
    await expect.element(page.getByText("hub exited with code 1")).not.toBeInTheDocument();
    const studioStatus = studio.getByText("Failed").element().getBoundingClientRect();
    const miniStatus = mini.getByText("Failed").element().getBoundingClientRect();
    expect(studioStatus.left).toBe(miniStatus.left);

    await userEvent.click(studio.getByRole("button", { name: "Details" }));
    await expect.element(page.getByText("hub exited with code 1")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Copy" }));
    expect(testState.clipboard).toHaveBeenCalledWith("hub exited with code 1");

    await userEvent.click(studio.getByRole("button", { name: "Refresh" }));
    expect(testState.command).toHaveBeenCalledWith({ environmentId: "studio", input: {} });
  });

  it("shows a single environment's error inline with its own Refresh", async () => {
    setup([{ id: "solo", label: "This Mac", state: failed("hub exited with code 1") }]);
    await using _screen = await render(
      <DeviceSourcesSettings supportsEas={false} supportsSimlock={false} />,
    );

    await expect.element(page.getByText("hub exited with code 1")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Details" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Refresh" }));
    expect(testState.command).toHaveBeenCalledWith({ environmentId: "solo", input: {} });
  });
});
