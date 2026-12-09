/// <reference lib="dom" />
import {
  type PullRequestDetail,
  type PullRequestDiffResult,
  ProjectSnapshot,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { T3_HOME } from "../e2e.config.ts";
import { environmentId, makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "The pull request Code tab lists Package.resolved after the Swift sources",
  WEB,
  async ({ t3, app, browser }) => {
    const workspace = await t3.project("Swift");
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
    const patch = ["Package.resolved", "Package.swift", "Sources/App/App.swift"]
      .map(
        (path) =>
          `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-1\n+2\n`,
      )
      .join("");
    await browser.route(/\/api\/pull-requests\/diff/, (route) =>
      route.fulfill({
        json: { patch, nextCursor: null, truncated: false } satisfies PullRequestDiffResult,
      }),
    );
    const detail: PullRequestDetail = {
      provider: SourceControlProviderKind.make("github"),
      projectId: project.id,
      projectTitle: project.title,
      workspaceRoot: workspace,
      repository: "scenario/swift",
      number: 42,
      title: "Bump the Swift packages",
      body: "",
      url: "https://github.com/scenario/swift/pull/42",
      author: null,
      state: "open",
      isDraft: false,
      mergeability: "unknown",
      additions: 3,
      deletions: 3,
      changedFiles: 3,
      headBranch: "bump",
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
      },
      viewerPermissions: {
        actions: [],
        comment: false,
        resolve: false,
        verdicts: [],
        requestReviewers: false,
      },
    };
    // Open a previously viewed PR from the saved detail so the scenario needs no forge access.
    const host = new URL(detail.url).host;
    await t3.open();
    await browser.evaluate(
      async ({ environment, host, detailJson }) => {
        const { writePullRequestDetailSnapshot } = await import(
          String("/src/components/pullRequest/pullRequestDetail.logic.ts")
        );
        const detail = JSON.parse(detailJson) as PullRequestDetail;
        writePullRequestDetailSnapshot(localStorage, environment, { ...detail, host }, detail);
        return null;
      },
      { environment, host, detailJson: JSON.stringify(detail) },
    );
    const query = new URLSearchParams({
      repository: detail.repository,
      number: String(detail.number),
      selectedProjectId: project.id,
      selectedEnvironmentId: environment,
      selectedHost: host,
      selectedUrl: `${detail.url}/files`,
    });
    await t3.open(`/pull-requests?${query}`);

    const fileOrder = () =>
      browser.evaluate(() =>
        Array.from(document.querySelectorAll("diffs-container"), (container) => ({
          top: container.getBoundingClientRect().top,
          title: container.shadowRoot?.querySelector("[data-title]")?.textContent ?? "",
        }))
          .toSorted((left, right) => left.top - right.top)
          .map((file) => file.title),
      );
    try {
      await expect
        .poll(fileOrder)
        .toEqual(["Package.swift", "Sources/App/App.swift", "Package.resolved"]);
    } finally {
      await app.screenshot("code-tab-file-order");
    }
  },
);
