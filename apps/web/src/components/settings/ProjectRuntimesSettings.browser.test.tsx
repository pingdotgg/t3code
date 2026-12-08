import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  PROJECT_RUNTIME_PRESETS,
  ServerSettingsError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const { state, updateSettings, updateSettingsCommand } = vi.hoisted(() => ({
  state: {
    permissions: [] as string[],
    runtimes: {} as Record<string, unknown>,
  },
  updateSettings: vi.fn(),
  updateSettingsCommand: { permissionAtom: () => null },
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => true) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) =>
    command === updateSettingsCommand ? updateSettings : vi.fn()) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: updateSettingsCommand,
      checkProjectRuntime: { permissionAtom: () => null },
    } as unknown as typeof actual.serverEnvironment,
  };
});
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
  useEnvironmentsWithScope: (() => new Set()) as never,
  useEnvironmentSessionState: (() => ({
    data: { authenticated: true, permissions: state.permissions },
    isPending: false,
    hasError: false,
  })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => []) as never,
  usePrimaryEnvironmentId: (() => null) as never,
  usePrimaryEnvironment: (() => null) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => []) as never,
  useServerConfigs: (() => new Map()) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettingsAvailable: (() => true) as never,
  useEnvironmentSettings: ((
    _environmentId: unknown,
    select: (settings: unknown) => unknown = (settings) => settings,
  ) =>
    select({
      runtimes: state.runtimes,
      runIn: null,
      projectSettingsOverrides: {},
    })) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: { kind: "environment" },
    environment: {
      environmentId: "env",
      label: "MAC1",
      connection: { phase: "connected" },
      serverConfig: { environment: { capabilities: { projectRuntimeSettings: true } } },
    },
  })) as never,
}));

import { ProjectRuntimesSettingsPanel } from "./ProjectRuntimesSettings";

const dev = PROJECT_RUNTIME_PRESETS.find((preset) => preset.id === "dev")!.runtime;
const serverSentence =
  'Devcontainer (dev): path map host path "/nope" does not exist on this machine. Create the folder or fix the entry.';

it("shows the server's sentence in an alert and keeps the draft when saving fails", async () => {
  state.permissions = [AuthSettingsWriteScope, AuthProvidersManageScope];
  state.runtimes = { dev };
  updateSettings.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail(
      new ServerSettingsError({
        settingsPath: "settings.json",
        operation: "write-runtime",
        runtimeId: "dev",
        detail: serverSentence,
      }),
    ),
  });
  await using _screen = await render(<ProjectRuntimesSettingsPanel />);

  const name = page.getByLabelText("Name", { exact: true });
  await name.fill("Renamed runtime");
  await page.getByRole("button", { name: "Save" }).click();

  await expect.element(page.getByRole("alert")).toHaveTextContent(serverSentence);
  await expect.element(name).toHaveValue("Renamed runtime");
  expect(updateSettings).toHaveBeenCalledTimes(1);
});

it("offers no Add, Save or Remove without the providers grant", async () => {
  state.permissions = [AuthSettingsWriteScope];
  state.runtimes = { dev };
  await using _screen = await render(<ProjectRuntimesSettingsPanel />);

  await expect.element(page.getByText("Limited permissions")).toBeVisible();
  await expect.element(page.getByLabelText("Name", { exact: true })).toHaveValue(dev.displayName);
  await expect.element(page.getByLabelText("Name", { exact: true })).toBeDisabled();
  for (const name of ["Add runtime", "Save", "Remove"]) {
    await expect.element(page.getByRole("button", { name })).not.toBeInTheDocument();
  }
});
