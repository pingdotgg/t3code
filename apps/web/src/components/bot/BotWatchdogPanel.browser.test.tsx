import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const ENV = EnvironmentId.make("env:local");
const TARGET = ThreadId.make("thread:stuck");

const state = vi.hoisted(() => ({
  actions: [] as unknown[],
  snapshot: null as unknown,
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => true) as never,
}));
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: state.snapshot,
    isPending: false,
    error: null,
    refresh: () => {},
  })) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useServerConfigs: (() => new Map([[ENV, { settings: DEFAULT_SERVER_SETTINGS }]])) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async (call: unknown) => {
    state.actions.push(call);
    return { _tag: "Success" };
  }) as never,
}));

import { render } from "../../../test/render";
import { BotWatchdogPanel } from "./BotWatchdogPanel";

function setupTarget(overrides: Record<string, unknown>) {
  state.actions = [];
  state.snapshot = {
    enabled: true,
    tier1IntervalSeconds: 45,
    botTarget: null,
    targets: [
      {
        threadId: TARGET,
        title: "Stuck thread",
        targetKind: "supervised_thread",
        healthStatus: "awaiting_confirmation",
        circuitState: "open",
        faultKind: "silent_stall",
        recoveryCount: 3,
        maxRecoveryAttempts: 3,
        lastErrorFingerprint: null,
        lastErrorSummary: null,
        nextRetryAt: null,
        mutedUntil: null,
        lastCheckedAt: null,
        lastRecoveredAt: null,
        lanePath: null,
        confirmationReason: null,
        ...overrides,
      },
    ],
    logs: [],
    updatedAt: "2026-01-01T00:00:00Z",
    tier2Enabled: false,
  };
}

it("resets the circuit, mutes, and force-recovers a stuck target", async () => {
  setupTarget({});
  await using _screen = await render(<BotWatchdogPanel environmentId={ENV} />);

  await page.getByRole("button", { name: "Resume & retry" }).click();
  await page.getByRole("button", { name: "Mute 1h" }).click();
  await page.getByRole("button", { name: "Confirm recovery" }).click();
  await page.getByRole("button", { name: /Force recovery/ }).click();

  expect(state.actions).toEqual([
    { environmentId: ENV, input: { threadId: TARGET, action: "reset_circuit" } },
    { environmentId: ENV, input: { threadId: TARGET, action: "mute", durationMinutes: 60 } },
    { environmentId: ENV, input: { threadId: TARGET, action: "recover_now", force: true } },
  ]);
});

it("cancels a pending confirmation without acting", async () => {
  setupTarget({ circuitState: "closed" });
  await using _screen = await render(<BotWatchdogPanel environmentId={ENV} />);

  await page.getByRole("button", { name: "Confirm recovery" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();

  await expect.element(page.getByRole("button", { name: "Confirm recovery" })).toBeVisible();
  expect(page.getByRole("button", { name: /Force recovery/ }).query()).toBeNull();
  expect(state.actions).toEqual([]);
});

it("counts the Bot self-check target toward attention and circuits", async () => {
  setupTarget({});
  state.snapshot = {
    ...(state.snapshot as Record<string, unknown>),
    botTarget: {
      threadId: ThreadId.make("bot:thread"),
      title: "Bot",
      targetKind: "bot_router",
      healthStatus: "stalled",
      circuitState: "open",
      faultKind: null,
      recoveryCount: 0,
      maxRecoveryAttempts: 3,
      lastErrorFingerprint: null,
      lastErrorSummary: null,
      nextRetryAt: null,
      mutedUntil: null,
      lastCheckedAt: null,
      lastRecoveredAt: null,
      lanePath: null,
      confirmationReason: null,
    },
    // One attention target plus the Bot target's open circuit and stall make two.
    targets: [
      {
        ...(state.snapshot as { targets: Record<string, unknown>[] }).targets[0]!,
        healthStatus: "degraded",
        circuitState: "closed",
      },
    ],
  };
  await using _screen = await render(<BotWatchdogPanel environmentId={ENV} />);

  await expect.element(page.getByText("2 need attention")).toBeVisible();
  await expect.element(page.getByText("1 auto-retry paused")).toBeVisible();
});

it("uses singular wording for one attention target and one open circuit", async () => {
  setupTarget({});
  await using _screen = await render(<BotWatchdogPanel environmentId={ENV} />);

  await expect.element(page.getByText("1 needs attention")).toBeVisible();
  await expect.element(page.getByText("1 auto-retry paused")).toBeVisible();
});

it("pluralizes attention and circuit counts above one", async () => {
  setupTarget({});
  const base = (state.snapshot as { targets: Record<string, unknown>[] }).targets[0]!;
  state.snapshot = {
    ...(state.snapshot as Record<string, unknown>),
    targets: [
      { ...base, healthStatus: "degraded", circuitState: "open" },
      { ...base, threadId: ThreadId.make("thread:other"), healthStatus: "degraded" },
    ],
  };
  await using _screen = await render(<BotWatchdogPanel environmentId={ENV} />);

  await expect.element(page.getByText("2 need attention")).toBeVisible();
  await expect.element(page.getByText("2 auto-retry paused")).toBeVisible();
});

it("shows the newest watchdog actions first", async () => {
  setupTarget({});
  state.snapshot = {
    ...(state.snapshot as Record<string, unknown>),
    logs: [
      {
        id: "old",
        at: "2026-01-01T00:00:00Z",
        threadId: TARGET,
        targetKind: "supervised_thread",
        action: "probe",
        faultKind: null,
        fingerprint: null,
        message: "first action",
      },
      {
        id: "new",
        at: "2026-01-02T00:00:00Z",
        threadId: TARGET,
        targetKind: "supervised_thread",
        action: "self_heal",
        faultKind: null,
        fingerprint: null,
        message: "latest action",
      },
    ],
  };
  await using _screen = await render(<BotWatchdogPanel environmentId={ENV} />);

  await page.getByRole("button", { name: /Recent watchdog actions/ }).click();

  const newest = page.getByText("Self-heal").element();
  const oldest = page.getByText("Probe").element();
  expect(newest.compareDocumentPosition(oldest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("localizes raw watchdog enums instead of printing them", async () => {
  setupTarget({ tier2Status: "stagnant" });
  state.snapshot = {
    ...(state.snapshot as Record<string, unknown>),
    logs: [
      {
        id: "log",
        at: "2026-01-02T00:00:00Z",
        threadId: TARGET,
        targetKind: "supervised_thread",
        action: "manual_recover",
        faultKind: "silent_stall",
        fingerprint: null,
        message: "recovered",
      },
    ],
  };
  await using _screen = await render(<BotWatchdogPanel environmentId={ENV} />);
  await page.getByRole("button", { name: /Recent watchdog actions/ }).click();

  await expect.element(page.getByText("Needs confirmation")).toBeVisible();
  await expect.element(page.getByText(/Stagnant/)).toBeVisible();
  await expect.element(page.getByText("Manual recovery")).toBeVisible();
  await expect.element(page.getByText("Silent stall")).toBeVisible();
  expect(page.getByText("manual_recover").query()).toBeNull();
  expect(page.getByText("silent_stall").query()).toBeNull();
});

it("tucks probe intervals and fingerprints behind Diagnostics", async () => {
  setupTarget({
    lastErrorFingerprint: "fp:123",
  });
  state.snapshot = {
    ...(state.snapshot as Record<string, unknown>),
    logs: [
      {
        id: "log",
        at: "2026-01-02T00:00:00Z",
        threadId: TARGET,
        targetKind: "supervised_thread",
        action: "probe",
        faultKind: null,
        fingerprint: "fp:123",
        message: "probe failed",
      },
    ],
  };
  await using _screen = await render(<BotWatchdogPanel environmentId={ENV} />);
  await page.getByRole("button", { name: /Recent watchdog actions/ }).click();

  expect(page.getByText(/Tier-1 probes every/).query()).toBeNull();
  expect(page.getByText("fp:123").query()).toBeNull();

  await page.getByRole("button", { name: "Diagnostics" }).click();
  await expect.element(page.getByText(/Tier-1 probes every 45s/)).toBeVisible();
  await expect.element(page.getByText("fp:123")).toBeVisible();
});

it("notifies the parent after a successful action so the Router inbox refreshes", async () => {
  setupTarget({ circuitState: "closed", healthStatus: "healthy" });
  const onMutated = vi.fn();
  await using _screen = await render(
    <BotWatchdogPanel environmentId={ENV} onMutated={onMutated} />,
  );

  await page.getByRole("button", { name: "Mute 1h" }).click();

  expect(onMutated).toHaveBeenCalledTimes(1);
});
