import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { briefNowItem } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

const NOW = Date.parse("2026-03-01T00:10:00.000Z");

it("shows the agent's next step and goal, and T3's whole status on hover", async () => {
  const thread = makeThreadFixture({
    environmentId: EnvironmentId.make("box-1"),
    id: ThreadId.make("deploys"),
    title: "Deploy fix",
  });
  const brief = briefNowItem({
    threadId: thread.id,
    nowMs: NOW,
    shell: {
      ...thread.source,
      status: "running",
      activityRunStatus: "running",
      brief: {
        goal: "Ship the deploy fix",
        next: "Wait for #12 checks",
        updatedAt: "2026-03-01T00:00:00.000Z",
      },
      pullRequests: [
        {
          host: "github.com",
          repository: "acme/app",
          number: 12,
          url: "https://github.com/acme/app/pull/12",
          source: "agent",
          linkedAt: "2026-03-01T00:00:00.000Z",
          stack: null,
          snapshot: {
            state: "open",
            title: "Deploy fix",
            headBranch: "fix/deploy",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-03-01T00:00:00.000Z",
            syncedAt: "2026-03-01T00:00:00.000Z",
            checksState: "failing",
          },
        },
      ],
    },
  });
  await using _screen = await render(
    <ThreadNow attention={null} work={null} goal={null} brief={brief} />,
  );

  const next = page.getByRole("button", { name: "Wait for #12 checks" });
  await expect.element(next).toBeVisible();
  await expect.element(page.getByText("Ship the deploy fix")).toBeVisible();
  await userEvent.hover(next);
  await expect.element(page.getByText(/PRs: #12 open, checks failing/)).toBeVisible();
});

it("shows nothing until the agent sets a brief", () => {
  const thread = makeThreadFixture({ id: ThreadId.make("quiet") });
  expect(briefNowItem({ threadId: thread.id, nowMs: NOW, shell: thread.source })).toBeNull();
});

it("leads the popover with the agent's plain status and its age, then T3's live facts", async () => {
  const thread = makeThreadFixture({ id: ThreadId.make("plain") });
  const brief = briefNowItem({
    threadId: thread.id,
    nowMs: NOW,
    shell: {
      ...thread.source,
      brief: {
        goal: "Ship the deploy fix",
        next: "Wait for #12 checks",
        status: "We are shipping the deploy fix.\nTwo of three checks are green.",
        updatedAt: "2026-03-01T00:05:00.000Z",
      },
      pullRequests: [
        {
          host: "github.com",
          repository: "acme/app",
          number: 12,
          url: "https://github.com/acme/app/pull/12",
          source: "agent",
          linkedAt: "2026-03-01T00:00:00.000Z",
          stack: null,
          snapshot: {
            state: "open",
            title: "Deploy fix",
            headBranch: "fix/deploy",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-03-01T00:00:00.000Z",
            syncedAt: "2026-03-01T00:00:00.000Z",
            checksState: "pending",
          },
        },
      ],
    },
  });
  await using _screen = await render(
    <ThreadNow attention={null} work={null} goal={null} brief={brief} />,
  );

  await userEvent.hover(page.getByRole("button", { name: "Wait for #12 checks" }));
  const prose = page.getByText(/We are shipping the deploy fix\./);
  await expect.element(prose).toBeVisible();
  await expect.element(page.getByText("Updated 5m ago")).toBeVisible();
  await expect.element(page.getByText(/PRs: #12 open, checks pending/)).toBeVisible();
  // The prose comes first, then the age, then T3's facts.
  const proseBox = (await prose.element().getBoundingClientRect()).bottom;
  const factsBox = (
    await page
      .getByText(/PRs: #12/)
      .element()
      .getBoundingClientRect()
  ).top;
  expect(proseBox).toBeLessThan(factsBox);
  await expect.element(page.getByText(/Out of date/)).not.toBeInTheDocument();
});

it("says so in the popover when the agent ended a turn without updating its brief", async () => {
  const thread = makeThreadFixture({ id: ThreadId.make("stale") });
  const brief = briefNowItem({
    threadId: thread.id,
    nowMs: NOW,
    shell: {
      ...thread.source,
      brief: {
        goal: "Ship the deploy fix",
        next: "Wait for #12 checks",
        status: "We are shipping the deploy fix.",
        updatedAt: "2026-03-01T00:00:00.000Z",
      },
      status: "completed",
      latestRunStartedAt: DateTime.makeUnsafe("2026-03-01T00:02:00.000Z"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-03-01T00:08:00.000Z"),
    },
  });
  await using _screen = await render(
    <ThreadNow attention={null} work={null} goal={null} brief={brief} />,
  );

  await userEvent.hover(page.getByRole("button", { name: "Wait for #12 checks" }));
  await expect
    .element(page.getByText("Out of date: the agent finished a turn without updating it"))
    .toBeVisible();
});
