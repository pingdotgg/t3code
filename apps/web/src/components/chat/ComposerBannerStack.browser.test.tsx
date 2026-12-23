import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ProviderGoal,
  type ServerProvider,
} from "@t3tools/contracts";
import { GaugeIcon } from "lucide-react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./ComposerBannerStack";
import { useChatBannerLane } from "./ChatBannerLane";
import { countRecentProviderThreads, resolveLowLimitSwitchTarget } from "./ComposerUsageLimits";
import { goalNowItem } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

function LowUsageLane({
  resetsAt,
  checkedAt,
}: {
  readonly resetsAt: string;
  readonly checkedAt: string;
}) {
  const claude: ServerProvider = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "2.1.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-11T16:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          windowDurationMins: 300,
          usedPercent: 84,
          resetsAt,
        },
      ],
    },
  };
  const items = useChatBannerLane({
    environmentId: EnvironmentId.make("remote"),
    activeProviderStatus: claude,
    providerStatuses: [claude],
    usageLimitSources: [],
    selectedModel: undefined,
    canSwitchProvider: false,
    providerStatus: null,
    providerStatusDismissalKey: null,
    onOpenProviderSetup: () => {},
    onOpenTerminal: () => {},
    onProviderModelSelect: () => {},
    limitsAvailable: false,
    threadId: null,
    threadError: null,
    threadErrorClass: null,
    threadErrorCode: null,
    threadErrorBannerKey: null,
    onRetry: null,
    retrying: false,
    setThreadError: () => {},
    setThreadErrorBannerDismissTick: () => {},
  });
  return <ComposerBannerStack items={items} />;
}

it("dismisses the low usage notice until its window resets", async () => {
  // Windows whose reset has passed are ignored, so the clock sits before the first reset.
  using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-11T16:00:00.000Z"));
  await using screen = await render(
    <LowUsageLane resetsAt="2026-11-11T19:59:59.612Z" checkedAt="2026-11-11T16:00:00.000Z" />,
  );
  await screen.getByRole("button", { name: "Dismiss low usage notice" }).click();
  await expect.element(screen.getByText("Claude usage low")).not.toBeInTheDocument();

  // A turn's rate-limit event reports the same reset in whole seconds.
  await screen.rerender(
    <LowUsageLane resetsAt="2026-11-11T20:00:00.000Z" checkedAt="2026-11-11T16:05:00.000Z" />,
  );
  await expect.element(screen.getByText("Claude usage low")).not.toBeInTheDocument();
  // A pooled read can name another account as the tightest, with a later reset.
  await screen.rerender(
    <LowUsageLane resetsAt="2026-11-11T22:30:00.000Z" checkedAt="2026-11-11T16:10:00.000Z" />,
  );
  await expect.element(screen.getByText("Claude usage low")).not.toBeInTheDocument();
  await screen.rerender(
    <LowUsageLane resetsAt="2026-11-12T01:00:00.000Z" checkedAt="2026-11-11T20:01:00.000Z" />,
  );
  await expect.element(screen.getByText("Claude usage low")).toBeVisible();
});

it("opens usage limits from the remaining percent badge and stays single-line at 420px", async () => {
  await page.viewport(420, 844);
  using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-11T16:00:00.000Z"));
  const claude: ServerProvider = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "2.1.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-11T16:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-11-11T16:00:00.000Z",
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "5 hour",
          windowDurationMins: 300,
          usedPercent: 81,
          resetsAt: "2026-11-11T20:00:00.000Z",
        },
      ],
    },
  };
  const grok: ServerProvider = {
    ...claude,
    instanceId: ProviderInstanceId.make("grok"),
    driver: ProviderDriverKind.make("grok"),
    displayName: "Grok Build",
    models: [{ slug: "grok-build", name: "Grok Build", isCustom: false, capabilities: null }],
    usageLimits: undefined,
  };
  function NarrowLowUsage() {
    const items = useChatBannerLane({
      environmentId: EnvironmentId.make("remote-narrow"),
      activeProviderStatus: claude,
      providerStatuses: [claude, grok],
      usageLimitSources: [],
      selectedModel: undefined,
      canSwitchProvider: true,
      providerStatus: null,
      providerStatusDismissalKey: null,
      onOpenProviderSetup: () => {},
      onOpenTerminal: () => {},
      onProviderModelSelect: () => {},
      limitsAvailable: true,
      threadId: null,
      threadError: null,
      threadErrorClass: null,
      threadErrorCode: null,
      threadErrorBannerKey: null,
      onRetry: null,
      retrying: false,
      setThreadError: () => {},
      setThreadErrorBannerDismissTick: () => {},
    });
    return (
      <div style={{ width: 396 }}>
        <ComposerBanner.Dock>
          <ComposerBannerStack items={items} />
        </ComposerBanner.Dock>
      </div>
    );
  }

  await using screen = await render(<NarrowLowUsage />);
  expect(screen.getByRole("button", { name: "Limits", exact: true }).query()).toBeNull();
  const badgeTrigger = screen.getByRole("button", { name: "19% left, show usage limits" });
  const switchButton = screen.getByRole("button", { name: "Switch to Grok Build" });
  await expect.element(badgeTrigger).toBeVisible();
  await expect.element(switchButton).toBeVisible();
  expect(
    Math.abs(
      badgeTrigger.element().getBoundingClientRect().top -
        switchButton.element().getBoundingClientRect().top,
    ),
  ).toBeLessThan(8);

  await badgeTrigger.click();
  await expect.element(page.getByRole("dialog", { name: "Usage limits" })).toBeVisible();
  expect(
    screen.container.querySelector(
      '[data-composer-banner-stack="true"] button[aria-label^="Show "]',
    ),
  ).toBeNull();
});

it("offers the provider that ran the most recent threads, then the roomiest", () => {
  const environmentId = EnvironmentId.make("remote");
  const now = Date.parse("2026-11-11T16:00:00.000Z");
  const provider = (driver: string, usedPercent: number): ServerProvider => ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-11T16:00:00.000Z",
    models: [{ slug: driver, name: driver, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-11-11T16:00:00.000Z",
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          windowDurationMins: 300,
          usedPercent,
          resetsAt: "2026-11-11T20:00:00.000Z",
        },
      ],
    },
  });
  const antigravity = provider("antigravity", 100);
  const claude = provider("claudeAgent", 40);
  const grok = provider("grok", 0);
  const codex = provider("codex", 90);
  const providers = [antigravity, grok, claude, codex];
  const thread = (instance: ServerProvider, latestUserMessageAt: string) => ({
    environmentId,
    providerInstanceId: instance.instanceId,
    latestUserMessageAt,
    createdAt: latestUserMessageAt,
  });
  const recent = "2026-11-10T16:00:00.000Z";
  const counts = countRecentProviderThreads(
    [
      thread(claude, recent),
      thread(claude, recent),
      thread(codex, recent),
      thread(codex, recent),
      thread(codex, recent),
      thread(grok, "2026-09-01T16:00:00.000Z"),
      { ...thread(grok, recent), environmentId: EnvironmentId.make("other") },
    ],
    environmentId,
    now,
  );

  expect(resolveLowLimitSwitchTarget(antigravity, providers)).toBe(grok);
  // Codex ran the most threads but is low itself.
  expect(resolveLowLimitSwitchTarget(antigravity, providers, counts)).toBe(claude);
});

it("keeps actions on a single line at 420px with an accessible details popover and no duplicate triggers", async () => {
  await page.viewport(420, 844);
  const items: ReadonlyArray<ComposerBannerStackItem> = [
    {
      id: "usage-limit",
      variant: "warning",
      icon: <GaugeIcon />,
      title: "Usage limit reached",
      description: "Resets 5:00 AM — waiting for quota recovery before resuming turns.",
      actions: (
        <>
          <Button size="xs" variant="ghost-muted">
            Snooze until reset
          </Button>
          <Button size="xs" variant="ghost-muted">
            Resume at reset
          </Button>
        </>
      ),
      onDismiss: () => {},
    },
    {
      id: "extra-1",
      variant: "default",
      icon: <GaugeIcon />,
      title: "Second notice",
    },
    {
      id: "extra-2",
      variant: "default",
      icon: <GaugeIcon />,
      title: "Third notice",
    },
  ];
  const goal: OrchestrationV2ProviderGoal = {
    objective: "Audit every timeline row, composer tray, right panel, and sidebar state.",
    status: "active",
    tokensUsed: 48_000,
    tokenBudget: 200_000,
    timeUsedSeconds: 420,
    checks: 3,
    lastCheck: "Checked narrow layout",
  };

  await using screen = await render(
    <div style={{ width: 396 }}>
      <ComposerBanner.Dock>
        <ThreadNow
          attention={null}
          work={null}
          goal={goalNowItem({
            threadId: ThreadId.make("thread-narrow"),
            goal,
            driver: null,
            isWorking: false,
            onSendCommand: async () => {},
          })}
        />
        <ComposerBannerStack items={items} />
      </ComposerBanner.Dock>
    </div>,
  );

  const titleEl = screen.getByText("Usage limit reached").element() as HTMLElement;
  const actionsEl = screen.container.querySelector<HTMLElement>(
    '[data-composer-banner-stack="true"] [data-slot="composer-banner-actions"]',
  )!;
  await vi.waitFor(() => {
    expect(titleEl.getBoundingClientRect().width).toBeGreaterThan(0);
  });
  expect(
    Math.abs(actionsEl.getBoundingClientRect().top - titleEl.getBoundingClientRect().top),
  ).toBeLessThan(8);

  const detailsButtons = screen.container.querySelectorAll<HTMLButtonElement>(
    '[data-composer-banner-stack="true"] button[aria-label^="Show details"]',
  );
  expect(detailsButtons.length).toBeLessThanOrEqual(1);
  if (detailsButtons[0]) {
    const overflowButton = screen.getByRole("button", { name: "2 other notices" }).element();
    const detailsRect = detailsButtons[0].getBoundingClientRect();
    const overflowRect = overflowButton.getBoundingClientRect();
    expect(Math.abs(detailsRect.top - overflowRect.top)).toBeLessThan(8);
    expect(detailsRect.right).toBeLessThanOrEqual(overflowRect.left);
    await screen.getByRole("button", { name: "Show details: Usage limit reached" }).click();
    await expect
      .element(
        page
          .getByLabelText("Notice details")
          .getByText("Resets 5:00 AM — waiting for quota recovery before resuming turns."),
      )
      .toBeVisible();
  }

  const goalButton = screen.container.querySelector<HTMLElement>(
    '[data-thread-now-line="true"] [data-slot="composer-banner-content"] button',
  )!;
  const goalRow = goalButton.closest<HTMLElement>('[data-slot="composer-banner-content"]')!;
  expect(getComputedStyle(goalButton).textOverflow).toBe("ellipsis");
  expect(goalButton.getBoundingClientRect().right).toBeLessThanOrEqual(
    goalRow.getBoundingClientRect().right + 1,
  );
});
