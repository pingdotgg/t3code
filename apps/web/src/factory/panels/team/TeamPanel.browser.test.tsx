import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../../test/render";
import fixture from "../../fixtures/factory-status.synthetic.json";
import type { FactoryStatus } from "../../types";
import { TeamPanel } from "../TeamPanel";

type Agent = FactoryStatus["agents"][number];
type Seat = NonNullable<FactoryStatus["seats"]>[number];

const agent = (extra: Partial<Agent> & { key: string; title: string }): Agent => ({
  kind: "chat",
  crew: "claude",
  state: "working",
  project: "synthetic-almanac",
  worktree: "synthetic-worktree",
  lastAssistantMessage: null,
  updatedAt: fixture.capturedAt,
  ...extra,
});

const FOREMAN = agent({ key: "a-foreman", title: "Foreman", worktree: "foreman" });
const SENIOR = agent({
  key: "a-senior",
  title: "Senior 1: build the ledger",
  crew: "grok",
  model: "grok-build-1",
  worktree: "ledger-panel",
});
const TEAMMATE = agent({
  key: "a-teammate",
  title: "Synthetic teammate",
  state: "waiting",
  parentKey: "a-foreman",
});

const seat = (id: string, name: string, extra: Partial<Seat> = {}): Seat => ({
  id,
  name,
  crew: null,
  model: null,
  agentKey: null,
  workerKey: null,
  ...extra,
});

// The org chart the workflow derives: every seat, with the foreman and a senior held.
const seats: ReadonlyArray<Seat> = [
  seat("cto", "CTO", { crew: "claude", model: "Opus" }),
  seat("product-manager", "Product Manager", { crew: "claude", model: "Sonnet" }),
  seat("foreman", "Foreman", { crew: "claude", model: "claude-sonnet-4", agentKey: "a-foreman" }),
  seat("security-risk", "Security and Risk", { crew: "claude", model: "Opus" }),
  seat("design-lead", "Design lead"),
  seat("qa", "QA"),
  seat("reviewer-a", "Reviewer A"),
  seat("reviewer-b", "Reviewer B"),
  seat("integrator", "Integrator"),
  seat("senior-1", "Senior 1", { crew: "grok", model: "grok-build-1", agentKey: "a-senior" }),
  seat("senior-2", "Senior 2"),
  seat("junior-1", "Junior 1"),
  seat("junior-2", "Junior 2"),
  seat("junior-3", "Junior 3"),
  seat("junior-4", "Junior 4"),
  seat("junior-5", "Junior 5"),
];

const statusWith = (
  agents: ReadonlyArray<Agent>,
  withSeats: ReadonlyArray<Seat> | null = seats,
): FactoryStatus => {
  const { seats: _fixtureSeats, ...rest } = fixture;
  return {
    ...rest,
    agents,
    workers: [],
    ...(withSeats === null ? {} : { seats: withSeats }),
  } as FactoryStatus;
};

const seatRow = (screen: Awaited<ReturnType<typeof render>>, name: string) =>
  screen.getByRole("listitem").filter({ hasText: name });

describe("Team panel", () => {
  it("checklist 15: org chart lists every seat, held or idle", async () => {
    await using screen = await render(
      <TeamPanel status={statusWith([FOREMAN, SENIOR, TEAMMATE])} now={fixture.capturedAt} />,
    );
    for (const name of seats.map((entry) => entry.name)) {
      await expect.element(screen.getByRole("heading", { name, level: 3 })).toBeInTheDocument();
    }
    await expect.element(seatRow(screen, "Foreman").getByText("Busy")).toBeInTheDocument();
    await expect.element(seatRow(screen, "Senior 1").getByText("Busy")).toBeInTheDocument();
    await expect.element(seatRow(screen, "CTO").getByText("Idle")).toBeInTheDocument();
  });

  it("checklist 15: no collected seats is an empty state, not an error", async () => {
    await using screen = await render(
      <TeamPanel status={statusWith([], null)} now={fixture.capturedAt} />,
    );
    await expect.element(screen.getByText("Not collected yet")).toBeInTheDocument();
  });

  it("checklist 16: each seat shows its crew, model, current job, and idle or busy", async () => {
    await using screen = await render(
      <TeamPanel status={statusWith([FOREMAN, SENIOR, TEAMMATE])} now={fixture.capturedAt} />,
    );

    const senior = seatRow(screen, "Senior 1");
    await expect.element(senior.getByText("grok")).toBeInTheDocument();
    await expect.element(senior.getByText("grok-build-1")).toBeInTheDocument();
    await expect.element(senior.getByText(/synthetic-almanac \/ ledger-panel/)).toBeInTheDocument();

    // An idle seat keeps its home crew and model where the spec names them.
    const cto = seatRow(screen, "CTO");
    await expect.element(cto.getByText("claude")).toBeInTheDocument();
    await expect.element(cto.getByText("Opus")).toBeInTheDocument();

    // A seat with no known crew or model says so instead of guessing.
    const design = seatRow(screen, "Design lead");
    await expect.element(design.getByText("Not collected yet").first()).toBeInTheDocument();
  });

  it("checklist 17: teammates nest under their parent, and uncollected links say so", async () => {
    await using screen = await render(
      <TeamPanel status={statusWith([FOREMAN, SENIOR, TEAMMATE])} now={fixture.capturedAt} />,
    );
    await expect
      .element(seatRow(screen, "Foreman").getByText("Synthetic teammate"))
      .toBeInTheDocument();

    // A teammate whose parent was not collected is reported, never guessed.
    const orphan = agent({ key: "a-orphan", title: "Orphan teammate", parentKey: "a-missing" });
    await screen.rerender(
      <TeamPanel status={statusWith([FOREMAN, TEAMMATE, orphan])} now={fixture.capturedAt} />,
    );
    await expect.element(screen.getByText("Teammates and subagents")).toBeInTheDocument();
    await expect.element(screen.getByText("Not collected yet").first()).toBeInTheDocument();
  });
});
