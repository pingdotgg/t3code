import { ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { WorktreeSetupCard } from "./WorktreeSetupCard";

const NOW = new Date("2026-10-26T12:00:10.000Z");

function snapshot(overrides: Partial<WorktreeSetupSnapshot>): WorktreeSetupSnapshot {
  return {
    threadId: ThreadId.make("thread-1"),
    phase: "running",
    startedAt: "2026-10-26T12:00:00.000Z",
    endedAt: null,
    branch: "t3/feature",
    baseRef: "main",
    worktreePath: "/repo/.t3/worktrees/feature",
    setupScript: null,
    stages: [
      {
        id: "fetch",
        status: "done",
        startedAt: "2026-10-26T12:00:00.000Z",
        endedAt: "2026-10-26T12:00:03.000Z",
        percent: null,
        detail: null,
        tail: [],
      },
      {
        id: "checkout",
        status: "running",
        startedAt: "2026-10-26T12:00:03.000Z",
        endedAt: null,
        percent: null,
        detail: null,
        tail: [],
      },
    ],
    error: null,
    sequence: 1,
    ...overrides,
  };
}

const card = (value: WorktreeSetupSnapshot) => (
  <WorktreeSetupCard snapshot={value} onCancel={null} onWorkLocally={null} onOpenTerminal={null} />
);

it("ticks the running stage while finished stages keep their duration", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(NOW);
  await using screen = await render(card(snapshot({})));
  // Assert synchronously: expect.element polls on timers these tests fake.
  const section = screen.getByRole("region", { name: "Worktree setup" });

  expect(section.element().textContent).toContain("Fetch base branch3s");
  expect(section.element().textContent).toContain("Check out files7s");

  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });
  expect(section.element().textContent).toContain("Fetch base branch3s");
  expect(section.element().textContent).toContain("Check out files12s");
});

it("stops a stage interrupted by the setup ending at the setup's end", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(NOW);
  const failed = snapshot({ phase: "failed", endedAt: "2026-10-26T12:00:05.000Z" });
  await using screen = await render(card(failed));
  const section = screen.getByRole("region", { name: "Worktree setup" });

  expect(section.element().textContent).toContain("Check out files2s");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });
  expect(section.element().textContent).toContain("Check out files2s");
});

it.each([
  { phase: "running", agent: "pending", actions: ["Work locally", "Cancel"] },
  { phase: "running", agent: "running", actions: [] },
  { phase: "running", agent: "done", actions: [] },
  { phase: "failed", agent: "pending", actions: [] },
] as const)(
  "offers setup actions only while setup can be cancelled ($phase, agent $agent)",
  async ({ phase, agent, actions }) => {
    const running = snapshot({
      phase,
      stages: [
        {
          id: "setup-script",
          status: "running",
          startedAt: "2026-10-26T12:00:00.000Z",
          endedAt: null,
          percent: null,
          detail: null,
          tail: [],
        },
        {
          id: "agent",
          status: agent,
          startedAt: agent === "pending" ? null : "2026-10-26T12:00:01.000Z",
          endedAt: agent === "done" ? "2026-10-26T12:00:02.000Z" : null,
          percent: null,
          detail: null,
          tail: [],
        },
      ],
    });
    await using screen = await render(
      <WorktreeSetupCard
        snapshot={running}
        onCancel={() => {}}
        onWorkLocally={() => {}}
        onOpenTerminal={null}
      />,
    );
    await expect.element(screen.getByRole("button", { name: "Details" })).toBeVisible();
    const offered = screen
      .getByRole("button")
      .elements()
      .map((button) => button.textContent)
      .filter((label) => label !== "Details");
    expect(offered).toEqual(actions);
  },
);
