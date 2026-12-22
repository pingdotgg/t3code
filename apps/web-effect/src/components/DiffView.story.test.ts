import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, IssueTrackerKind, ProjectId, ThreadId } from "@t3tools/contracts";
import { Component, Router } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { PersistStoredValue } from "../lib/storage.ts";
import { RightPanelStore } from "./app/appCommands.ts";
import { emptyStore, withRightPanelMaximized, withRightPanelOpen } from "./app/appState.ts";
import { RememberClosedViews } from "./panel/closedViews.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import { AppRoute } from "../routes.ts";
import {
  ClosePreview,
  DiffViewEvents,
  DiffViewMessage,
  DiffViewNoDeps,
  FocusSurface,
} from "./DiffView.ts";
import {
  ClearAgentDevices,
  CloseStoppedDevices,
  dismissedDevicesIn,
  withDismissedDevices,
} from "./device/agentOpenedDevices.ts";

const props = {
  cwd: "/repo/codething-mvp",
  files: [],
  theme: "dark",
  threadId: ThreadId.make("thread-focus"),
  environmentId: LOCAL_ENVIRONMENT_ID,
  turnCount: 2,
} as const;

/** The pending Commands, by name, with their args. */
const pendingOf = (s: {
  readonly current: {
    readonly pending: ReadonlyArray<{
      readonly command: { readonly name: string; readonly args: unknown };
    }>;
  };
}) => s.current.pending.map(({ command }) => ({ name: command.name, args: command.args }));

it("focuses the panel only when the user opens it, and a new tab once it has drawn", () => {
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext");
  // A panel restored on load or by a thread switch leaves focus in the composer.
  assert.notDeepInclude(
    pendingOf(s).map(({ name }) => name),
    "t3/panel/FocusSurface",
  );
  s.send(DiffViewMessage.RequestedFocus());
  assert.deepInclude(pendingOf(s), { name: "t3/panel/FocusSurface", args: { id: "launcher" } });
  s.resolve(FocusSurface, true).send(DiffViewMessage.PickedAddSurface({ kind: "files" }));
  assert.deepInclude(pendingOf(s), { name: "t3/panel/FocusSurface", args: { id: "files" } });
  s.resolve(PersistStoredValue, Component.noop)
    // The tab's lazy body has not drawn yet: the focus waits for a paint and tries again.
    .resolve(FocusSurface, false)
    .expectExact(HtmlCommand.WaitForPaint)
    .resolve(HtmlCommand.WaitForPaint, undefined);
  assert.deepInclude(pendingOf(s), { name: "t3/panel/FocusSurface", args: { id: "files" } });
  s.resolve(FocusSurface, true).expectNone();
});

it("a new browser tab whose session arrived first is drawn once", () => {
  const tabId = "tab-1";
  const snapshot = {
    threadId: props.threadId,
    tabId,
    navStatus: { _tag: "Success", url: "http://localhost:5173/", title: "Dashboard" },
    canGoBack: false,
    canGoForward: false,
    runtime: "server",
    updatedAt: "2026-12-02T00:00:00.000Z",
  } as const;
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.PickedAddSurface({ kind: "browser" }));
  s.resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.ListedPreviews({ sessions: [snapshot] }))
    .resolve(PersistStoredValue, Component.noop)
    .send(DiffViewMessage.OpenedPreviewStart({ surfaceId: "browser:new", snapshot }));
  assert.deepStrictEqual(
    s.current.model.surfaces.map((surface) => surface.id),
    [`browser:${tabId}`],
  );
});

it("the browser shortcut opens the person's newest tab, never an agent's background one (#53257)", () => {
  const session = (tabId: string, reveal: boolean) =>
    ({
      threadId: props.threadId,
      tabId,
      navStatus: { _tag: "Success", url: `http://localhost:5173/${tabId}`, title: tabId },
      canGoBack: false,
      canGoForward: false,
      runtime: "server",
      reveal,
      updatedAt: "2026-12-02T00:00:00.000Z",
    }) as const;
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(
      DiffViewMessage.ListedPreviews({
        sessions: [session("tab_a", true), session("tab_b", true), session("tab_agent", false)],
      }),
    )
    .emitted(DiffViewEvents.ShowedPreviewTab({ tabId: "tab_a" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.PickedAddSurface({ kind: "files" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.ReceivedPreviewToggle({ show: true }));
  assert.strictEqual(s.current.model.activeId, "browser:tab_b");
});

it("diff.toggle shows the Diff tab, and closes the panel when the Diff tab is in front", () => {
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.ReceivedDiffToggle({ show: true }));
  assert.strictEqual(s.current.model.activeId, "diff");
  s.resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.ReceivedDiffToggle({ show: false }))
    .emitted(DiffViewEvents.RequestedClose());
  // Find on page waits for a preview in front; the Diff tab takes none.
  s.send(DiffViewMessage.ReceivedPreviewFind());
  assert.isNull(s.current.model.previewFind);
});

it("Lineage's subagents button shows the Subagents tab, and closes the panel when it is in front, as apps/web (#55255)", () => {
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.ReceivedSubagentsToggle({ show: true }));
  assert.strictEqual(
    s.current.model.surfaces.find((surface) => surface.id === s.current.model.activeId)?.kind,
    "subagents",
  );
  s.resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.ReceivedSubagentsToggle({ show: false }))
    .emitted(DiffViewEvents.RequestedClose());
});

it("diff.toggle leaves a folder with no diff as it was, as apps/web (#52359, #52915)", () => {
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.ChangedGitRepository({ isRepository: false }))
    .send(DiffViewMessage.ReceivedDiffToggle({ show: true }))
    .emitted(DiffViewEvents.RequestedClose());
  assert.notInclude(
    s.current.model.surfaces.map((surface) => surface.id),
    "diff",
  );
  s.send(DiffViewMessage.ReceivedDiffToggle({ show: false })).expectNone();
  assert.notStrictEqual(s.current.model.activeId, "diff");
});

it("a commit link opens its commit in the Diff tab unless a panel action came first (#48573)", () => {
  const scope = "commit:0123456789abcdef0123456789abcdef01234567";
  const sha = scope.slice(7);
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.MarkedLinkOpen({ token: "t:1" }))
    .send(DiffViewMessage.ReceivedCommitLink({ sha, token: "t:1" }));
  assert.strictEqual(s.current.model.activeId, "diff");
  assert.strictEqual(s.current.model.diffReveal?.scope, scope);
  // A tab opened while the next lookup ran cancels it.
  s.resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.HandledDiffReveal({ seq: 1 }))
    .send(DiffViewMessage.MarkedLinkOpen({ token: "t:2" }))
    .send(DiffViewMessage.PickedAddSurface({ kind: "files" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.ReceivedCommitLink({ sha, token: "t:2" }));
  assert.strictEqual(s.current.model.activeId, "files");
  assert.isNull(s.current.model.diffReveal);
});

it("a linked thread opens as its own tab, named for the thread once read, and moves to the main view", () => {
  const target = {
    viaEnvironmentId: LOCAL_ENVIRONMENT_ID,
    environmentId: EnvironmentId.make("studio"),
    threadId: ThreadId.make("thread-remote-1"),
    label: "Studio",
    title: null,
  };
  const id = linkedTabId(target);
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.RequestedOpenLinkedThread({ target }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true);
  assert.strictEqual(s.current.model.activeId, id);
  // A later open that knows the title names the tab; one that does not keeps it.
  s.send(DiffViewMessage.RequestedOpenLinkedThread({ target: { ...target, title: "Audit tests" } }))
    .resolve(PersistStoredValue, Component.noop)
    .send(DiffViewMessage.RequestedOpenLinkedThread({ target }))
    .resolve(PersistStoredValue, Component.noop);
  assert.deepStrictEqual(
    s.current.model.surfaces.map((surface) => surface.kind === "linked-thread" && surface.title),
    ["Audit tests"],
  );
  s.send(DiffViewMessage.LoadedLinkedThreadTitle({ id, title: "Audit the tests" })).resolve(
    PersistStoredValue,
    Component.noop,
  );
  // apps/web useOpenSurfaceInMainView: the tab closes and the thread opens on the main screen.
  s.send(DiffViewMessage.RightClickedTab({ id, x: 10, y: 10 })).send(
    DiffViewMessage.PickedTabMenuItem({ value: "open-in-main-view" }),
  );
  assert.deepInclude(pendingOf(s), {
    name: "effect/ui/Router/Push",
    args: Router.Push.make({
      route: AppRoute.LinkedThread({
        params: {
          viaEnvironmentId: LOCAL_ENVIRONMENT_ID,
          linkedEnvironmentId: target.environmentId,
          linkedThreadId: target.threadId,
        },
      }),
    }).args,
  });
  assert.deepStrictEqual(s.current.model.surfaces, []);
});

it("a linked thread's tab closes once this device connects there, and the thread opens in place", () => {
  const target = {
    viaEnvironmentId: LOCAL_ENVIRONMENT_ID,
    environmentId: EnvironmentId.make("studio"),
    threadId: ThreadId.make("thread-remote-1"),
    label: "Studio",
    title: "Audit tests",
  };
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.RequestedOpenLinkedThread({ target }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.ConnectedLinkedThread({ id: linkedTabId(target), stayed: true }))
    .emitted(
      DiffViewEvents.RequestedOpenThread({
        thread: { environmentId: target.environmentId, threadId: target.threadId },
      }),
    );
  assert.deepStrictEqual(s.current.model.surfaces, []);
});

it("a linked thread's tab closes once paired, but moves nobody who left the page or the tab", () => {
  const target = {
    viaEnvironmentId: LOCAL_ENVIRONMENT_ID,
    environmentId: EnvironmentId.make("studio"),
    threadId: ThreadId.make("thread-remote-1"),
    label: "Studio",
    title: null,
  };
  const id = linkedTabId(target);
  const open = () =>
    Story.start(DiffViewNoDeps, props)
      .shared(RightPanelStore, emptyStore("rightPanel"))
      .keepPending("config")
      .keepPending("diffContext")
      .send(DiffViewMessage.RequestedOpenLinkedThread({ target }))
      .resolve(PersistStoredValue, Component.noop)
      .resolve(FocusSurface, true);
  // The page changed while pairing ran: the tab closes and nothing opens.
  const left = open()
    .send(DiffViewMessage.ConnectedLinkedThread({ id, stayed: false }))
    .resolve(PersistStoredValue, Component.noop);
  assert.deepStrictEqual(left.current.model.surfaces, []);
  // Another tab came to the front while pairing ran.
  const behind = open()
    .send(DiffViewMessage.PickedAddSurface({ kind: "files" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.ConnectedLinkedThread({ id, stayed: true }))
    .resolve(PersistStoredValue, Component.noop)
    // The closed tab is remembered for Reopen Closed Tab, as apps/web's.
    .resolve(RememberClosedViews, Component.noop)
    .expectNone();
  assert.deepStrictEqual(
    behind.current.model.surfaces.map((surface) => surface.kind),
    ["files"],
  );
});

it("a side chat's Open in main view closes its tab and keeps the side chat", () => {
  const threadId = ThreadId.make("thread-side-1");
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.RequestedOpenSideChat({ threadId }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.RightClickedTab({ id: `thread:${threadId}`, x: 10, y: 10 }))
    .send(DiffViewMessage.PickedTabMenuItem({ value: "open-in-main-view" }))
    .emitted(
      DiffViewEvents.RequestedOpenThread({
        thread: { environmentId: props.environmentId, threadId },
      }),
    );
  assert.deepStrictEqual(s.current.model.surfaces, []);
  // Moving is not closing: the unused side chat is not deleted with its tab; the panel, now
  // empty, closes as after any last tab.
  assert.deepInclude(pendingOf(s), {
    name: "t3/panel/FinishTabClose",
    args: { discardSideChats: [], closePanel: true },
  });
});

it("a thread's Subagents tab is offered once it has subagents, and opens one where the Main view setting says, as apps/web (#49751, #52117)", () => {
  const running = ThreadId.make("thread-sub-running");
  const s = Story.start(DiffViewNoDeps, { ...props, subagents: true })
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(
      DiffViewMessage.ReceivedSubagentsSummary({
        summary: { available: true, tab: "approval", key: null, activeKey: null },
      }),
    )
    .send(DiffViewMessage.PickedAddSurface({ kind: "subagents" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true);
  assert.deepInclude(s.current.model.surfaces, {
    id: "subagents",
    kind: "subagents",
    path: "",
    revealLine: 0,
  });
  s.send(DiffViewMessage.PressedSubagentRow({ threadId: running, intent: "primary" })).emitted(
    DiffViewEvents.RequestedOpenSideThread({ threadId: running, intent: "primary" }),
  );
  // A remote task on a machine this client is connected to opens there.
  const remote = { environmentId: EnvironmentId.make("env-remote"), threadId: running };
  s.send(DiffViewMessage.PressedRemoteSubagentRow({ thread: remote })).emitted(
    DiffViewEvents.RequestedOpenThread({ thread: remote }),
  );
});

const linkedTabId = (target: { readonly environmentId: string; readonly threadId: string }) =>
  "linked-thread:" + [LOCAL_ENVIRONMENT_ID, target.environmentId, target.threadId].join(":");

it("a thread's first open here shows the tabs apps/web had open for it, and saves them", () => {
  const values = new Map([
    [
      "t3code:right-panel-state:v2",
      JSON.stringify({
        state: {
          byThreadKey: {
            [scopedThreadKey({ environmentId: props.environmentId, threadId: props.threadId })]: {
              isOpen: true,
              activeSurfaceId: "file:README.md",
              surfaces: [
                { id: "diff", kind: "diff" },
                {
                  id: "file:README.md",
                  kind: "file",
                  relativePath: "README.md",
                  revealLine: null,
                  revealRequestId: 3,
                },
              ],
            },
          },
        },
        version: 17,
      }),
    ],
  ]);
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => values.get(key) ?? null } });
  try {
    const s = Story.start(DiffViewNoDeps, props)
      .shared(RightPanelStore, emptyStore("rightPanel"))
      .keepPending("config")
      .keepPending("diffContext")
      .keepPending("checkout");
    assert.deepStrictEqual(
      s.current.model.surfaces.map((surface) => surface.id),
      ["diff", "file:README.md"],
    );
    assert.strictEqual(s.current.model.activeId, "file:README.md");
    assert.deepInclude(pendingOf(s), {
      name: "PersistStoredValue",
      args: {
        key: `t3code.effect.rightPanel.${props.threadId}`,
        value: JSON.stringify({
          environmentId: props.environmentId,
          surfaces: [
            { id: "diff", kind: "diff", path: "", revealLine: 0 },
            { id: "file:README.md", kind: "file", path: "README.md", revealLine: 0 },
          ],
          activeId: "file:README.md",
        }),
      },
    });
    // apps/web's Copy path on a file tab copies the full path, not the relative one.
    s.resolve(PersistStoredValue, Component.noop)
      .send(DiffViewMessage.RightClickedTab({ id: "file:README.md", x: 10, y: 10 }))
      .send(DiffViewMessage.PickedTabMenuItem({ value: "copy-path" }));
    assert.deepInclude(pendingOf(s), {
      name: "CopyText",
      args: { text: "/repo/codething-mvp/README.md" },
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("each thread's panel keeps its own width in apps/web's key, so both apps open it as wide", () => {
  const key = `t3code:preview-panel-width:${scopedThreadKey({ environmentId: props.environmentId, threadId: props.threadId })}`;
  const values = new Map([[key, "612"]]);
  vi.stubGlobal("window", {
    localStorage: { getItem: (name: string) => values.get(name) ?? null },
  });
  try {
    const s = Story.start(DiffViewNoDeps, props)
      .shared(RightPanelStore, emptyStore("rightPanel"))
      .keepPending("config")
      .keepPending("diffContext");
    assert.strictEqual(s.current.model.width, 612);
    s.send(DiffViewMessage.ResizedPanel({ width: 700 }));
    assert.deepInclude(pendingOf(s), {
      name: "PersistStoredValue",
      args: { key, value: "700" },
    });
    s.resolve(PersistStoredValue, Component.noop);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("a shared panel width reads and saves apps/web's app-wide key, as apps/web (#53406)", () => {
  const key = "t3code:preview-panel-width";
  const values = new Map([
    [key, "612"],
    [
      `${key}:${scopedThreadKey({ environmentId: props.environmentId, threadId: props.threadId })}`,
      "400",
    ],
  ]);
  vi.stubGlobal("window", {
    localStorage: { getItem: (name: string) => values.get(name) ?? null },
  });
  try {
    const s = Story.start(DiffViewNoDeps, { ...props, sharedWidth: true })
      .shared(RightPanelStore, emptyStore("rightPanel"))
      .keepPending("config")
      .keepPending("diffContext");
    assert.strictEqual(s.current.model.width, 612);
    s.send(DiffViewMessage.ResizedPanel({ width: 700 }));
    assert.deepInclude(pendingOf(s), {
      name: "PersistStoredValue",
      args: { key, value: "700" },
    });
    s.resolve(PersistStoredValue, Component.noop);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("the panel's maximized state is apps/web's, in its right-panel store and shape", () => {
  const key = scopedThreadKey({ environmentId: props.environmentId, threadId: props.threadId });
  const store = withRightPanelOpen(emptyStore("rightPanel"), key, true);
  const maximized = withRightPanelMaximized(store, key, true);
  // apps/web's setMaximized writes `maximized: true`, and drops the field to restore.
  assert.include(
    JSON.stringify(maximized),
    JSON.stringify({ [key]: { isOpen: true, maximized: true } }),
  );
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, maximized)
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.ToggledMaximize());
  assert.deepStrictEqual(pendingOf(s).at(-1), {
    name: RightPanelStore.set(store).name,
    args: RightPanelStore.set(store).args,
  });
});

it("each pull request opens in a tab of its own beside the list, as apps/web's openPullRequest", () => {
  const link = (number: number) => ({ host: "github.com", repository: "acme/app", number });
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.PickedAddSurface({ kind: "pullRequests" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.RequestedOpenPullRequest(link(8)))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.RequestedOpenPullRequest(link(9)))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true);
  assert.deepStrictEqual(
    s.current.model.surfaces.map((surface) => surface.id),
    [
      "linked-items",
      "pull-request::github.com:acme%2Fapp:8",
      "pull-request::github.com:acme%2Fapp:9",
    ],
  );
  // Opening one again fronts its tab; Back fronts the list and keeps the pull request.
  s.send(DiffViewMessage.RequestedOpenPullRequest(link(8))).resolve(
    PersistStoredValue,
    Component.noop,
  );
  assert.strictEqual(s.current.model.activeId, "pull-request::github.com:acme%2Fapp:8");
  s.resolve(FocusSurface, true).send(
    DiffViewMessage.PressedBackToLinkedItems({ id: "pull-request::github.com:acme%2Fapp:8" }),
  );
  assert.strictEqual(s.current.model.activeId, "linked-items");
  assert.lengthOf(s.current.model.surfaces, 3);
});

it("an issue tab keeps the link it was opened from, as apps/web's openIssue (#58687)", () => {
  const issue = (url?: string) => ({
    projectId: ProjectId.make("project-1"),
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "acme/app",
    key: "7",
    ...(url === undefined ? {} : { url }),
  });
  const first = "https://github.com/acme/app/issues/7";
  const comment = `${first}#issuecomment-1`;
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.RequestedOpenIssue({ issue: issue(first) }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true);
  const issueTab = () => s.current.model.surfaces.filter((surface) => surface.kind === "issue");
  assert.deepStrictEqual(
    issueTab().map(({ id, path }) => ({ id, path })),
    [
      {
        id: "issue:project-1\ngithub\ngithub.com\nacme/app\n7",
        path: `project-1\ngithub\ngithub.com\nacme/app\n7\n${first}`,
      },
    ],
  );
  // A reopen without a link keeps the tab's own; one with a link keeps the newer link.
  s.send(DiffViewMessage.RequestedOpenIssue({ issue: issue() })).resolve(
    PersistStoredValue,
    Component.noop,
  );
  assert.isTrue(issueTab()[0]!.path.endsWith(first));
  s.send(DiffViewMessage.RequestedOpenIssue({ issue: issue(comment) })).resolve(
    PersistStoredValue,
    Component.noop,
  );
  assert.lengthOf(issueTab(), 1);
  assert.isTrue(issueTab()[0]!.path.endsWith(comment));
});

it("a device opened from the device tab gets its own tab, as apps/web's openDevice", () => {
  const phone = { hostId: "mac", deviceId: "sim-1", platform: "ios", name: "iPhone 17" } as const;
  const key = scopedThreadKey({ environmentId: props.environmentId, threadId: props.threadId });
  const empty = emptyStore("rightPanel");
  // apps/web's userAction remembers the picking tab it replaced as a dismissed device tab.
  const pickerGone = RightPanelStore.set(withDismissedDevices(empty, key, { add: ["device"] }));
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, empty)
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.PickedAddSurface({ kind: "device" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.OpenedDeviceTab({ target: phone }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(pickerGone, Component.noop)
    .resolve(FocusSurface, true);
  assert.deepStrictEqual(s.current.model.surfaces, [
    { id: "device:mac:sim-1", kind: "device", path: "", revealLine: 0, device: phone },
  ]);
  // Another picking tab that opens the same device gives way to the device's tab.
  s.send(DiffViewMessage.PickedAddSurface({ kind: "device" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.OpenedDeviceTab({ target: phone }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(pickerGone, Component.noop)
    .resolve(FocusSurface, true);
  assert.deepStrictEqual(
    s.current.model.surfaces.map((surface) => surface.id),
    ["device:mac:sim-1"],
  );
  // Closing it keeps it dismissed in apps/web's store and shape.
  const closed = RightPanelStore.set(
    withDismissedDevices(empty, key, { add: ["device:mac:sim-1"] }),
  );
  s.send(DiffViewMessage.PressedCloseTab({ id: "device:mac:sim-1" }));
  assert.deepInclude(pendingOf(s), { name: closed.name, args: closed.args });
});

it("a device the agent opens gets its tab unless the user closed it there, as apps/web", () => {
  const phone = { hostId: "mac", deviceId: "sim-1", platform: "ios", name: "iPhone 17" } as const;
  const key = scopedThreadKey({ environmentId: props.environmentId, threadId: props.threadId });
  const opened = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.ReceivedAgentDevices({ targets: [{ target: phone, automatic: true }] }));
  assert.deepStrictEqual(opened.current.model.surfaces, [
    { id: "device:mac:sim-1", kind: "device", path: "", revealLine: 0, device: phone },
  ]);
  assert.strictEqual(opened.current.model.activeId, "device:mac:sim-1");
  // apps/web's dismissedDeviceSurfaceIds, as it saves them.
  const dismissed = withDismissedDevices(emptyStore("rightPanel"), key, {
    add: ["device:mac:sim-1"],
  });
  assert.deepStrictEqual(dismissedDevicesIn(dismissed, key), ["device:mac:sim-1"]);
  const kept = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, dismissed)
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.ReceivedAgentDevices({ targets: [{ target: phone, automatic: true }] }));
  assert.deepStrictEqual(kept.current.model.surfaces, []);
});

it("stopping a device closes its tab in this thread too, not as dismissed, as apps/web (#56086)", () => {
  const phone = { hostId: "mac", deviceId: "sim-1", platform: "ios", name: "iPhone 17" } as const;
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.ReceivedAgentDevices({ targets: [{ target: phone, automatic: true }] }))
    .resolve(ClearAgentDevices, Component.noop)
    .resolve(PersistStoredValue, Component.noop);
  s.send(DiffViewMessage.StoppedDevices({ ids: ["device:mac:sim-1"] })).expectExact(
    CloseStoppedDevices.make({
      environmentId: props.environmentId,
      ids: ["device:mac:sim-1"],
    }),
  );
  s.resolve(CloseStoppedDevices, Component.noop).send(
    DiffViewMessage.ReceivedStoppedDevices({ ids: ["device:mac:sim-1"] }),
  );
  assert.deepStrictEqual(s.current.model.surfaces, []);
  assert.notInclude(
    pendingOf(s).map(({ name }) => name),
    RightPanelStore.set(emptyStore("rightPanel")).name,
  );
});

it("a file browsed to replaces the last one's preview tab until that tab is kept", () => {
  const s = Story.start(DiffViewNoDeps, props).keepPending("config").keepPending("diffContext");
  const tabs = () =>
    s.current.model.surfaces.map((surface) =>
      surface.kind === "file" ? `${surface.path}${surface.tabMode === "preview" ? "*" : ""}` : "",
    );
  const settle = () => {
    const names = pendingOf(s).map(({ name }) => name);
    if (names.includes(PersistStoredValue.name)) s.resolve(PersistStoredValue, Component.noop);
    if (names.includes(FocusSurface.name)) s.resolve(FocusSurface, true);
  };
  const browse = (path: string, preview = true) => {
    s.send(DiffViewMessage.RequestedOpenFileFromPanel({ path, line: 0, preview }));
    settle();
  };

  browse("a.ts");
  // An open workspace file reads the checkout, which this story leaves loading.
  s.keepPending("checkout");
  browse("b.ts");
  assert.deepStrictEqual(tabs(), ["b.ts*"]);
  // A double click keeps the file, and the next one browsed to opens beside it.
  browse("b.ts", false);
  browse("c.ts");
  assert.deepStrictEqual(tabs(), ["b.ts", "c.ts*"]);
  // Double-clicking a preview tab keeps it.
  s.send(DiffViewMessage.DoubleClickedTab({ id: "file:c.ts" }));
  settle();
  browse("d.ts");
  assert.deepStrictEqual(tabs(), ["b.ts", "c.ts", "d.ts*"]);
  // Unsaved edits keep it too.
  s.send(DiffViewMessage.ChangedFilePendingSave({ id: "file:d.ts", pending: true }));
  settle();
  browse("e.ts");
  assert.deepStrictEqual(tabs(), ["b.ts", "c.ts", "d.ts", "e.ts*"]);
  // A file opened another way is kept, and an open kept file stays kept when browsed to.
  browse("f.ts", false);
  browse("b.ts");
  assert.deepStrictEqual(tabs(), ["b.ts", "c.ts", "d.ts", "e.ts*", "f.ts"]);
});

it("closing a popup's tab in front returns to the tab that opened it", () => {
  const session = (tabId: string, openerTabId?: string) =>
    ({
      threadId: props.threadId,
      tabId,
      navStatus: { _tag: "Success", url: `http://localhost:5173/${tabId}`, title: tabId },
      canGoBack: false,
      canGoForward: false,
      runtime: "server",
      updatedAt: "2026-12-02T00:00:00.000Z",
      ...(openerTabId === undefined ? {} : { openerTabId }),
    }) as const;
  const s = Story.start(DiffViewNoDeps, props)
    .keepPending("config")
    .keepPending("diffContext")
    .send(
      DiffViewMessage.ListedPreviews({
        sessions: [session("other"), session("opener"), session("popup", "opener")],
      }),
    )
    .emitted(DiffViewEvents.ShowedPreviewTab({ tabId: "other" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.PressedTab({ id: "browser:popup" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(
      DiffViewMessage.ReceivedPreviewEvent({
        event: {
          type: "closed",
          threadId: props.threadId,
          tabId: "popup",
          createdAt: "2026-12-02T00:00:01.000Z",
          serverEpoch: "epoch-1",
          revision: 2,
        },
      }),
    );
  assert.strictEqual(s.current.model.activeId, "browser:opener");
  // Saved, so the panel reopens on it; reported, so a float of the same browser docks.
  s.emitted(DiffViewEvents.ShowedPreviewTab({ tabId: "opener" }));
  const saved = pendingOf(s).find(({ name }) => name === PersistStoredValue.name);
  assert.include(JSON.stringify(saved?.args), '\\"activeId\\":\\"browser:opener\\"');
});

it("a failed page updates Back and Forward, keeping them when an older server omits them, as apps/web (#50624)", () => {
  const session = {
    threadId: props.threadId,
    tabId: "tab-1",
    navStatus: { _tag: "Success", url: "http://localhost:5173/", title: "Dashboard" },
    canGoBack: true,
    canGoForward: false,
    runtime: "server",
    updatedAt: "2026-12-02T00:00:00.000Z",
  } as const;
  const failure = {
    type: "failed",
    threadId: props.threadId,
    tabId: "tab-1",
    url: "http://localhost:5173/",
    title: "",
    code: -2,
    description: "Page crashed",
    serverEpoch: "epoch-1",
  } as const;
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.ListedPreviews({ sessions: [session] }))
    .emitted(DiffViewEvents.ShowedPreviewTab({ tabId: "tab-1" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(
      DiffViewMessage.ReceivedPreviewEvent({
        event: { ...failure, createdAt: "2026-12-02T00:00:01.000Z", revision: 2 },
      }),
    );
  assert.strictEqual(s.current.model.sessions["tab-1"]?.canGoBack, true);
  s.send(
    DiffViewMessage.ReceivedPreviewEvent({
      event: {
        ...failure,
        createdAt: "2026-12-02T00:00:02.000Z",
        revision: 3,
        canGoBack: false,
        canGoForward: true,
      },
    }),
  );
  assert.strictEqual(s.current.model.sessions["tab-1"]?.canGoBack, false);
  assert.strictEqual(s.current.model.sessions["tab-1"]?.canGoForward, true);
});

it("a closed browser tab stays closed while the server close is in flight, as apps/web (#50478)", () => {
  const session = (tabId: string, updatedAt = "2026-12-02T00:00:00.000Z") =>
    ({
      threadId: props.threadId,
      tabId,
      navStatus: { _tag: "Success", url: `http://localhost:5173/${tabId}`, title: tabId },
      canGoBack: false,
      canGoForward: false,
      runtime: "server",
      updatedAt,
    }) as const;
  const tabs = () => s.current.model.surfaces.map((surface) => surface.id);
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.ListedPreviews({ sessions: [session("tab-1"), session("tab-2")] }))
    .emitted(DiffViewEvents.ShowedPreviewTab({ tabId: "tab-1" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.PressedCloseTab({ id: "browser:tab-1" }))
    .keepPending(ClosePreview)
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true);
  assert.deepStrictEqual(tabs(), ["browser:tab-2"]);
  // Another tab finishes loading before the server confirms the close.
  s.send(
    DiffViewMessage.ReceivedPreviewEvent({
      event: {
        type: "navigated",
        threadId: props.threadId,
        tabId: "tab-2",
        snapshot: session("tab-2", "2026-12-02T00:00:01.000Z"),
        createdAt: "2026-12-02T00:00:01.000Z",
        serverEpoch: "epoch-1",
        revision: 2,
      },
    }),
  );
  assert.deepStrictEqual(tabs(), ["browser:tab-2"]);
});

it("a failed browser tab close selects that tab again only while its fallback is in front, as apps/web (#55253)", () => {
  const session = (tabId: string) =>
    ({
      threadId: props.threadId,
      tabId,
      navStatus: { _tag: "Success", url: `http://localhost:5173/${tabId}`, title: tabId },
      canGoBack: false,
      canGoForward: false,
      runtime: "server",
      updatedAt: "2026-12-02T00:00:00.000Z",
    }) as const;
  const s = Story.start(DiffViewNoDeps, props)
    .shared(RightPanelStore, emptyStore("rightPanel"))
    .keepPending("config")
    .keepPending("diffContext")
    .send(DiffViewMessage.ListedPreviews({ sessions: [session("tab-1"), session("tab-2")] }))
    .emitted(DiffViewEvents.ShowedPreviewTab({ tabId: "tab-1" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.PressedCloseTab({ id: "browser:tab-1" }))
    .keepPending(ClosePreview)
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true);
  assert.strictEqual(s.current.model.activeId, "browser:tab-2");
  s.send(
    DiffViewMessage.FailedClosePreview({
      tabId: "tab-1",
      message: "Could not close",
      fallbackId: "browser:tab-2",
    }),
  );
  assert.strictEqual(s.current.model.activeId, "browser:tab-1");
  // A background close that fails leaves the selection alone.
  s.send(DiffViewMessage.PressedCloseTab({ id: "browser:tab-2" }))
    .keepPending(ClosePreview)
    .resolve(PersistStoredValue, Component.noop)
    .send(
      DiffViewMessage.FailedClosePreview({
        tabId: "tab-2",
        message: "Could not close",
        fallbackId: null,
      }),
    );
  assert.strictEqual(s.current.model.activeId, "browser:tab-1");
});

it("a pull request opened on Guide keeps the tab it was left on, as apps/web's detailTab", () => {
  const s = Story.start(DiffViewNoDeps, props)
    .keepPending("config")
    .keepPending("diffContext")
    .send(
      DiffViewMessage.RequestedOpenPullRequest({
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 142,
        detailTab: "guide",
      }),
    );
  const id = "pull-request::github.com:pingdotgg%2Ft3code:142";
  const tabOf = () => {
    const surface = s.current.model.surfaces.find((entry) => entry.id === id);
    return surface?.kind === "pull-request" ? surface.detailTab : undefined;
  };
  assert.strictEqual(tabOf(), "guide");
  s.resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.ChangedPullRequestTab({ id, tab: "summary" }));
  assert.strictEqual(tabOf(), "summary");
});

it("a pop-out's panel hides other conversations' tabs, keeps them saved, and opens a side chat in the main window, as apps/web (#51939)", () => {
  const sideChat = ThreadId.make("thread-side-1");
  const stored = {
    surfaces: [
      { id: "diff", kind: "diff", path: "", revealLine: 0 },
      { id: `thread:${sideChat}`, kind: "thread", path: sideChat, revealLine: 0 },
    ],
    activeId: `thread:${sideChat}`,
  };
  const values = new Map([[`t3code.effect.rightPanel.${props.threadId}`, JSON.stringify(stored)]]);
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => values.get(key) ?? null } });
  try {
    const s = Story.start(DiffViewNoDeps, { ...props, inPopout: true })
      .shared(RightPanelStore, emptyStore("rightPanel"))
      .keepPending("config")
      .keepPending("diffContext");
    assert.deepStrictEqual(
      s.current.model.surfaces.map((surface) => surface.id),
      ["diff"],
    );
    assert.strictEqual(s.current.model.activeId, "diff");
    s.send(DiffViewMessage.PickedAddSurface({ kind: "files" }));
    // The side chat's tab waits in the saved panel for the thread to return.
    assert.deepInclude(pendingOf(s), {
      name: "PersistStoredValue",
      args: {
        key: `t3code.effect.rightPanel.${props.threadId}`,
        value: JSON.stringify({
          environmentId: props.environmentId,
          surfaces: [
            { id: "diff", kind: "diff", path: "", revealLine: 0 },
            { id: "files", kind: "files", path: "", revealLine: 0 },
            stored.surfaces[1],
          ],
          activeId: "files",
        }),
      },
    });
    s.resolve(PersistStoredValue, Component.noop).resolve(FocusSurface, true);
    const other = ThreadId.make("thread-side-2");
    s.send(DiffViewMessage.RequestedOpenSideChat({ threadId: other })).emitted(
      DiffViewEvents.RequestedOpenThread({
        thread: { environmentId: props.environmentId, threadId: other },
      }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("a starting subagent joins behind a side chat in front, and in front of a read-only one, as apps/web (#56049)", () => {
  const threadId = ThreadId.make("thread-side-1");
  const start = () =>
    Story.start(DiffViewNoDeps, props)
      .shared(RightPanelStore, emptyStore("rightPanel"))
      .keepPending("config")
      .keepPending("diffContext")
      .send(DiffViewMessage.RequestedOpenSideChat({ threadId }))
      .resolve(PersistStoredValue, Component.noop)
      .resolve(FocusSurface, true);
  const behind = start().send(DiffViewMessage.OfferedSubagents());
  assert.strictEqual(behind.current.model.activeId, `thread:${threadId}`);
  assert.deepStrictEqual(
    behind.current.model.surfaces.map((surface) => surface.kind),
    ["thread", "subagents"],
  );
  const front = start()
    .send(
      DiffViewMessage.ChangedSideChatTab({
        id: `thread:${threadId}`,
        title: "Explorer",
        state: "running",
        used: true,
        readOnly: true,
      }),
    )
    .send(DiffViewMessage.OfferedSubagents());
  assert.strictEqual(front.current.model.activeId, "subagents");
});
