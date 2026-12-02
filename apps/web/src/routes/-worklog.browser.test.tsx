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
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { Route } from "./_chat.worklog";

vi.mock("~/hooks/useNowMinute", () => ({
  useNowMinute: () => "2026-12-02T03:00:00.000Z",
}));
vi.mock("~/state/environments", () => ({ usePrimaryEnvironmentId: () => null }));
vi.mock("~/state/worklog", () => ({
  buildIcalSubscriptionUrl: () => "",
  useMultiEnvironmentWorklog: () => state.worklog,
  useWorklogIcalFeeds: () => ({ feeds: [], isPending: false }),
}));

const state = vi.hoisted(() => ({
  worklog: null as ReturnType<typeof setup> | null,
}));

function setup() {
  const merged = mergeEnvironmentWorklogs({
    timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
    entriesByEnvironment: [
      [
        {
          id: WorklogEntryId.make("worklog-focus"),
          source: "t3_run",
          environmentId: EnvironmentId.make("env-1"),
          projectId: ProjectId.make("project-1"),
          projectTitle: TrimmedNonEmptyString.make("Worklog project"),
          threadId: ThreadId.make("thread-1"),
          runId: RunId.make("run-1"),
          threadRole: "worker",
          provider: ProviderDriverKind.make("codex"),
          title: TrimmedNonEmptyString.make("Selected work"),
          status: "completed",
          startedAt: "2026-12-02T03:00:00.000Z",
          endedAt: "2026-12-02T03:30:00.000Z",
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
    ],
  });
  const worklog = { merged, environmentStatuses: [], isPending: false, isPartial: false };
  state.worklog = worklog;
  return worklog;
}

it("brings stacked details into view and returns to the selected calendar record on close", async () => {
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
  const calendarRecord = screen.getByRole("button", { name: /\[cx\].*Selected work/ });
  await expect.element(calendarRecord).toBeVisible();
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
    .element(screen.getByRole("button", { name: /Worklog project Selected work/ }))
    .toHaveAttribute("aria-pressed", "true");

  await calendarRecord.click();
  await expect.element(detail).toHaveFocus();
  expect(calendar.scrollTop).toBe(calendarTop);
});
