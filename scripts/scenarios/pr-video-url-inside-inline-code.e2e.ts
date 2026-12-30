/// <reference lib="dom" />
import { ProjectSnapshot } from "@dume/contracts/project";
import type { PullRequestDetail } from "@dume/contracts/pullRequest";
import { SourceControlProviderKind } from "@dume/contracts/sourceControl";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { DUME_HOME } from "../e2e.config.ts";
import { environmentId, makeState, runPromise, test, WEB } from "./dume.ts";

test(
  "A pull request description keeps a video URL literal inside inline code",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const workspace = await dume.project("Release");
    const origin = app.baseUrl!;
    const environment = await runPromise(environmentId(origin));
    const project = await runPromise(
      Effect.gen(function* () {
        const issued = yield* makeState(DUME_HOME).cli([
          "auth",
          "session",
          "issue",
          "--token-only",
        ]);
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
    const video = `${origin}/release-demo.mp4`;
    const detail: PullRequestDetail = {
      provider: SourceControlProviderKind.make("github"),
      projectId: project.id,
      projectTitle: project.title,
      workspaceRoot: workspace,
      repository: "scenario/release",
      number: 42,
      title: "Release verification",
      body: `Example <span title="\`">syntax</span>: \`fetch\n${video}\n--output clip\`\n\nEnd of description.`,
      url: "https://github.com/scenario/release/pull/42",
      author: null,
      state: "closed",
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
      closedAt: "2026-09-01T00:00:00Z",
      reviewers: [],
      labels: [],
      checks: [],
      mergeCapabilities: { merge: false, squash: false, rebase: false },
      capabilities: {
        diff: false,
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
    await dume.open();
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
    });
    await dume.open(`/pull-requests?${query}`);

    const end = screen.getByText("End of description.", { exact: true });
    await end.waitFor();
    await app.screenshot("literal-video-url");
    expect(await browser.locator("code").filter({ hasText: video }).count()).toBe(1);
  },
);
