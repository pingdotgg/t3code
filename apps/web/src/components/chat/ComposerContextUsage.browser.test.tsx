import "~/index.css";
import {
  deriveContextWindowDisplay,
  deriveLatestContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ProviderTurnTokenUsage,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerContextUsage } from "./ComposerContextUsage";
import { ComposerSurface } from "./ComposerSurface";
import { measureRestingComposerControls } from "./restingComposerControlsMeasurement";

const entityState = vi.hoisted(() => ({
  projection: null as EnvironmentThreadStructure["projection"] | null,
  hasMoreHistory: false,
  latestUserMessageAt: null as string | null,
}));

vi.mock(import("@t3tools/client-runtime/state/context-window"), { spy: true });
vi.mock("../../state/entities", () => ({
  useQuietThreadProjection: () =>
    entityState.projection
      ? { environmentId: EnvironmentId.make("local"), projection: entityState.projection }
      : null,
  useQuietThreadShellSelector: <A,>(
    _ref: unknown,
    select: (shell: { readonly latestUserMessageAt: string | null } | null) => A,
  ): A => select({ latestUserMessageAt: entityState.latestUserMessageAt }),
  useThreadHistory: () => ({
    hasMoreHistory: entityState.hasMoreHistory,
    loading: false,
    error: null,
  }),
}));

const selection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };

function emptyProjection() {
  return { runs: [], visibleTurnItems: [] } as unknown as EnvironmentThreadStructure["projection"];
}

function setStatus(status: "unavailable" | "updating") {
  entityState.projection = emptyProjection();
  vi.mocked(deriveContextWindowDisplay).mockReturnValue({ status, usage: null });
}

function report(
  usedTokens: number,
  maxTokens: number | null = 100_000,
  extra: Partial<OrchestrationV2ProviderTurnTokenUsage> = {},
) {
  const usage = deriveLatestContextWindowSnapshot([], {
    usedTokens,
    maxTokens,
    modelSelection: selection,
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...extra,
  });
  if (usage === null) throw new Error("Expected a usage snapshot");
  entityState.projection = emptyProjection();
  vi.mocked(deriveContextWindowDisplay).mockReturnValue({ status: "ready", usage });
}

it("hides when context usage is unavailable and renders -- while updating or unbounded", async () => {
  vi.mocked(deriveContextWindowDisplay).mockReset();
  setStatus("unavailable");
  await using screen = await render(
    <ComposerContextUsage threadRef={null} selection={selection} />,
  );
  expect(screen.container.querySelector("[data-composer-context-usage]")).toBeNull();

  setStatus("updating");
  await screen.rerender(<ComposerContextUsage threadRef={null} selection={selection} />);
  const updatingTrigger = screen.getByRole("button", { name: "Context updating" });
  await expect.element(updatingTrigger).toBeVisible();
  expect(screen.container.querySelector("[data-context-usage-text]")?.textContent).toBe("--");
  expect(screen.container.querySelector("[data-context-usage-arc]")).toBeNull();

  report(42_000, null);
  await screen.rerender(<ComposerContextUsage threadRef={null} selection={selection} />);
  const unknownTrigger = screen.getByRole("button", { name: "Context: 42K tokens" });
  expect(screen.container.querySelector("[data-context-usage-text]")?.textContent).toBe("--");
  expect(screen.container.querySelector("[data-context-usage-arc]")).toBeNull();
  await unknownTrigger.click();
  await expect
    .element(page.getByText("42,000 tokens used. Window limit unavailable."))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
});

it("applies 80% and 90% thresholds to both ring arc and text and fits 100%", async () => {
  vi.mocked(deriveContextWindowDisplay).mockReset();
  report(0);
  await using screen = await render(
    <ComposerContextUsage threadRef={null} selection={selection} />,
  );
  expect(screen.container.querySelector("[data-context-usage-text]")?.textContent).toBe("0%");
  expect(screen.container.querySelector("[data-context-usage-arc]")).toBeNull();

  for (const [used, expectedText, svgColor, textColor, isFull] of [
    [79_000, "79%", "text-muted-foreground", "text-muted-foreground", false],
    [80_000, "80%", "text-warning", "text-warning-foreground", false],
    [90_000, "90%", "text-error", "text-error-foreground", false],
    [100_000, "100%", "text-error", "text-error-foreground", true],
  ] as const) {
    report(used);
    await screen.rerender(<ComposerContextUsage threadRef={null} selection={selection} />);
    const svg = screen.container.querySelector<SVGSVGElement>("[data-composer-context-usage] svg")!;
    const arc = screen.container.querySelector<SVGCircleElement>("[data-context-usage-arc]")!;
    const label = screen.container.querySelector<HTMLElement>("[data-context-usage-text]")!;
    expect(svg).toHaveClass(svgColor);
    expect(arc).not.toBeNull();
    expect(label.textContent).toBe(expectedText);
    expect(label).toHaveClass(textColor);
    expect(label).toHaveClass(isFull ? "text-5xs" : "text-4xs");
  }
});

it("keeps enriched popover keyboard-accessible and triggers one-click compaction", async () => {
  vi.mocked(deriveContextWindowDisplay).mockReset();
  const onCompactContext = vi.fn();
  report(42_000, 100_000, {
    inputTokens: 32_000,
    cachedInputTokens: 20_000,
    outputTokens: 10_000,
    autoCompactThreshold: 85_000,
  });
  await using screen = await render(
    <ComposerContextUsage
      threadRef={null}
      selection={selection}
      onCompactContext={onCompactContext}
    />,
  );
  const trigger = screen.getByRole("button", { name: "Context 42%" });
  trigger.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("42,000 / 100,000 tokens", { exact: true })).toBeVisible();
  await expect.element(page.getByText("42% used", { exact: true })).toBeVisible();
  await expect.element(page.getByText("58,000 tokens remaining", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("Input: 32,000, 20,000 cached", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("Output: 10,000", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("Compacts automatically at about 85,000 tokens.", { exact: true }))
    .toBeVisible();

  report(85_000);
  await screen.rerender(
    <ComposerContextUsage
      threadRef={null}
      selection={selection}
      compactDisabled
      onCompactContext={onCompactContext}
    />,
  );
  await expect.element(page.getByText("85,000 / 100,000 tokens", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Compact context" })).toBeDisabled();

  await screen.rerender(
    <ComposerContextUsage
      threadRef={null}
      selection={selection}
      onCompactContext={onCompactContext}
    />,
  );
  await page.getByRole("button", { name: "Compact context" }).click();
  expect(onCompactContext).toHaveBeenCalledTimes(1);
  await expect
    .element(page.getByText("85,000 / 100,000 tokens", { exact: true }))
    .not.toBeInTheDocument();

  const threadRef = {
    environmentId: EnvironmentId.make("local"),
    threadId: ThreadId.make("thread-1"),
  };
  const makeProjection = (text: string) =>
    ({
      runs: [],
      visibleTurnItems: [
        {
          item: {
            type: "user_message",
            text,
            attachments: [],
          },
        },
      ],
    }) as unknown as EnvironmentThreadStructure["projection"];
  entityState.projection = makeProjection("/compact");
  await screen.rerender(
    <ComposerContextUsage
      threadRef={threadRef}
      selection={selection}
      onCompactContext={onCompactContext}
    />,
  );
  await screen.getByRole("button", { name: "Context 85%" }).click();
  await expect
    .element(page.getByRole("button", { name: "Compact context" }))
    .not.toBeInTheDocument();

  entityState.projection = makeProjection("Hello");
  await screen.rerender(
    <ComposerContextUsage
      threadRef={threadRef}
      selection={selection}
      onCompactContext={onCompactContext}
    />,
  );
  await expect.element(page.getByRole("button", { name: "Compact context" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  entityState.projection = null;
});

it("accounts for the inline ring width in resting composer controls measurement", async () => {
  vi.mocked(deriveContextWindowDisplay).mockReset();
  setStatus("unavailable");
  const renderRow = (step: number) => (
    <div data-step={step} className="flex w-max items-center gap-1">
      <ComposerContextUsage key={step} threadRef={null} selection={selection} size="xs" />
      <button type="button" data-chat-provider-model-picker="" className="h-6 w-24">
        <span data-chat-provider-model-picker-label="true">Model</span>
      </button>
      <div data-resting-block="mode" data-composer-block-icon-only="false" className="flex gap-1">
        <button type="button" className="h-6 px-2">
          <span data-composer-control-label="">Full access</span>
        </button>
      </div>
    </div>
  );
  await using screen = await render(renderRow(0));
  const host = screen.container.firstElementChild as HTMLElement;
  const hiddenMeasurement = measureRestingComposerControls(host)!;
  expect(hiddenMeasurement.naturalFixedWidth).toBe(96);

  report(42_000);
  await screen.rerender(renderRow(1));
  const ring = host.querySelector<HTMLElement>("[data-composer-context-usage]")!;
  const ringWidth = ring.getBoundingClientRect().width;
  const visibleMeasurement = measureRestingComposerControls(host)!;
  expect(ringWidth).toBeGreaterThan(0);
  expect(visibleMeasurement.naturalFixedWidth).toBeCloseTo(
    hiddenMeasurement.naturalFixedWidth + ringWidth + visibleMeasurement.gap,
    1,
  );
  expect(visibleMeasurement.minimumFixedWidth).toBeCloseTo(
    hiddenMeasurement.minimumFixedWidth + ringWidth + visibleMeasurement.gap,
    1,
  );
});

it("splits ComposerSurface glass onto Main only when an attached banner is present", async () => {
  vi.mocked(deriveContextWindowDisplay).mockReset();
  report(42_000);
  await using screen = await render(
    <ComposerSurface.Shell>
      <ComposerSurface.Host>
        <ComposerSurface.Main>
          <ComposerContextUsage threadRef={null} selection={selection} />
          <textarea aria-label="Message" />
        </ComposerSurface.Main>
      </ComposerSurface.Host>
    </ComposerSurface.Shell>,
  );
  const shell = screen.container.querySelector("[data-slot=composer-shell]")!;
  const host = screen.container.querySelector("[data-slot=composer-host]")!;
  const card = screen.container.querySelector("[data-chat-composer-main-surface]")!;
  expect(getComputedStyle(shell, "::before").display).not.toBe("none");
  expect(getComputedStyle(host, "::after").display).not.toBe("none");
  expect(getComputedStyle(card, "::after").display).toBe("none");

  await screen.rerender(
    <ComposerSurface.Shell>
      <ComposerSurface.Host>
        <ComposerBanner.Dock>
          <ComposerBanner.Column>
            <ComposerBanner.Attachment>
              <ComposerBanner.Root>
                <button type="button">Banner action</button>
              </ComposerBanner.Root>
            </ComposerBanner.Attachment>
          </ComposerBanner.Column>
        </ComposerBanner.Dock>
        <ComposerSurface.Main>
          <ComposerContextUsage threadRef={null} selection={selection} />
          <textarea aria-label="Message" />
        </ComposerSurface.Main>
      </ComposerSurface.Host>
    </ComposerSurface.Shell>,
  );
  expect(getComputedStyle(shell, "::before").display).toBe("none");
  expect(getComputedStyle(host, "::after").display).toBe("none");
  const attachedCard = screen.container.querySelector("[data-chat-composer-main-surface]")!;
  expect(getComputedStyle(attachedCard, "::after").display).toBe("block");
});
