/// <reference lib="dom" />
import type { IssueListResult } from "@t3tools/contracts";
import { expect } from "e2e";

import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { makeState, test, WEB } from "./t3.ts";

const FAILURE = "demo: The repository's issues could not be listed.";

test(
  "Issues lists a project's error once when two environments hold the repository",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await t3.project("demo");
    const server = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await server.ready;
      await makeState(SECOND_HOME).state.project("remote-demo");
      await browser.addInitScript((remoteHost) => {
        const date = "2026-10-01T00:00:00.000Z";
        const tracker = "github" as IssueListResult["trackers"][number]["tracker"];
        // Both environments hold the same two repositories: one lists, the other fails.
        const list = (remote: boolean): IssueListResult => {
          const key = remote ? "2" : "1";
          const project = (id: string) =>
            (remote ? "remote-" + id : id) as IssueListResult["entries"][number]["projectId"];
          return {
            entries: [
              {
                tracker,
                host: "github.com",
                scope: "example/api",
                key,
                displayKey: "#" + key,
                title: remote ? "Issue from the linked environment" : "Issue from this environment",
                projectId: project("api"),
                projectTitle: "api",
                url: "https://github.com/example/api/issues/" + key,
                author: null,
                state: { category: "open", name: "Open" },
                createdAt: date,
                updatedAt: date,
                closedAt: null,
                assignees: [],
                labels: [],
                commentCount: 0,
              },
            ],
            errors: [
              {
                projectId: project("demo"),
                projectTitle: "demo",
                message: "The repository's issues could not be listed.",
              },
            ],
            nextCursors: {},
            viewers: {},
            trackers: [
              {
                tracker,
                host: "github.com",
                projectCount: 2,
                capabilities: null,
                configured: true,
                detail: null,
              },
            ],
          };
        };
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          const request: { _tag: string; id: string; tag: string } | null =
            typeof data === "string" ? JSON.parse(data) : null;
          if (request?._tag !== "Request" || request.tag !== "issues.list")
            return send.call(this, data);
          const remote = new URL(this.url).host === remoteHost;
          queueMicrotask(() =>
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  _tag: "Exit",
                  requestId: request.id,
                  exit: { _tag: "Success", value: list(remote) },
                }),
              }),
            ),
          );
        };
      }, new URL(host).host);

      await t3.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "More actions for Scenario").waitFor({ timeout: 60_000 });
      await app.open("/issues");

      // Both environments have answered once each one's issue is listed.
      await screen
        .getByText("Issue from this environment", { exact: true })
        .waitFor({ timeout: 60_000 });
      await screen.getByText("Issue from the linked environment", { exact: true }).waitFor();
      const failures = await browser.evaluate(
        (failure) =>
          [...document.querySelectorAll("p")].filter((line) => line.textContent === failure).length,
        FAILURE,
      );
      try {
        expect(failures, "The project's error is listed once").toBe(1);
      } finally {
        await app.screenshot("issues-project-error-across-environments");
      }
    } finally {
      await server.stop();
    }
  },
);
