import { EnvironmentId, ThreadId } from "@t3tools/contracts";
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
    <ThreadNow attention={null} work={null} syncPhase={null} goal={null} brief={brief} />,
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
