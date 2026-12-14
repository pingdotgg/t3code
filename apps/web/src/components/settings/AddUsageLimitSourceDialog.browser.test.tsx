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

    await page.getByRole("combobox", { name: "Provider for Daily account" }).click();
    await page.getByRole("option", { name: "API provider" }).click();
    await page.getByRole("combobox", { name: "Provider for Monthly account" }).click();
    await page.getByRole("option", { name: "None", exact: true }).click();
    await expect
      .element(page.getByRole("combobox", { name: "Provider for missing" }))
      .toHaveTextContent("API provider");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(updateSettings).toHaveBeenLastCalledWith({
      usageLimitSources: {
        [id]: expect.objectContaining({
          accountBindings: { daily: instanceId, monthly: null, missing: instanceId },
        }),
      },
    });

    await page.getByRole("combobox", { name: "Provider for Monthly account" }).click();
    await page.getByRole("option", { name: "Source default", exact: true }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(updateSettings).toHaveBeenLastCalledWith({
      usageLimitSources: {
        [id]: expect.objectContaining({ accountBindings: { missing: instanceId } }),
      },
    });
  });
});
