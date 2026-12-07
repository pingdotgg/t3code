import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  ProjectId,
  ServerConfig,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import "../../index.css";
import { ensureClientSettingsHydrated, persistClientSettingsPatch } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import type { Project } from "../../types";
import { toastManager } from "../ui/toast";
import { pendingScopedWritesAtom } from "./scopedSettings";
import { searchSettings } from "./settingsSearch";

const environmentId = EnvironmentId.make("labs-settings");
const config = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId,
    label: "Desk",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0.0",
    orchestrationProtocolVersion: 2,
    capabilities: {},
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace/labs",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/workspace/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: {},
});
const environments: EnvironmentPresentation[] = [
  {
    environmentId,
    label: "Desk",
    displayUrl: "http://localhost:12345",
    relayManaged: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Desk",
        httpBaseUrl: "http://localhost:12345",
        wsBaseUrl: "ws://localhost:12345/ws",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: config,
  },
];
const environmentsAtom = Atom.make(environments).pipe(Atom.keepAlive);
const { saveSettings } = vi.hoisted(() => ({
  saveSettings:
    vi.fn<
      (request: {
        environmentId: EnvironmentId;
        input: { patch: ServerSettingsPatch };
      }) => Promise<AtomCommandResult<ServerSettings, Error>>
    >(),
}));
const projects: Project[] = [
  {
    id: ProjectId.make("labs-project"),
    environmentId,
    title: "Labs project",
    workspaceRoot: "/workspace/labs",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-14T00:00:00.000Z",
    updatedAt: "2026-11-14T00:00:00.000Z",
  },
];

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: useAtomValue(environmentsAtom),
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => environmentId,
  usePrimaryEnvironment: () => environments[0]!,
  readEnvironment: (id) =>
    appAtomRegistry.get(environmentsAtom).find((environment) => environment.environmentId === id) ??
    null,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: (targets) => new Set(targets.map((target) => target.environmentId)),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => projects,
  useServerConfigs: () => new Map([[environmentId, config]]),
}));
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command, options) => {
      const invoke = actual.useAtomCommand(command, options);
      return command.label === "environment-data:server:update-settings" ? saveSettings : invoke;
    }) as typeof actual.useAtomCommand,
  };
});

import { LabsSettingsPanel } from "./LabsSettingsPanel";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const [group] = buildSidebarProjectSnapshots({
  projects,
  settings: DEFAULT_CLIENT_SETTINGS,
  primaryEnvironmentId: environmentId,
  resolveEnvironmentLabel: () => "Desk",
});

it("shows Boring sidebar device preferences read-only while a project is selected", async () => {
  await ensureClientSettingsHydrated();
  await persistClientSettingsPatch(
    { boringSidebarEnabled: true, boringSidebarMultilineRows: false },
    async () => {},
  );
  await using screen = await render(
    <SettingsScopeProvider search={{ project: group!.projectKey }} onChange={() => {}}>
      <LabsSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/labs" },
  );

  for (const name of ["Boring sidebar (group by project)", "Two-line folder rows"]) {
    expect(screen.getByRole("switch", { name }).element().closest("[inert]")).not.toBeNull();
  }
});

const remoteId = EnvironmentId.make("labs-remote");
const remoteConfig = Schema.decodeSync(ServerConfig)({
  ...config,
  environment: {
    ...config.environment,
    environmentId: remoteId,
    label: "Remote",
    capabilities: { agentFeedback: true },
  },
  settings: {},
});
const remote = {
  ...environments[0]!,
  environmentId: remoteId,
  label: "Remote",
  serverConfig: remoteConfig,
};
const withThreadFacts = (enabled: boolean) => ({
  ...remoteConfig.settings,
  threadFactsEnabled: enabled,
});

function setRemoteConfig(serverConfig: ServerConfig | null) {
  appAtomRegistry.set(environmentsAtom, [...environments, { ...remote, serverConfig }]);
}

function labsForRemote() {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <SettingsScopeProvider search={{ machine: remoteId }} onChange={() => {}}>
        <LabsSettingsPanel />
      </SettingsScopeProvider>
    </RegistryContext.Provider>
  );
}

function setupRemote(serverConfig: ServerConfig | null = remoteConfig): Disposable {
  saveSettings.mockReset();
  setRemoteConfig(serverConfig);
  return {
    [Symbol.dispose]: () => {
      appAtomRegistry.set(environmentsAtom, environments);
      appAtomRegistry.set(pendingScopedWritesAtom, []);
    },
  };
}

it.each([undefined, false, true])(
  "shows the server's Thread facts state in Beta (%s)",
  async (value) => {
    using _remote = setupRemote(
      value === undefined ? remoteConfig : { ...remoteConfig, settings: withThreadFacts(value) },
    );
    await using screen = await render(labsForRemote(), { router: "/settings/labs" });

    const toggle = screen.getByRole("switch", { name: "Thread facts" });
    await expect.element(toggle).toHaveAttribute("aria-checked", value === true ? "true" : "false");
    expect(toggle.element().closest("section")?.id).toBe("beta");
    expect(
      toggle.element().closest("#thread-facts-beta")?.previousElementSibling?.textContent,
    ).toContain("Agent feedback");
  },
);

it("persists both toggle values in order to the selected environment", async () => {
  using _remote = setupRemote();
  const first = Promise.withResolvers<AtomCommandResult<ServerSettings, Error>>();
  saveSettings
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(AsyncResult.success(withThreadFacts(false)));
  await using screen = await render(labsForRemote(), { router: "/settings/labs" });

  const toggle = screen.getByRole("switch", { name: "Thread facts" });
  await userEvent.click(toggle);
  await expect.element(toggle).toBeChecked();
  await userEvent.click(toggle);
  await expect.element(toggle).not.toBeChecked();
  expect(saveSettings).toHaveBeenCalledExactlyOnceWith({
    environmentId: remoteId,
    input: { patch: { threadFactsEnabled: true } },
  });
  await act(() => first.resolve(AsyncResult.success(withThreadFacts(true))));
  expect(saveSettings).toHaveBeenNthCalledWith(2, {
    environmentId: remoteId,
    input: { patch: { threadFactsEnabled: false } },
  });
  await expect.element(toggle).not.toBeChecked();
});

it("makes Thread facts and Workflows read-only until the server settings load", async () => {
  using _remote = setupRemote(null);
  await using screen = await render(labsForRemote(), { router: "/settings/labs" });

  for (const name of ["Thread facts", "Workflows"]) {
    const toggle = screen.getByRole("switch", { name, exact: true, includeHidden: true });
    expect(toggle.element().closest("[inert]")).not.toBeNull();
  }
  await act(() => setRemoteConfig(remoteConfig));
  const toggle = screen.getByRole("switch", { name: "Thread facts" });
  await expect.element(toggle).toHaveAttribute("aria-checked", "false");
  expect(toggle.element().closest("[inert]")).toBeNull();
});

it("restores the saved value after rejection, reports the error, and allows retry", async () => {
  using _remote = setupRemote();
  saveSettings
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Write rejected"))))
    .mockResolvedValueOnce(AsyncResult.success(withThreadFacts(true)));
  using toast = vi.spyOn(toastManager, "add").mockImplementation(() => "test-toast");
  await using screen = await render(labsForRemote(), { router: "/settings/labs" });

  const toggle = screen.getByRole("switch", { name: "Thread facts" });
  await userEvent.click(toggle);
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Setting not saved",
      description: "Could not save on Remote: Write rejected",
    }),
  );
  await expect.element(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  expect(saveSettings).toHaveBeenNthCalledWith(2, {
    environmentId: remoteId,
    input: { patch: { threadFactsEnabled: true } },
  });
  await expect.element(toggle).toBeChecked();
});

it.each([false, true])(
  "shows the server's %s value after a connection drops mid-save",
  async (saved) => {
    using _remote = setupRemote();
    const first = Promise.withResolvers<AtomCommandResult<ServerSettings, Error>>();
    saveSettings
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(AsyncResult.success(withThreadFacts(!saved)));
    using toast = vi.spyOn(toastManager, "add").mockImplementation(() => "test-toast");
    await using screen = await render(labsForRemote(), { router: "/settings/labs" });

    const toggle = screen.getByRole("switch", { name: "Thread facts" });
    await userEvent.click(toggle);
    await expect.element(toggle).toBeChecked();
    await act(() => {
      setRemoteConfig(null);
      first.reject(new Error("Connection dropped"));
    });
    expect(toast).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Setting not saved",
      description: "Could not save on Remote: Connection dropped",
    });
    await act(() => setRemoteConfig({ ...remoteConfig, settings: withThreadFacts(saved) }));
    await expect.element(toggle).toHaveAttribute("aria-checked", saved ? "true" : "false");
    await userEvent.click(toggle);
    expect(saveSettings).toHaveBeenNthCalledWith(2, {
      environmentId: remoteId,
      input: { patch: { threadFactsEnabled: !saved } },
    });
  },
);

it.each(["thread facts", "compaction"])("lands on the Thread facts row from %s", async (query) => {
  using _remote = setupRemote();
  const result = searchSettings(query).find((item) => item.id === "thread-facts-beta");
  expect(result).toMatchObject({
    id: "thread-facts-beta",
    to: "/settings/labs",
    scope: "environment",
  });
  const { id, to, targetId } = result!;
  await using screen = await render(labsForRemote(), { router: `${to}#${targetId ?? id}` });

  const row = screen.container.querySelector("#thread-facts-beta")!;
  await expect.element(page.elementLocator(row)).toHaveFocus();
});

it("keeps Whose turn from reviewdesk off until switched on, and saves each change", async () => {
  using _remote = setupRemote();
  const first = Promise.withResolvers<AtomCommandResult<ServerSettings, Error>>();
  saveSettings
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(AsyncResult.success(remoteConfig.settings));
  await using screen = await render(labsForRemote(), { router: "/settings/labs" });

  const toggle = screen.getByRole("switch", { name: "Whose turn from reviewdesk" });
  await expect.element(toggle).not.toBeChecked();
  expect(toggle.element().closest("section")?.id).toBe("beta");
  await userEvent.click(toggle);
  await expect.element(toggle).toBeChecked();
  expect(saveSettings).toHaveBeenCalledExactlyOnceWith({
    environmentId: remoteId,
    input: { patch: { reviewdeskQueueCardEnabled: true } },
  });
  await userEvent.click(toggle);
  await expect.element(toggle).not.toBeChecked();
  await act(() =>
    first.resolve(
      AsyncResult.success({ ...remoteConfig.settings, reviewdeskQueueCardEnabled: true }),
    ),
  );
  expect(saveSettings).toHaveBeenNthCalledWith(2, {
    environmentId: remoteId,
    input: { patch: { reviewdeskQueueCardEnabled: false } },
  });
});
