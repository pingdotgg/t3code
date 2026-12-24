/// <reference lib="dom" />
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { expect } from "e2e";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const uuid = Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4());

const linkThreadItems = Effect.fn("scenario.linkThreadItems")(
  function* (origin: string, threadId: ThreadId) {
    const client = yield* rpcClient(T3_HOME, origin);
    const { thread } = yield* client["orchestration.getThreadProjection"]({ threadId });
    for (const [index, title] of [
      [1, "First linked issue"],
      [2, "Second linked issue"],
    ] as const) {
      yield* client["orchestration.dispatchCommand"]({
        type: "thread.issue.link",
        commandId: CommandId.make(yield* uuid),
        threadId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.scenario.invalid",
        scope: "example/demo",
        key: String(index),
        projectId: ProjectId.make(thread.projectId),
        url: `https://github.scenario.invalid/example/demo/issues/${index}`,
        displayKey: `#${index}`,
        title,
        source: "manual",
      });
    }
    for (const [number, title, updatedAt] of [
      [101, "First pull request", "2026-01-01T00:00:00.000Z"],
      [102, "Second pull request", "2026-01-02T00:00:00.000Z"],
    ] as const) {
      const key = {
        threadId,
        host: "github.scenario.invalid",
        repository: "example/demo",
        number,
      };
      yield* client["orchestration.dispatchCommand"]({
        type: "thread.pull-request.link",
        commandId: CommandId.make(yield* uuid),
        ...key,
        url: `https://github.scenario.invalid/example/demo/pull/${number}`,
        source: "manual",
      });
      yield* client["orchestration.dispatchCommand"]({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make(yield* uuid),
        ...key,
        snapshot: {
          state: "open",
          title,
          headBranch: `change-${number}`,
          baseBranch: "main",
          isDraft: false,
          updatedAt,
          syncedAt: updatedAt,
        },
        stack: null,
      });
    }
  },
  Effect.scoped,
  Effect.provide(NodeCrypto.layer),
);

test(
  "Expanded pull request and issue lists in thread details stay expanded when returning to a thread",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const stackedThread = await t3.thread({
      project,
      title: "Stacked pull requests",
      messages: ["Stacked prompt"],
    });
    await t3.thread({
      project,
      title: "Other thread",
      messages: ["Other thread prompt"],
    });
    await runPromise(linkThreadItems(app.baseUrl ?? "", ThreadId.make(stackedThread.threadId)));

    await browser.setViewport({ width: 1440, height: 900 });
    await t3.open(stackedThread);

    const detailsCard = browser.locator("[data-thread-details-card]");
    const prList = browser.locator("[data-thread-details-card] [data-thread-details-pr-list]");
    const issueList = browser.locator(
      "[data-thread-details-card] [data-thread-details-issue-list]",
    );
    const showMoreButtons = detailsCard.getByRole("button", "Show 1 more", { exact: true });

    await detailsCard.getByText("#102: Second pull request", { exact: true }).waitFor();
    await detailsCard.getByText("First linked issue", { exact: true }).waitFor();
    await showMoreButtons.nth(1).waitFor();

    // Expand both collapsed lists in Thread Details.
    await showMoreButtons.nth(0).tap();
    await prList.waitFor();
    await showMoreButtons.nth(0).tap();
    await issueList.waitFor();

    // Leave the thread for one without pull requests or issues, then come back.
    await browser.locator("[data-sidebar-row]").filter({ hasText: "Other thread" }).tap();
    await screen.getByText("Other thread prompt", { exact: true }).waitFor();
    await browser.locator("[data-sidebar-row]").filter({ hasText: "Stacked pull requests" }).tap();
    await detailsCard.getByText("#102: Second pull request", { exact: true }).waitFor();
    await detailsCard.getByText("First linked issue", { exact: true }).waitFor();

    await app.screenshot("returned-to-thread");
    const prExpandedAfterReturn = await prList.isVisible();
    const issueExpandedAfterReturn = await issueList.isVisible();

    // Reload the app and check that persistence survives a full page reload.
    await t3.open(stackedThread);
    await detailsCard.getByText("#102: Second pull request", { exact: true }).waitFor();
    await detailsCard.getByText("First linked issue", { exact: true }).waitFor();

    await app.screenshot("after-reload");
    const prExpandedAfterReload = await prList.isVisible();
    const issueExpandedAfterReload = await issueList.isVisible();

    expect(
      prExpandedAfterReturn,
      "Expanded pull request list stays expanded after switching threads and returning",
    ).toBe(true);
    expect(
      issueExpandedAfterReturn,
      "Expanded issue list stays expanded after switching threads and returning",
    ).toBe(true);
    expect(
      prExpandedAfterReload,
      "Expanded pull request list stays expanded after reloading the page",
    ).toBe(true);
    expect(
      issueExpandedAfterReload,
      "Expanded issue list stays expanded after reloading the page",
    ).toBe(true);

    // Collapsing again persists too.
    await detailsCard.getByRole("button", "Show less", { exact: true }).nth(0).tap();
    await prList.waitFor({ state: "detached" });
    await browser.locator("[data-sidebar-row]").filter({ hasText: "Other thread" }).tap();
    await screen.getByText("Other thread prompt", { exact: true }).waitFor();
    await browser.locator("[data-sidebar-row]").filter({ hasText: "Stacked pull requests" }).tap();
    await detailsCard.getByText("#102: Second pull request", { exact: true }).waitFor();
    expect(
      await prList.isVisible(),
      "Collapsed pull request list stays collapsed after switching threads and returning",
    ).toBe(false);
  },
);
