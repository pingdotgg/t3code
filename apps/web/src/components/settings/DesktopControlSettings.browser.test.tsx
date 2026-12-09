import { RegistryProvider } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

const ENV_ID = EnvironmentId.make("env-desktop-settings");

const state = vi.hoisted(() => ({
  envId: "env-desktop-settings",
  settings: {} as typeof DEFAULT_SERVER_SETTINGS,
  updateSettings: vi.fn(),
  getPolicy: vi.fn(),
  setLists: vi.fn(),
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: (() => true) as never,
  useEnvironmentsWithScope: (() => new Set([state.envId])) as never,
}));

vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      getDesktopPolicy: {
        ...actual.serverEnvironment.getDesktopPolicy,
        permissionAtom: () => allowed,
        __mockName: "getDesktopPolicy",
      },
      setDesktopPolicyLists: {
        ...actual.serverEnvironment.setDesktopPolicyLists,
        permissionAtom: () => allowed,
        __mockName: "setDesktopPolicyLists",
      },
    },
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: ((command: { readonly __mockName?: string }) => {
    if (command.__mockName === "getDesktopPolicy") return state.getPolicy;
    if (command.__mockName === "setDesktopPolicyLists") return state.setLists;
    return vi.fn();
  }) as never,
}));

vi.mock(import("./useScopedSettings"), async (importOriginal) => ({
  ...(await importOriginal()),
  useScopedSettings: (() => state.settings) as never,
  useUpdateScopedSettings: (() => state.updateSettings) as never,
  useScopedSettingsMixed: () => false,
  useScopedSettingsWriteAllowed: () => true,
}));

vi.mock(import("./SettingsScopeContext"), async (importOriginal) => {
  const scopeValue = () => {
    const env = {
      environmentId: state.envId,
      label: "Local",
      connection: { phase: "connected" as const },
      serverConfig: { settings: state.settings, environment: { platform: "win32" } },
    };
    return {
      scope: { kind: "all" as const, environmentIds: [state.envId], members: [] },
      environment: env,
      environments: [env],
      connectedEnvironments: [env],
      targets: [{ environmentId: state.envId, settings: state.settings }],
      target: null,
      search: {},
    };
  };
  return {
    ...(await importOriginal()),
    useSettingsScope: scopeValue as never,
    useOptionalSettingsScope: scopeValue as never,
  };
});

import { render } from "../../../test/render";
import { DesktopControlSettings } from "./DesktopControlSettings";

it("toggles enableAgentDesktopAccess and saves trimmed allowlist and sensitive-app lists", async () => {
  state.settings = { ...DEFAULT_SERVER_SETTINGS, enableAgentDesktopAccess: false };
  state.updateSettings.mockReset();
  state.getPolicy.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      level: "read",
      allowlist: ["notepad"],
      sensitiveApps: ["1password"],
      sensitiveOrigins: ["intranet.corp"],
      screenshotConsent: false,
      runtime: { state: "stopped" },
    },
  });
  state.setLists.mockReset().mockResolvedValue({ _tag: "Success" });

  await using screen = await render(
    <RegistryProvider>
      <DesktopControlSettings environmentId={ENV_ID} />
    </RegistryProvider>,
  );

  const toggle = screen.getByRole("switch", { name: "Agent desktop control (Windows)" });
  await expect.element(toggle).toBeVisible();
  await userEvent.click(toggle);
  expect(state.updateSettings).toHaveBeenCalledWith({ enableAgentDesktopAccess: true });

  const allowlist = screen.getByRole("textbox", { name: "Desktop allowlist" });
  await expect.element(allowlist).toHaveValue("notepad");
  await userEvent.clear(allowlist);
  await userEvent.type(allowlist, " notepad , calc ");

  const sensitive = screen.getByRole("textbox", { name: "Sensitive desktop apps" });
  await expect.element(sensitive).toHaveValue("1password");
  await userEvent.clear(sensitive);
  await userEvent.type(sensitive, "keepass\nbitwarden");

  const sensitiveWebsites = screen.getByRole("textbox", { name: "Sensitive websites" });
  await expect.element(sensitiveWebsites).toHaveValue("intranet.corp");
  await userEvent.clear(sensitiveWebsites);
  await userEvent.type(sensitiveWebsites, "https://Mail.Example.com/inbox\n*.bank.test");

  await userEvent.click(screen.getByRole("button", { name: "Save lists" }));

  expect(state.setLists).toHaveBeenCalledTimes(1);
  expect(state.setLists).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      allowlist: ["notepad", "calc"],
      sensitiveApps: ["keepass", "bitwarden"],
      sensitiveOrigins: ["https://Mail.Example.com/inbox", "*.bank.test"],
    },
  });
});
