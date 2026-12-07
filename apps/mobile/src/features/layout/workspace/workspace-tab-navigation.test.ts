import { describe, expect, it } from "vite-plus/test";
import {
  workspaceSelectionsIn,
  workspaceTabNavigationState,
  workspaceTabPage,
} from "./workspace-tab-navigation";

const home = { key: "home", name: "Home" };
const thread = {
  key: "thread",
  name: "Thread",
  params: { environmentId: "env", threadId: "thread-a" },
};
const pullRequest = {
  key: "pr",
  name: "PullRequest",
  params: { environmentId: "env", projectId: "project", repository: "o/r", number: 7 },
};
const settings = { key: "settings", name: "Settings" };
const available = { thread: () => true, pullRequest: () => true, issue: () => true };
const names = (state: { routes: readonly { name: string }[] }) =>
  state.routes.map((route) => route.name);

describe("workspace tab selections", () => {
  it("remembers the chat, pull request and Settings page each tab showed", () => {
    const afterThread = workspaceSelectionsIn([home, thread], {});
    const afterPullRequest = workspaceSelectionsIn([home, pullRequest], afterThread);
    expect(afterPullRequest).toMatchObject({
      threads: thread.params,
      pullRequests: pullRequest.params,
    });
    const afterSettings = workspaceSelectionsIn(
      [home, settings, { key: "appearance", name: "SettingsAppearance" }],
      afterPullRequest,
    );
    expect(afterSettings.settings).toBe("SettingsAppearance");
    expect(workspaceSelectionsIn([home, thread], afterSettings)).toBe(afterSettings);
  });
});

describe("opening a workspace tab", () => {
  const columns = { columns: true, check: available };

  it("opens the remembered page beside the list with columns, and the list without", () => {
    const state = { routes: [home, thread] };
    const selections = { threads: thread.params, pullRequests: pullRequest.params };
    expect(names(workspaceTabNavigationState(state, "pullRequests", selections, columns))).toEqual([
      "Home",
      "PullRequest",
    ]);
    expect(
      names(
        workspaceTabNavigationState(state, "pullRequests", selections, {
          columns: false,
          check: available,
        }),
      ),
    ).toEqual(["Home"]);
    expect(names(workspaceTabNavigationState(state, "settings", {}, columns))).toEqual([
      "Home",
      "Settings",
      "SettingsEnvironments",
    ]);
    expect(
      names(
        workspaceTabNavigationState(state, "settings", { settings: "SettingsMicrophone" }, columns),
      ),
    ).toEqual(["Home", "Settings", "SettingsVoice"]);
    // A hidden tab renders its page under the key that opening the tab later uses.
    for (const tab of ["pullRequests", "settings"] as const) {
      expect(workspaceTabNavigationState(state, tab, selections, columns).routes.at(-1)?.key).toBe(
        workspaceTabPage(state, tab, selections, columns)?.key,
      );
    }
  });

  it("reopens a tab's page under the key it had, so its kept screen is reused", () => {
    const columnsAvailable = { columns: true, check: available };
    let selections = workspaceSelectionsIn([home, thread], {});
    const away = workspaceTabNavigationState(
      { routes: [home, thread] },
      "pullRequests",
      selections,
      {
        columns: false,
        check: available,
      },
    );
    selections = workspaceSelectionsIn(away.routes, selections);
    const back = workspaceTabNavigationState(away, "threads", selections, columnsAvailable);
    expect(back.routes.at(-1)).toMatchObject({ key: "thread", params: thread.params });
  });

  it("reopens the issue the Issues tab showed beside its list, and the list alone without columns", () => {
    const issue = {
      key: "issue-route",
      name: "Issue",
      params: {
        environmentId: "env",
        projectId: "project",
        tracker: "github",
        scope: "o/r",
        issueKey: "42",
      },
    };
    const iosColumns = {
      columns: workspaceTabColumns("ios", "issues", true),
      check: available,
    };
    let selections = workspaceSelectionsIn([home, issue], {});
    const away = workspaceTabNavigationState(
      { routes: [home, issue] },
      "threads",
      selections,
      iosColumns,
    );
    selections = workspaceSelectionsIn(away.routes, selections);
    const back = workspaceTabNavigationState(away, "issues", selections, iosColumns);
    expect(names(back)).toEqual(["Home", "Issue"]);
    expect(back.routes.at(-1)).toMatchObject({ key: "issue-route", params: issue.params });
    expect(workspaceTabPage(away, "issues", selections, iosColumns)?.key).toBe("issue-route");
    expect(
      names(
        workspaceTabNavigationState(away, "issues", selections, {
          columns: false,
          check: available,
        }),
      ),
    ).toEqual(["Home"]);
  });

  it("reopens a draft the tab showed after its last chat, until another chat opens", () => {
    const columns = { columns: true, check: available };
    const draft = { key: "draft", name: "Thread", params: { draft: { requestId: "r" } } };
    const withDraft = workspaceSelectionsIn(
      [home, draft],
      workspaceSelectionsIn([home, thread], {}),
    );
    const back = workspaceTabNavigationState(
      { routes: [home, settings] },
      "threads",
      withDraft,
      columns,
    );
    expect(back.routes.at(-1)).toEqual(draft);
    const afterChat = workspaceSelectionsIn([home, thread], withDraft);
    const again = workspaceTabNavigationState(
      { routes: [home, settings] },
      "threads",
      afterChat,
      columns,
    );
    expect(again.routes.at(-1)).toMatchObject({ key: "thread", params: thread.params });
  });

  it("falls back to the list for a chat that no longer exists, or an unknown Settings page", () => {
    const missing = { thread: () => false, pullRequest: () => true, issue: () => true };
    expect(
      names(
        workspaceTabNavigationState(
          { routes: [home] },
          "threads",
          { threads: thread.params },
          {
            columns: true,
            check: missing,
          },
        ),
      ),
    ).toEqual(["Home"]);
    expect(
      names(
        workspaceTabNavigationState(
          { routes: [home] },
          "settings",
          { settings: "SettingsGone" },
          columns,
        ),
      ),
    ).toEqual(["Home", "Settings", "SettingsEnvironments"]);
  });
});
