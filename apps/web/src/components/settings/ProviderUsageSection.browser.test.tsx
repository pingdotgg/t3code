import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerQueryProviderUsageResult,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { fakeTimers, render } from "../../../test/render";

const canOperate = Atom.make(true);
const cannotOperate = Atom.make(false);

const mockState = vi.hoisted(() => ({
  canManage: true,
  queryProviderUsage: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      queryProviderUsage: {
        ...actual.serverEnvironment.queryProviderUsage,
        permissionAtom: () => (mockState.canManage ? canOperate : cannotOperate),
      },
    },
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => mockState.queryProviderUsage) as never,
}));

vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: () => ({ shell: { openExternal: mockState.openExternal } }) as never,
}));

import { ProviderUsageSection } from "./ProviderUsageSection";

const environmentId = EnvironmentId.make("env-usage-test");
const instanceId = ProviderInstanceId.make("claudeAgent");

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "2.1.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-29T12:00:00.000Z",
    supportsSubscriptionUsageQuery: true,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("ProviderUsageSection", () => {
  it("never triggers usage RPC on mount and only queries when the user clicks", async () => {
    mockState.canManage = true;
    mockState.openExternal.mockReset();
    mockState.queryProviderUsage.mockReset().mockResolvedValue({
      _tag: "Success",
      value: {
        instanceId,
        cached: false,
        usage: {
          checkedAt: "2026-11-29T12:00:00.000Z",
          source: "manual",
          windows: [],
        },
      } satisfies ServerQueryProviderUsageResult,
    });

    await using screen = await render(
      <ProviderUsageSection environmentId={environmentId} provider={makeProvider()} />,
    );

    expect(mockState.queryProviderUsage).not.toHaveBeenCalled();

    const button = screen.getByRole("button", { name: "Check usage" });
    await expect.element(button).toBeEnabled();
    await userEvent.click(button);

    expect(mockState.queryProviderUsage).toHaveBeenCalledTimes(1);
    expect(mockState.queryProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId },
    });
  });

  it("renders usage windows, cooldown countdown, unavailable state, external link, and read-only guard", async () => {
    mockState.canManage = true;
    mockState.openExternal.mockReset().mockResolvedValue(undefined);
    mockState.queryProviderUsage.mockReset();

    using _timers = fakeTimers({
      now: Date.parse("2026-11-29T12:00:00.000Z"),
    });
    const futureCooldown = "2026-11-29T12:00:45.000Z";
    await using screen = await render(
      <ProviderUsageSection
        environmentId={environmentId}
        provider={makeProvider({
          subscriptionUsage: {
            checkedAt: "2026-11-29T12:00:00.000Z",
            source: "manual",
            plan: "max",
            cooldownUntil: futureCooldown,
            externalUrl: "https://claude.ai/settings/usage",
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session (5h)",
                usedPercent: 85,
                resetsAt: "2026-11-29T15:00:00.000Z",
              },
            ],
            extra: {
              label: "Extra usage",
              detail: "5 / 50 USD",
              usedPercent: 10,
            },
          },
        })}
      />,
    );

    expect(mockState.queryProviderUsage).not.toHaveBeenCalled();
    await expect.element(screen.getByText("max")).toBeVisible();
    await expect.element(screen.getByText("Session (5h)")).toBeVisible();
    await expect.element(screen.getByText("85% used")).toBeVisible();
    await expect.element(screen.getByText("Extra usage: 5 / 50 USD")).toBeVisible();

    const cooldownButton = screen.getByRole("button", { name: /Check again in \d+s/ });
    await expect.element(cooldownButton).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "Open usage page" }));
    expect(mockState.openExternal).toHaveBeenCalledWith("https://claude.ai/settings/usage");
  });

  it("disables checking and renders unavailable message in read-only sessions", async () => {
    mockState.canManage = false;
    mockState.openExternal.mockReset();
    mockState.queryProviderUsage.mockReset();

    await using screen = await render(
      <ProviderUsageSection
        environmentId={environmentId}
        provider={makeProvider({
          subscriptionUsage: {
            checkedAt: "2026-11-29T12:00:00.000Z",
            source: "manual",
            windows: [],
            unavailable: {
              reason: "probeFailed",
              message: "Temporary usage error.",
            },
          },
        })}
      />,
    );

    await expect.element(screen.getByText("Temporary usage error.")).toBeVisible();
    await expect
      .element(screen.getByText("This session can view cached usage but cannot run a new check."))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Refresh usage" })).toBeDisabled();
  });

  it("clears pending and error state when switching to a different provider instance", async () => {
    mockState.canManage = true;
    mockState.openExternal.mockReset();
    mockState.queryProviderUsage.mockReset().mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new Error("Claude failed")),
    });

    await using screen = await render(
      <ProviderUsageSection environmentId={environmentId} provider={makeProvider()} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Check usage" }));
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Claude failed");

    const codexProvider = makeProvider({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
    });
    await screen.rerender(
      <ProviderUsageSection environmentId={environmentId} provider={codexProvider} />,
    );

    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    const checkCodex = screen.getByRole("button", { name: "Check usage" });
    await expect.element(checkCodex).toBeEnabled();

    mockState.queryProviderUsage.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        instanceId: codexProvider.instanceId,
        cached: false,
        usage: {
          checkedAt: "2026-11-29T12:00:00.000Z",
          source: "manual",
          windows: [],
        },
      } satisfies ServerQueryProviderUsageResult,
    });
    await userEvent.click(checkCodex);
    expect(mockState.queryProviderUsage).toHaveBeenLastCalledWith({
      environmentId,
      input: { instanceId: codexProvider.instanceId },
    });
  });
});
