import { DEFAULT_SERVER_SETTINGS, type ManagedPolicySummary } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { ThreadTitleInstructionsSettings } from "./ThreadTitleInstructionsSettings";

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

describe("ThreadTitleInstructionsSettings managed locks", () => {
  it("locks the instructions box when the administrator locks thread title instructions", async () => {
    state.policy = policy(["threadTitleInstructions"]);
    await using screen = await render(<ThreadTitleInstructionsSettings />);

    const box = screen.getByRole("textbox", {
      name: "Thread title instructions",
      includeHidden: true,
    });
    await expect.element(box).toBeInTheDocument();
    expect(box.element().closest("[inert]")).not.toBeNull();
  });

  it("keeps the instructions box editable without a lock", async () => {
    state.policy = undefined;
    await using screen = await render(<ThreadTitleInstructionsSettings />);

    const box = screen.getByRole("textbox", { name: "Thread title instructions" });
    await expect.element(box).toBeInTheDocument();
    expect(box.element().closest("[inert]")).toBeNull();
  });
});
