import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { appsWebPersistedState, closedViewsFromAppsWeb } from "./appsWebPanels.ts";

const threadRef = { environmentId: "env-1", threadId: "thread-A" };
const snapshot = {
  threadId: "thread-A",
  tabId: "public-tab",
  profileId: "default",
  navStatus: { _tag: "Success", url: "https://public.example", title: "Public page" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-10-06T17:00:00.000Z",
};

// As apps/web's closedViewStore saves it (zustand persist, version 3).
const saved = JSON.stringify({
  state: {
    entries: [
      { id: "1", kind: "panel-tab", threadRef, surface: { id: "diff", kind: "diff" } },
      { id: "2", kind: "browser", threadRef, snapshot },
      {
        id: "3",
        kind: "panel-tab",
        threadRef,
        surface: {
          id: "file:src/a.ts",
          kind: "file",
          relativePath: "src/a.ts",
          revealLine: 12,
          revealRequestId: 4,
        },
      },
      {
        id: "4",
        kind: "panel-tab",
        threadRef,
        surface: { id: "side-chat:side", kind: "side-chat", threadId: "side" },
      },
      {
        id: "5",
        kind: "panel-tab",
        threadRef: { environmentId: "pull-requests-panel", threadId: "pull-requests-panel" },
        surface: {
          id: "pull-request:env-1:project-1:github.com:acme%2Fapp:142",
          kind: "pull-request",
          environmentId: "env-1",
          projectId: "project-1",
          host: "GitHub.com",
          repository: "acme/app",
          number: 142,
        },
      },
      {
        id: "6",
        kind: "panel-tab",
        threadRef: { environmentId: "issues-panel", threadId: "issues-panel" },
        surface: {
          id: "issue:env-1:project-1:github:github.com:acme%2Fapp:7",
          kind: "issue",
          environmentId: "env-1",
          projectId: "project-1",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "7",
        },
      },
      {
        id: "7",
        kind: "panel-tab",
        threadRef,
        surface: {
          id: "pull-request:project-1:github.com:acme%2Fapp:9",
          kind: "pull-request",
          projectId: "project-1",
          host: "github.com",
          repository: "acme/app",
          number: 9,
        },
      },
      // What this app has no tab for, or can't read, is dropped.
      {
        id: "8",
        kind: "panel-tab",
        threadRef: { environmentId: "workflows-panel", threadId: "workflows-panel" },
        surface: {
          id: "workflow-run:r",
          kind: "workflow-run",
          environmentId: "env-1",
          runId: "r",
          title: "Run",
        },
      },
      null,
      { kind: "browser", snapshot: null },
      { id: "9", kind: "panel-tab", threadRef, surface: { kind: "newer-kind", id: "x" } },
    ],
  },
  version: 3,
});

describe("apps/web's closed views", () => {
  it("become this app's closed views, newest first, dropping what this app cannot reopen", () => {
    const views = closedViewsFromAppsWeb(appsWebPersistedState(saved));
    const owner = { _tag: "Thread", environmentId: "env-1", threadId: "thread-A" };
    assert.deepStrictEqual<unknown>(views, [
      {
        _tag: "PanelTab",
        owner,
        surface: { id: "diff", kind: "diff", path: "", revealLine: 0 },
      },
      { _tag: "Browser", owner, snapshot },
      {
        _tag: "PanelTab",
        owner,
        surface: { id: "file:src/a.ts", kind: "file", path: "src/a.ts", revealLine: 12 },
      },
      {
        _tag: "PanelTab",
        owner,
        surface: { id: "thread:side", kind: "thread", path: "side", revealLine: 0 },
      },
      {
        _tag: "PullRequestTab",
        ref: {
          environmentId: "env-1",
          projectId: "project-1",
          host: "github.com",
          repository: "acme/app",
          number: 142,
        },
      },
      {
        _tag: "IssueTab",
        ref: {
          environmentId: "env-1",
          projectId: "project-1",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "7",
        },
      },
      {
        _tag: "PanelTab",
        owner,
        surface: {
          id: "pull-request",
          kind: "pull-request",
          path: "github.com\nacme/app\n9\nproject-1",
          revealLine: 0,
        },
      },
    ]);
  });

  it("an incognito browser tab, a broken file or no file at all leave nothing", () => {
    assert.deepStrictEqual(closedViewsFromAppsWeb(appsWebPersistedState(null)), []);
    assert.deepStrictEqual(closedViewsFromAppsWeb(appsWebPersistedState("{not json")), []);
    const incognito = JSON.stringify({
      state: {
        entries: [
          {
            id: "1",
            kind: "browser",
            threadRef,
            snapshot: { ...snapshot, profileId: INCOGNITO_BROWSER_PROFILE_ID },
          },
        ],
      },
    });
    // The store drops it when it saves; the converter keeps what apps/web kept.
    assert.lengthOf(closedViewsFromAppsWeb(appsWebPersistedState(incognito)), 1);
  });
});
