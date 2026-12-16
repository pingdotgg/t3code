import * as NodeModule from "node:module";
import { describe, expect, it } from "vite-plus/test";

import {
  restoreSettingsLinkState,
  settingsLinkAction,
  settingsOpenIn,
  settingsScopeOpenIn,
} from "../../settings/settings-navigation";
import { workspaceFileLinking } from "../../../lib/appLinking";
import { selectedPullRequestKeyOf } from "../../pull-requests/pullRequestSelection";
import { isWorkspaceOverlayRoute } from "../workspace-overlay-routes";
import {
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
const linearIssue = {
  key: "issue-acme",
  name: "Issue",
  params: {
    environmentId: "env",
    projectId: "project",
    tracker: "linear",
    host: "linear.app",
    scope: "ENG",
    issueKey: "ENG-1",
    url: "https://linear.app/acme/issue/ENG-1/slug",
  },
};
const settings = { key: "settings", name: "Settings" };
const requireFromNative = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { getStateFromPath, getPathFromState } = requireFromNative("@react-navigation/core") as {
  readonly getPathFromState: typeof import("@react-navigation/native").getPathFromState;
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

it("opens a nested workspace file from a link and preserves its path when sharing the route", () => {
  const options = {
    screens: { ThreadFile: workspaceFileLinking("threads/:environmentId/:threadId") },
  };
  const path = "src/my file#1.ts";
  const target = { name: "ThreadFile", params: { environmentId: "env", threadId: "thread", path } };
  const incoming = "threads/env/thread/files/src/my%20file%231.ts";
  expect(getStateFromPath(incoming, options)?.routes[0]).toMatchObject(target);
  const link = getPathFromState(
    { routes: [{ ...target, params: { ...target.params, path: path.split("/") } }] },
    options,
  );
  expect(getStateFromPath(link, options)?.routes[0]).toMatchObject(target);
});

describe("workspace tab selections", () => {
  it("restores the RPC source separately from the Meituan Code browser URL", () => {
    const url = "https://dev.sankuai.com/code/repo-detail/o/r/pr/7/overview";
    const target = { provider: "meituan", origin: "https://git.sankuai.com" };
    const params = {
      ...pullRequest.params,
      host: "git.sankuai.com",
      initialSummary: { url, target },
    };
    const selection = workspaceSelectionsIn([{ ...pullRequest, params }], {});
    const restored = workspaceTabPage({ routes: [home] }, "pullRequests", selection, {
      columns: true,
      check: available,
    })?.params;
    expect(restored).toMatchObject({ navigationUrl: url, target });
    expect(selectedPullRequestKeyOf(restored)).toBe("env:meituan https://git.sankuai.com:o/r:7");
  });

  it("restores a selected merge request from the same Web origin", () => {
    const url = "http://forge.test/o/r/-/merge_requests/7";
    const params = { ...pullRequest.params, host: "forge.test", initialSummary: { url } };
    const selection = workspaceSelectionsIn([{ ...pullRequest, params }], {});
    const restored = workspaceTabPage({ routes: [home] }, "pullRequests", selection, {
      columns: true,
      check: available,
    })?.params;
    expect(restored).toMatchObject({ navigationUrl: url });
    expect(selectedPullRequestKeyOf(restored)).toBe("env:gitlab http://forge.test:o/r:7");
    expect(
      selectedPullRequestKeyOf({ ...params, navigationUrl: url.replace("http:", "https:") }),
    ).not.toBe(selectedPullRequestKeyOf(restored));
  });

  it("remembers the chat, pull request and Settings page each tab showed", () => {
    const afterThread = workspaceSelectionsIn([home, thread], {});
    const afterPullRequest = workspaceSelectionsIn([home, pullRequest], afterThread);
    const afterIssue = workspaceSelectionsIn([home, linearIssue], afterPullRequest);
    expect(afterIssue).toMatchObject({
      threads: thread.params,
      pullRequests: pullRequest.params,
      issues: linearIssue.params,
    });
    const reopenedIssue = workspaceTabNavigationState(
      { routes: [home, thread] },
      "issues",
      afterIssue,
      { columns: true, check: available },
    );
    expect(reopenedIssue.routes.at(-1)).toMatchObject({
      key: "issue-acme",
      name: "Issue",
      params: linearIssue.params,
    });
    const afterSettings = workspaceSelectionsIn(
      [home, settings, { key: "appearance", name: "SettingsAppearance" }],
      afterIssue,
    );
    expect(afterSettings.settings).toBe("SettingsAppearance");
    expect(workspaceSelectionsIn([home, thread], afterSettings)).toBe(afterSettings);
  });
});

describe("opening a workspace tab", () => {
  const columns = { columns: true, check: available };

  it("keeps the Settings scope while importing sibling folders from Projects", () => {
    const projects = { name: "SettingsProjectOverview" };
    const importFolders = { name: "AddProjectFolders" };
    const scopeOpen = (routes: readonly { name: string }[]) =>
      settingsOpenIn(routes.filter((route) => !isWorkspaceOverlayRoute(route.name)));

    expect(scopeOpen([home, settings, projects])).toBe(true);
    expect(scopeOpen([home, settings, projects, importFolders])).toBe(true);
    expect(scopeOpen([home, settings, projects, thread])).toBe(false);
    expect(scopeOpen([home, importFolders])).toBe(false);
  });

  it("keeps the Settings scope while any Settings page is on top", () => {
    const bot = { name: "Bot" };
    const projects = { name: "SettingsProjectOverview" };
    const importFolders = { name: "AddProjectFolders" };
    const scopeRoutes = (routes: readonly { name: string }[]) =>
      routes.filter((route) => !isWorkspaceOverlayRoute(route.name));

    expect(settingsScopeOpenIn([home, bot, { name: "SettingsBot" }])).toBe(true);
    expect(settingsScopeOpenIn([home, bot, { name: "SettingsEnvironmentMaintenance" }])).toBe(true);
    expect(settingsScopeOpenIn(scopeRoutes([home, settings, projects, importFolders]))).toBe(true);
    expect(settingsScopeOpenIn([home, bot])).toBe(false);
    expect(settingsScopeOpenIn([home])).toBe(false);
  });

  it("leaves settingsOpenIn requiring the Settings list underneath", () => {
    expect(settingsOpenIn([home, settings, { name: "SettingsProjectOverview" }])).toBe(true);
    expect(settingsOpenIn([home, { name: "Bot" }, { name: "SettingsBot" }])).toBe(false);
    expect(
      settingsOpenIn([home, { name: "Bot" }, { name: "SettingsEnvironmentMaintenance" }]),
    ).toBe(false);
  });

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

  it("opens Bot as a full-screen page over the list", () => {
    const state = { routes: [home, thread] };
    for (const openColumns of [true, false]) {
      const next = workspaceTabNavigationState(
        state,
        "bot",
        {},
        {
          columns: openColumns,
          check: available,
        },
      );
      expect(names(next)).toEqual(["Home", "Bot"]);
      expect(next.index).toBe(1);
    }
  });

  it("reuses the Bot page that is already open", () => {
    const bot = { key: "bot-screen", name: "Bot" };
    const next = workspaceTabNavigationState(
      { routes: [home, bot] },
      "bot",
      {},
      {
        columns: false,
        check: available,
      },
    );
    expect(next.routes[1]).toBe(bot);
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
    for (const platform of ["android", "ios"]) {
      expect(
        names(
          workspaceTabNavigationState(
            { routes: [home, settings, pullRequest] },
            "requirements",
            { pullRequests: pullRequest.params },
            { columns: workspaceTabColumns(platform, "requirements", true), check: available },
          ),
        ),
      ).toEqual(["Home"]);
    }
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

  it("does not reopen a remembered Linear issue without its workspace URL", () => {
    const { url: _url, ...legacyIssue } = linearIssue.params;
    expect(
      names(
        workspaceTabNavigationState(
          { routes: [home, thread] },
          "issues",
          { issues: { ...legacyIssue, key: linearIssue.key } },
          columns,
        ),
      ),
    ).toEqual(["Home"]);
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

  it("opens the sign-in link as a modal over the workspace", () => {
    const state = { routes: [{ name: "Home" }, { name: "SettingsAuth" }] };
    expect(restoreSettingsLinkState(state, "SettingsAppearance")).toBe(state);
  });
});
