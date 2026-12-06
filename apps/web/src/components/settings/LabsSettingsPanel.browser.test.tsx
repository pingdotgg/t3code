import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { LabsSettingsPanel } from "./LabsSettingsPanel";

const state = vi.hoisted(() => ({
  settings: undefined as unknown as typeof DEFAULT_SERVER_SETTINGS,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: (() => "local") as never,
  usePrimaryEnvironment: (() => ({ environmentId: "local", label: "Local" })) as never,
  useEnvironmentProviders: (() => new Map()) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() => new Map([["local", { managedPolicy: undefined }]])) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
  useEnvironmentsWithScope: (() => new Set(["local"])) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettingsAvailable: (() => true) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useOptionalSettingsScope: (() => settingsScope()) as never,
  useSettingsScope: (() => settingsScope()) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => vi.fn(),
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
}));

function settingsScope() {
  const environment = {
    environmentId: "local",
    label: "Local",
    serverConfig: {
      settings: state.settings,
      environment: {
        platform: { os: "darwin", machine: "laptop" },
        capabilities: { agentFeedback: true },
      },
    },
  };
  return {
    groups: [],
    search: {},
    singleEnvironment: true,
    selectScope: vi.fn(),
    scope: { kind: "all", environmentIds: ["local"], members: [] },
    environment,
    environments: [environment],
    connectedEnvironments: [environment],
    targets: [
      {
        environmentId: "local",
        label: "Local",
        projectId: null,
        settings: state.settings,
        sources: {},
      },
    ],
    target: null,
  };
}

describe("LabsSettingsPanel agent feedback value source popover", () => {
  it("shows the picker labels, not the stored mode ids", async () => {
    state.settings = { ...DEFAULT_SERVER_SETTINGS, agentFeedback: { mode: "on-request" } };
    await using screen = await render(<LabsSettingsPanel />);
    void screen;

    const row = document.getElementById("agent-feedback");
    expect(row).not.toBeNull();
    const trigger = row!.querySelector<HTMLButtonElement>(
      'button[aria-label$="Show where this value comes from"]',
    );
    expect(trigger).not.toBeNull();
    trigger!.click();

    const layers = page.getByRole("listitem").filter({ hasText: /Environment|Default/ });
    await expect.element(layers.first()).toBeInTheDocument();
    const rows = layers.elements().map((layer) => layer.textContent);
    expect(rows).toEqual(["EnvironmentWhen I ask", "DefaultOff"]);
  });
});
