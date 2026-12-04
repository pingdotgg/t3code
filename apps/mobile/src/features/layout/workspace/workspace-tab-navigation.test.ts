import * as NodeModule from "node:module";
import { describe, expect, it } from "vite-plus/test";

import { restoreSettingsLinkState, settingsLinkAction } from "../../settings/settings-navigation";
import {
  rememberedThreadReopens,
  threadHasPageOpened,
  threadReopenedByTab,
  workspaceSelectionsIn,
  workspaceTabColumns,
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
const requireFromNative = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { getStateFromPath } = requireFromNative("@react-navigation/core") as {
  readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
};
const { StackRouter } = NodeModule.createRequire(
  requireFromNative.resolve("@react-navigation/core/package.json"),
)("@react-navigation/routers") as {
  readonly StackRouter: typeof import("@react-navigation/native").StackRouter;
};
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

  it("doesn't remember pages a Settings row doesn't open", () => {
    for (const name of ["SettingsEnvironmentNew", "SettingsProjectOverview", "SettingsAuth"]) {
      expect(workspaceSelectionsIn([home, settings, { key: name, name }], {}).settings).toBe(
        undefined,
      );
    }
  });
});

describe("reopening the remembered chat", () => {
  it("reopens a chat the shell left out, and not one the shell removed", () => {
    // An idle subagent or an older settled chat: no row, and nothing removed it.
    expect(rememberedThreadReopens({ listed: false, removed: false })).toBe(true);
    expect(rememberedThreadReopens({ listed: true, removed: false })).toBe(true);
    // Archived or deleted in this session.
    expect(rememberedThreadReopens({ listed: false, removed: true })).toBe(false);
    // Archived, then restored: the row is back.
    expect(rememberedThreadReopens({ listed: true, removed: true })).toBe(true);
  });

  it("marks the chat a tab switch put on screen, and leaves one that was already there", () => {
    const selections = { threads: thread.params };
    expect(threadReopenedByTab([home, pullRequest], [home, thread], selections)).toBe(
      selections.threads,
    );
    // Opening the Chats tab again: a reopened chat stays reopened, a chosen one stays chosen.
    expect(threadReopenedByTab([home, thread], [home, thread], selections)).toBe("unchanged");
    expect(threadReopenedByTab([home, pullRequest], [home], selections)).toBe(undefined);
    expect(threadReopenedByTab([home, thread], [home], selections)).toBe(undefined);
  });

  it("counts a page on the chat's route or a subagent beside it as opened by the user", () => {
    const sheet = { key: "agents", name: "ThreadAgents" };
    const other = { key: "b", name: "Thread", params: { environmentId: "env", threadId: "b" } };
    const withSubagent = { ...thread, params: { ...thread.params, inspector: { type: "thread" } } };
    expect(threadHasPageOpened([home, thread], thread.params)).toBe(false);
    expect(threadHasPageOpened([home, thread, sheet], thread.params)).toBe(true);
    expect(threadHasPageOpened([home, thread, other], thread.params)).toBe(true);
    expect(threadHasPageOpened([home, withSubagent], thread.params)).toBe(true);
    // Not on screen: a tab switch away, or the launch state before the chat's route exists.
    expect(threadHasPageOpened([home], thread.params)).toBe(false);
    expect(threadHasPageOpened([home, pullRequest], thread.params)).toBe(false);
  });
});

describe("opening a workspace tab", () => {
  const columns = { columns: true, check: available };

  it("opens Android Settings beside its default page only in a wide window", () => {
    const open = (wide: boolean) =>
      workspaceTabNavigationState(
        { routes: [home, thread] },
        "settings",
        {},
        {
          columns: workspaceTabColumns("android", "settings", wide),
          check: available,
        },
      );
    expect(names(open(false))).toEqual(["Home", "Settings"]);
    expect(names(open(true))).toEqual(["Home", "Settings", "SettingsEnvironments"]);
  });

  it("keeps Android list tabs and iOS remembered-detail navigation unchanged", () => {
    const open = (platform: string) =>
      workspaceTabNavigationState(
        { routes: [home, thread] },
        "threads",
        { threads: thread.params },
        {
          columns: workspaceTabColumns(platform, "threads", true),
          check: available,
        },
      );
    expect(names(open("android"))).toEqual(["Home"]);
    expect(names(open("ios"))).toEqual(["Home", "Thread"]);
  });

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

  it("keeps the route that is already open, so re-selecting a tab doesn't rebuild it", () => {
    const next = workspaceTabNavigationState(
      { routes: [home, thread] },
      "threads",
      { threads: thread.params },
      columns,
    );
    expect(next.routes.map((route) => route.key)).toEqual(["home", "thread"]);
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

  it("keeps an open sheet on top", () => {
    const sheet = { key: "sheet", name: "ConnectOnboarding" };
    const next = workspaceTabNavigationState(
      { routes: [home] },
      "threads",
      { threads: thread.params },
      {
        ...columns,
        overlays: [sheet],
      },
    );
    expect(names(next)).toEqual(["Home", "Thread", "ConnectOnboarding"]);
    expect(next.index).toBe(2);
  });
});

describe("Settings links", () => {
  it("puts the Settings list under a linked page, and a page beside a bare link with columns", () => {
    const linked = restoreSettingsLinkState(
      { routes: [{ name: "Home" }, { name: "SettingsKeyboard" }] },
      undefined,
    );
    expect(names(linked!)).toEqual(["Home", "Settings", "SettingsKeyboard"]);
    const bare = { routes: [{ name: "Home" }, { name: "Settings" }] };
    expect(names(restoreSettingsLinkState(bare, "SettingsAppearance")!)).toEqual([
      "Home",
      "Settings",
      "SettingsAppearance",
    ]);
    expect(restoreSettingsLinkState(bare, undefined)).toBe(bare);
  });

  it("opens a link sent to the running app on the Settings tab, as its button does", () => {
    const screens = {
      Home: "",
      Settings: "settings",
      SettingsAbout: "settings/about",
      SettingsAppearance: "settings/appearance",
    };
    const router = StackRouter({});
    const options = { routeNames: Object.keys(screens), routeParamList: {}, routeGetIdList: {} };
    const open = router.getRehydratedState(
      { index: 2, routes: [{ name: "Home" }, { name: "Settings" }, { name: "SettingsAbout" }] },
      options,
    );
    const follow = (path: string) => {
      const link = getStateFromPath(path, { initialRouteName: "Home", screens })!;
      const action = settingsLinkAction(link, open)!;
      return router.getStateForAction(open, action, options)!;
    };

    expect(names(follow("settings"))).toEqual(["Home", "Settings"]);
    const appearance = follow("settings/appearance");
    expect(names(appearance)).toEqual(["Home", "Settings", "SettingsAppearance"]);
    expect(appearance.routes[1]!.key).toBe(open.routes[1]!.key);
  });

  it("keeps a linked page's params when the Settings tab is opened again", () => {
    const screens = { Home: "", Settings: "settings", SettingsUsage: "settings/usage" };
    const router = StackRouter({});
    const options = { routeNames: Object.keys(screens), routeParamList: {}, routeGetIdList: {} };
    const open = router.getRehydratedState({ routes: [{ name: "Home" }] }, options);
    const link = getStateFromPath("settings/usage?tab=usage", {
      initialRouteName: "Home",
      screens,
    })!;
    const linked = router.getStateForAction(open, settingsLinkAction(link, open)!, options)!;
    const usage = linked.routes.at(-1)!;
    expect(usage).toMatchObject({ name: "SettingsUsage", params: { tab: "usage" } });

    const again = workspaceTabNavigationState(
      linked,
      "settings",
      workspaceSelectionsIn(linked.routes, {}),
      { columns: true, check: available },
    );
    expect(again.routes.at(-1)).toEqual(usage);
  });

  it("opens the sign-in link as a modal over the workspace", () => {
    const state = { routes: [{ name: "Home" }, { name: "SettingsAuth" }] };
    expect(restoreSettingsLinkState(state, "SettingsAppearance")).toBe(state);
  });
});
