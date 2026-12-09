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
    expect(workspaceSelectionsIn([home, thread], afterSettings)).toEqual({
      ...afterSettings,
      threadsShown: true,
    });
  });

  it("remembers whether the chat is the page on screen, under any sheet", () => {
    const shown = workspaceSelectionsIn([home, thread], {});
    expect(shown).toMatchObject({ threads: thread.params, threadsShown: true });
    const sheet = { key: "sheet", name: "ThreadSettingsSheet" };
    expect(workspaceSelectionsIn([home, thread, sheet], shown)).toBe(shown);

    const backOnList = workspaceSelectionsIn([home], shown);
    expect(backOnList.threadsShown).toBe(false);
    expect(backOnList.threads).toMatchObject(thread.params);
    expect(workspaceSelectionsIn([home], backOnList)).toBe(backOnList);

    const draft = { key: "draft", name: "Thread", params: { environmentId: "env" } };
    expect(workspaceSelectionsIn([home, draft], shown).threadsShown).toBe(false);
    for (const params of [
      { threadId: "child" },
      { environmentId: "", threadId: "child" },
      { environmentId: "env", threadId: "" },
    ]) {
      const malformed = workspaceSelectionsIn(
        [home, { key: "malformed", name: "Thread", params }],
        shown,
      );
      expect(malformed.threadsShown).toBe(false);
      expect(malformed.threads).toEqual(shown.threads);
    }
    expect(workspaceSelectionsIn([home, pullRequest], shown).threadsShown).toBe(false);
    // Recorded before saved selections load, so the hydration merge can't revive a saved `true`.
    expect(workspaceSelectionsIn([home], {})).toEqual({ threadsShown: false });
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

  it("returns Chats to the chat this launch showed when a phone opens it from another tab", () => {
    const phone = { columns: false, fromAnotherTab: true, check: available };
    const list = { routes: [home] };
    const shown = workspaceSelectionsIn([home, thread], {});
    const back = workspaceTabNavigationState(list, "threads", shown, phone);
    expect(back.routes.at(-1)).toMatchObject({ key: "thread", params: thread.params });
    // Chats pressed while it is selected, and a chat no longer there, open the list.
    const reselected = { ...phone, fromAnotherTab: false };
    expect(names(workspaceTabNavigationState(list, "threads", shown, reselected))).toEqual([
      "Home",
    ]);
    const gone = { ...phone, check: { ...available, thread: () => false } };
    expect(names(workspaceTabNavigationState(list, "threads", shown, gone))).toEqual(["Home"]);
    // A chat an earlier launch saved has no route key, and backing out of a draft discards it.
    expect(
      names(workspaceTabNavigationState(list, "threads", { threads: thread.params }, phone)),
    ).toEqual(["Home"]);
    const draft = { key: "draft", name: "Thread", params: { draft: { requestId: "r" } } };
    const afterDraft = workspaceSelectionsIn([home, draft], shown);
    expect(names(workspaceTabNavigationState(list, "threads", afterDraft, phone))).toEqual([
      "Home",
    ]);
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
