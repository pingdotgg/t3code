import { RegistryContext } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type AuthSessionState,
  DEFAULT_ACCOUNT_ROTATION_CONFIG,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { environmentSession } from "../../state/session";
import { AccountRotationSettings } from "./AccountRotationSettings";

const environmentId = EnvironmentId.make("env-1");

const makeSettingsRegistry = () =>
  AtomRegistry.make({
    initialValues: [
      [
        environmentSession.sessionStateAtom(environmentId),
        AsyncResult.success({
          authenticated: true,
          scopes: [AuthSettingsWriteScope],
        } as unknown as AuthSessionState),
      ],
    ],
  });
const codexA = ProviderInstanceId.make("codex");
const codexB = ProviderInstanceId.make("codex_alias");
const codexOff = ProviderInstanceId.make("codex_disabled");
const pi = ProviderInstanceId.make("pi");

const makeProvider = (
  instanceId: ProviderInstanceId,
  driver: string,
  displayName: string,
  model: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider =>
  ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    displayName,
    enabled: true,
    installed: true,
    availability: "available",
    status: "ready",
    checkedAt: "2026-12-19T12:00:00.000Z",
    auth: { status: "authenticated", email: "dev@example.com" },
    models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
    usageLimits: {
      checkedAt: "2026-12-19T12:00:00.000Z",
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 30,
          resetsAt: "2026-12-19T16:00:00.000Z",
        },
      ],
    },
    ...overrides,
  }) as unknown as ServerProvider;

describe("AccountRotationSettings", () => {
  it("shows duplicate logins, disabled marked accounts, and edits the fallback chain", async () => {
    const patches: ServerSettingsPatch[] = [];
    const updateSettings = vi.fn((patch: ServerSettingsPatch) => {
      patches.push(patch);
    });
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      accountRotation: {
        ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
        enabled: true,
        instanceIds: [codexA, codexB, codexOff],
        fallbackChain: [{ instanceId: pi, model: "opencode-go/deepseek-v4.1-flash" }],
      },
    });
    const serverProviders = [
      makeProvider(codexA, "codex", "Codex A", "gpt-6.2-sol", {
        auth: { status: "authenticated", email: "dev@example.com", workspaceId: "ws-berlin" },
      }),
      makeProvider(codexB, "codex", "Codex B", "gpt-6.2-sol"),
      makeProvider(pi, "pi", "Pi", "opencode-go/deepseek-v4.1-flash", {
        auth: { status: "authenticated" },
        usageLimits: undefined,
      }),
    ];

    const registry = makeSettingsRegistry();
    try {
      await using _screen = await render(
        <RegistryContext.Provider value={registry}>
          <AccountRotationSettings
            environmentId={environmentId}
            settings={settings}
            serverProviders={serverProviders}
            readOnly={false}
            updateSettings={updateSettings}
            instances={[
              {
                instanceId: codexA,
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex A",
                enabled: true,
                email: "dev@example.com",
                workspaceId: "ws-berlin",
              },
              {
                instanceId: codexB,
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex B",
                enabled: true,
                email: "dev@example.com",
              },
              {
                instanceId: codexOff,
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex Old",
                enabled: false,
              },
              {
                instanceId: pi,
                driver: ProviderDriverKind.make("pi"),
                displayName: "Pi",
                enabled: true,
              },
            ]}
          />
        </RegistryContext.Provider>,
      );

      await expect.element(page.getByText("Codex A · Codex")).toBeVisible();
      await expect.element(page.getByText(/dev@example\.com/).first()).toBeVisible();
      await expect.element(page.getByText("Codex Old · Codex")).toBeVisible();
      await expect.element(page.getByText("Disabled")).toBeVisible();
      await expect.element(page.getByText("opencode-go/deepseek-v4.1-flash").first()).toBeVisible();

      await userEvent.click(page.getByRole("button", { name: "Remove fallback" }));
      expect(patches).toEqual([{ accountRotation: { fallbackChain: [] } }]);
    } finally {
      registry.dispose();
    }
  });

  it("auto-seeds multi-account groups when enabling rotation with no marked accounts", async () => {
    const updateSettings = vi.fn();
    const serverProviders = [
      makeProvider(codexA, "codex", "Codex A", "gpt-6.2-sol"),
      makeProvider(codexB, "codex", "Codex B", "gpt-6.2-sol"),
      makeProvider(pi, "pi", "Pi", "opencode-go/deepseek-v4.1-flash"),
    ];

    const registry = makeSettingsRegistry();
    try {
      await using _screen = await render(
        <RegistryContext.Provider value={registry}>
          <AccountRotationSettings
            environmentId={environmentId}
            settings={DEFAULT_SERVER_SETTINGS}
            serverProviders={serverProviders}
            readOnly={false}
            updateSettings={updateSettings}
            instances={[
              {
                instanceId: codexA,
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex A",
                enabled: true,
              },
              {
                instanceId: codexB,
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex B",
                enabled: true,
              },
              {
                instanceId: pi,
                driver: ProviderDriverKind.make("pi"),
                displayName: "Pi",
                enabled: true,
              },
            ]}
          />
        </RegistryContext.Provider>,
      );

      await userEvent.click(
        page.getByRole("switch", { name: "Rotate accounts & auto-switch on usage limits" }),
      );
      expect(updateSettings).toHaveBeenCalledWith({
        accountRotation: { enabled: true, instanceIds: [codexA, codexB] },
      });
    } finally {
      registry.dispose();
    }
  });
});
