/// <reference lib="dom" />
import { CommandId, ThreadId, type ProjectId } from "@dume/contracts/baseSchemas";
import type { PullRequestActivity, PullRequestDetail } from "@dume/contracts/pullRequest";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

test(
  "A linked pull request tab shows the merged state from its detail",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo");
    const input = {
      project,
      title: "Linked changes",
      messages: ["Start"],
    };
    // Replay advertises only its default until discovery publishes the named recordings.
    const thread = await dume.thread({ ...input, model: "default" }).catch((error: unknown) => {
      if (!String(error).includes("Model default is not advertised by provider devReplay.")) {
        throw error;
      }
      return dume.thread(input);
    });
    const key = {
      threadId: ThreadId.make(thread.threadId),
      host: "github.scenario.invalid",
      repository: "example/demo",
      number: 42,
    };
    const url = "https://github.scenario.invalid/example/demo/pull/42";
    const title = "Publish release notes";
    const openAt = "2026-01-01T00:00:00.000Z";
    const mergedAt = "2026-01-02T00:00:00.000Z";
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`${thread.threadId}-link`),
          ...key,
          url,
          source: "manual",
        });
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make(`${thread.threadId}-sync`),
          ...key,
          snapshot: {
            state: "open",
            title,
            headBranch: "release-notes",
            baseBranch: "main",
            isDraft: false,
            updatedAt: openAt,
            syncedAt: openAt,
          },
          stack: null,
        });
      }).pipe(Effect.scoped),
    );

    // The host now reports that the pull request merged since the thread last saved its link.
    await browser.addInitScript(
      ({ project, url, title, openAt, mergedAt }) => {
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          const request: {
            _tag: string;
            id: string;
            tag: string;
            payload?: { projectId: ProjectId; number: number };
          } | null = typeof data === "string" ? JSON.parse(data) : null;
          if (request?._tag !== "Request" || request.payload?.number !== 42) {
            return send.call(this, data);
          }
          const reply = (value: PullRequestDetail | PullRequestActivity | null) =>
            queueMicrotask(() =>
              this.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({
                    _tag: "Exit",
                    requestId: request.id,
                    exit: { _tag: "Success", value },
                  }),
                }),
              ),
            );
          if (request.tag === "pullRequests.activity") {
            reply({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            });
            return;
          }
          if (request.tag === "pullRequests.checks") {
            reply(null);
            return;
          }
          if (request.tag !== "pullRequests.detail") return send.call(this, data);
          const value: PullRequestDetail = {
            provider: "github" as PullRequestDetail["provider"],
            projectId: request.payload.projectId,
            projectTitle: "demo",
            workspaceRoot: project,
            repository: "example/demo",
            number: 42,
            title,
            body: "The release notes are ready.",
            url,
            author: null,
            state: "merged",
            isDraft: false,
            mergeability: "unknown",
            additions: 1,
            deletions: 0,
            changedFiles: 1,
            headBranch: "release-notes",
            baseBranch: "main",
            createdAt: openAt,
            updatedAt: mergedAt,
            mergedAt,
            closedAt: mergedAt,
            reviewers: [],
            labels: [],
            checks: [],
            mergeCapabilities: { merge: false, squash: false, rebase: false },
            capabilities: {
              diff: true,
              comment: false,
              search: true,
              actions: [],
              mergeMethods: [],
              review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
              reviewers: { request: false, listCandidates: false },
              edit: { changeRequest: false, comment: false },
            },
            viewerPermissions: {
              actions: [],
              comment: false,
              resolve: false,
              verdicts: [],
              requestReviewers: false,
            },
          };
          reply(value);
        };
      },
      { project, url, title, openAt, mergedAt },
    );
    await browser.setViewport({ width: 1440, height: 900 });
    await dume.open(thread);
    await screen.getByRole("button", "Toggle right panel", { exact: true }).tap();
    await screen.getByRole("button", "Linked items L", { exact: true }).tap();
    await screen.getByRole("link", new RegExp(`^#42 ${title}`)).tap();
    const mergedIcon = browser.locator('[data-active-tab="true"] svg.lucide-git-merge');
    await screen.getByText("Merged", { exact: true }).waitFor();
    await mergedIcon.waitFor({ timeout: 3_000 }).catch(() => {});
    await app.screenshot("merged-pr-detail-and-tab");
    const tabShowsMerged = await mergedIcon.isVisible();
    await screen.getByRole("button", "Linked items", { exact: true }).tap();
    const linkedRow = screen.getByRole("link", new RegExp(`^#42 ${title}`));
    await linkedRow.waitFor();
    await browser.keyboard.down("Shift");
    await app.screenshot("linked-items-after-merge");
    await browser.keyboard.up("Shift");
    expect(tabShowsMerged).toBe(true);
    await screen.getByText("0 open · 1 linked", { exact: false }).waitFor();
  },
);
