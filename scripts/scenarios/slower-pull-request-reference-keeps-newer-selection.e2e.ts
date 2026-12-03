/// <reference lib="dom" />
import {
  type PullRequestDetail,
  type PullRequestActivity,
  type PullRequestPreview,
  ProjectSnapshot,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { T3_HOME } from "../e2e.config.ts";
import { environmentId, makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "Clicking a pending pull request reference again makes it the selected link",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const workspace = await t3.project("Release", {
      ".git/config": '[remote "origin"]\n\turl = https://github.com/scenario/release.git\n',
    });
    const origin = app.baseUrl!;
    const environment = await runPromise(environmentId(origin));
    const project = await runPromise(
      Effect.gen(function* () {
        const issued = yield* makeState(T3_HOME).cli(["auth", "session", "issue", "--token-only"]);
        const { projects } = yield* HttpClient.execute(
          HttpClientRequest.get(`${origin}/api/projects`).pipe(
            HttpClientRequest.bearerToken(issued.stdout.trim()),
          ),
        ).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(ProjectSnapshot)),
        );
        return projects.find((candidate) => candidate.workspaceRoot === workspace)!;
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    const detail = {
      provider: SourceControlProviderKind.make("github"),
      projectId: project.id,
      projectTitle: project.title,
      workspaceRoot: workspace,
      repository: "scenario/release",
      number: 40,
      title: "Release verification",
      body: "Compare #41 with #42.",
      url: "https://github.com/scenario/release/pull/40",
      author: null,
      state: "open",
      isDraft: false,
      mergeability: "unknown",
      additions: 0,
      deletions: 0,
      changedFiles: 0,
      headBranch: "release",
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
        diff: false,
        comment: true,
        search: true,
        reactions: true,
        actions: [],
        mergeMethods: [],
        review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
        reviewers: { request: false, listCandidates: false },
      },
      viewerPermissions: {
        actions: [],
        comment: false,
        resolve: false,
        verdicts: [],
        requestReviewers: false,
      },
    } satisfies PullRequestDetail;
    await browser.addInitScript((detail) => {
      const lookups = [40, 41, 42].map(() => Promise.withResolvers<void>());
      document.addEventListener("release-pull-request-lookup", (event) =>
        lookups[(event as CustomEvent<number>).detail - 40]!.resolve(),
      );
      // The pull request list answers after the clicks, as a slow forge does.
      const listLoad = Promise.withResolvers<void>();
      document.addEventListener("release-pull-request-list", () => listLoad.resolve());
      const listRequests = new Set<string>();
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        const request: {
          _tag: string;
          tag: string;
          id: string;
          payload?: { number?: number };
        } | null = typeof data === "string" ? JSON.parse(data) : null;
        const number = request?.payload?.number;
        if (request?._tag === "Request" && request.tag === "pullRequests.list") {
          if (listRequests.size === 0) {
            this.addEventListener("message", (event) => {
              const reply = typeof event.data === "string" ? JSON.parse(event.data) : null;
              if (reply?._tag === "Exit" && listRequests.has(String(reply.requestId))) {
                document.documentElement.dataset.pullRequestList = "loaded";
              }
            });
          }
          listRequests.add(String(request.id));
          void listLoad.promise.then(() => send.call(this, data));
          return;
        }
        if (request?._tag !== "Request" || (number !== 40 && number !== 41 && number !== 42)) {
          return send.call(this, data);
        }
        const title = number === 41 ? "First release review" : "Second release review";
        const url = "https://github.com/" + detail.repository + "/pull/" + number;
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
        if (request.tag === "pullRequests.preview") {
          const preview: PullRequestPreview = {
            number,
            title,
            url,
            projectId: detail.projectId,
            repository: detail.repository,
            author: null,
            isDraft: false,
            state: "open",
            createdAt: detail.createdAt,
          };
          document.documentElement.setAttribute(`data-pull-request-lookup-${number}`, "pending");
          void lookups[number - 40]!.promise.then(() => reply(preview));
          return;
        }
        if (request.tag === "pullRequests.detail") {
          return reply(number === detail.number ? detail : { ...detail, number, title, url });
        }
        if (request.tag === "pullRequests.checks") return reply(null);
        if (request.tag === "pullRequests.activity") {
          return reply({
            comments: [],
            commentCount: 0,
            commentsTruncated: false,
            reviewThreads: [],
            commits: [],
          } satisfies PullRequestActivity);
        }
        return send.call(this, data);
      };
    }, detail);
    const query = new URLSearchParams({
      repository: detail.repository,
      number: String(detail.number),
      selectedProjectId: project.id,
      selectedEnvironmentId: environment,
      selectedHost: new URL(detail.url).host,
    });
    await t3.open(`/pull-requests?${query}`);
    const first = browser.locator('a[data-slot="preview-card-trigger"][href$="/issues/41"]');
    const second = browser.locator('a[data-slot="preview-card-trigger"][href$="/issues/42"]');
    await first.tap();
    await browser
      .locator('html[data-pull-request-lookup-41="pending"]')
      .waitFor({ state: "attached" });
    await second.tap();
    await browser
      .locator('html[data-pull-request-lookup-42="pending"]')
      .waitFor({ state: "attached" });
    await first.tap();
    await browser.evaluate(() => {
      document.dispatchEvent(new Event("release-pull-request-list"));
      return null;
    });
    await browser.locator('html[data-pull-request-list="loaded"]').waitFor({ state: "attached" });
    for (const number of [42, 41]) {
      await browser.evaluate((number) => {
        document.dispatchEvent(new CustomEvent("release-pull-request-lookup", { detail: number }));
        return null;
      }, number);
    }
    const opened = await screen
      .getByRole("heading", "First release review", { exact: true })
      .waitFor({ timeout: 10_000 })
      .then(
        () => true,
        () => false,
      );
    await app.screenshot("pull-request-panel-after-both-lookups");
    expect(opened).toBe(true);
    expect(await browser.evaluate(() => new URLSearchParams(location.search).get("number"))).toBe(
      "41",
    );
  },
);
