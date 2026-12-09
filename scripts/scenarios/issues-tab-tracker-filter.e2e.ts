import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

/**
 * Stubs `issues.list` with made-up GitHub and Linear issues and `issueTrackers.list` with a
 * connected Linear and a not-connected Jira. No real repository or account is read.
 */
async function stubIssues(browser: { addInitScript: (script: () => void) => Promise<unknown> }) {
  await browser.addInitScript(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      const request: { _tag: string; id: string; tag: string } | null =
        typeof data === "string" ? JSON.parse(data) : null;
      if (request?._tag !== "Request") return send.call(this, data);
      const reply = (exit: unknown) =>
        queueMicrotask(() =>
          this.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit }),
            }),
          ),
        );
      if (request.tag === "issues.list") {
        // The full capabilities shape the reply's schema validates.
        const capabilities = {
          create: true,
          edit: true,
          comment: true,
          labels: true,
          assignees: true,
          reactions: true,
          templates: true,
          linkedPullRequests: true,
          events: true,
          search: true,
        };
        reply({
          _tag: "Success",
          value: {
            viewers: {},
            trackers: [
              {
                tracker: "github",
                host: "github.com",
                projectCount: 1,
                capabilities,
                configured: true,
                detail: null,
              },
              {
                tracker: "linear",
                host: "linear.app",
                projectCount: 1,
                capabilities,
                configured: true,
                detail: null,
              },
            ],
            entries: [
              {
                tracker: "github",
                host: "github.com",
                scope: "example/demo",
                key: "8",
                displayKey: "#8",
                title: "Fix the demo login flow",
                url: "https://github.com/example/demo/issues/8",
                projectId: "demo",
                projectTitle: "demo",
                state: { category: "open", name: "Open" },
                createdAt: "2026-10-01T00:00:00.000Z",
                updatedAt: "2026-10-02T00:00:00.000Z",
                closedAt: null,
                author: { login: "demo-author", name: "Demo Author", avatarUrl: null },
                assignees: [],
                labels: [{ name: "bug", color: "d73a4a" }],
                commentCount: 2,
              },
              {
                tracker: "linear",
                host: "linear.app",
                scope: "DEMO",
                key: "DEMO-12",
                displayKey: "DEMO-12",
                title: "Ship the demo onboarding checklist",
                url: "https://linear.app/demo/DEMO/12",
                projectId: "demo",
                projectTitle: "demo",
                state: { category: "open", name: "In Progress" },
                createdAt: "2026-10-01T00:00:00.000Z",
                updatedAt: "2026-10-03T00:00:00.000Z",
                closedAt: null,
                author: { login: "demo-author", name: "Demo Author", avatarUrl: null },
                assignees: [{ login: "demo-user", name: "Demo User", avatarUrl: null }],
                labels: [],
                commentCount: 0,
              },
            ],
            errors: [],
            nextCursors: {},
            scopes: [
              { projectId: "demo", tracker: "github", host: "github.com", scope: "example/demo" },
              { projectId: "demo", tracker: "linear", host: "linear.app", scope: "DEMO" },
            ],
          },
        });
        return;
      }
      if (request.tag === "issueTrackers.list") {
        reply({
          _tag: "Success",
          value: {
            trackers: [
              {
                tracker: "linear",
                displayName: "Linear",
                host: "linear.app",
                scopeNoun: "team",
                credential: { label: "Personal API key", helpUrl: null },
                connected: true,
                account: "demo@example.com",
                detail: null,
                workspace: "demo",
                scopes: [{ key: "DEMO", name: "Demo" }],
              },
              {
                tracker: "jira",
                displayName: "Jira",
                host: "jira.example.com",
                scopeNoun: "project",
                credential: { label: "API token", helpUrl: null },
                connected: false,
                account: null,
                detail: null,
                scopes: [],
              },
            ],
            accounts: [],
            bindings: {},
            accountBindings: {},
          },
        });
        return;
      }
      send.call(this, data);
    };
  });
}

test(
  "The Issues view filters by tracker and by who an issue is assigned to",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await stubIssues(browser);

    await t3.open("/issues");
    const githubRow = screen.getByText("Fix the demo login flow", { exact: true });
    await githubRow.waitFor();
    const linearRow = screen.getByText("Ship the demo onboarding checklist", { exact: true });
    await linearRow.waitFor();
    await app.screenshot("issues-filter-all-sources");

    // Linear only: the GitHub row leaves the list.
    const linearToggle = screen.getByRole("button", "Filter issues by Linear");
    await linearToggle.tap();
    await expect(githubRow).toHaveCount(0);
    await app.screenshot("issues-filter-linear-only");

    // Assigned to me: every tracker's own viewer query narrows, so the URL carries it.
    const assignedToggle = screen.getByRole("button", "Assigned to me");
    await assignedToggle.tap();
    await expect(browser).toHaveURL(/who=assigned/);
    await app.screenshot("issues-filter-assigned-to-me");

    // Back to the plain list, so the Jira hint shot reads on its own.
    await screen.getByRole("button", "All", { exact: true }).tap();
    await assignedToggle.tap();
    await expect(browser).toHaveURL(/who=all/);
    await expect(githubRow).toBeVisible();

    // A not-connected tracker's option shows its hint and opens its settings row. The popup
    // fades in; the shot waits for opacity 1 plus two frames, so it reads fully settled.
    const jiraToggle = screen.getByRole("button", "Filter issues by Jira");
    await jiraToggle.hover();
    const jiraHint = browser.locator('[data-slot="tooltip-popup"]').filter({
      hasText: "Jira isn't connected. Add your API key in Settings.",
    });
    await jiraHint.waitFor();
    const settled = await browser.evaluate(async () => {
      let frames = 0;
      while (frames < 2) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const popup = document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]');
        if (popup === null || getComputedStyle(popup).opacity !== "1") {
          frames = 0;
          continue;
        }
        frames += 1;
      }
      const popup = document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]');
      return { opacity: getComputedStyle(popup!).opacity, text: popup!.textContent ?? "" };
    });
    expect(settled.opacity).toBe("1");
    expect(settled.text).toContain("Jira isn't connected. Add your API key in Settings.");
    await app.screenshot("issues-filter-jira-not-connected");
    await jiraToggle.tap();
    const jiraCredential = screen.getByRole("textbox", "API token");
    await jiraCredential.waitFor();
    await app.screenshot("issues-filter-jira-settings-row");
    expect(await jiraCredential.isVisible(), "The Jira row opened with its token field").toBe(true);
  },
);
