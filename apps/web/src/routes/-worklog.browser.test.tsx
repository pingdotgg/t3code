import "~/index.css";
import { mergeEnvironmentWorklogs } from "@t3tools/client-runtime/state/worklog";
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  WorklogEntryId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { Route } from "./_chat.worklog";

vi.mock("~/state/environments", () => ({ usePrimaryEnvironmentId: () => null }));
vi.mock("~/state/worklog", () => ({
  buildIcalSubscriptionUrl: () => "",
  useMultiEnvironmentWorklog: () => state.worklog,
  useWorklogIcalFeeds: () => ({ feeds: [], isPending: false }),
}));

const state = vi.hoisted(() => ({
  worklog: null as ReturnType<typeof setup> | null,
}));

function setup(storedEnvironmentId = "env-1", queriedEnvironmentId = "env-1") {
  const merged = mergeEnvironmentWorklogs({
    timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
    entriesByEnvironment: [
      {
        environmentId: EnvironmentId.make(queriedEnvironmentId),
        entries: [
          {
            id: WorklogEntryId.make("worklog-focus"),
            source: "t3_run",
            environmentId: EnvironmentId.make(storedEnvironmentId),
            projectId: ProjectId.make("project-1"),
            projectTitle: TrimmedNonEmptyString.make("Worklog project"),
            threadId: ThreadId.make("thread-1"),
            runId: RunId.make("run-1"),
            threadRole: "worker",
            provider: ProviderDriverKind.make("codex"),
            title: TrimmedNonEmptyString.make("Selected work"),
            status: "completed",
            startedAt: "2026-12-03T13:00:00.000Z",
            endedAt: "2026-12-03T13:30:00.000Z",
            durationMs: NonNegativeInt.make(1_800_000),
            turnCount: PositiveInt.make(1),
            stats: {
              changedFilesCount: NonNegativeInt.make(0),
              commandsCount: NonNegativeInt.make(0),
              inputTokens: NonNegativeInt.make(0),
              outputTokens: NonNegativeInt.make(0),
              cachedTokens: NonNegativeInt.make(0),
              estimatedCostUsd: 0,
            },
          },
        ],
      },
    ],
  });
  const worklog = { merged, environmentStatuses: [], isPending: false, isPartial: false };
  state.worklog = worklog;
  return worklog;
}

async function setTokyoClock(iso: string) {
  const session = cdp();
  await session.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Tokyo" });
  vi.setSystemTime(new Date(iso));
  return {
    async [Symbol.asyncDispose]() {
      vi.useRealTimers();
      await session.send("Emulation.setTimezoneOverride", { timezoneId: "" });
    },
  };
}

function currentTimeLineTop(container: HTMLElement): number {
  const line = container.querySelector<HTMLElement>('[aria-hidden="true"]:has(> .bg-destructive)');
  return Number.parseFloat(line?.style.top ?? "");
}

it("brings stacked details into view and returns to the selected calendar record on close", async () => {
  await using _clock = await setTokyoClock("2026-12-03T13:42:00.000Z");
  setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(390, 650);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const container = document.createElement("div");
  container.style.height = "600px";
  const WorklogPage = Route.options.component!;
  await using screen = await render(<WorklogPage />, { container });
  const calendarRecord = screen.getByRole("button", { name: "[cx] 22:00 Selected work" });
  await expect.element(calendarRecord).toBeVisible();
  expect(currentTimeLineTop(screen.container)).toBeCloseTo(((22 * 60 + 42) / 1440) * 100);
  const opener = calendarRecord.element() as HTMLButtonElement;
  const calendar = opener.closest("div.overflow-auto")!;
  const outer = screen.container.firstElementChild!;
  await act(() => {
    calendar.scrollTop += 12;
    opener.focus({ preventScroll: true });
  });
  const calendarTop = calendar.scrollTop;
  const outerTop = outer.scrollTop;

  await userEvent.keyboard("{Enter}");
  const detail = screen.getByRole("region", { name: "Selected work", exact: true });
  await expect.element(detail).toHaveFocus();
  await expect.element(detail.getByText(/Dec 3, 22:00/)).toBeVisible();
  await expect.element(detail.getByText(/Dec 3, 22:30/)).toBeVisible();
  await vi.waitFor(() => {
    const rect = detail.element().getBoundingClientRect();
    expect(rect.top).toBeGreaterThanOrEqual(0);
    expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);
  });
  await userEvent.keyboard("{Tab}");
  await expect.element(detail.getByRole("button", { name: "Close", exact: true })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(detail).not.toBeInTheDocument();
  await expect.element(calendarRecord).toHaveFocus();
  expect(calendar.scrollTop).toBe(calendarTop);
  expect(outer.scrollTop).toBe(outerTop);
  await expect
    .element(screen.getByRole("button", { name: /Worklog project Selected work.*22:00 – 22:30/ }))
    .toHaveAttribute("aria-pressed", "true");

  await calendarRecord.click();
  await expect.element(detail).toHaveFocus();
  expect(calendar.scrollTop).toBe(calendarTop);
});

it("opens the next local day after JST midnight and returns to it with Latest", async () => {
  await using _clock = await setTokyoClock("2026-12-03T15:42:00.000Z");
  setup();
  const WorklogPage = Route.options.component!;
  await using screen = await render(<WorklogPage />);
  await screen.getByRole("button", { name: "Day", exact: true }).click();
  const heading = screen.getByRole("heading", { level: 1 });
  await expect.element(heading).toHaveTextContent("Dec 4, 2026");
  expect(currentTimeLineTop(screen.container)).toBeCloseTo((42 / 1440) * 100);

  await screen.getByRole("button", { name: "Previous range" }).click();
  await expect.element(heading).toHaveTextContent("Dec 3, 2026");
  await screen.getByRole("button", { name: "Latest" }).click();
  await expect.element(heading).toHaveTextContent("Dec 4, 2026");
});

it("shows monthly work by day and opens the selected day with the keyboard", async () => {
  await using _clock = await setTokyoClock("2026-12-31T13:42:00.000Z");
  setup();
  const WorklogPage = Route.options.component!;
  await using screen = await render(<WorklogPage />);
  const heading = screen.getByRole("heading", { level: 1 });
  const month = screen.getByRole("button", { name: "Month", exact: true });
  const day = screen.getByRole("button", { name: "Day", exact: true });
  const recordDate = screen.getByRole("button", { name: "Thursday, December 3, 2026" });

  await month.click();
  await expect.element(heading).toHaveTextContent("December 2026");
  await expect.element(recordDate).toHaveAccessibleDescription("1 block Selected work");
  await expect
    .element(screen.getByRole("button", { name: "Thursday, December 31, 2026" }))
    .toHaveAttribute("aria-current", "date");

  await screen.getByRole("button", { name: "Next range" }).click();
  await expect.element(heading).toHaveTextContent("January 2027");
  await expect.element(recordDate).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Previous range" }).click();
  await expect.element(heading).toHaveTextContent("December 2026");

  await act(() => (recordDate.element() as HTMLButtonElement).focus());
  await userEvent.keyboard("{Enter}");
  await expect.element(day).toHaveFocus();
  await expect.element(day).toHaveAttribute("aria-pressed", "true");
  await expect.element(heading).toHaveTextContent("Dec 3, 2026");
  const record = screen.getByRole("button", { name: "[cx] 22:00 Selected work" });
  await expect.element(record).toBeVisible();

  await screen.getByRole("button", { name: "Week", exact: true }).click();
  await expect.element(heading).toHaveTextContent("Nov 30, 2026 - Dec 6, 2026");
  await expect.element(record).toBeVisible();
});

it("opens backfilled work in its queried connection on Web and Desktop", async () => {
  await using _clock = await setTokyoClock("2026-12-03T13:42:00.000Z");
  setup("env-b", "env-a");
  const WorklogPage = Route.options.component!;
  await using screen = await render(<WorklogPage />);
  await screen.getByRole("button", { name: "[cx] 22:00 Selected work" }).click();
  await screen.getByRole("button", { name: "Open Thread", exact: true }).click();
  await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe("/env-a/thread-1"));
});
