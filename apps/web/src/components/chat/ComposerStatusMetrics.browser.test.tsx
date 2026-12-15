import "~/index.css";

import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
  type ThreadContextBreakdown,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
  type UsageLimitsReport,
} from "@t3tools/contracts";
import { collectProviderUsageLimits } from "@t3tools/shared/usageLimits";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { orchestrationEnvironment } from "../../state/orchestration";
import { ComposerStatusMetrics } from "./ComposerStatusMetrics";
import { ComposerUsageLimitsPopover } from "./ComposerUsageLimits";

function stubContextBreakdown(breakdown: ThreadContextBreakdown | null) {
  const atom = Atom.make(AsyncResult.success({ breakdown }));
  return vi
    .spyOn(orchestrationEnvironment, "threadContextBreakdown")
    .mockReturnValue(
      atom as unknown as ReturnType<typeof orchestrationEnvironment.threadContextBreakdown>,
    );
}

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread-composer-metrics-test");
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  const checkedAt = "2026-12-09T00:00:00.000Z";
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "subscription",
      label: "Claude Max",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "5-hour session",
          usedPercent: 1,
          windowDurationMins: 300,
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly limit",
          usedPercent: 54,
          windowDurationMins: 10080,
        },
      ],
    },
    ...overrides,
  };
}

function makeUsage(overrides: Partial<ContextWindowSnapshot> = {}): ContextWindowSnapshot {
  return {
    usedTokens: 148_000,
    totalProcessedTokens: 148_000,
    maxTokens: 200_000,
    remainingTokens: 52_000,
    usedPercentage: 74,
    remainingPercentage: 26,
    inputTokens: 120_000,
    cachedInputTokens: 119_160,
    outputTokens: 8_000,
    reasoningOutputTokens: 0,
    lastUsedTokens: null,
    lastInputTokens: null,
    lastCachedInputTokens: null,
    lastOutputTokens: null,
    lastReasoningOutputTokens: null,
    toolUses: 3,
    durationMs: null,
    compactsAutomatically: true,
    autoCompactThreshold: 160_000,
    cost: null,
    updatedAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  };
}

function MetricsWithPopover({
  providerInstanceId,
  providers,
  sources = [],
  report,
  now,
}: {
  readonly providerInstanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
  readonly sources?: readonly UsageLimitSourceSnapshot[];
  readonly report: UsageLimitsReport;
  readonly now: number;
}) {
  const [open, setOpen] = useState(false);
  const [pillsAnchorEl, setPillsAnchorEl] = useState<HTMLElement | null>(null);
  const [fallbackAnchorEl, setFallbackAnchorEl] = useState<HTMLElement | null>(null);

  return (
    <div className="@container/composer-surface flex w-full max-w-3xl justify-end pt-64">
      <div ref={setFallbackAnchorEl}>
        <ComposerStatusMetrics
          environmentId={environmentId}
          threadId={threadId}
          isServerThread
          providerInstanceId={providerInstanceId}
          model="gpt-5.4"
          providers={providers}
          sources={sources}
          contextWindow={makeUsage()}
          canCompactContext
          compactDisabled={false}
          onCompactContext={() => undefined}
          usageLimitsOpen={open}
          onOpenUsageLimits={() => setOpen((current) => !current)}
          onLimitPillsRef={setPillsAnchorEl}
        />
      </div>
      <ComposerUsageLimitsPopover
        open={open}
        onOpenChange={setOpen}
        report={report}
        model="gpt-5.4"
        now={now}
        environmentId={environmentId}
        providers={providers}
        sources={sources}
        pillsAnchorEl={pillsAnchorEl}
        fallbackAnchorEl={fallbackAnchorEl}
        onRefreshNow={() => undefined}
      />
    </div>
  );
}

it("renders exact limit, cache, and context metrics and opens the progressive context popover before details dialog", async () => {
  await page.viewport(900, 600);
  using _breakdown = stubContextBreakdown({
    source: "provider",
    usedTokens: 148_000,
    maxTokens: 200_000,
    autoCompactThreshold: 160_000,
    categories: [
      { id: "system_prompt", label: "System prompt", tokens: 4_000, kind: "used" },
      { id: "messages", label: "Messages", tokens: 144_000, kind: "used" },
    ],
    details: [{ name: "Base prompt", tokens: 4_000, group: "system_prompt" }],
    updatedAt: "2026-12-09T00:00:00.000Z",
  });
  const onOpenUsageLimits = vi.fn();
  const onCompactContext = vi.fn();

  await using screen = await render(
    <div className="@container/composer-surface w-full max-w-3xl">
      <ComposerStatusMetrics
        environmentId={environmentId}
        threadId={threadId}
        isServerThread
        providerInstanceId={instanceId}
        model="claude-sonnet-4-5"
        providers={[makeProvider()]}
        sources={[]}
        contextWindow={makeUsage()}
        canCompactContext
        compactDisabled={false}
        onCompactContext={onCompactContext}
        onOpenUsageLimits={onOpenUsageLimits}
      />
    </div>,
  );

  await expect.element(screen.getByText("5h")).toBeVisible();
  await expect.element(screen.getByText("99%")).toBeVisible();
  await expect.element(screen.getByText("Wk")).toBeVisible();
  await expect.element(screen.getByText("46%")).toBeVisible();
  await expect.element(screen.getByText("Cache")).toBeVisible();
  await expect.element(screen.getByText("99.3%")).toBeVisible();
  await expect.element(screen.getByText("74%")).toBeVisible();
  expect(screen.getByText(/tok\/s/).query()).toBeNull();

  await screen.getByRole("button", { name: "5-hour session: 99% left" }).click();
  expect(onOpenUsageLimits).toHaveBeenCalledTimes(1);

  const contextTrigger = screen.getByRole("button", { name: "Context: 74% used" });
  await contextTrigger.click();
  await expect.element(page.getByText("Context window")).toBeVisible();
  await expect.element(page.getByText("System prompt")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Compact now" })).toBeVisible();

  await page.getByRole("button", { name: "Compact now" }).click();
  expect(onCompactContext).toHaveBeenCalledTimes(1);

  await contextTrigger.click();
  await page.getByRole("button", { name: "Details" }).click();
  await expect.element(page.getByRole("dialog", { name: "Context details" })).toBeVisible();
  await expect.element(page.getByText("Base prompt")).toBeVisible();
});

it("opens the anchored usage limits popover, toggles closed cleanly on pill click, and dismisses on Escape", async () => {
  await page.viewport(900, 600);
  const now = Date.parse("2026-10-30T12:00:00.000Z");
  const checkedAt = "2026-10-30T11:59:00.000Z";
  const provider = makeProvider({
    auth: {
      status: "authenticated",
      type: "subscription",
      label: "Max",
    },
    checkedAt,
    usageLimits: {
      checkedAt,
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "5-hour session",
          usedPercent: 82,
          resetsAt: "2026-10-30T13:42:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly limit",
          usedPercent: 36,
          resetsAt: "2026-11-04T00:00:00.000Z",
          windowDurationMins: 10080,
        },
      ],
    },
  });
  const report = collectProviderUsageLimits(instanceId, [provider], [], now, "claude-sonnet-4-5")!;

  await using screen = await render(
    <MetricsWithPopover
      providerInstanceId={instanceId}
      providers={[provider]}
      report={report}
      now={now}
    />,
  );

  const trigger = screen.getByRole("button", { name: "5-hour session: 18% left" });
  await trigger.click();

  await expect.element(page.getByText("5-hour session")).toBeVisible();
  await expect.element(page.getByText("Fast")).toBeVisible();
  await expect.element(page.getByText("1h 42m")).toBeVisible();

  await trigger.click();
  await vi.waitFor(() => {
    expect(page.getByText("1h 42m").query()).toBeNull();
  });

  await trigger.click();
  await expect.element(page.getByText("1h 42m")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => {
    expect(page.getByText("1h 42m").query()).toBeNull();
  });
});

it("displays pooled multi-account summary and drills into an individual account", async () => {
  await page.viewport(900, 600);
  const now = Date.parse("2026-10-30T12:00:00.000Z");
  const checkedAt = "2026-10-30T11:59:00.000Z";
  const workInstanceId = ProviderInstanceId.make("codex-work");
  const workProvider = makeProvider({
    instanceId: workInstanceId,
    driver: codex,
    displayName: "Work",
    auth: {
      status: "authenticated",
      type: "subscription",
      email: "work@acme.dev",
      label: "ChatGPT Plus Subscription",
    },
    checkedAt,
    usageLimits: {
      checkedAt,
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "5-hour session",
          usedPercent: 88,
          resetsAt: "2026-10-30T13:08:00.000Z",
          windowDurationMins: 300,
        },
      ],
    },
  });
  const sourceId = UsageLimitSourceId.make("hub-1");
  const source: UsageLimitSourceSnapshot = {
    id: sourceId,
    kind: "cliproxy",
    label: "Local Hub",
    checkedAt,
    accounts: [
      {
        id: "Personal",
        driver: codex,
        plan: "ChatGPT Plus Subscription",
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5-hour session",
              usedPercent: 20,
              resetsAt: "2026-10-30T14:15:00.000Z",
              windowDurationMins: 300,
            },
          ],
        },
      },
    ],
  };
  const report = collectProviderUsageLimits(
    workInstanceId,
    [workProvider],
    [source],
    now,
    "gpt-5.4",
  )!;

  await using screen = await render(
    <MetricsWithPopover
      providerInstanceId={workInstanceId}
      providers={[workProvider]}
      sources={[source]}
      report={report}
      now={now}
    />,
  );

  await screen.getByRole("button", { name: /5-hour session:/ }).click();

  await expect.element(page.getByText("2 accounts")).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Work/ })).toBeVisible();

  await page.getByRole("button", { name: /Work/ }).click();
  await expect.element(page.getByRole("button", { name: "All accounts" })).toBeVisible();
  await expect.element(page.getByText("1h 8m")).toBeVisible();

  await page.getByRole("button", { name: "All accounts" }).click();
  await expect.element(page.getByText("2 accounts")).toBeVisible();
});
