import { createMemoryHistory } from "@tanstack/react-router";
import {
  IssueTrackerKind,
  WS_METHODS,
  type IssueDetail,
  type IssueDetailInput,
  type IssueStatesInput,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";

import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

it("batches GitLab badges and shares their state with on-demand details", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const current = threadWithHistory("gitlab-current", 1);
  const single = threadWithHistory("gitlab-single", 1);
  const grouped = threadWithHistory("gitlab-grouped", 1);
  const links = Array.from({ length: 211 }, (_, index): ThreadIssueLink => {
    const key = String(index + 1);
    return {
      projectId: PROJECT_ID,
      tracker: IssueTrackerKind.make("gitlab"),
      host: "gitlab.com",
      scope: "acme/web",
      key,
      url: `https://gitlab.com/acme/web/-/issues/${key}`,
      source: "manual",
      linkedAt: "2026-01-01T00:00:00.000Z",
      displayKey: `#${key}`,
      title: `Issue ${key}`,
    };
  });
  const issue = links[0]!;
  using _environment = installFakeEnvironment(
    [current, { ...single, issues: [issue] }, { ...grouped, issues: links }],
    { issueStates: true },
  );
  const stateBatches: ReadonlyArray<string>[] = [];
  const state: IssueDetail["state"] = { category: "open", name: "Open" };
  const closed: IssueDetail["state"] = { category: "closed", name: "Closed" };
  const batchUpdatedAt = "2026-01-02T00:00:00Z";
  using _states = answerRpc(WS_METHODS.issuesStates, ({ keys }: IssueStatesInput) => {
    stateBatches.push(keys);
    return Effect.succeed({
      states: keys.map((key) => ({ key, state, updatedAt: batchUpdatedAt, closedAt: null })),
    });
  });
  const detailReads: IssueDetailInput[] = [];
  using _detail = answerRpc(WS_METHODS.issuesDetail, (input: IssueDetailInput) => {
    detailReads.push(input);
    const closedAt = input.refresh ? "2026-01-03T00:00:00.000Z" : issue.linkedAt;
    return Effect.succeed({
      ...issue,
      title: "On-demand issue title",
      state: closed,
      author: null,
      createdAt: issue.linkedAt,
      updatedAt: closedAt,
      closedAt,
      assignees: [],
      labels: [],
      commentCount: 0,
      projectTitle: "web",
      writable: false,
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        labels: false,
        assignees: false,
        reactions: false,
        templates: false,
        linkedPullRequests: false,
        events: false,
        search: false,
      },
      viewerPermissions: {
        setState: false,
        comment: false,
        edit: false,
        labels: false,
        assignees: false,
      },
      states: [],
      viewer: null,
      body: "",
      comments: [],
      commentsCursor: null,
      events: [],
      linkedPullRequests: [],
    } satisfies IssueDetail);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${current.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await vi.waitFor(() => expect(stateBatches.flat()).toHaveLength(links.length), { timeout: 3000 });
  expect(stateBatches.flat().toSorted()).toEqual(links.map(({ key }) => key).toSorted());
  expect(stateBatches.map((keys) => keys.length).toSorted((a, b) => b - a)).toEqual([
    64, 64, 64, 19,
  ]);
  const badge = page.getByRole("button", { name: "Issue #1: Issue 1, Open" });
  await expect.element(badge).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "211 linked issues" }))
    .toHaveTextContent("+211");
  expect(detailReads).toEqual([]);

  await userEvent.hover(badge);
  const preview = page.getByRole("link", { name: "Issue #1: On-demand issue title" });
  await expect.element(preview.getByRole("img", { name: "Open" })).toBeVisible();
  expect(detailReads.map(({ key }) => key)).toEqual([issue.key]);
  await expect.element(badge).toBeVisible();

  await userEvent.click(badge);
  const issueRow = page
    .getByRole("region", { name: "Linked issues" })
    .getByRole("link", { name: "Issue #1: On-demand issue title" });
  await userEvent.click(issueRow);
  await expect.element(page.getByRole("heading", { name: "On-demand issue title" })).toBeVisible();
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${single.id}`);

  await userEvent.click(page.getByRole("button", { name: "Refresh issue" }));
  await expect.element(page.getByText("Closed", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Issue #1: Issue 1, Closed" }))
    .toBeVisible();
  expect(detailReads.at(-1)).toMatchObject({ key: issue.key, refresh: true });
  expect(stateBatches).toHaveLength(4);
});
