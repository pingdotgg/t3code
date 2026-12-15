import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerConfig,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";

const updateSettings = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({
  config: null as Atom.Writable<ServerConfig | null> | null,
  instances: {} as UnifiedSettings["providerInstances"],
  meituanIntegrationEnabled: false,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: () => state.config! },
  };
});

function setup() {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  updateSettings.mockClear();
  state.config = Atom.make<ServerConfig | null>(null);
  state.instances = {};
  state.meituanIntegrationEnabled = false;
}

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: ((_environmentId: unknown, selector: (s: unknown) => unknown) =>
    selector({
      providerInstances: state.instances,
      meituanIntegrationEnabled: state.meituanIntegrationEnabled,
    })) as never,
  useUpdateEnvironmentSettings: (() => updateSettings) as never,
}));
vi.mock(import("./SecretSourceInput"), async (original) => ({
  ...(await original()),
  useSecretSources: () => [],
}));

import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";

describe("AddUsageLimitSourceDialog", () => {
  it("adds the hub when Enter is pressed in a field", async () => {
    setup();
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        onOpenChange={onOpenChange}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.type(page.getByLabelText("Hub URL"), "https://hub.example.ts.net:8318");
    await userEvent.type(page.getByLabelText("Management key"), "secret-key{Enter}");

    expect(updateSettings).toHaveBeenCalledOnce();
    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        "cliproxy-hub.example.ts.net-8318": expect.objectContaining({
          url: "https://hub.example.ts.net:8318",
          managementKey: "secret-key",
        }),
      },
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("omits browser cookie domains input on an HTTP quota source", async () => {
    setup();
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        onOpenChange={onOpenChange}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await expect
      .element(page.getByLabelText("Browser cookie domains (optional)"))
      .not.toBeInTheDocument();
    await userEvent.type(page.getByLabelText("Endpoint URL"), "http://uiliugang.ide:8082/v1/usage");
    await userEvent.type(page.getByLabelText("Bearer token (optional)"), "usage-token{Enter}");

    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        "http-uiliugang.ide-8082": expect.objectContaining({
          kind: "http",
          url: "http://uiliugang.ide:8082/v1/usage",
          managementKey: "usage-token",
        }),
      },
    });
  });

  it("keeps a saved secret when editing without retyping it", async () => {
    setup();
    const id = UsageLimitSourceId.make("http-api.openai.com");
    const source = {
      kind: "http" as const,
      format: "openaiCosts" as const,
      url: "https://api.openai.com/v1/organization/costs",
      managementKey: "••••••",
      monthlyBudgetUsd: 200,
      enabled: true,
    };
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        editing={{ id, source }}
        onOpenChange={vi.fn()}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    const key = page.getByLabelText("Admin API key");
    await expect.element(key).toHaveValue("");
    await userEvent.type(page.getByLabelText("Label (optional)"), "Codex API{Enter}");

    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        [id]: expect.objectContaining({
          managementKey: "••••••",
          monthlyBudgetUsd: 200,
        }),
      },
    });
  });

  it("replaces a saved secret when a new key is typed", async () => {
    setup();
    const id = UsageLimitSourceId.make("http-api.openai.com");
    const source = {
      kind: "http" as const,
      format: "openaiCosts" as const,
      url: "https://api.openai.com/v1/organization/costs",
      managementKey: "••••••",
      monthlyBudgetUsd: 200,
      enabled: true,
    };
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        editing={{ id, source }}
        onOpenChange={vi.fn()}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.type(page.getByLabelText("Admin API key"), "sk-admin-new");
    await userEvent.type(page.getByLabelText("Label (optional)"), "Codex API{Enter}");

    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        [id]: expect.objectContaining({ managementKey: "sk-admin-new" }),
      },
    });
  });

  it("configures an OpenAI Costs source with Admin API key and monthly budget", async () => {
    setup();
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        onOpenChange={onOpenChange}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.click(page.getByRole("combobox", { name: "Source type" }));
    await userEvent.click(page.getByRole("option", { name: "OpenAI Costs (Codex API)" }));
    await userEvent.type(page.getByLabelText("Admin API key"), "sk-admin-secret");
    await userEvent.clear(page.getByLabelText("Monthly budget (USD)"));
    await userEvent.type(page.getByLabelText("Monthly budget (USD)"), "200");
    await userEvent.type(page.getByLabelText("Label (optional)"), "Codex API{Enter}");

    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        "http-api.openai.com": expect.objectContaining({
          kind: "http",
          format: "openaiCosts",
          url: "https://api.openai.com/v1/organization/costs",
          managementKey: "sk-admin-secret",
          monthlyBudgetUsd: 200,
          label: "Codex API",
        }),
      },
    });
  });

  it("hides Meituan personal quota option when Meituan integration is disabled", async () => {
    setup();
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        onOpenChange={vi.fn()}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.click(page.getByRole("combobox", { name: "Source type" }));
    await expect.element(page.getByRole("option", { name: "HTTP quota endpoint" })).toBeVisible();
    await expect
      .element(page.getByRole("option", { name: "Meituan personal quota" }))
      .not.toBeInTheDocument();
  });

  it("configures a local Meituan personal quota source when Meituan integration is enabled", async () => {
    setup();
    state.meituanIntegrationEnabled = true;
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        onOpenChange={onOpenChange}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.click(page.getByRole("combobox", { name: "Source type" }));
    await userEvent.click(page.getByRole("option", { name: "Meituan personal quota" }));
    await userEvent.type(page.getByLabelText("Label (optional)"), "Meituan personal quota{Enter}");

    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        "http-ssosv.sankuai.com": expect.objectContaining({
          kind: "http",
          format: "meituanOidc",
          url: "https://ssosv.sankuai.com",
          managementKey: "",
          label: "Meituan personal quota",
        }),
      },
    });
  });

  it("binds quota accounts independently and preserves overrides absent from the latest response", async () => {
    setup();
    const id = UsageLimitSourceId.make("http-quota");
    const instanceId = ProviderInstanceId.make("api");
    state.instances = {
      [instanceId]: { driver: ProviderDriverKind.make("codex"), displayName: "API provider" },
    };
    state.config = Atom.make<ServerConfig | null>({
      environment: { capabilities: { httpQuotaAccountBindings: true } },
      usageLimitSources: [
        {
          id,
          kind: "http",
          label: "Quota",
          checkedAt: "2026-12-01T00:00:00Z",
          accounts: [],
          quotaAccounts: [
            { id: "daily", label: "Daily account", windows: [] },
            { id: "monthly", label: "Monthly account", windows: [] },
          ],
        },
      ],
    } as unknown as ServerConfig);
    const source = {
      kind: "http" as const,
      url: "https://quota.test/v1",
      managementKey: "",
      enabled: true,
      accountBindings: { missing: instanceId, monthly: instanceId },
    };
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        editing={{ id, source }}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
        onOpenChange={vi.fn()}
      />,
    );

    await page.getByRole("button", { name: "Provider for Daily account" }).click();
    await page.getByRole("menuitemcheckbox", { name: "API provider", exact: true }).click();
    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("button", { name: "Provider for Daily account" }))
      .toHaveTextContent("API provider");
    await page.getByRole("button", { name: "Provider for Monthly account" }).click();
    await page.getByRole("menuitemcheckbox", { name: "None", exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "Provider for Monthly account" }))
      .toHaveTextContent("None");
    await expect
      .element(page.getByRole("button", { name: "Provider for missing" }))
      .toHaveTextContent("API provider");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(updateSettings).toHaveBeenLastCalledWith({
      usageLimitSources: {
        [id]: expect.objectContaining({
          accountBindings: { daily: instanceId, monthly: null, missing: instanceId },
        }),
      },
    });
    const firstSaved = updateSettings.mock.lastCall?.[0] as {
      usageLimitSources: Record<string, Record<string, unknown>>;
    };
    expect("accountProviderBindings" in firstSaved.usageLimitSources[id]!).toBe(false);

    await page.getByRole("button", { name: "Provider for Monthly account" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Source default", exact: true }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(updateSettings).toHaveBeenLastCalledWith({
      usageLimitSources: {
        [id]: expect.objectContaining({ accountBindings: { missing: instanceId } }),
      },
    });
  });

  it("binds several providers to one account and removes a single provider by its chip", async () => {
    setup();
    const id = UsageLimitSourceId.make("http-meituan");
    const providerIds = {
      claudeCatpaw: ProviderInstanceId.make("claude-catpaw"),
      codexCatpaw: ProviderInstanceId.make("codex-catpaw"),
      codexApi: ProviderInstanceId.make("codex-api"),
      claudeApi: ProviderInstanceId.make("claude-api"),
      missing: ProviderInstanceId.make("missing"),
    };
    const instance = (displayName: string) => ({
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName,
    });
    state.instances = {
      [providerIds.claudeCatpaw]: instance("Claude · Catpaw"),
      [providerIds.codexCatpaw]: instance("Codex Catpaw"),
      [providerIds.codexApi]: instance("Codex API"),
      [providerIds.claudeApi]: instance("Claude · API"),
      [providerIds.missing]: instance("API provider"),
    };
    state.config = Atom.make<ServerConfig | null>({
      environment: { capabilities: { httpQuotaAccountBindings: true } },
      usageLimitSources: [
        {
          id,
          kind: "http",
          label: "Meituan",
          checkedAt: "2026-12-01T00:00:00Z",
          accounts: [],
          quotaAccounts: [
            { id: "catpaw-personal", label: "CatPaw Console", windows: [] },
            { id: "friday-personal", label: "FRIDAY", windows: [] },
          ],
        },
      ],
    } as unknown as ServerConfig);
    const source = {
      kind: "http" as const,
      format: "meituanOidc" as const,
      url: "https://ssosv.sankuai.com",
      managementKey: "",
      accountBindings: { missing: providerIds.missing },
      enabled: true,
    };
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        editing={{ id, source }}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
        onOpenChange={vi.fn()}
      />,
    );

    await page.getByRole("button", { name: "Provider for CatPaw Console" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Claude · Catpaw", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Codex Catpaw", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Codex API", exact: true }).click();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: "Codex API", exact: true }))
      .toBeChecked();
    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("button", { name: "Provider for CatPaw Console" }))
      .toHaveTextContent("Claude · Catpaw, Codex Catpaw, Codex API");

    await page.getByRole("button", { name: "Provider for FRIDAY" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Claude · API", exact: true }).click();
    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("button", { name: "Provider for FRIDAY" }))
      .toHaveTextContent("Claude · API");

    await page.getByRole("button", { name: "Remove Codex Catpaw · CatPaw Console" }).click();
    await expect
      .element(page.getByRole("button", { name: "Provider for CatPaw Console" }))
      .toHaveTextContent("Claude · Catpaw, Codex API");
    await expect
      .element(page.getByRole("button", { name: "Remove Codex Catpaw · CatPaw Console" }))
      .not.toBeInTheDocument();

    await page.getByRole("button", { name: "Save", exact: true }).click();
    const saved = updateSettings.mock.lastCall?.[0] as {
      usageLimitSources: Record<string, Record<string, unknown>>;
    };
    expect(saved.usageLimitSources[id]).toEqual(
      expect.objectContaining({
        accountBindings: {
          "catpaw-personal": providerIds.claudeCatpaw,
          "friday-personal": providerIds.claudeApi,
          missing: providerIds.missing,
        },
        accountProviderBindings: {
          "catpaw-personal": [providerIds.claudeCatpaw, providerIds.codexApi],
        },
      }),
    );
  });

  it("restores saved multi-provider bindings, drops the multi map when downgraded, and keeps missing accounts", async () => {
    setup();
    const id = UsageLimitSourceId.make("http-meituan");
    const providerIds = {
      claudeCatpaw: ProviderInstanceId.make("claude-catpaw"),
      codexCatpaw: ProviderInstanceId.make("codex-catpaw"),
      missing: ProviderInstanceId.make("missing"),
    };
    const instance = (displayName: string) => ({
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName,
    });
    state.instances = {
      [providerIds.claudeCatpaw]: instance("Claude · Catpaw"),
      [providerIds.codexCatpaw]: instance("Codex Catpaw"),
      [providerIds.missing]: instance("API provider"),
    };
    state.config = Atom.make<ServerConfig | null>({
      environment: { capabilities: { httpQuotaAccountBindings: true } },
      usageLimitSources: [
        {
          id,
          kind: "http",
          label: "Meituan",
          checkedAt: "2026-12-01T00:00:00Z",
          accounts: [],
          quotaAccounts: [{ id: "catpaw-personal", label: "CatPaw Console", windows: [] }],
        },
      ],
    } as unknown as ServerConfig);
    const source = {
      kind: "http" as const,
      format: "meituanOidc" as const,
      url: "https://ssosv.sankuai.com",
      managementKey: "",
      accountBindings: {
        "catpaw-personal": providerIds.claudeCatpaw,
        missing: providerIds.missing,
      },
      accountProviderBindings: {
        "catpaw-personal": [providerIds.claudeCatpaw, providerIds.codexCatpaw],
      },
      enabled: true,
    };
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        editing={{ id, source }}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
        onOpenChange={vi.fn()}
      />,
    );

    await expect
      .element(page.getByRole("button", { name: "Provider for CatPaw Console" }))
      .toHaveTextContent("Claude · Catpaw, Codex Catpaw");
    await expect
      .element(page.getByRole("button", { name: "Provider for missing" }))
      .toHaveTextContent("API provider");

    await page.getByRole("button", { name: "Remove Codex Catpaw · CatPaw Console" }).click();
    await expect
      .element(page.getByRole("button", { name: "Provider for CatPaw Console" }))
      .toHaveTextContent("Claude · Catpaw");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const saved = updateSettings.mock.lastCall?.[0] as {
      usageLimitSources: Record<string, Record<string, unknown>>;
    };
    expect(saved.usageLimitSources[id]).toEqual(
      expect.objectContaining({
        accountBindings: {
          "catpaw-personal": providerIds.claudeCatpaw,
          missing: providerIds.missing,
        },
      }),
    );
    expect("accountProviderBindings" in saved.usageLimitSources[id]!).toBe(false);
  });

  it("labels identical provider chips by account and removes each independently", async () => {
    setup();
    const id = UsageLimitSourceId.make("http-quota");
    const instanceId = ProviderInstanceId.make("api");
    state.instances = {
      [instanceId]: { driver: ProviderDriverKind.make("codex"), displayName: "API provider" },
    };
    state.config = Atom.make<ServerConfig | null>({
      environment: { capabilities: { httpQuotaAccountBindings: true } },
      usageLimitSources: [
        {
          id,
          kind: "http",
          label: "Quota",
          checkedAt: "2026-12-01T00:00:00Z",
          accounts: [],
          quotaAccounts: [
            { id: "daily", label: "Daily account", windows: [] },
            { id: "monthly", label: "Monthly account", windows: [] },
          ],
        },
      ],
    } as unknown as ServerConfig);
    const source = {
      kind: "http" as const,
      url: "https://quota.test/v1",
      managementKey: "",
      enabled: true,
    };
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        editing={{ id, source }}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
        onOpenChange={vi.fn()}
      />,
    );

    for (const account of ["Daily account", "Monthly account"]) {
      await page.getByRole("button", { name: `Provider for ${account}` }).click();
      await page.getByRole("menuitemcheckbox", { name: "API provider", exact: true }).click();
      await userEvent.keyboard("{Escape}");
    }
    const dailyChip = page.getByRole("button", {
      name: "Remove API provider · Daily account",
    });
    const monthlyChip = page.getByRole("button", {
      name: "Remove API provider · Monthly account",
    });
    await expect.element(dailyChip).toBeVisible();
    await expect.element(monthlyChip).toBeVisible();

    await dailyChip.click();
    await expect
      .element(page.getByRole("button", { name: "Provider for Daily account" }))
      .toHaveTextContent("None");
    await expect
      .element(page.getByRole("button", { name: "Provider for Daily account" }))
      .not.toHaveTextContent("API provider");
    await expect
      .element(page.getByRole("button", { name: "Provider for Monthly account" }))
      .toHaveTextContent("API provider");
    await expect.element(dailyChip).not.toBeInTheDocument();
    await expect.element(monthlyChip).toBeVisible();

    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(updateSettings).toHaveBeenLastCalledWith({
      usageLimitSources: {
        [id]: expect.objectContaining({
          accountBindings: { daily: null, monthly: instanceId },
        }),
      },
    });
  });

  it("does not present a saved override as the source default", async () => {
    setup();
    const id = UsageLimitSourceId.make("http-quota");
    const instanceId = ProviderInstanceId.make("api");
    state.instances = {
      [instanceId]: { driver: ProviderDriverKind.make("codex"), displayName: "API provider" },
    };
    state.config = Atom.make<ServerConfig | null>({
      environment: { capabilities: { httpQuotaAccountBindings: true } },
      usageLimitSources: [
        {
          id,
          kind: "http",
          label: "Quota",
          checkedAt: "2026-12-01T00:00:00Z",
          accounts: [],
          quotaAccounts: [
            { id: "daily", label: "Daily account", providerInstanceId: instanceId, windows: [] },
          ],
        },
      ],
    } as unknown as ServerConfig);
    const source = {
      kind: "http" as const,
      url: "https://quota.test/v1",
      managementKey: "",
      accountBindings: { daily: instanceId },
      enabled: true,
    };
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        editing={{ id, source }}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
        onOpenChange={vi.fn()}
      />,
    );

    await page.getByRole("button", { name: "Provider for Daily account" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Source default", exact: true }).click();
    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("button", { name: "Provider for Daily account" }))
      .toHaveTextContent("Source default");
    await expect
      .element(page.getByRole("button", { name: "Provider for Daily account" }))
      .not.toHaveTextContent("API provider");

    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(updateSettings).toHaveBeenLastCalledWith({
      usageLimitSources: {
        [id]: expect.objectContaining({ accountBindings: {} }),
      },
    });
  });

  it("renders quota accounts whose ids are prototype property names", async () => {
    setup();
    const id = UsageLimitSourceId.make("http-quota");
    const instanceId = ProviderInstanceId.make("api");
    state.instances = {
      [instanceId]: { driver: ProviderDriverKind.make("codex"), displayName: "API provider" },
    };
    state.config = Atom.make<ServerConfig | null>({
      environment: { capabilities: { httpQuotaAccountBindings: true } },
      usageLimitSources: [
        {
          id,
          kind: "http",
          label: "Quota",
          checkedAt: "2026-12-01T00:00:00Z",
          accounts: [],
          quotaAccounts: [
            { id: "toString", label: "ToString account", windows: [] },
            { id: "constructor", label: "Constructor account", windows: [] },
          ],
        },
      ],
    } as unknown as ServerConfig);
    const source = {
      kind: "http" as const,
      url: "https://quota.test/v1",
      managementKey: "",
      enabled: true,
    };
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        editing={{ id, source }}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
        onOpenChange={vi.fn()}
      />,
    );

    await expect
      .element(page.getByRole("button", { name: "Provider for ToString account" }))
      .toHaveTextContent("Source default");
    await expect
      .element(page.getByRole("button", { name: "Provider for ToString account" }))
      .not.toHaveTextContent("API provider");
    await expect
      .element(page.getByRole("button", { name: "Provider for Constructor account" }))
      .toHaveTextContent("Source default");
    await expect
      .element(page.getByRole("button", { name: "Provider for Constructor account" }))
      .not.toHaveTextContent("API provider");

    await page.getByRole("button", { name: "Provider for Constructor account" }).click();
    await page.getByRole("menuitemcheckbox", { name: "API provider", exact: true }).click();
    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("button", { name: "Provider for Constructor account" }))
      .toHaveTextContent("API provider");

    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(updateSettings).toHaveBeenLastCalledWith({
      usageLimitSources: {
        [id]: expect.objectContaining({ accountBindings: { constructor: instanceId } }),
      },
    });
  });

  it("drops Meituan draft bindings when a new source switches back to a quota endpoint", async () => {
    setup();
    state.meituanIntegrationEnabled = true;
    const instanceId = ProviderInstanceId.make("api");
    state.instances = {
      [instanceId]: { driver: ProviderDriverKind.make("codex"), displayName: "API provider" },
    };
    state.config = Atom.make<ServerConfig | null>({
      environment: { capabilities: { httpQuotaAccountBindings: true } },
      usageLimitSources: [],
    } as unknown as ServerConfig);
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        onOpenChange={vi.fn()}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.click(page.getByRole("combobox", { name: "Source type" }));
    await userEvent.click(page.getByRole("option", { name: "Meituan personal quota" }));
    await page.getByRole("button", { name: "Provider for CatPaw Console" }).click();
    await page.getByRole("menuitemcheckbox", { name: "API provider", exact: true }).click();
    await userEvent.keyboard("{Escape}");

    await userEvent.click(page.getByRole("combobox", { name: "Source type" }));
    await userEvent.click(page.getByRole("option", { name: "HTTP quota endpoint" }));
    await userEvent.type(page.getByLabelText("Endpoint URL"), "https://quota.test/v1");
    await page.getByRole("button", { name: "Add source", exact: true }).click();

    const saved = updateSettings.mock.lastCall?.[0] as {
      usageLimitSources: Record<string, Record<string, unknown>>;
    };
    const savedSource = Object.values(saved.usageLimitSources)[0]!;
    expect(savedSource).toMatchObject({ kind: "http", url: "https://quota.test/v1" });
    expect("accountBindings" in savedSource).toBe(false);
    expect("accountProviderBindings" in savedSource).toBe(false);
  });
});
