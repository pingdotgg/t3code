import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SourceControlWritingSettingsSection } from "./SourceControlWritingSettings";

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
      environment: { platform: { os: "darwin", machine: "laptop" } },
    },
  };
  return {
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

async function openTemplatesPopover() {
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    sourceControlWritingStyle: {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      mode: "conventional_commits" as const,
      followChangeRequestTemplates: false,
    },
  };
  const screen = await render(<SourceControlWritingSettingsSection />);
  await page.getByRole("button", { name: "Advanced" }).click();
  const row = document.getElementById("follow-change-request-templates");
  expect(row).not.toBeNull();
  const trigger = row!.querySelector<HTMLButtonElement>(
    'button[aria-label$="Show where this value comes from"]',
  );
  expect(trigger).not.toBeNull();
  trigger!.click();
  return screen;
}

describe("SourceControlWritingSettingsSection value source popover", () => {
  it("shows On or Off for pull request templates, not the writing mode", async () => {
    await using screen = await openTemplatesPopover();
    void screen;

    const layers = page.getByRole("listitem").filter({ hasText: /Environment|Default/ });
    await expect.element(layers.first()).toBeInTheDocument();
    const rows = layers.elements().map((layer) => layer.textContent);
    expect(rows).toEqual(["EnvironmentOff", "DefaultOn"]);
  });
});
