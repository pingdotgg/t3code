import { EnvironmentId, ProjectId, type PullRequestSummary } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const known = vi.hoisted(
  () =>
    ({
      provider: "github",
      projectId: "project",
      repository: "owner/repo",
      number: 1,
      title: "Known title",
      url: "https://github.com/owner/repo/pull/1",
      state: "open",
      headBranch: "feature",
      baseBranch: "main",
      updatedAt: "2026-09-01T00:00:00Z",
    }) as PullRequestSummary,
);
const state = vi.hoisted(() => ({
  restoredPreview: null as unknown,
  activity: null as unknown,
  breakdownData: null as unknown,
  breakdownError: null as string | null,
  breakdownPending: false,
  breakdownRefresh: vi.fn(),
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  // The host has not answered the preview read yet.
  useEnvironmentQuery: ((atom: unknown) => {
    if (atom !== null && typeof atom === "object" && "breakdown" in atom) {
      return {
        data: state.breakdownData,
        dataUpdatedAt: 0,
        error: state.breakdownError,
        failure: null,
        isPending: state.breakdownPending,
        isSuccess: state.breakdownData !== null,
        refresh: state.breakdownRefresh,
      };
    }
    return {
      data:
        atom === null
          ? null
          : typeof atom === "object" && "activity" in atom
            ? state.activity
            : state.restoredPreview,
      dataUpdatedAt: 0,
      error: null,
      failure: null,
      isPending: atom !== null,
      isSuccess: false,
      refresh: () => undefined,
    };
  }) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useSharedPullRequestSummary: (() => known) as never,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      activity: ((target: unknown) => ({ activity: target })) as never,
      changeBreakdown: ((target: unknown) => ({ breakdown: target })) as never,
    },
  };
});

import { render } from "../../../test/render";
import { PullRequestChangeBreakdownStat } from "./PullRequestChangeBreakdownStat";
import { PullRequestLinkPreview } from "./PullRequestLinkPreview";

function setup(next: Partial<typeof state> = {}) {
  state.breakdownRefresh.mockClear();
  Object.assign(
    state,
    {
      restoredPreview: null,
      activity: null,
      breakdownData: null,
      breakdownError: null,
      breakdownPending: false,
    },
    next,
  );
}

function renderPreview() {
  return render(
    <PullRequestLinkPreview
      link={<a href={known.url}>#1</a>}
      originalUrl={known.url}
      target={{
        environmentId: EnvironmentId.make("environment"),
        input: { projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 },
      }}
    />,
  );
}

it("keeps a refreshing preview's state and title over an older known summary", async () => {
  setup({
    restoredPreview: {
      projectId: "project",
      repository: "owner/repo",
      number: 1,
      title: "Renamed title",
      url: known.url,
      author: { login: "octocat" },
      state: "closed",
      isDraft: false,
      createdAt: "2026-08-01T00:00:00Z",
    },
  });
  await using screen = await renderPreview();

  await userEvent.hover(screen.getByRole("link"));

  await expect.element(page.getByText("Renamed title")).toBeVisible();
  await expect.element(page.getByText("Closed", { exact: true })).toBeVisible();
  expect(page.getByText("Known title").query()).toBeNull();
});

it("retries a failed change breakdown on renewed hover or focus", async () => {
  setup({ breakdownError: "Failed", breakdownPending: false });
  const breakdownProps = {
    environmentId: EnvironmentId.make("environment"),
    reference: { projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 },
    additions: 12,
    deletions: 4,
    className: "",
    focusable: true,
  };
  await using screen = await render(
    <div>
      <button type="button">Outside</button>
      <PullRequestChangeBreakdownStat {...breakdownProps} />
    </div>,
  );
  const trigger = screen.getByText("+12").first();
  const outside = screen.getByRole("button", { name: "Outside" });

  // First hover enables the query without calling refresh.
  await userEvent.hover(trigger);
  expect(state.breakdownRefresh).not.toHaveBeenCalled();

  // Moving away and hovering again after a settled failure triggers a retry.
  await userEvent.hover(outside);
  await userEvent.hover(trigger);
  expect(state.breakdownRefresh).toHaveBeenCalledTimes(1);

  // While a retry is in flight, renewed focus does not double-refresh.
  state.breakdownPending = true;
  await screen.rerender(
    <div>
      <button type="button">Outside</button>
      <PullRequestChangeBreakdownStat {...breakdownProps} />
    </div>,
  );
  await userEvent.click(outside);
  await userEvent.tab();
  expect(state.breakdownRefresh).toHaveBeenCalledTimes(1);

  // Once the breakdown loads, renewed hover does not refetch.
  state.breakdownPending = false;
  state.breakdownError = null;
  state.breakdownData = {
    code: { additions: 12, deletions: 4 },
    tests: { additions: 0, deletions: 0 },
    mocks: { additions: 0, deletions: 0 },
    generated: { additions: 0, deletions: 0 },
    docs: { additions: 0, deletions: 0 },
  };
  await screen.rerender(
    <div>
      <button type="button">Outside</button>
      <PullRequestChangeBreakdownStat {...breakdownProps} />
    </div>,
  );
  await userEvent.hover(outside);
  await userEvent.hover(trigger);
  await expect.element(page.getByText("Code")).toBeVisible();
  expect(state.breakdownRefresh).toHaveBeenCalledTimes(1);
});
