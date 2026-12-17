import { RegistryContext } from "@effect/atom-react";
import {
  getProviderPluginClients,
  initializeProviderPluginClients,
} from "@t3tools/client-runtime/provider-plugins";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAuthState,
  type ServerProvider,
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
import { CliProxySettings } from "./CliProxySettings";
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

describe("EnvironmentProviderSettings CLI proxy", () => {
  it("offers native provider creation once and keeps the connection editor on its own page", async () => {
    await setup();
    await using screen = await render(panel());
    await expect
      .element(
        screen.getByRole("button", {
          name: "Add provider",
          exact: true,
        }),
      )
      .toBeVisible();
    await expect
      .element(
        screen.getByRole("button", {
          name: "Add CLI proxy",
        }),
      )
      .not.toBeInTheDocument();
  });
  it("saves and removes a connection on the selected machine without displaying its key", async () => {
    await setup();
    const connection = () => (
      <CliProxySettings
        environmentId={environmentId}
        connection={state.settings.cliProxy}
        readOnly={false}
      />
    );
    await using screen = await render(connection());
    await expect
      .element(
        page.getByRole("button", {
          name: "Add provider",
        }),
      )
      .not.toBeInTheDocument();
    await userEvent.click(
      page.getByRole("button", {
        name: "Add CLI proxy",
      }),
    );
    const addresses = page.getByRole("textbox", {
      name: "Proxy addresses",
    });
    const save = page.getByRole("button", {
      name: "Save",
      exact: true,
    });
    await addresses.fill("localhost:8317");
    await expect
      .element(page.getByText("Enter HTTP or HTTPS addresses with no path other than /v1."))
      .toBeVisible();
    await expect.element(save).toBeDisabled();
    await addresses.fill(" http://localhost:8317/v1, , https://nas.example.test/ ");
    const key = page.getByLabelText("Client API key", {
      exact: true,
    });
    await key.fill("example-client-key");
    expect(getComputedStyle(key.element()).getPropertyValue("-webkit-text-security")).toBe("disc");
    await userEvent.click(save);
    expect(state.updateEnvironmentIds).toEqual(expect.arrayContaining([environmentId]));
    expect(state.updateSettings.mock.lastCall?.[0]).toEqual({
      cliProxy: {
        addresses: ["http://localhost:8317", "https://nas.example.test"],
        apiKey: "example-client-key",
      },
    });
    await act(() => state.updateSettings.mock.lastCall?.[1].onSaved());
    state.settings = {
      ...state.settings,
      cliProxy: {
        addresses: ["http://localhost:8317", "https://nas.example.test"],
        apiKey: "••••••",
      },
    };
    await screen.rerender(connection());
    await expect
      .element(
        page.getByText("Client key saved", {
          exact: false,
        }),
      )
      .toBeVisible();
    await userEvent.click(
      page.getByRole("button", {
        name: "Edit CLI proxy",
      }),
    );
    await expect.element(key).toHaveValue("");
    await expect
      .element(key)
      .toHaveAttribute("placeholder", "Stored secret, enter a new value to replace");
    await addresses.fill("https://nas.example.test/v1, http://localhost:8317/");
    await expect.element(save).toBeEnabled();
    await addresses.fill("https://third.example.test, http://localhost:8317");
    await expect.element(page.getByText(/You added an address/)).toBeVisible();
    await expect.element(save).toBeDisabled();
    await userEvent.click(
      page.getByRole("button", {
        name: "Clear saved key",
      }),
    );
    await userEvent.click(save);
    expect(state.updateSettings.mock.lastCall?.[0]).toEqual({
      cliProxy: {
        addresses: ["https://third.example.test", "http://localhost:8317"],
        apiKey: "",
      },
    });
    await act(() => state.updateSettings.mock.lastCall?.[1].onSaved());
    await userEvent.click(
      page.getByRole("button", {
        name: "Remove CLI proxy",
      }),
    );
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", {
        name: "Remove CLI proxy",
      }),
    );
    expect(state.updateSettings.mock.lastCall?.[0]).toEqual({
      cliProxy: {
        addresses: [],
        apiKey: "",
      },
    });
  });
  it("toggles an existing Codex instance and shows the proxy status and server error", async () => {
    await setup();
    await setProviders([provider()]);
    await using screen = await render(
      panel({
        targetInstanceId: codexId,
      }),
    );
    const toggle = page.getByRole("switch", {
      name: "Use CLI proxy",
    });
    await expect.element(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    expect(state.mutateProviderInstance.mock.lastCall?.[0]).toMatchObject({
      operation: "upsert",
      instanceId: codexId,
      instance: {
        config: {
          useCliProxy: true,
        },
      },
    });
    state.settings = {
      ...state.settings,
      cliProxy: {
        addresses: ["http://localhost:8317"],
        apiKey: "••••••",
      },
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          config: {
            useCliProxy: true,
          },
        },
      },
    };
    await screen.rerender(
      panel({
        targetInstanceId: codexId,
      }),
    );
    await expect
      .element(
        page
          .getByText("Using CLI proxy", {
            exact: true,
          })
          .last(),
      )
      .toBeVisible();
    const message = "Configure at least one CLI proxy address on this machine.";
    const { cliProxy: _connection, ...withoutProxy } = state.settings;
    state.settings = withoutProxy;
    await screen.rerender(
      panel({
        targetInstanceId: codexId,
      }),
    );
    const { versionAdvisory: _advisory, ...readyProvider } = provider();
    await setProviders([
      {
        ...readyProvider,
        installed: false,
        status: "error",
        auth: {
          status: "unknown",
        },
        availability: "unavailable",
        unavailableReason: message,
        message,
      },
    ]);
    await expect
      .element(
        page
          .getByText("CLI proxy unavailable", {
            exact: true,
          })
          .last(),
      )
      .toBeVisible();
    await expect
      .element(
        page
          .getByText(message, {
            exact: false,
          })
          .last(),
      )
      .toBeVisible();
    await userEvent.click(toggle);
    expect(state.mutateProviderInstance.mock.lastCall?.[0]).toMatchObject({
      operation: "upsert",
      instanceId: codexId,
      instance: {
        driver: codexId,
      },
    });
    expect(state.mutateProviderInstance.mock.lastCall?.[0].instance.config?.useCliProxy).not.toBe(
      true,
    );
  });
  it("skips managed Codex and finds the switch on a supported instance", async () => {
    await setup();
    state.settings = {
      ...state.settings,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          config: {
            setupMode: "managed",
            useCliProxy: true,
          },
        },
      },
    };
    await using screen = await render(
      panel({
        targetInstanceId: codexId,
      }),
    );
    await userEvent.click(
      page.getByText("Runtime", {
        exact: true,
      }),
    );
    await expect
      .element(
        page.getByRole("switch", {
          name: "Use CLI proxy",
        }),
      )
      .not.toBeInTheDocument();
    state.searchTargetId = "use-cli-proxy";
    await screen.rerender(
      panel({
        targetInstanceId: codexId,
      }),
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Select Claude",
        }),
      )
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(
        page.getByRole("switch", {
          name: "Use CLI proxy",
        }),
      )
      .not.toBeChecked();
  });
});
