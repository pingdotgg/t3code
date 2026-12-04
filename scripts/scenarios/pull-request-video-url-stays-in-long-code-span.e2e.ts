/// <reference lib="dom" />
import {
  CommandId,
  ThreadId,
  type ProjectId,
  type PullRequestActivity,
  type PullRequestDetail,
} from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A video URL on its own line stays literal inside a pull request code span",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Review media example", messages: ["Start"] });
    const repository = "example/demo";
    const url = `https://github.scenario.invalid/${repository}/pull/42`;
    const title = "Document the recording manifest";
    const codeUrl = "https://example.invalid/demo.mp4";
    const body = [
      "Example output from the manifest generator:",
      "",
      "`Manifest contents:",
      ...Array.from({ length: 17 }, (_, index) => `Alternate source ${index + 1}`),
      codeUrl,
      "End of manifest`",
    ].join("\n");

    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl!);
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`${thread.threadId}-link`),
          threadId: ThreadId.make(thread.threadId),
          host: "github.scenario.invalid",
          repository,
          number: 42,
          url,
          source: "manual",
        });
      }).pipe(Effect.scoped),
    );

    await browser.addInitScript(
      ({ project, repository, url, title, body }) => {
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          const request: {
            _tag: string;
            id: string;
            tag: string;
            payload?: { projectId: ProjectId; number: number };
          } | null = typeof data === "string" ? JSON.parse(data) : null;
          if (request?._tag !== "Request" || request.payload?.number !== 42)
            return send.call(this, data);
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
          if (request.tag === "pullRequests.checks") return reply(null);
          if (request.tag === "pullRequests.activity") {
            return reply({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            });
          }
          if (request.tag !== "pullRequests.detail") return send.call(this, data);
          reply({
            provider: "github" as PullRequestDetail["provider"],
            projectId: request.payload.projectId,
            projectTitle: "demo",
            workspaceRoot: project,
            repository,
            number: 42,
            title,
            body,
            url,
            author: null,
            state: "open",
            isDraft: false,
            mergeability: "unknown",
            additions: 1,
            deletions: 0,
            changedFiles: 1,
            headBranch: "recordings",
            baseBranch: "main",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            mergedAt: null,
            closedAt: null,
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
          });
        };
      },
      { project, repository, url, title, body },
    );

    await browser.setViewport({ width: 1440, height: 1100 });
    await t3.open(thread);
    await screen.getByRole("button", "Toggle right panel", { exact: true }).tap();
    await screen.getByRole("button", "Linked items L", { exact: true }).tap();
    await screen.getByRole("link", /^#42\b/).tap();
    await screen
      .getByText("Example output from the manifest generator:", { exact: true })
      .waitFor();
    await app.screenshot("pull-request-code-example");
    expect(await browser.locator("code").filter({ hasText: codeUrl }).count()).toBe(1);
  },
);
