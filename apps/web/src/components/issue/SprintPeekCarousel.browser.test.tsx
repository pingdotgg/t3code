import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { fakeTimers, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  candidates: {} as Record<string, unknown>,
  listsAsked: [] as unknown[][],
}));

vi.mock(import("~/state/issues"), async (original) => ({
  ...(await original()),
  useIssueFilterCandidates: (() => state.candidates) as never,
  useIssueList: ((targets: unknown[]) => {
    state.listsAsked.push(targets);
    const entries = targets.length === 0 ? [] : [ENTRY, ENTRY];
    return { answers: targets.length === 0 ? [] : [["env-1", { entries, nextCursors: {} }]] };
  }) as never,
}));

import { SprintPeekCarousel, slideSide, slideSprint, useSprintPeek } from "./SprintPeekCarousel";

const ENTRY = { tracker: "azure-devops", host: "dev.azure.com", scope: "acme/Web App" };
const TEAM = {
  id: "00000000-0000-4000-8000-000000000a01",
  name: "Web Team",
  host: "dev.azure.com",
  scope: "acme/Web App",
  currentIteration: { name: "Sprint 6" },
};
const sprint = (n: number, start: string, finishDate?: string) => ({
  name: `Sprint ${n}`,
  path: `Web App\\Sprint ${n}`,
  startDate: start,
  ...(finishDate ? { finishDate } : {}),
});
const SCOPES = [
  {
    environmentId: "env-1",
    input: {
      projectId: "web",
      tracker: "azure-devops",
      host: "dev.azure.com",
      scope: "acme/Web App",
    },
  },
];
const TARGETS = [
  {
    environmentId: "env-1",
    input: {
      state: "open",
      involvement: "all",
      azureDevOps: { currentIterationTeam: TEAM, openIncludesResolved: true },
    },
  },
];

// The board without the current-sprint filter: its listing carries no sprint at all.
const BOARD_TARGETS = [
  {
    environmentId: "env-1",
    input: { state: "open", involvement: "all", azureDevOps: { openIncludesResolved: true } },
  },
];

function Harness({
  team,
  boardTeam = null,
  iterationPath,
}: {
  team: typeof TEAM | undefined;
  boardTeam?: string | null;
  iterationPath?: string;
}) {
  const peek = useSprintPeek(team?.id);
  return (
    <SprintPeekCarousel
      team={team as never}
      boardTeam={boardTeam}
      iterationPath={iterationPath}
      scopes={SCOPES as never}
      targets={(team ? TARGETS : BOARD_TARGETS) as never}
      peek={peek}
    >
      <div data-testid="board">{`board:${peek.path ?? "current"}`}</div>
    </SprintPeekCarousel>
  );
}

function withSchedule(iterations: ReadonlyArray<ReturnType<typeof sprint>>) {
  state.listsAsked = [];
  state.candidates = {
    azureDevOps: {
      iterationPath: [],
      workItemType: [],
      areaPath: [],
      iterationTeams: [TEAM],
      teamIterations: { [TEAM.id]: iterations },
    },
  };
}

describe("SprintPeekCarousel", () => {
  it("counts the current sprint's working days, weekends left out", async () => {
    using _timers = fakeTimers();
    // Wednesday of the sprint's second week: day 8 of 10.
    vi.setSystemTime(new Date(2026, 11, 2, 10));
    withSchedule([
      sprint(5, "2026-11-09", "2026-11-20T00:00:00Z"),
      sprint(6, "2026-11-23", "2026-12-04T00:00:00Z"),
    ]);
    await using _screen = await render(<Harness team={TEAM} />);

    const days = page.getByRole("progressbar", { name: "Sprint working days" });
    await expect.element(days).toHaveAttribute("aria-valuetext", "Day 8/10");
    await expect.element(page.getByText("Day 8/10")).toBeVisible();
    const states = [...document.querySelectorAll("[data-day-state]")].map((segment) =>
      segment.getAttribute("data-day-state"),
    );
    expect(states).toEqual([...Array(7).fill("past"), "today", "future", "future"]);
  });

  it("shows the previous sliver and no next sprint on the last sprint, and slides to it and back", async () => {
    withSchedule([
      sprint(4, "2026-10-03"),
      sprint(6, "2026-10-31", "2026-11-13T00:00:00Z"),
      sprint(3, "2026-09-19"),
      sprint(5, "2026-10-17"),
    ]);
    await using _screen = await render(<Harness team={TEAM} />);

    const previous = page.getByRole("button", { name: "Peek at Sprint 5, 2 items" });
    await expect.element(previous).toBeVisible();
    expect(document.querySelector('[data-sprint-peek="next"]')).toBeNull();
    // The missing next sprint is said, not left as a bare edge, and cannot be pressed.
    await expect.element(page.getByText("No next sprint yet")).toBeVisible();
    expect(page.getByRole("button", { name: /No next sprint/ }).query()).toBeNull();
    // Its finish day has passed, so it reads "ended", not "ends".
    await expect.element(page.getByText("Sprint 6 · current · ended 13 Nov")).toBeVisible();
    // The sprint's working-day bar rides in the card, so it slides with it.
    const days = page.getByRole("progressbar", { name: "Sprint working days" });
    await expect.element(days).toHaveAttribute("aria-valuetext", "Ended 13 Nov");
    expect(days.element().closest("[data-sprint-card]")).not.toBeNull();
    await expect.element(page.getByText("board:current")).toBeVisible();
    expect(page.getByRole("button", { name: "Back to current sprint" }).query()).toBeNull();

    await userEvent.click(previous);
    await expect.element(page.getByText("board:Web App\\Sprint 5")).toBeVisible();
    await expect.element(page.getByText("Showing Sprint 5")).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Peek at Sprint 4, 2 items" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Peek at Sprint 6 (current), 2 items" }))
      .toBeVisible();
    expect(document.querySelector("[data-sprint-shown]")?.textContent).toBe("Sprint 5");
    // The sliver's count asks the listing the board asks once there: the sprint's path instead
    // of the current-sprint team, with the page's other filters in the same order.
    expect(JSON.stringify(state.listsAsked.at(-1))).toContain(
      JSON.stringify({ iterationPath: "Web App\\Sprint 6", openIncludesResolved: true }),
    );

    await userEvent.click(page.getByRole("button", { name: "Back to current sprint" }));
    await expect.element(page.getByText("board:current")).toBeVisible();
  });

  it("moves with Alt+arrow keys inside the board", async () => {
    withSchedule([sprint(5, "2026-10-17"), sprint(6, "2026-10-31"), sprint(7, "2026-11-14")]);
    await using _screen = await render(<Harness team={TEAM} />);
    await expect
      .element(page.getByRole("button", { name: "Peek at Sprint 7, 2 items" }))
      .toBeVisible();

    page.getByRole("button", { name: "Peek at Sprint 5, 2 items" }).element().focus();
    await userEvent.keyboard("{Alt>}{ArrowRight}{/Alt}");
    await expect.element(page.getByText("board:Web App\\Sprint 7")).toBeVisible();
    await userEvent.keyboard("{Alt>}{ArrowLeft}{/Alt}");
    await expect.element(page.getByText("board:current")).toBeVisible();
  });

  it("keeps focus in the carousel when a switch removes the focused control", async () => {
    withSchedule([sprint(5, "2026-10-17"), sprint(6, "2026-10-31"), sprint(7, "2026-11-14")]);
    await using _screen = await render(<Harness team={TEAM} />);
    const next = page.getByRole("button", { name: "Peek at Sprint 7, 2 items" });
    await expect.element(next).toBeVisible();

    next.element().focus();
    await userEvent.keyboard("{Alt>}{ArrowRight}{/Alt}");
    await expect.element(page.getByText("board:Web App\\Sprint 7")).toBeVisible();
    await expect
      .poll(() => document.querySelector("section")?.contains(document.activeElement))
      .toBe(true);
    await userEvent.keyboard("{Alt>}{ArrowLeft}{/Alt}");
    await expect.element(page.getByText("board:current")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Peek at Sprint 5, 2 items" }));
    await userEvent.click(page.getByRole("button", { name: "Back to current sprint" }));
    await expect.element(page.getByText("board:current")).toBeVisible();
    await expect
      .poll(() => document.querySelector("section")?.contains(document.activeElement))
      .toBe(true);
  });

  it("falls back to the team with the latest current sprint without a board team", async () => {
    withSchedule([sprint(5, "2026-10-17"), sprint(6, "2026-10-31")]);
    await using _screen = await render(<Harness team={undefined} />);
    await expect.element(page.getByText("All work")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Peek at Sprint 6 (current), 2 items" }))
      .toBeVisible();
  });

  it("says why there are no slivers instead of showing nothing", async () => {
    withSchedule([sprint(5, "2026-10-17"), sprint(6, "2026-10-31")]);
    state.candidates = {
      azureDevOps: { ...(state.candidates.azureDevOps as object), teamIterations: { other: [] } },
      isPending: false,
    };
    await using _screen = await render(<Harness team={undefined} boardTeam="Web Team" />);
    await expect
      .element(page.getByText("Sprint switcher unavailable: no sprint schedule for team Web Team"))
      .toBeVisible();
    expect(document.querySelector("[data-sprint-peek]")).toBeNull();
  });

  it("peeks from all work at the board team's sprints, found by the team's name", async () => {
    withSchedule([
      sprint(4, "2026-10-03"),
      sprint(5, "2026-10-17"),
      sprint(6, "2026-10-31", "2099-11-13T00:00:00Z"),
    ]);
    // The board's picker remembers a name; the schedules are keyed by the team's id.
    await using _screen = await render(<Harness team={undefined} boardTeam="web team" />);

    await expect.element(page.getByText("All work")).toBeVisible();
    await expect.element(page.getByText("board:current")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Peek at Sprint 5, 2 items" }))
      .toBeVisible();
    const current = page.getByRole("button", { name: "Peek at Sprint 6 (current), 2 items" });
    await expect.element(current).toBeVisible();
    await expect.element(current.getByText("Current")).toBeVisible();
    expect(page.getByRole("button", { name: "Show all" }).query()).toBeNull();

    await userEvent.click(current);
    await expect.element(page.getByText("board:Web App\\Sprint 6")).toBeVisible();
    await expect.element(page.getByText("Sprint 6 · current · ends 13 Nov")).toBeVisible();
    await expect.element(page.getByText("No next sprint yet")).toBeVisible();
    expect(page.getByRole("button", { name: "Back to current sprint" }).query()).toBeNull();
    expect(JSON.stringify(state.listsAsked)).toContain(
      JSON.stringify({ iterationPath: "Web App\\Sprint 5", openIncludesResolved: true }),
    );

    await userEvent.click(page.getByRole("button", { name: "Peek at Sprint 5, 2 items" }));
    await expect.element(page.getByText("board:Web App\\Sprint 5")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Back to current sprint" }));
    await expect.element(page.getByText("board:Web App\\Sprint 6")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Show all" }));
    await expect.element(page.getByText("board:current")).toBeVisible();
    await expect.element(page.getByText("All work")).toBeVisible();
    await expect.element(page.getByText("Showing all work")).toBeInTheDocument();
  });

  it("peeks around a sprint chosen in the filters and comes back to it", async () => {
    withSchedule([
      sprint(4, "2026-10-03"),
      sprint(5, "2026-10-17"),
      sprint(6, "2026-10-31", "2099-11-13T00:00:00Z"),
    ]);
    await using _screen = await render(
      <Harness team={undefined} boardTeam="Web Team" iterationPath={"Web App\\Sprint 5"} />,
    );
    await expect.element(page.getByText("board:current")).toBeVisible();
    expect(document.querySelector("[data-sprint-shown]")?.textContent).toBe("Sprint 5");
    await expect
      .element(page.getByRole("button", { name: "Peek at Sprint 4, 2 items" }))
      .toBeVisible();
    const next = page.getByRole("button", { name: "Peek at Sprint 6 (current), 2 items" });
    await expect.element(next).toBeVisible();
    expect(page.getByRole("button", { name: "Show all" }).query()).toBeNull();

    await userEvent.click(next);
    await expect.element(page.getByText("board:Web App\\Sprint 6")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Back to Sprint 5" }));
    await expect.element(page.getByText("board:current")).toBeVisible();
    expect(page.getByRole("button", { name: "Back to Sprint 5" }).query()).toBeNull();
  });

  it("deals the next sprint in from its own side, and back to the current from the other", async () => {
    withSchedule([sprint(5, "2026-10-17"), sprint(6, "2026-10-31"), sprint(7, "2026-11-14")]);
    await using _screen = await render(<Harness team={TEAM} />);
    const next = page.getByRole("button", { name: "Peek at Sprint 7, 2 items" });
    await expect.element(next).toBeVisible();

    // The board's card is what moves, header and all, as one.
    const card = document.querySelector("[data-sprint-card]");
    expect(card?.contains(document.querySelector("[data-sprint-shown]"))).toBe(true);
    expect(card?.contains(page.getByTestId("board").element())).toBe(true);

    (next.element() as HTMLElement).click();
    expect(document.documentElement.dataset.sprintSlide).toBe("right");
    await expect.element(page.getByText("board:Web App\\Sprint 7")).toBeVisible();
    await expect.poll(() => document.documentElement.dataset.sprintSlide).toBeUndefined();

    (page.getByRole("button", { name: "Back to current sprint" }).element() as HTMLElement).click();
    expect(document.documentElement.dataset.sprintSlide).toBe("left");
    await expect.element(page.getByText("board:current")).toBeVisible();
    await expect.poll(() => document.documentElement.dataset.sprintSlide).toBeUndefined();
  });

  it("swaps at once under reduced motion", () => {
    const matchMedia = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) => ({ matches: query.includes("reduce") }) as MediaQueryList);
    const update = vi.fn();
    slideSprint(document.body, "right", update);
    expect(update).toHaveBeenCalledOnce();
    expect(document.documentElement.dataset.sprintSlide).toBeUndefined();
    matchMedia.mockRestore();
  });

  it("says earlier sprints come from the left and later ones from the right", () => {
    expect(slideSide(sprint(6, "2026-10-31"), sprint(5, "2026-10-17"))).toBe("left");
    expect(slideSide(sprint(6, "2026-10-31"), sprint(7, "2026-11-14"))).toBe("right");
    expect(slideSide(null, sprint(7, "2026-11-14"))).toBe("left");
  });
});
