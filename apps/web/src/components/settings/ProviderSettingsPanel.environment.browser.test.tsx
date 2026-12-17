import { RegistryContext } from "@effect/atom-react";
import {
  getProviderPluginClients,
  initializeProviderPluginClients,
} from "@t3tools/client-runtime/provider-plugins";
import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  PROVIDER_PREPARATION_ENV,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceEnvironment,
  type ProviderAuthState,
  type ServerProvider,
  type ServerProviderPlugin,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  config: null as unknown as Atom.Writable<unknown>,
  providerAuthQuery: null as unknown,
  providerAuth: null as ProviderAuthState | null,
  settings: null as unknown as UnifiedSettings,
  canManageProviders: true,
  canWriteSettings: true,
  searchTargetId: null as string | null,
  readEnvironmentIds: [] as string[],
  updateEnvironmentIds: [] as string[],
  mutationEnvironmentIds: [] as string[],
  refresh: vi.fn(),
  updateProvider: vi.fn(),
  uninstall: vi.fn(),
  acceptUrlAuth: vi.fn(),
  updateSettings: vi.fn(),
  updateModelPreferences: vi.fn(),
  toggleFavorite: vi.fn(),
  mutateProviderInstance: vi.fn(),
  confirm: vi.fn<() => Promise<boolean>>(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const providers = Atom.make<ReadonlyArray<ServerProvider>>([]).pipe(Atom.keepAlive);
  state.providers = providers;
  const config = Atom.make<unknown>(null).pipe(Atom.keepAlive);
  state.config = config;
  const providerAuth = Atom.make(null);
  state.providerAuthQuery = providerAuth;
  const commandLabels = {
    refreshProviders: "refresh",
    updateProvider: "update",
    uninstallAcpRegistryManagedBinary: "uninstall",
    acceptAcpRegistryUrlAuth: "accept-url-auth",
  } as const;
  const labelled = Object.fromEntries(
    Object.entries(commandLabels).map(([key, label]) => [
      key,
      { ...actual.serverEnvironment[key as keyof typeof commandLabels], label },
    ]),
  );
  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      ...labelled,
      configValueAtom: (() => config) as never,
      providerAuthState: (() => providerAuth) as never,
      providersValueAtom: (() => providers) as never,
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label?: string }) =>
    ({
      refresh: state.refresh,
      update: state.updateProvider,
      uninstall: state.uninstall,
      "accept-url-auth": state.acceptUrlAuth,
    })[command.label ?? ""] ?? vi.fn()) as never,
}));
vi.mock(import("~/localApi"), async (original) => {
  const api = { dialogs: { confirm: state.confirm } };
  return {
    ...(await original()),
    readLocalApi: (() => api) as never,
    ensureLocalApi: (() => api) as never,
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    data: query === state.providerAuthQuery ? state.providerAuth : null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: ((environmentId: string) => {
    state.readEnvironmentIds.push(environmentId);
    return state.settings;
  }) as never,
  useUpdateEnvironmentSettings: ((environmentId: string) => {
    state.updateEnvironmentIds.push(environmentId);
    return state.updateSettings;
  }) as never,
  useUpdateEnvironmentModelPreferences: (() => state.updateModelPreferences) as never,
  useToggleEnvironmentModelFavorite: (() => state.toggleFavorite) as never,
  usePersistEnvironmentProviderInstanceMutation: ((environmentId: string) => {
    state.mutationEnvironmentIds.push(environmentId);
    return state.mutateProviderInstance;
  }) as never,
}));
vi.mock(import("../../state/session"), async (original) => {
  const scope = (environmentId: string, requested: string) =>
    environmentId === "remote-device" &&
    (requested === "providers:manage"
      ? state.canManageProviders
      : requested === "settings:write"
        ? state.canWriteSettings
        : requested === "orchestration:read");
  return {
    ...(await original()),
    useEnvironmentScope: scope as never,
    readEnvironmentScope: scope as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => []) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
  SettingsRow: (({
    id,
    title,
    description,
    status,
    control,
    children,
  }: {
    id?: string;
    title: ReactNode;
    description?: ReactNode;
    status?: ReactNode;
    control?: ReactNode;
    children?: ReactNode;
  }) => (
    <div id={id}>
      <h4>{title}</h4>
      {description}
      {status}
      {control}
      {children}
    </div>
  )) as never,
}));
vi.mock(import("./UsageProviderSettings"), async (original) => ({
  ...(await original()),
  UsageProviderSettings: (() => null) as never,
}));
vi.mock(import("../ProviderUpdatesAction"), async (original) => ({
  ...(await original()),
  ProviderUpdatesAction: (() => null) as never,
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { providerManualRefreshStampAtom } from "../../state/server";
import { EnvironmentProviderSettings } from "./ProviderSettingsPanel";

const environmentId = EnvironmentId.make("remote-device");
const codexId = ProviderInstanceId.make("codex");
const customId = ProviderInstanceId.make("codex_work");

function provider(): ServerProvider {
  return {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-07-24T12:00:00.000Z",
    models: [{ slug: "chosen", name: "Chosen", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateCommand: "pnpm add -g @openai/codex@latest",
      canUpdate: true,
      checkedAt: "2026-07-24T12:00:00.000Z",
      message: "Update available.",
    },
  };
}

const setProviders = (providers: ReadonlyArray<ServerProvider>) =>
  act(async () => appAtomRegistry.set(state.providers, providers));

function panel(options?: {
  readonly readOnly?: boolean;
  readonly targetInstanceId?: ProviderInstanceId;
}) {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <div className="@container/providers">
        <EnvironmentProviderSettings
          environmentId={environmentId}
          environmentLabel="Remote device"
          {...(options?.readOnly === undefined ? {} : { readOnly: options.readOnly })}
          {...(options?.targetInstanceId === undefined
            ? {}
            : { targetInstanceId: options.targetInstanceId })}
        />
      </div>
    </RegistryContext.Provider>
  );
}

async function setup() {
  await page.viewport(1280, 900);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  await act(async () => appAtomRegistry.set(state.config, null));
  state.canManageProviders = true;
  state.canWriteSettings = true;
  state.searchTargetId = null;
  state.providerAuth = null;
  state.readEnvironmentIds = [];
  state.updateEnvironmentIds = [];
  state.mutationEnvironmentIds = [];
  state.updateSettings.mockReset();
  state.updateModelPreferences.mockReset();
  state.toggleFavorite.mockReset();
  state.mutateProviderInstance.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.confirm.mockReset().mockResolvedValue(false);
  state.refresh.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.updateProvider.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.uninstall.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.acceptUrlAuth.mockReset().mockResolvedValue(AsyncResult.success({ accepted: true }));
  await act(async () => appAtomRegistry.set(state.config, null));
  await setProviders([]);
}

describe("EnvironmentProviderSettings routing", () => {
  it.each([false, true])(
    "explains a parked plugin without activating its editor (saved enabled=%s)",
    async (enabled) => {
      await setup();
      const original = getProviderPluginClients();
      const instanceId = ProviderInstanceId.make("grok_build_work");
      const driver = ProviderDriverKind.make("cursor");
      const saved = {
        driver,
        enabled,
        displayName: "Grok Build work",
        config: { binaryPath: "/saved/grok-build" },
      };
      state.settings = {
        ...DEFAULT_UNIFIED_SETTINGS,
        providerInstances: { [instanceId]: saved },
      };
      const reason = "This provider's plugin is unavailable on this device.";
      await setProviders([
        {
          ...provider(),
          instanceId,
          driver,
          displayName: saved.displayName,
          enabled: false,
          installed: false,
          status: "disabled",
          availability: "unavailable",
          unavailableReason: reason,
          message: reason,
          auth: { status: "authenticated", email: "previous@example.test" },
        },
      ]);
      initializeProviderPluginClients([
        {
          pluginId: "t3/builtin",
          releaseId: "grok-build-v1",
          hostApiVersion: "1",
          driverKinds: [driver],
          available: true,
        },
      ]);
      try {
        await using _screen = await render(panel({ targetInstanceId: instanceId }));
        await expect
          .element(page.getByRole("switch", { name: "Enable Grok Build work" }))
          .toBeDisabled();
        await expect.element(page.getByText(/Its configuration is preserved/)).toBeVisible();
        const status = page.getByRole("heading", { name: "Status", exact: true });
        await expect.element(status).toBeVisible();
        const statusRow = page.elementLocator(status.element().parentElement!);
        await expect.element(statusRow.getByText("Unavailable", { exact: true })).toBeVisible();
        await expect.element(statusRow.getByText(reason, { exact: false })).toBeVisible();
        await expect
          .element(page.getByRole("textbox", { name: "Binary path" }))
          .not.toBeInTheDocument();
      } finally {
        initializeProviderPluginClients(original);
      }
    },
  );

  it("does not substitute another account when the requested instance was removed", async () => {
    await setup();
    await setProviders([provider()]);
    await using _screen = await render(panel({ targetInstanceId: customId }));
    await expect
      .element(page.getByText("This provider instance is no longer available on this device."))
      .toBeVisible();
    expect(state.updateSettings).not.toHaveBeenCalled();
  });

  it("updates one provider instance without sending a stale whole map", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Work",
        },
      },
    };
    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("switch", { name: "Enable Work" }).first());

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: customId,
        instance: { driver: ProviderDriverKind.make("codex"), enabled: false, displayName: "Work" },
      },
      {},
    );
  });

  it("routes explicit ACP browser authentication consent to the selected environment", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("acpRegistry_antigravity");
    const action = {
      elicitationId: "google-login-1",
      url: "https://accounts.google.com/login",
      message: "Continue with Google",
    };
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          config: { agentId: "antigravity" },
        },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        auth: { status: "unauthenticated", action },
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: instanceId }));
    const link = page.getByRole("link", { name: "Continue authentication" });
    link.element().addEventListener("click", (event) => event.preventDefault());
    await userEvent.click(link);

    expect(state.acceptUrlAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, elicitationId: action.elicitationId },
    });
  });

  it("lists an ACP instance once when its id is a built-in driver's default id", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
          config: { source: "local", commandPath: "/path/to/acp-agent", commandArgs: ["acp"] },
        },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        displayName: "Antigravity",
      },
    ]);
    await using _screen = await render(panel());
    await expect
      .element(page.getByRole("switch", { name: "Enable Antigravity" }).first())
      .toBeVisible();

    expect(page.getByRole("switch", { name: "Enable Antigravity" }).elements()).toHaveLength(1);
  });

  it("lets a signed-out managed Codex account switch to the existing CLI", async () => {
    await setup();
    const codex = ProviderDriverKind.make("codex");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: codex,
          enabled: true,
          config: { enabled: true, setupMode: "managed" },
        },
      },
    };
    state.providerAuth = {
      instanceId: codexId,
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: [{ id: "chatgpt-profile:work", name: "Work", description: null, type: "agent" }],
    };
    await setProviders([
      {
        ...provider(),
        auth: { status: "unauthenticated" },
        setup: { canAuthenticate: true, canInstall: true },
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: codexId }));
    await expect.element(page.getByRole("button", { name: "Reconnect account" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Use existing CLI" }).element());

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: codexId,
        instance: {
          driver: codex,
          enabled: true,
          config: { enabled: true, setupMode: "existing" },
        },
      },
      {},
    );
  });
});

describe("EnvironmentProviderSettings instance removal", () => {
  it("offers delete for an ACP instance whose id is a built-in driver's default id", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
          config: { source: "local", commandPath: "/path/to/acp-agent", commandArgs: ["acp"] },
        },
      },
    };
    await using _screen = await render(panel({ targetInstanceId: instanceId }));

    await expect
      .element(page.getByRole("button", { name: `Delete instance ${instanceId}` }))
      .toBeVisible();
  });

  it("deletes a custom instance only once the user confirms", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    };
    await using _screen = await render(panel({ targetInstanceId: customId }));
    const remove = page.getByRole("button", { name: `Delete instance ${customId}` });
    await userEvent.click(remove);

    expect(state.mutateProviderInstance).not.toHaveBeenCalled();
    expect(state.confirm).toHaveBeenCalledOnce();

    state.confirm.mockResolvedValue(true);
    await userEvent.click(remove);
    await vi.waitFor(() =>
      expect(state.mutateProviderInstance).toHaveBeenCalledWith({
        operation: "remove",
        instanceId: customId,
      }),
    );
  });
  it("lets a provider manager without settings access turn on automatic CLI updates", async () => {
    await setup();
    state.canWriteSettings = false;
    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("switch", { name: "Automatically update provider CLIs" }));

    expect(state.updateSettings).toHaveBeenCalledWith({ autoUpdateProviders: true });
  });

  it("records the latest server checkedAt on refresh completion after a concurrent provider push", async () => {
    await setup();
    const initial = provider();
    await setProviders([initial]);
    let resolveRefresh!: (value: AsyncResult.AsyncResult<undefined>) => void;
    state.refresh.mockImplementationOnce(
      () =>
        new Promise<AsyncResult.AsyncResult<undefined>>((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("button", { name: /Refresh provider status/ }));
    expect(state.refresh).toHaveBeenCalledTimes(1);

    // A concurrent provider push advances checkedAt before the refresh RPC resolves.
    const concurrentCheckedAt = "2026-07-24T12:01:00.000Z";
    await setProviders([{ ...initial, checkedAt: concurrentCheckedAt }]);

    await act(async () => {
      resolveRefresh(AsyncResult.success(undefined));
    });

    await expect
      .poll(
        () => appAtomRegistry.get(providerManualRefreshStampAtom(environmentId))?.serverCheckedAt,
      )
      .toBe(concurrentCheckedAt);
  });
});

describe("provider preparation opt-in", () => {
  const plugin: ServerProviderPlugin = {
    pluginId: "synthetic/preparation",
    releaseId: "preparation-v1",
    hostApiVersion: "1",
    driverKinds: [],
    available: true,
  };
  const marker = { name: PROVIDER_PREPARATION_ENV, value: plugin.pluginId, sensitive: false };
  const extra = { name: "KEEP_ME", value: "unrelated", sensitive: false };
  const target = { name: "PREP_TARGET", value: "existing-target", sensitive: false };
  const option = {
    pluginId: plugin.pluginId,
    label: "Synthetic preparation",
    environmentFields: [{ name: target.name, label: "Preparation target", sensitive: false }],
  };

  async function prepare(environment: ProviderInstanceEnvironment, remote = plugin) {
    await setup();
    const account = provider();
    await setProviders([account]);
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [codexId]: { driver: account.driver, environment } },
    };
    await act(async () =>
      appAtomRegistry.set(state.config, {
        environment: { capabilities: { projectProviderInstanceOverrides: false } },
        providerPlugins: [remote],
      }),
    );
    const original = providerClients.definitions;
    const plugins = getProviderPluginClients();
    initializeProviderClients(
      original.map((client) =>
        client.driverKind === account.driver ? { ...client, preparations: [option] } : client,
      ),
      [plugin],
    );
    return {
      [Symbol.dispose]() {
        initializeProviderClients(original, plugins);
      },
    };
  }

  const selector = () => page.getByRole("combobox", { name: "Provider preparation" });
  const field = () => page.getByRole("textbox", { name: "Preparation target" });

  function expectEnvironment(environment: ProviderInstanceEnvironment) {
    expect(state.mutateProviderInstance).toHaveBeenLastCalledWith(
      {
        operation: "upsert",
        instanceId: codexId,
        instance: expect.objectContaining({ environment }),
      },
      {},
    );
  }

  it("saves one preset marker and reports only that selection's startup catalog", async () => {
    using _clients = await prepare([extra], {
      ...plugin,
      preparationPresets: [
        {
          driverKinds: [provider().driver],
          choices: [
            { id: "office", label: "Office" },
            { id: "backup", label: "Backup" },
          ],
        },
      ],
    });
    await using screen = await render(panel({ targetInstanceId: codexId }));
    await selector().click();
    await page.getByRole("option", { name: "Synthetic preparation · Backup" }).click();
    const selection = plugin.pluginId + "#backup";
    expectEnvironment([extra, { ...marker, value: selection }]);
    expect(state.mutateProviderInstance).toHaveBeenCalledTimes(1);
    const saved = state.mutateProviderInstance.mock.lastCall![0].instance;
    state.settings = { ...state.settings, providerInstances: { [codexId]: saved } };
    await setProviders([
      {
        ...provider(),
        preparationCatalog: { selection: plugin.pluginId + "#office", endpoint: 1, modelCount: 8 },
      },
    ]);
    await screen.rerender(panel({ targetInstanceId: codexId }));
    await expect.element(selector()).toHaveTextContent("Synthetic preparation · Backup");
    await expect.element(screen.getByText(/Startup catalog/)).not.toBeInTheDocument();
    await setProviders([
      {
        ...provider(),
        models: ["Vendor/Model", "vendor/model", "Other"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        })),
        preparationCatalog: { selection, endpoint: 2, modelCount: 3 },
      },
    ]);
    await expect.element(screen.getByText(/Endpoint 2 · Startup catalog \(3\)/)).toBeVisible();
    await expect.element(screen.getByText("Vendor/Model", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("vendor/model", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Add custom model" }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Disable all" })).toBeEnabled();
    await screen
      .getByRole("switch", { name: "Show Vendor/Model in the model picker", exact: true })
      .click();
    expect(state.updateModelPreferences).toHaveBeenCalledWith({
      setModelsHidden: [{ provider: codexId, model: "Vendor/Model", hidden: true }],
    });
    expect(state.mutateProviderInstance).toHaveBeenCalledTimes(1);
  });

  it("starts off and writes a non-sensitive marker only on selection", async () => {
    using _clients = await prepare([extra]);
    await using screen = await render(panel({ targetInstanceId: codexId }));
    await expect.element(selector()).toHaveTextContent("Direct");
    await expect.element(field()).not.toBeInTheDocument();
    expect(state.mutateProviderInstance).not.toHaveBeenCalled();
    await selector().click();
    await page.getByRole("option", { name: option.label }).click();
    expectEnvironment([extra, marker]);

    const saved = state.mutateProviderInstance.mock.lastCall![0].instance;
    state.settings = { ...state.settings, providerInstances: { [codexId]: saved } };
    await screen.rerender(panel({ targetInstanceId: codexId }));
    await expect.element(field()).toBeVisible();
  });

  it("edits a selected field without changing the marker or other environment entries", async () => {
    using _clients = await prepare([extra, marker, target]);
    await using _screen = await render(panel({ targetInstanceId: codexId }));
    await expect.element(selector()).toHaveTextContent(option.label);
    await expect.element(field()).toHaveValue(target.value);
    await userEvent.fill(field(), "edited-target");
    await userEvent.tab();
    expectEnvironment([extra, marker, { ...target, value: "edited-target" }]);
  });

  it("shows the saved ID and allows replacing a missing plugin", async () => {
    const missing = { ...marker, value: "synthetic/missing" };
    using _clients = await prepare([extra, missing, target]);
    await using screen = await render(panel({ targetInstanceId: codexId }));
    await expect.element(selector()).toHaveTextContent("Unavailable");
    await expect.element(screen.getByText(missing.value, { exact: false })).toBeVisible();
    expect(state.mutateProviderInstance).not.toHaveBeenCalled();
    await selector().click();
    await page.getByRole("option", { name: option.label }).click();
    expectEnvironment([extra, target, marker]);
  });

  it.each(["matching", "different"])(
    "can turn off a saved preparation with a %s server release",
    async (release) => {
      const remote = release === "matching" ? plugin : { ...plugin, releaseId: "older" };
      using _clients = await prepare([extra, marker, target], remote);
      await using _screen = await render(panel({ targetInstanceId: codexId }));
      await expect
        .element(selector())
        .toHaveTextContent(release === "matching" ? option.label : "Unavailable");
      expect(state.mutateProviderInstance).not.toHaveBeenCalled();
      await selector().click();
      await page.getByRole("option", { name: "Direct", exact: true }).click();
      expectEnvironment([extra, target]);
    },
  );
});
