/// <reference lib="dom" />
import {
  CommandId,
  type ProjectId,
  ThreadId,
  type PullRequestActivity,
  type PullRequestDetail,
} from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A linked pull request tab shows the merged state from its detail",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", {
      ".git/config": '[remote "origin"]\n\turl = https://gitlab.com/example/demo.git\n',
    });
    const input = {
      project,
      title: "Linked changes",
      messages: ["Start"],
    };
    // Replay advertises only its default until discovery publishes the named recordings.
    const thread = await t3.thread({ ...input, model: "default" }).catch((error: unknown) => {
      if (!String(error).includes("Model default is not advertised by provider devReplay.")) {
        throw error;
      }
      return t3.thread(input);
    });
    const key = {
      threadId: ThreadId.make(thread.threadId),
      host: "gitlab.com",
      repository: "example/demo",
      number: 42,
    };
    const url = "https://gitlab.com/example/demo/-/merge_requests/42";
    const title = "Publish release notes";
    const openAt = "2026-01-01T00:00:00.000Z";
    const mergedAt = "2026-01-02T00:00:00.000Z";
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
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
          if (sessionStorage.getItem("hold-merge-request-details") !== null) return;
          const value: PullRequestDetail = {
            provider: "gitlab" as PullRequestDetail["provider"],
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
    await t3.open(thread);
    await screen.getByRole("button", "Toggle right panel", { exact: true }).tap();
    await screen.getByRole("button", "Linked items L", { exact: true }).tap();
    await screen.getByRole("link", new RegExp(`^#42 ${title}`)).tap();
    const mergedIcon = browser.locator('[data-active-tab="true"] svg.lucide-git-merge');
    await screen.getByText("Merged", { exact: true }).waitFor();
    await mergedIcon.waitFor({ timeout: 3_000 }).catch(() => {});
    await app.screenshot("merged-detail-tab-and-badges");
    const sidebarShowsMerged = await browser
      .locator(`[data-sidebar-row] a[href="${url}"] svg.lucide-git-merge`)
      .isVisible();
    const tabShowsMerged = await mergedIcon.isVisible();
    await screen.getByRole("button", "Linked items", { exact: true }).tap();
    const linkedRow = screen.getByRole("link", new RegExp(`^#42 ${title}`));
    await linkedRow.waitFor();
    await browser.keyboard.down("Shift");
    await app.screenshot("linked-items-after-merge");
    await browser.keyboard.up("Shift");
    expect(tabShowsMerged).toBe(true);
    await screen.getByText("0 open · 1 linked", { exact: false }).waitFor();
    expect(sidebarShowsMerged).toBe(true);

    for (const checkoutMerged of [false, true]) {
      await browser.evaluate(
        ({ host, openAt, checkoutMerged }) => {
          const panelKey = "t3code:right-panel-state:v2";
          const panel = JSON.parse(localStorage.getItem(panelKey)!);
          const thread = Object.values(panel.state.byThreadKey).find((entry) =>
            (entry as { surfaces: Array<{ host?: string }> }).surfaces.some(
              (surface) => surface.host === host,
            ),
          ) as {
            surfaces: Array<{
              kind: string;
              id: string;
              projectId: string;
              host?: string;
              repository: string;
              number: number;
            }>;
            activeSurfaceId: string;
          };
          const hosted = thread.surfaces.find((surface) => surface.host === host)!;
          const { host: _host, ...checkout } = hosted;
          checkout.id = `pull-request:${encodeURIComponent(hosted.projectId)}:${encodeURIComponent(hosted.repository)}:${hosted.number}`;
          thread.surfaces = [
            ...thread.surfaces.filter((surface) => surface.id !== checkout.id),
            checkout,
          ];
          thread.activeSurfaceId = hosted.id;
          localStorage.setItem(panelKey, JSON.stringify(panel));

          const prefix = "t3.pullRequests.detail:";
          const hostedKey = Object.keys(localStorage).find(
            (key) => key.startsWith(`${prefix}[`) && key.includes(host),
          )!;
          const [environmentId] = JSON.parse(hostedKey.slice(prefix.length));
          const checkoutKey = `${prefix}${environmentId}:${hosted.projectId}:${hosted.repository}#${hosted.number}`;
          const merged = JSON.parse(localStorage.getItem(hostedKey)!);
          const open = {
            ...merged,
            state: "open",
            updatedAt: openAt,
            mergedAt: null,
            closedAt: null,
          };
          if (checkoutMerged) {
            merged.state = "merged";
            merged.updatedAt = "2026-01-02T00:00:00.000Z";
            merged.mergedAt = merged.updatedAt;
            merged.closedAt = merged.updatedAt;
          }
          localStorage.setItem(hostedKey, JSON.stringify(checkoutMerged ? open : merged));
          localStorage.setItem(checkoutKey, JSON.stringify(checkoutMerged ? merged : open));
          sessionStorage.setItem("hold-merge-request-details", "true");
          return null;
        },
        { host: key.host, openAt, checkoutMerged },
      );
      await browser.reload();
      await screen.getByText("Merged", { exact: true }).waitFor();
      await browser.locator('[data-active-tab="false"] svg.lucide-git-merge').waitFor();
      await mergedIcon.waitFor();
    }
  },
);
