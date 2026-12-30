/// <reference lib="dom" />
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The scenario computes GitHub's file anchor digest.
import * as NodeCrypto from "node:crypto";
import { EnvironmentHttpApi } from "@dume/contracts/environmentHttp";
import type {
  PullRequestActivity,
  PullRequestDetail,
  PullRequestDiffResult,
} from "@dume/contracts/pullRequest";
import { SourceControlProviderKind } from "@dume/contracts/sourceControl";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { environmentId, makeState, runPromise, test, WEB } from "./dume.ts";

test(
  "A pull request line link finishes jumping after the connection returns",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const path = "notes.txt";
    const original = Array.from({ length: 60 }, (_, index) => `Note ${index + 1}`);
    const changed = original.with(0, "Edited first note").with(59, "Edited last note");
    const contents = {
      oldContents: `${original.join("\n")}\n`,
      newContents: `${changed.join("\n")}\n`,
    };
    const patch = [
      "diff --git a/notes.txt b/notes.txt",
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1,4 +1,4 @@",
      "-Note 1",
      "+Edited first note",
      " Note 2",
      " Note 3",
      " Note 4",
      "@@ -57,4 +57,4 @@",
      " Note 57",
      " Note 58",
      " Note 59",
      "-Note 60",
      "+Edited last note",
      "",
    ].join("\n");
    const workspace = await dume.project("demo", { [path]: contents.oldContents });
    await runPromise(
      run("git", ["remote", "add", "origin", "https://github.com/scenario/demo.git"], {
        cwd: workspace,
      }),
    );
    const origin = app.baseUrl!;
    const environment = await runPromise(environmentId(origin));
    const project = await runPromise(
      Effect.gen(function* () {
        const { stdout } = yield* makeState(DUME_HOME).cli([
          "auth",
          "session",
          "issue",
          "--token-only",
        ]);
        const client = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: origin });
        const { projects } = yield* client.projects.snapshot({
          headers: { authorization: `Bearer ${stdout.trim()}` },
        });
        return projects.find((project) => project.workspaceRoot === workspace)!;
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    const detail = {
      provider: SourceControlProviderKind.make("github"),
      projectId: project.id,
      projectTitle: project.title,
      workspaceRoot: workspace,
      repository: "scenario/demo",
      number: 42,
      title: "Revise the notes",
      body: "",
      url: "https://github.com/scenario/demo/pull/42",
      author: null,
      state: "open",
      isDraft: false,
      mergeability: "unknown",
      additions: 2,
      deletions: 2,
      changedFiles: 1,
      headBranch: "review",
      baseBranch: "main",
      createdAt: "2026-09-01T00:00:00Z",
      updatedAt: "2026-09-01T00:00:00Z",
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
    } satisfies PullRequestDetail;

    // Serve a local PR fixture and drop the browser socket during its first full-file read.
    await browser.addInitScript(
      ({ detail, patch, contents }) => {
        let dropped: WebSocket | undefined;
        const fetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input, location.origin);
          if (url.pathname !== "/api/pull-requests/diff") return fetch(input, init);
          if (dropped) document.documentElement.setAttribute("data-pr-patch-reloaded", "");
          return Response.json({
            patch,
            nextCursor: null,
            truncated: false,
          } satisfies PullRequestDiffResult);
        };
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          if (
            dropped &&
            dropped !== this &&
            !document.documentElement.hasAttribute("data-pr-connected-again")
          ) {
            this.addEventListener(
              "message",
              () => document.documentElement.setAttribute("data-pr-connected-again", ""),
              { once: true },
            );
          }
          const request: {
            _tag: string;
            tag: string;
            id: string;
            payload?: { number?: number };
          } | null = typeof data === "string" ? JSON.parse(data) : null;
          if (request?._tag !== "Request" || request.payload?.number !== detail.number) {
            return send.call(this, data);
          }
          const reply = (value: unknown) =>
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
          switch (request.tag) {
            case "pullRequests.detail":
              return reply(detail);
            case "pullRequests.activity":
              return reply({
                comments: [],
                commentCount: 0,
                commentsTruncated: false,
                reviewThreads: [],
                commits: [],
              } satisfies PullRequestActivity);
            case "pullRequests.checks":
              return reply(null);
            case "pullRequests.diffFileContents":
              if (dropped) return reply(contents);
              dropped = this;
              queueMicrotask(() => this.close(4000, "Interrupted connection"));
              return;
            default:
              return send.call(this, data);
          }
        };
      },
      { detail, patch, contents },
    );

    const digest = NodeCrypto.createHash("sha256").update(path).digest("hex");
    const query = new URLSearchParams({
      repository: detail.repository,
      number: String(detail.number),
      selectedProjectId: project.id,
      selectedEnvironmentId: environment,
      selectedHost: "github.com",
      selectedUrl: `${detail.url}/files#diff-${digest}R30`,
    });
    await dume.open(`/pull-requests?${query}`);
    await browser
      .locator("html[data-pr-connected-again][data-pr-patch-reloaded]")
      .waitFor({ state: "attached" });
    await screen.getByRole("button", "Collapse diff", { exact: true }).waitFor();
    const linkedLineInView = () =>
      browser.evaluate(() => {
        const view = document.querySelector(".diff-render-surface");
        const line = view
          ?.querySelector("diffs-container")
          ?.shadowRoot?.querySelector('[data-line="30"]');
        if (!view || line?.textContent?.trim() !== "Note 30") return false;
        const bounds = view.getBoundingClientRect();
        const row = line.getBoundingClientRect();
        return row.height > 0 && row.top >= bounds.top && row.bottom <= bounds.bottom;
      });
    try {
      await expect.poll(linkedLineInView).toBe(true);
    } finally {
      await app.screenshot("linked-line-after-reconnect");
    }
  },
);
