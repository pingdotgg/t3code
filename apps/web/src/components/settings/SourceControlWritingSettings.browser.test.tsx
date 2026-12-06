import { DEFAULT_SERVER_SETTINGS, type ManagedPolicySummary } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { SourceControlWritingSettingsSection } from "./SourceControlWritingSettings";

const state = vi.hoisted(() => ({
  policy: undefined as unknown,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: (() => "local") as never,
  usePrimaryEnvironment: (() => ({ environmentId: "local", label: "Local" })) as never,
  useEnvironmentProviders: (() => new Map()) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() => new Map([["local", { managedPolicy: state.policy }]])) as never,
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
  useOptionalSettingsScope: (() => null) as never,
  useSettingsScope: (() => ({
    scope: { kind: "all", environmentIds: [] },
    environment: null,
    environments: [],
    connectedEnvironments: [],
    targets: [],
    target: null,
  })) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => DEFAULT_SERVER_SETTINGS) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => vi.fn(),
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
}));

const policy = (lockedSettings: string[]): ManagedPolicySummary => ({
  organization: "Example Corp",
  lockedSettings,
  limits: {},
});

describe("SourceControlWritingSettingsSection managed locks", () => {
  it("keeps the writing style editable when only pull request templates are locked", async () => {
    state.policy = policy(["sourceControlWritingStyle.followChangeRequestTemplates"]);
    await using screen = await render(<SourceControlWritingSettingsSection />);

    const writing = screen.getByRole("combobox", { name: "Commit and pull request writing" });
    await expect.element(writing).toBeInTheDocument();
    expect(writing.element().closest("[inert]")).toBeNull();
  });

  it("still locks the writing style when the administrator locks it", async () => {
    state.policy = policy(["sourceControlWritingStyle.mode"]);
    await using screen = await render(<SourceControlWritingSettingsSection />);

    const writing = screen.getByRole("combobox", {
      name: "Commit and pull request writing",
      includeHidden: true,
    });
    await expect.element(writing).toBeInTheDocument();
    expect(writing.element().closest("[inert]")).not.toBeNull();
  });
});
