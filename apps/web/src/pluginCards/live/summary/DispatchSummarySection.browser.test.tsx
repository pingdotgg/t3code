import { EnvironmentId, type PluginDispatchSummary } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../../test/render";
import { DispatchSummarySection } from "./DispatchSummarySection";

import "~/index.css";

const nowMs = Date.parse("2026-12-09T12:15:00Z");
const summary = {
  generatedAt: "2026-12-09T12:13:00Z",
  hub: { machine: "devbox", account: "operator" },
  isHub: true,
  attention: [],
  allowance: [],
  pauseCandidates: [],
  counts: { needsYou: 0, openPairs: 2, running: 3, queued: 4 },
  machines: [],
} satisfies PluginDispatchSummary;

function section(overrides: Partial<PluginDispatchSummary> = {}) {
  return (
    <DispatchSummarySection
      selection={{
        environmentId: EnvironmentId.make("dev"),
        label: "Devbox",
        summary: { ...summary, ...overrides },
        cached: false,
      }}
      nowMs={nowMs}
    />
  );
}

const allowance = {
  accountUuid: "account-a",
  organizationName: "Team",
  usedPercentage: 76,
  resetsAt: null,
  forecast: "runs-out",
  runsOutAt: new Date(2026, 11, 9, 16, 0).toISOString(),
  warning: "early",
  hoursLeft: 4,
} satisfies PluginDispatchSummary["allowance"][number];

it("renders dp's first attention row, warned local forecast and selectable pause command", async () => {
  using _clock = fakeTimers({ now: nowMs });
  await using screen = await render(
    section({
      attention: [
        {
          text: "Approve rollout",
          kind: "needs-you",
          level: "urgent",
          machine: null,
          account: null,
        },
        { text: "Check allowance", kind: "allowance", level: "warn", machine: null, account: null },
      ],
      allowance: [allowance],
      pauseCandidates: [
        {
          machine: "devbox",
          account: "operator",
          initiative: "rollout",
          usdPerHour: 12.5,
          command: "dp pair pause rollout",
        },
        {
          machine: "worker",
          account: "operator",
          initiative: "reports",
          usdPerHour: 0,
          command: null,
        },
      ],
    }),
  );
  const attention = screen.getByRole("list", { name: "Attention" }).getByRole("listitem");
  expect(attention.elements().map((row) => row.textContent)).toEqual([
    "Approve rollout",
    "Check allowance",
  ]);
  expect(attention.first().element().firstElementChild).toHaveClass("text-destructive-foreground");
  const warned = screen.getByText("Team · 76% used", { exact: true }).element();
  expect(warned).toHaveClass("text-warning-foreground");
  const forecast = warned.closest("li")?.querySelector("time");
  expect(forecast).toHaveClass("text-warning-foreground");
  expect(forecast?.textContent).toBe("Runs out 4:00 PM (4 h left)");
  expect(screen.getByText("rollout · $12.50/h", { exact: true }).element()).toBeVisible();
  expect(screen.getByText("reports · $0.00/h", { exact: true }).element()).toBeVisible();
  const commands = screen.container.querySelectorAll("code");
  expect(Array.from(commands, ({ textContent }) => textContent)).toEqual(["dp pair pause rollout"]);
  expect(getComputedStyle(commands[0]!).userSelect).toBe("text");
  expect(screen.getByRole("button").elements()).toHaveLength(0);
  expect(screen.getByRole("link").elements()).toHaveLength(0);
});

it("renders the empty attention message alongside each allowance row and all counts", async () => {
  using _clock = fakeTimers({ now: nowMs });
  await using screen = await render(
    section({
      allowance: [
        { ...allowance, usedPercentage: 0, forecast: "within-budget", warning: "none" },
        {
          ...allowance,
          accountUuid: "account-b",
          organizationName: null,
          usedPercentage: null,
          runsOutAt: null,
        },
      ],
    }),
  );
  await expect.element(screen.getByText("Nothing needs you", { exact: true })).toBeVisible();
  expect(screen.getByText("Team · 0% used", { exact: true }).element()).toBeVisible();
  expect(screen.getByText("account-b · Usage unknown", { exact: true }).element()).toBeVisible();
  expect(screen.getByText(/Runs out/).elements()).toHaveLength(0);
  expect(
    screen
      .getByText("0 waiting on you · 2 open pairs · 3 running · 4 queued", { exact: true })
      .element(),
  ).toBeVisible();
  expect(screen.getByText("Updated 2m ago", { exact: true }).element()).toBeVisible();
});

it.each([
  [null, "Runs out 4:00 PM"],
  [0, "Runs out 4:00 PM (0 h left)"],
] as const)("shows the run-out time with %s hours left", async (hoursLeft, expected) => {
  using _clock = fakeTimers({ now: nowMs });
  await using screen = await render(section({ allowance: [{ ...allowance, hoursLeft }] }));
  await expect.element(screen.getByText(expected, { exact: true })).toBeVisible();
});

it("shows dp's machine attention text and marks a snapshot out of date at 15 minutes", async () => {
  using _clock = fakeTimers({ now: nowMs });
  const states = {
    attention: [
      {
        text: "Worker is unreachable",
        kind: "machine-unreachable",
        level: "warn",
        machine: "worker",
        account: null,
      },
      {
        text: "Builder data is stale",
        kind: "machine-stale",
        level: "info",
        machine: "builder",
        account: null,
      },
    ],
    machines: [
      { machine: "worker", account: null, reachable: false, stale: false, error: "timeout" },
      { machine: "builder", account: null, reachable: true, stale: true, error: null },
      { machine: "healthy", account: null, reachable: true, stale: false, error: null },
    ],
  } satisfies Partial<PluginDispatchSummary>;
  await using screen = await render(
    section({ ...states, generatedAt: "2026-12-09T12:00:00.001Z" }),
  );
  expect(screen.getByText("Out of date").elements()).toHaveLength(0);
  expect(
    screen
      .getByRole("list", { name: "Attention" })
      .getByRole("listitem")
      .elements()
      .map((row) => row.textContent),
  ).toEqual(["Worker is unreachable", "Builder data is stale"]);
  await act(() => vi.advanceTimersByTimeAsync(1));
  await expect.element(screen.getByText("Out of date", { exact: true })).toBeVisible();
  expect(screen.getByText("Updated 15m ago", { exact: true }).element()).toBeVisible();
});
