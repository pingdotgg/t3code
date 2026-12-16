import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_UNIFIED_SETTINGS,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ProviderAuthState,
  type ServerProvider,
  type UnifiedSettings,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import { AsyncResult, type Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  config: null as unknown as Atom.Writable<{
    environment: {
      capabilities: {
        providerInstanceDeletion: boolean;
        providerInstanceOrder?: boolean;
        providerConnectionProfiles?: boolean;
        codexByok?: boolean;
      };
    };
    usageLimitSources?: UsageLimitSourceSnapshots;
  }>,
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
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
  const config = Atom.make({
    environment: { capabilities: { providerInstanceDeletion: true } },
  }).pipe(Atom.keepAlive);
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
  useClientSettings: ((select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" })) as never,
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

// The section header and the end of the provider list both offer Add provider.

async function setup() {
  await page.viewport(1280, 900);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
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
  await act(async () =>
    appAtomRegistry.set(state.config, {
      environment: { capabilities: { providerInstanceDeletion: true } },
    }),
  );
  await setProviders([]);
}

describe("EnvironmentProviderSettings routing", () => {
  it("gives sibling provider detail sections distinct React keys", async () => {
    await setup();
    using consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    await using _screen = await render(panel());
    const messages = consoleError.mock.calls.flatMap((call) => call.map(String));
    expect(messages.filter((message) => message.includes("same key"))).toEqual([]);
  });

  it("keeps custom instances visible after their driver's default is removed", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      removedProviderInstances: [codexId],
      providerInstances: {
        [customId]: { driver: ProviderDriverKind.make("codex"), displayName: "Extra account" },
      },
    };
    await using screen = await render(panel({ targetInstanceId: customId }));
    await expect
      .element(screen.getByRole("button", { name: `Delete instance ${customId}` }))
      .toBeVisible();
  });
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

  it.each([false, true])(
    "builds a custom model save on the last one before its config echo (replied %s)",
    async (replied) => {
      await setup();
      const first = { slug: "model-a", name: "Original A" };
      const second = { slug: "model-b", name: "Original B" };
      const stored = (customModels: ReadonlyArray<{ slug: string; name: string }>) => ({
        ...DEFAULT_UNIFIED_SETTINGS,
        providerInstances: {
          [customId]: { driver: ProviderDriverKind.make("codex"), config: { customModels } },
        },
      });
      state.settings = stored([first, second]);
      const replies: Array<() => void> = [];
      state.mutateProviderInstance.mockImplementation(
        () => new Promise((resolve) => replies.push(() => resolve(AsyncResult.success({})))),
      );
      await using screen = await render(panel({ targetInstanceId: customId }));
      const rename = async (slug: string, name: string) => {
        await userEvent.click(screen.getByRole("button", { name: `Edit ${slug}`, exact: true }));
        await userEvent.fill(
          screen.getByRole("textbox", { name: "Display name", exact: true }),
          name,
        );
        await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
      };

      await rename("model-a", "Entered A");
      if (replied) await act(() => replies[0]!());
      await rename("model-b", "Entered B");

      expect(state.mutateProviderInstance.mock.calls[1]?.[0]).toEqual({
        operation: "upsert",
        instanceId: customId,
        instance: {
          driver: ProviderDriverKind.make("codex"),
          config: {
            customModels: [
              { ...first, name: "Entered A" },
              { ...second, name: "Entered B" },
            ],
          },
        },
      });

      // The first save's echo lands after both replied, ahead of the second's.
      await act(() => replies.forEach((reply) => reply()));
      state.settings = stored([{ ...first, name: "Entered A" }, second]);
      await screen.rerender(panel({ targetInstanceId: customId }));
      await rename("model-a", "Again A");
      expect(state.mutateProviderInstance.mock.calls[2]?.[0].instance.config.customModels).toEqual([
        { ...first, name: "Again A" },
        { ...second, name: "Entered B" },
      ]);
    },
  );

  it("preserves a failed model draft for retry without including it in another edit", async () => {
    await setup();
    const first = { slug: "model-a", name: "Original A" };
    const second = { slug: "model-b", name: "Original B" };
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          config: { customModels: [first, second] },
        },
      },
    };
    state.mutateProviderInstance
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Save failed"))))
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Still offline"))));
    await using screen = await render(panel({ targetInstanceId: customId }));
    await screen.getByRole("button", { name: "Edit model-a", exact: true }).click();
    const displayName = screen.getByRole("textbox", { name: "Display name", exact: true });
    await userEvent.fill(displayName, "Entered A");
    const save = screen.getByRole("button", { name: "Save", exact: true });
    await save.click();
    await expect.element(save).toBeEnabled();
    await expect.element(displayName).toHaveValue("Entered A");
    await save.click();
    await expect.element(save).toBeEnabled();
    expect(state.mutateProviderInstance.mock.calls[1]?.[0].instance.config.customModels).toEqual([
      { ...first, name: "Entered A" },
      second,
    ]);
    await screen.getByRole("button", { name: "Cancel", exact: true }).click();
    await screen.getByRole("button", { name: "Edit model-b", exact: true }).click();
    await userEvent.fill(displayName, "Entered B");
    await save.click();
    await expect.element(displayName).not.toBeInTheDocument();
    expect(state.mutateProviderInstance.mock.calls[2]?.[0].instance.config.customModels).toEqual([
      first,
      { ...second, name: "Entered B" },
    ]);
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

describe("EnvironmentProviderSettings provider list", () => {
  it("selects a provider when its row is clicked near the edge", async () => {
    await setup();
    const snapshot = provider();
    await setProviders([
      {
        ...snapshot,
        usageLimits: {
          checkedAt: snapshot.checkedAt,
          windows: [{ id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 32 }],
        },
      },
    ]);
    await using _screen = await render(panel());
    const codexUsage = page.getByRole("button", { name: "Codex: 68% weekly remaining" });
    await expect.element(codexUsage).toBeVisible();
    await userEvent.click(codexUsage);
    await expect
      .element(page.getByText("Codex: 68% weekly remaining", { exact: true }))
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    const select = page.getByRole("button", { name: "Select Claude" });
    await expect.element(select).toHaveAttribute("aria-pressed", "false");
    const row = page.elementLocator(select.element().closest('[data-slot="settings-row"]')!);

    await userEvent.click(row, { position: { x: 3, y: 3 } });

    await expect.element(select).toHaveAttribute("aria-pressed", "true");
    await expect.element(codexUsage).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Claude: weekly usage unavailable" }))
      .toBeVisible();
  });
});

describe("EnvironmentProviderSettings account email", () => {
  it("keeps the real email until the hide blur finishes", async () => {
    await setup();
    const email = "developer@example.com";
    await setProviders([{ ...provider(), auth: { status: "authenticated", email } }]);
    await using _screen = await render(panel({ targetInstanceId: codexId }));
    const toggle = page.getByRole("button", { name: "Toggle account email visibility" });
    const button = toggle.element() as HTMLButtonElement;

    await act(() => button.click());
    for (const animation of button.getAnimations()) animation.finish();
    await expect.element(toggle).toHaveTextContent(email);

    await act(() => button.click());
    const blur = button
      .getAnimations()
      .find(
        (animation) =>
          animation instanceof CSSTransition && animation.transitionProperty === "filter",
      )!;
    blur.pause();
    expect(button.textContent).toBe(email);

    await act(() => blur.finish());
    await expect.element(toggle).not.toHaveTextContent(email);
  });

  it("deduplicates account email, hides redundant setup chrome, and omits Claude BYOK sign-in", async () => {
    await setup();
    await act(async () =>
      appAtomRegistry.set(state.config, {
        environment: {
          capabilities: {
            providerInstanceDeletion: true,
            providerConnectionProfiles: true,
            codexByok: true,
          },
        },
      }),
    );
    const claudeId = ProviderInstanceId.make("claudeAgent");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          config: { connectionMode: "existing", runtimeSource: "auto" },
        },
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: { customModelsOnly: true, customModels: ["claude-sonnet"] },
          environment: [
            { name: "ANTHROPIC_BASE_URL", value: "https://api.example.com", sensitive: false },
            { name: "ANTHROPIC_AUTH_TOKEN", value: "", sensitive: true, valueRedacted: true },
          ],
        },
      },
    };
    await setProviders([
      {
        ...provider(),
        auth: {
          status: "authenticated",
          label: "ChatGPT Free Subscription",
          email: "developer@example.com",
        },
        setup: { canAuthenticate: true, canInstall: true },
      },
      {
        ...provider(),
        instanceId: claudeId,
        driver: ProviderDriverKind.make("claudeAgent"),
        customModelsOnly: true,
        auth: { status: "authenticated", type: "customEndpoint" },
        setup: { canAuthenticate: false, canInstall: true },
      },
    ]);

    await using screen = await render(panel({ targetInstanceId: codexId }));
    // Email appears once inside the Account row, not duplicated in the top Status row.
    await expect
      .element(page.getByRole("button", { name: "Toggle account email visibility" }))
      .toBeVisible();
    expect(
      page.getByRole("button", { name: "Toggle account email visibility" }).elements(),
    ).toHaveLength(1);
    await expect.element(page.getByText("Authenticated as")).not.toBeInTheDocument();
    await expect.element(page.getByText("Device that runs this provider.")).not.toBeInTheDocument();
    await expect.element(page.getByText("Shared runtime")).not.toBeInTheDocument();
    await expect.element(page.getByRole("combobox", { name: "Connection method" })).toBeVisible();
    await expect.element(page.getByRole("combobox", { name: "Runtime source" })).toBeVisible();

    // Switching to Claude BYOK keeps Connection + Runtime install without rendering Account login.
    await userEvent.click(page.getByRole("button", { name: "Select Claude" }));
    await expect.element(page.getByRole("button", { name: "Check connection" })).toBeVisible();
    await expect.element(screen.getByText("Account", { exact: true })).not.toBeInTheDocument();
    await expect.element(page.getByText("Device that runs this provider.")).not.toBeInTheDocument();
  });
});

describe("EnvironmentProviderSettings instance removal", () => {
  it("does not send deletion requests to older servers", async () => {
    await setup();
    await act(async () =>
      appAtomRegistry.set(state.config, {
        environment: { capabilities: { providerInstanceDeletion: false } },
      }),
    );
    await using _screen = await render(panel({ targetInstanceId: codexId }));
    await userEvent.click(page.getByRole("button", { name: `Delete instance ${codexId}` }));
    expect(state.mutateProviderInstance).not.toHaveBeenCalled();
    expect(state.confirm).not.toHaveBeenCalled();
  });

  it("resets a configured default instance only once the user confirms", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          config: { binaryPath: "/opt/codex/bin/codex" },
        },
      },
    };
    await setProviders([provider()]);
    await using _screen = await render(panel({ targetInstanceId: codexId }));
    const reset = page.getByRole("button", { name: "Reset Codex provider settings to default" });
    await userEvent.click(reset);

    expect(state.mutateProviderInstance).not.toHaveBeenCalled();
    expect(state.confirm).toHaveBeenCalledOnce();

    state.confirm.mockResolvedValue(true);
    await userEvent.click(reset);
    await vi.waitFor(() =>
      expect(state.mutateProviderInstance).toHaveBeenCalledWith({
        operation: "remove",
        instanceId: codexId,
      }),
    );
    await userEvent.click(page.getByRole("button", { name: `Delete instance ${codexId}` }));
    await vi.waitFor(() =>
      expect(state.mutateProviderInstance).toHaveBeenLastCalledWith({
        operation: "delete",
        instanceId: codexId,
      }),
    );
  });

  it("warns that resetting an enabled default-off provider turns it off", async () => {
    await setup();
    const antigravityId = ProviderInstanceId.make("antigravity");
    const antigravity = ProviderDriverKind.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [antigravityId]: {
          driver: antigravity,
          enabled: true,
          config: { binaryPath: "/opt/antigravity/bin/agy" },
        },
      },
    };
    await setProviders([{ ...provider(), instanceId: antigravityId, driver: antigravity }]);
    await using _screen = await render(panel({ targetInstanceId: antigravityId }));
    await userEvent.click(page.getByRole("button", { name: /^Reset .* provider settings/ }));

    expect(state.confirm).toHaveBeenCalledWith(
      expect.stringContaining("It will also be turned off."),
      {
        variant: "destructive",
      },
    );
    expect(state.mutateProviderInstance).not.toHaveBeenCalled();
  });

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
        operation: "delete",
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

describe("EnvironmentProviderSettings health check interval", () => {
  it("commits interval drafts on blur and Enter and allows retrying rejected edits", async () => {
    await setup();
    await using _screen = await render(panel());
    const input = page.getByRole("textbox", { name: "Provider health check interval in seconds" });

    await userEvent.type(input, "{ArrowUp}{ArrowDown}");
    expect(
      state.updateSettings.mock.calls.map(([patch]) =>
        Duration.toSeconds(patch.backgroundActivity.overrides.providerHealthRefreshInterval),
      ),
    ).toEqual([210, 180]);
    state.updateSettings.mockClear();

    // Replacing 180 with 120 passes through 18, 1, an empty field, 1 and 12.
    await userEvent.type(input, "{Backspace}{Backspace}{Backspace}120");
    await expect.element(input).toHaveValue("120");
    expect(state.updateSettings).not.toHaveBeenCalled();

    await userEvent.tab();
    expect(
      state.updateSettings.mock.calls.map(([patch]) =>
        Duration.toSeconds(patch.backgroundActivity.overrides.providerHealthRefreshInterval),
      ),
    ).toEqual([120]);

    await act(() => state.updateSettings.mock.calls.at(-1)?.[1]?.onFailed?.());
    await expect.element(input).toHaveValue("180");
    await userEvent.type(input, "{Backspace}{Backspace}{Backspace}120");
    // An Enter that confirms an IME candidate must not commit.
    for (const composition of [
      { isComposing: true, keyCode: 13 },
      { isComposing: false, keyCode: 229 },
    ]) {
      await act(() =>
        input.element().dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            ...composition,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
    }
    expect(state.updateSettings).toHaveBeenCalledTimes(1);
    await userEvent.keyboard("{Enter}");
    await expect.element(input).toHaveFocus();
    expect(
      state.updateSettings.mock.calls.map(([patch]) =>
        Duration.toSeconds(patch.backgroundActivity.overrides.providerHealthRefreshInterval),
      ),
    ).toEqual([120, 120]);

    const rejectPrevious = state.updateSettings.mock.calls.at(-1)?.[1]?.onFailed;
    await userEvent.type(input, "{ArrowUp}");
    await act(() => rejectPrevious?.());
    await expect.element(input).toHaveValue("150");
  });

  it("restores the saved interval when a cleared field loses focus", async () => {
    await setup();
    await using _screen = await render(panel());
    const input = page.getByRole("textbox", { name: "Provider health check interval in seconds" });

    await userEvent.type(input, "{Backspace}{Backspace}{Backspace}");
    await userEvent.tab();

    await expect.element(input).toHaveValue("180");
    expect(state.updateSettings).not.toHaveBeenCalled();
  });
});

describe("EnvironmentProviderSettings CLI maintenance", () => {
  it("shows a single status-row update and keeps the manual command in version details", async () => {
    await setup();
    await setProviders([provider()]);
    await using _screen = await render(panel({ targetInstanceId: codexId }));

    const update = page.getByRole("button", { name: "Update now" });
    await expect.element(update).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Update available, view details" }));
    const details = page.getByRole("dialog", { name: "Update available" });
    await expect
      .element(details.getByRole("button", { name: "Copy update command" }))
      .toBeVisible();
    await expect
      .element(details.getByRole("button", { name: "Update now" }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(update);

    expect(state.updateProvider).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { provider: "codex", instanceId: codexId },
    });
  });

  it("uses the exact recommended CLI version instead of reinstalling the latest", async () => {
    await setup();
    const snapshot = provider();
    await setProviders([
      {
        ...snapshot,
        versionAdvisory: { ...snapshot.versionAdvisory!, canInstallVersion: true },
        compatibilityAdvisory: {
          status: "unsupported",
          latestVersionStatus: "unsupported",
          recommendedRange: null,
          recommendedVersion: "0.99.0",
          message: "Install a compatible version.",
        },
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: codexId }));

    await userEvent.click(page.getByRole("button", { name: "Install v0.99.0" }));
    expect(state.updateProvider).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { provider: "codex", instanceId: codexId, targetVersion: "0.99.0" },
    });
  });

  it.each([false, true])("gates one-click reinstall for readOnly=%s", async (readOnly) => {
    await setup();
    const snapshot = provider();
    await setProviders([
      {
        ...snapshot,
        version: null,
        status: "error",
        message: "Missing optional dependency @openai/codex-linux-x64.",
        versionAdvisory: {
          ...snapshot.versionAdvisory!,
          status: "unknown",
          currentVersion: null,
          latestVersion: null,
        },
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: codexId, readOnly }));

    const reinstall = page.getByRole("button", { name: "Reinstall", exact: true });
    if (readOnly) {
      await expect.element(reinstall).not.toBeInTheDocument();
      await userEvent.click(page.getByRole("button", { name: "Reinstall needed, view details" }));
      await expect.element(page.getByRole("button", { name: "Copy update command" })).toBeVisible();
      expect(state.updateProvider).not.toHaveBeenCalled();
      return;
    }

    await userEvent.click(reinstall);
    expect(state.updateProvider).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { provider: "codex", instanceId: codexId },
    });
  });

  it("layers back-to-back ACP regex and replacement edits while the first save is in flight", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("acpRegistry_fireworks");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Fireworks ACP",
          config: { source: "local", commandPath: "fw-acp" },
        },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        displayName: "Fireworks ACP",
      },
    ]);

    let resolveFirst!: (value: AsyncResult.AsyncResult<Record<string, unknown>>) => void;
    state.mutateProviderInstance.mockImplementationOnce(
      () =>
        new Promise<AsyncResult.AsyncResult<Record<string, unknown>>>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    await using _screen = await render(panel({ targetInstanceId: instanceId }));

    const patternInput = page.getByLabelText("Model name regex");
    const replacementInput = page.getByLabelText("Model name replacement");

    await userEvent.fill(patternInput, "[-_]+");
    await userEvent.keyboard("{Enter}");
    expect(state.mutateProviderInstance).toHaveBeenCalledTimes(1);

    await userEvent.fill(replacementInput, " ");
    await userEvent.keyboard("{Enter}");
    expect(state.mutateProviderInstance).toHaveBeenCalledTimes(2);

    expect(state.mutateProviderInstance).toHaveBeenLastCalledWith(
      {
        operation: "upsert",
        instanceId,
        instance: {
          driver: "acpRegistry",
          enabled: true,
          displayName: "Fireworks ACP",
          config: {
            source: "local",
            commandPath: "fw-acp",
            modelNamePattern: "[-_]+",
            modelNameReplacement: " ",
          },
        },
      },
      {},
    );

    await act(async () => {
      resolveFirst(AsyncResult.success({}));
    });
  });
});

const acpId = ProviderInstanceId.make("acpRegistry_fireworks");

const acpSettings = (config: Record<string, unknown>): UnifiedSettings => ({
  ...DEFAULT_UNIFIED_SETTINGS,
  providerInstances: {
    [acpId]: {
      driver: ProviderDriverKind.make("acpRegistry"),
      enabled: true,
      displayName: "Fireworks ACP",
      config,
    },
  },
});

const acpProvider = (overrides?: Partial<ServerProvider>): ServerProvider => ({
  ...provider(),
  instanceId: acpId,
  driver: ProviderDriverKind.make("acpRegistry"),
  displayName: "Fireworks ACP",
  ...overrides,
});

const storedAcpConfig = (extra?: Record<string, unknown>) => ({
  source: "local",
  commandPath: "fw-acp",
  ...extra,
});

describe("EnvironmentProviderSettings ACP async edits", () => {
  it("keeps a later replacement edit after the earlier regex echoes, then layers onto it", async () => {
    await setup();
    state.settings = acpSettings(storedAcpConfig());
    await setProviders([acpProvider()]);

    let resolveFirst!: (value: AsyncResult.AsyncResult<Record<string, unknown>>) => void;
    let resolveSecond!: (value: AsyncResult.AsyncResult<Record<string, unknown>>) => void;
    state.mutateProviderInstance
      .mockImplementationOnce(
        () =>
          new Promise<AsyncResult.AsyncResult<Record<string, unknown>>>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<AsyncResult.AsyncResult<Record<string, unknown>>>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    await using screen = await render(panel({ targetInstanceId: acpId }));
    const patternInput = page.getByLabelText("Model name regex");
    const replacementInput = page.getByLabelText("Model name replacement");

    await userEvent.fill(patternInput, "[-_]+");
    await userEvent.keyboard("{Enter}");
    expect(state.mutateProviderInstance).toHaveBeenCalledTimes(1);

    // The replacement save replies successfully, but its config echo has not arrived yet.
    await userEvent.fill(replacementInput, "  ");
    await userEvent.keyboard("{Enter}");
    expect(state.mutateProviderInstance).toHaveBeenCalledTimes(2);

    // Request 1 lands and the stream echoes only the regex, not the replacement.
    await act(async () => resolveFirst(AsyncResult.success({})));
    state.settings = acpSettings(storedAcpConfig({ modelNamePattern: "[-_]+" }));
    await screen.rerender(panel({ targetInstanceId: acpId }));

    await expect.element(replacementInput).toHaveValue("  ");

    // Request 2 resolves before its V2 echo arrives; the later edit must survive that reply.
    await act(async () => resolveSecond(AsyncResult.success({})));
    await expect.element(replacementInput).toHaveValue("  ");

    // The next edit layers onto the still-pending V2 config, not just the stored V1.
    await userEvent.fill(replacementInput, " replaced");
    await userEvent.keyboard("{Enter}");
    expect(state.mutateProviderInstance).toHaveBeenLastCalledWith(
      {
        operation: "upsert",
        instanceId: acpId,
        instance: {
          driver: "acpRegistry",
          enabled: true,
          displayName: "Fireworks ACP",
          config: storedAcpConfig({
            modelNamePattern: "[-_]+",
            modelNameReplacement: " replaced",
          }),
        },
      },
      {},
    );
  });

  it("rolls a replacement edit back to the stored value when its save fails", async () => {
    await setup();
    state.settings = acpSettings(storedAcpConfig({ modelNamePattern: "[-_]+" }));
    await setProviders([acpProvider()]);
    state.mutateProviderInstance.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("Save failed"))),
    );

    await using _screen = await render(panel({ targetInstanceId: acpId }));
    const replacementInput = page.getByLabelText("Model name replacement");

    await userEvent.fill(replacementInput, "boom");
    await userEvent.keyboard("{Enter}");

    await expect.element(replacementInput).toHaveValue("");
    expect(state.mutateProviderInstance).toHaveBeenCalledTimes(1);
  });

  it("does not send a whitespace-only edit into an empty omit field", async () => {
    await setup();
    state.settings = acpSettings(storedAcpConfig());
    await setProviders([acpProvider()]);

    await using _screen = await render(panel({ targetInstanceId: acpId }));
    const patternInput = page.getByLabelText("Model name regex");

    await userEvent.fill(patternInput, "   ");
    await userEvent.keyboard("{Enter}");

    await expect.element(patternInput).toHaveValue("");
    expect(state.mutateProviderInstance).not.toHaveBeenCalled();
  });
});

describe("EnvironmentProviderSettings ACP usage badge", () => {
  it("hides the Unknown badge for a provider that does not read usage", async () => {
    await setup();
    state.settings = acpSettings(storedAcpConfig());
    await setProviders([acpProvider({ usageLimits: undefined })]);

    await using _screen = await render(panel({ targetInstanceId: acpId }));

    await expect.element(page.getByText("Unknown", { exact: true })).not.toBeInTheDocument();
  });

  it("keeps the badge when usage access is needed", async () => {
    await setup();
    state.settings = acpSettings(storedAcpConfig());
    await setProviders([
      acpProvider({
        usageLimits: {
          checkedAt: "2026-07-24T12:00:00.000Z",
          windows: [],
          needsUsageAccess: true,
        },
      }),
    ]);

    await using _screen = await render(panel({ targetInstanceId: acpId }));

    await expect.element(page.getByText("Unknown", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: /Allow usage access/ })).toBeVisible();
  });

  it("keeps an external quota badge on an ACP instance that does not read usage", async () => {
    await setup();
    state.settings = acpSettings(storedAcpConfig());
    await setProviders([acpProvider({ usageLimits: undefined })]);
    await act(async () =>
      appAtomRegistry.set(state.config, {
        environment: { capabilities: { providerInstanceDeletion: true } },
        usageLimitSources: [
          {
            id: UsageLimitSourceId.make("http-quota"),
            kind: "http",
            label: "Quotas",
            checkedAt: "2026-07-24T12:00:00.000Z",
            accounts: [],
            quotaAccounts: [
              {
                id: "bound",
                label: "API account",
                providerInstanceId: acpId,
                windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 32 }],
              },
            ],
          },
        ],
      }),
    );

    await using _screen = await render(panel({ targetInstanceId: acpId }));

    // hideWhenUnavailable only drops a null summary; a bound external quota still shows.
    await expect
      .element(page.getByRole("button", { name: "Fireworks ACP: Weekly, 68% remaining" }))
      .toBeVisible();
  });
});

describe("EnvironmentProviderSettings local ACP account section", () => {
  it("hides an empty account section once sign-in discovery has finished", async () => {
    await setup();
    state.settings = acpSettings(storedAcpConfig());
    await setProviders([
      acpProvider({
        installed: true,
        setup: { canAuthenticate: false, canInstall: false },
        nativeSessions: { canList: true, canLoad: true, canResume: true },
      }),
    ]);

    await using _screen = await render(panel({ targetInstanceId: acpId }));

    await expect.element(page.getByText("Account", { exact: true })).not.toBeInTheDocument();
  });

  it("keeps the account section while ACP sign-in discovery is pending", async () => {
    await setup();
    state.settings = acpSettings(storedAcpConfig());
    await setProviders([
      acpProvider({
        installed: true,
        setup: { canAuthenticate: false, canInstall: false },
        nativeSessions: undefined,
      }),
    ]);

    await using _screen = await render(panel({ targetInstanceId: acpId }));

    await expect.element(page.getByText("Account", { exact: true })).toBeVisible();
  });

  it("keeps the account section when the provider can authenticate", async () => {
    await setup();
    state.settings = acpSettings(storedAcpConfig());
    await setProviders([
      acpProvider({
        installed: true,
        setup: { canAuthenticate: true, canInstall: false },
        nativeSessions: { canList: true, canLoad: true, canResume: true },
      }),
    ]);

    await using _screen = await render(panel({ targetInstanceId: acpId }));

    await expect.element(page.getByText("Account", { exact: true })).toBeVisible();
  });
});

describe("EnvironmentProviderSettings provider ordering", () => {
  const claudeId = ProviderInstanceId.make("claudeAgent");

  it("renders providers in persisted providerInstanceOrder order", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstanceOrder: [claudeId, customId, codexId],
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Work",
        },
      },
    };

    await using screen = await render(panel());

    const labels = [...screen.container.querySelectorAll('button[aria-label^="Select "]')].map(
      (element) => element.getAttribute("aria-label"),
    );
    expect(labels).toEqual(["Select Claude", "Select Work", "Select Codex"]);
  });

  it("reorders providers via long-press drag without interfering with quick clicks or switches", async () => {
    await setup();
    await act(async () =>
      appAtomRegistry.set(state.config, {
        environment: {
          capabilities: { providerInstanceDeletion: true, providerInstanceOrder: true },
        },
      }),
    );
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

    await using screen = await render(panel());
    // Each row exposes a single tab stop on the Select button (no outer role="group" wrapper).
    expect(screen.container.querySelectorAll('[role="group"][tabindex]')).toHaveLength(0);
    await expect.element(page.getByText("Long-press and drag to reorder providers.")).toBeVisible();

    const pointerAt = (element: Element, yOffset = 0) => {
      const rect = element.getBoundingClientRect();
      return {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        button: 0,
        buttons: 1,
        pointerId: 1,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2 + yOffset,
      };
    };

    // Quick click selects immediately without triggering drag or settings updates.
    await userEvent.click(screen.getByRole("button", { name: "Select Work" }));
    await expect
      .element(screen.getByRole("button", { name: "Select Work" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(state.updateSettings).not.toHaveBeenCalled();

    // Pressing Enter on the row button selects it without activating drag.
    const codexButton = screen
      .getByRole("button", { name: "Select Codex" })
      .element() as HTMLElement;
    codexButton.focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("button", { name: "Select Codex" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(state.updateSettings).not.toHaveBeenCalled();

    using _timers = fakeTimers();

    // Holding on the trailing switch control must never activate row dragging.
    const workSwitch = screen.getByRole("switch", { name: "Enable Work" }).element();
    const codexRow = screen.getByRole("button", { name: "Select Codex" }).element();
    const claudeRow = screen.getByRole("button", { name: "Select Claude" }).element();
    await act(() => {
      workSwitch.dispatchEvent(new PointerEvent("pointerdown", pointerAt(workSwitch)));
    });
    await act(() => vi.advanceTimersByTime(300));
    await act(() => {
      document.dispatchEvent(new PointerEvent("pointermove", pointerAt(codexRow)));
      document.dispatchEvent(new PointerEvent("pointerup", { ...pointerAt(codexRow), buttons: 0 }));
    });
    expect(state.updateSettings).not.toHaveBeenCalled();

    // Releasing before the 250ms delay does not start a drag.
    await act(() => {
      claudeRow.dispatchEvent(new PointerEvent("pointerdown", pointerAt(claudeRow)));
    });
    await act(() => vi.advanceTimersByTime(249));
    await act(() => {
      document.dispatchEvent(
        new PointerEvent("pointerup", { ...pointerAt(claudeRow), buttons: 0 }),
      );
    });
    expect(state.updateSettings).not.toHaveBeenCalled();

    // Long-press on the Claude row for 250ms, drag over Codex, and release.
    await act(() => {
      claudeRow.dispatchEvent(new PointerEvent("pointerdown", pointerAt(claudeRow)));
    });
    await act(() => vi.advanceTimersByTime(250));
    await act(() => vi.advanceTimersByTime(20));
    await act(() => {
      document.dispatchEvent(new PointerEvent("pointermove", pointerAt(codexRow)));
    });
    await act(() => vi.advanceTimersByTime(20));
    await act(() => {
      document.dispatchEvent(new PointerEvent("pointerup", { ...pointerAt(codexRow), buttons: 0 }));
    });
    await act(() => vi.advanceTimersByTime(20));

    expect(state.updateSettings).toHaveBeenCalledWith(
      { providerInstanceOrder: [claudeId, codexId, customId] },
      expect.objectContaining({ onFailed: expect.any(Function) }),
    );
    const reorderedLabels = [
      ...screen.container.querySelectorAll('button[aria-label^="Select "]'),
    ].map((element) => element.getAttribute("aria-label"));
    expect(reorderedLabels).toEqual(["Select Claude", "Select Codex", "Select Work"]);
    // Selected detail panel remains on Codex after reordering.
    await expect
      .element(screen.getByRole("button", { name: "Select Codex" }))
      .toHaveAttribute("aria-pressed", "true");
  });

  it("disables provider reordering when providerInstanceOrder capability is missing or false", async () => {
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

    await using screen = await render(panel());

    expect(screen.container.textContent).not.toContain("Long-press and drag to reorder providers.");
    const claudeRow = screen.getByRole("button", { name: "Select Claude" }).element();
    const codexRow = screen.getByRole("button", { name: "Select Codex" }).element();
    expect(claudeRow.getAttribute("aria-roledescription")).toBeNull();

    using _timers = fakeTimers();
    const pointerAt = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        button: 0,
        buttons: 1,
        pointerId: 1,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      };
    };
    await act(() => {
      claudeRow.dispatchEvent(new PointerEvent("pointerdown", pointerAt(claudeRow)));
    });
    await act(() => vi.advanceTimersByTime(300));
    await act(() => {
      document.dispatchEvent(new PointerEvent("pointermove", pointerAt(codexRow)));
      document.dispatchEvent(new PointerEvent("pointerup", { ...pointerAt(codexRow), buttons: 0 }));
    });
    expect(state.updateSettings).not.toHaveBeenCalled();
  });

  it("prevents touch pointerdown from hijacking drag and ignores touch drag on interactive controls", async () => {
    await setup();
    await act(async () =>
      appAtomRegistry.set(state.config, {
        environment: {
          capabilities: { providerInstanceDeletion: true, providerInstanceOrder: true },
        },
      }),
    );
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

    await using screen = await render(panel());
    using _timers = fakeTimers();

    const workSwitch = screen.getByRole("switch", { name: "Enable Work" }).element();
    const codexRow = screen.getByRole("button", { name: "Select Codex" }).element();
    const claudeRow = screen.getByRole("button", { name: "Select Claude" }).element();

    const coordsAt = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return {
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      };
    };

    const touchEvent = (
      type: "touchstart" | "touchmove" | "touchend",
      target: Element,
      coordElement: Element = target,
    ) => {
      const { clientX, clientY } = coordsAt(coordElement);
      const touch = new Touch({
        identifier: 1,
        target,
        clientX,
        clientY,
      });
      const activeTouches = type === "touchend" ? [] : [touch];
      return new TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        touches: activeTouches,
        targetTouches: activeTouches,
        changedTouches: [touch],
      });
    };

    // Touch starting on an interactive control must not activate dragging.
    await act(() => {
      workSwitch.dispatchEvent(touchEvent("touchstart", workSwitch));
    });
    await act(() => vi.advanceTimersByTime(300));
    await act(() => {
      workSwitch.dispatchEvent(touchEvent("touchmove", workSwitch, codexRow));
      workSwitch.dispatchEvent(touchEvent("touchend", workSwitch, codexRow));
    });
    expect(state.updateSettings).not.toHaveBeenCalled();

    // A touch pointerdown alone must not activate ProviderRowPointerSensor.
    const pointerAt = (element: Element) => ({
      bubbles: true,
      cancelable: true,
      isPrimary: true,
      button: 0,
      buttons: 1,
      pointerId: 1,
      pointerType: "touch",
      ...coordsAt(element),
    });
    await act(() => {
      claudeRow.dispatchEvent(new PointerEvent("pointerdown", pointerAt(claudeRow)));
    });
    await act(() => vi.advanceTimersByTime(300));
    await act(() => {
      document.dispatchEvent(new PointerEvent("pointermove", pointerAt(codexRow)));
      document.dispatchEvent(new PointerEvent("pointerup", { ...pointerAt(codexRow), buttons: 0 }));
    });
    expect(state.updateSettings).not.toHaveBeenCalled();

    // Realistic touch sequence: pointerdown(touch) + touchstart + pointercancel during drag still completes via ProviderRowTouchSensor.
    await act(() => {
      claudeRow.dispatchEvent(new PointerEvent("pointerdown", pointerAt(claudeRow)));
      claudeRow.dispatchEvent(touchEvent("touchstart", claudeRow));
    });
    await act(() => vi.advanceTimersByTime(250));
    await act(() => vi.advanceTimersByTime(20));
    await act(() => {
      document.dispatchEvent(
        new PointerEvent("pointercancel", { ...pointerAt(claudeRow), buttons: 0 }),
      );
      claudeRow.dispatchEvent(touchEvent("touchmove", claudeRow, codexRow));
    });
    await act(() => vi.advanceTimersByTime(20));
    await act(() => {
      claudeRow.dispatchEvent(touchEvent("touchend", claudeRow, codexRow));
    });
    await act(() => vi.advanceTimersByTime(20));

    expect(state.updateSettings).toHaveBeenCalledWith(
      { providerInstanceOrder: [claudeId, codexId, customId] },
      expect.objectContaining({ onFailed: expect.any(Function) }),
    );
    const reorderedLabels = [
      ...screen.container.querySelectorAll('button[aria-label^="Select "]'),
    ].map((element) => element.getAttribute("aria-label"));
    expect(reorderedLabels).toEqual(["Select Claude", "Select Codex", "Select Work"]);
  });

  it("keeps the reorder hint unclipped inside the provider card and settings viewport at 800px height", async () => {
    await setup();
    await page.viewport(1280, 800);
    await act(async () =>
      appAtomRegistry.set(state.config, {
        environment: {
          capabilities: { providerInstanceDeletion: true, providerInstanceOrder: true },
        },
      }),
    );
    const ids = Array.from({ length: 12 }, (_, index) =>
      ProviderInstanceId.make(`custom-${index}`),
    );
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: Object.fromEntries(
        ids.map((id, index) => [
          id,
          {
            driver: ProviderDriverKind.make("codex"),
            displayName: `Provider ${index}`,
            enabled: true,
          },
        ]),
      ),
    };
    await setProviders(
      ids.map((id) => ({
        instanceId: id,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "0.100.0",
        status: "ready" as const,
        auth: { status: "authenticated" as const },
        checkedAt: "2026-03-17T19:12:28.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      })),
    );

    await using _screen = await render(
      <div className="box-border flex h-dvh flex-col p-10">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden border">
          <div className="h-[49px] shrink-0 border-b" />
          <div
            data-testid="settings-scroll-container"
            className="min-h-0 flex-1 overflow-y-auto px-6 pt-6 pb-12"
          >
            {panel({ targetInstanceId: ids[0]! })}
          </div>
        </div>
      </div>,
    );
    const hint = page.getByText("Long-press and drag to reorder providers.");
    await expect.element(hint).toBeVisible();

    const hintEl = hint.element();
    const cardEl = hintEl.closest(".overflow-hidden");
    const scrollEl = page.getByTestId("settings-scroll-container").element();
    expect(cardEl).not.toBeNull();
    const hintRect = hintEl.getBoundingClientRect();
    const cardRect = cardEl!.getBoundingClientRect();
    const scrollRect = scrollEl.getBoundingClientRect();
    expect(hintRect.top).toBeGreaterThanOrEqual(cardRect.top);
    expect(hintRect.bottom).toBeLessThanOrEqual(cardRect.bottom + 0.5);
    expect(hintRect.bottom).toBeLessThanOrEqual(scrollRect.bottom + 0.5);
    expect(hintRect.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(cardRect.height).toBeLessThanOrEqual(584.5);
  });
});
