/// <reference lib="dom" />
import type {
  PullRequestFilterOptions,
  PullRequestListInput,
  PullRequestListResult,
} from "@dume/contracts/pullRequest";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

test(
  "Selecting a label filters pull requests when the search already contains a label",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const workspaceRoot = await dume.project("demo");
    const projectId = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(DUME_HOME, app.baseUrl);
        const item = yield* client["orchestration.subscribeShell"]({}).pipe(Stream.runHead);
        if (item._tag !== "Some" || item.value.kind !== "snapshot") throw new Error("No snapshot");
        const project = item.value.snapshot.projects.find(
          (entry) => entry.workspaceRoot === workspaceRoot,
        );
        if (!project) throw new Error("The scenario project is missing");
        return project.id;
      }).pipe(Effect.scoped),
    );

    await browser.addInitScript(
      ({ projectId }) => {
        const labels = {
          bug: { name: "bug", color: "ff0000" },
          docs: { name: "docs", color: "0066ff" },
        };
        const entry = (number: number, title: string, names: (keyof typeof labels)[]) =>
          ({
            provider: "github",
            host: "github.com",
            projectId,
            projectTitle: "demo",
            repository: "example/demo",
            number,
            title,
            url: `https://github.com/example/demo/pull/${number}`,
            author: null,
            headBranch: `change-${number}`,
            baseBranch: "main",
            state: "open",
            isDraft: false,
            mergeability: "mergeable",
            additions: 2,
            deletions: 1,
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
            viewerReviewRequested: false,
            labels: names.map((name) => labels[name]),
          }) satisfies (typeof PullRequestListResult.Encoded.entries)[number];
        const entries = [
          entry(1, "Repair login redirect", ["bug"]),
          entry(2, "Fix the onboarding example", ["bug", "docs"]),
          entry(3, "Rewrite the setup guide", ["docs"]),
        ];
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          const request: {
            _tag: string;
            id: string;
            tag: string;
            payload: PullRequestListInput;
          } | null = typeof data === "string" ? JSON.parse(data) : null;
          if (request?._tag !== "Request") return send.call(this, data);
          const reply = (
            value: typeof PullRequestListResult.Encoded | typeof PullRequestFilterOptions.Encoded,
          ) =>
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
          if (request.tag === "pullRequests.list") {
            const groups = request.payload.filters?.labels ?? [];
            reply({
              viewers: { "github.com": "demo" },
              providers: [
                {
                  host: "github.com",
                  kind: "github",
                  searchesOnHost: true,
                  projectCount: 1,
                  configured: true,
                  detail: null,
                },
              ],
              entries: entries.filter((entry) =>
                groups.every((group) =>
                  group.some((name) => entry.labels.some((label) => label.name === name)),
                ),
              ),
              errors: [],
              truncated: false,
              nextCursors: {},
            });
            return;
          }
          if (request.tag === "pullRequests.filterOptions") {
            reply({ labels: Object.values(labels), authors: [], references: [], truncated: false });
            return;
          }
          return send.call(this, data);
        };
      },
      { projectId },
    );

    await dume.open("/pull-requests");
    const search = screen.getByRole("searchbox", /Search pull requests/);
    await search.fill("label:bug");
    await search.press("Enter");
    const bugOnly = screen.getByText("Repair login redirect", { exact: true });
    await bugOnly.waitFor();
    await screen.getByRole("button", "Filters", { exact: true }).tap();
    await screen.getByRole("menuitem", /^Labels/).hover();
    const docs = screen.getByRole("menuitemcheckbox", /^docs\b/);
    await docs.tap();
    await browser
      .locator('[role="menuitemcheckbox"][aria-checked="true"]')
      .filter({ hasText: "docs" })
      .waitFor();
    await browser.keyboard.press("Escape");
    await browser.keyboard.press("Escape");
    await screen.getByText("Fix the onboarding example", { exact: true }).waitFor();

    await app.screenshot("pull-requests-after-selecting-docs");
    await expect(bugOnly).toBeHidden();
    await expect(screen.getByText("Rewrite the setup guide", { exact: true })).toBeHidden();
  },
);
