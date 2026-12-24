import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Story from "effect/ui/testing/Story";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AppRoute, DraftId } from "../../routes.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { AppNoDeps } from "../App.ts";
import { DraftReviewComments } from "../composer/reviewComments.ts";
import {
  CheckAuth,
  OpenAskDraft,
  RightPanelStore,
  SidebarOpenPreference,
  TerminalStore,
} from "./appCommands.ts";
import { AppMessage } from "./appSchema.ts";
import { RevealDesktopWindow } from "./threadPopout.ts";
import {
  emptyStore,
  withRightPanelMaximized,
  withRightPanelOpen,
  withTerminalOpen,
} from "./appState.ts";
import { QueueAgentDevice } from "../device/agentOpenedDevices.ts";

const thread = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") };
const key = scopedThreadKey(thread);
const reference = {
  environmentId: LOCAL_ENVIRONMENT_ID,
  projectId: ProjectId.make("proj-1"),
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 142,
};

// What apps/web saved: fields this app never reads, for this thread and another.
const rightPanel = {
  state: {
    byThreadKey: {
      [key]: { isOpen: true, surfaces: [{ kind: "file", path: "README.md" }] },
      "other:thread": { isOpen: false, width: 420 },
    },
    threadPanelVisibilityByThreadKey: { "other:thread": { inlineOpen: false } },
  },
  version: 16,
};
const terminal = {
  state: {
    terminalUiStateByThreadKey: { [key]: { terminalOpen: false, terminalHeight: 280 } },
  },
  version: 4,
};

// A signed-in App on the thread, given what the two stores hold.
const appStory = (stores: {
  readonly rightPanel: Readonly<Record<string, unknown>>;
  readonly terminal: Readonly<Record<string, unknown>>;
}) =>
  Effect.map(
    Story.make(AppNoDeps, { route: AppRoute.EnvironmentThread({ params: thread }) }),
    (s) =>
      s
        .shared(RightPanelStore, stores.rightPanel)
        .shared(TerminalStore, stores.terminal)
        .keepPending("clientSettings")
        .resolve(CheckAuth, AppMessage.CheckedAuth({ authenticated: true, reason: "" })),
  );

describe("App panel stores", () => {
  it.effect("toggles the open thread's panels from what apps/web saved, keeping its fields", () =>
    Effect.gen(function* () {
      // Saved open, so the toggle closes it.
      const closed = RightPanelStore.set({
        ...rightPanel,
        state: {
          ...rightPanel.state,
          byThreadKey: {
            ...rightPanel.state.byThreadKey,
            [key]: { isOpen: false, surfaces: [{ kind: "file", path: "README.md" }] },
          },
        },
      });
      const s = yield* appStory({ rightPanel, terminal });
      s.send(AppMessage.RequestedToggleDiffPanel())
        .expectExact(closed)
        .resolve(closed, Component.noop);

      // Saved closed, so the shortcut opens it.
      const opened = TerminalStore.set({
        state: {
          terminalUiStateByThreadKey: { [key]: { terminalOpen: true, terminalHeight: 280 } },
        },
        version: 4,
      });
      const t = yield* appStory({ rightPanel, terminal });
      t.send(AppMessage.PressedShortcut({ command: "terminal.toggle" }))
        .expectExact(opened)
        .resolve(opened, Component.noop);
    }),
  );

  it.effect(
    "a sidebar terminal badge makes room for the drawer behind the panel, as apps/web (#61761)",
    () =>
      Effect.gen(function* () {
        const reveal = AppMessage.RequestedRevealThreadTerminal({ thread, terminalId: "term-1" });
        const maximized = withRightPanelMaximized(rightPanel, key, true);
        const restored = RightPanelStore.set(withRightPanelMaximized(maximized, key, false));
        const wide = yield* appStory({ rightPanel: maximized, terminal });
        wide
          .send(reveal)
          .expectHas(restored)
          .resolve(restored, Component.noop)
          .resolve(Router.Push, "navigated");

        const closed = RightPanelStore.set(withRightPanelOpen(rightPanel, key, false));
        const sheet = yield* appStory({ rightPanel, terminal });
        sheet
          .send(AppMessage.ChangedPanelSheet({ sheet: true }))
          .send(reveal)
          .expectHas(closed)
          .resolve(closed, Component.noop)
          .resolve(Router.Push, "navigated");
      }),
  );

  it.effect("opens a panel nothing was saved for as a store apps/web can read", () =>
    Effect.gen(function* () {
      const opened = TerminalStore.set({
        state: { terminalUiStateByThreadKey: { [key]: { terminalOpen: true } } },
        version: 4,
      });
      const s = yield* appStory({
        rightPanel: emptyStore("rightPanel"),
        terminal: emptyStore("terminal"),
      });
      s.send(AppMessage.RequestedOpenTerminal())
        .expectExact(opened)
        .resolve(opened, Component.noop);
    }),
  );

  it.effect("a device the agent opens leaves alone a panel where apps/web's user closed it", () =>
    Effect.gen(function* () {
      const target = {
        hostId: "mac",
        deviceId: "sim-1",
        platform: "ios",
        name: "iPhone 17",
      } as const;
      const opened = AppMessage.AgentOpenedDevice({ thread, target });
      // apps/web's dismissedDeviceSurfaceIds, as its right-panel store saves them.
      const dismissed = {
        ...rightPanel,
        state: {
          ...rightPanel.state,
          byThreadKey: {
            ...rightPanel.state.byThreadKey,
            [key]: {
              ...rightPanel.state.byThreadKey[key],
              dismissedDeviceSurfaceIds: ["device:mac:sim-1"],
            },
          },
        },
      };
      const kept = yield* appStory({ rightPanel: dismissed, terminal });
      kept.send(opened).expectNone();

      const shown = yield* appStory({ rightPanel, terminal });
      const open = RightPanelStore.set(withRightPanelOpen(rightPanel, key, true));
      const queued = QueueAgentDevice.make({ opened: { thread, target } });
      shown
        .send(opened)
        .expectExact(open, queued)
        .resolve(open, Component.noop)
        .resolve(queued, Component.noop);
    }),
  );
  it.effect(
    "a question asked from a pull request's Guide opens a draft with the Guide beside it",
    () =>
      Effect.gen(function* () {
        const thread = {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: ThreadId.make("draft-thread"),
        };
        const draftId = DraftId.make("draft-1");
        const s = yield* appStory({
          rightPanel: emptyStore("rightPanel"),
          terminal: emptyStore("terminal"),
        });
        s.send(
          AppMessage.RequestedOpenAskDraft({
            project: { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("proj-1") },
            prompt: "Why here?",
            draft: { pullRequest: reference, reviewComments: [] },
          }),
        );
        assert.deepStrictEqual(s.pending.at(-1)?.command.args, {
          project: { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("proj-1") },
          prompt: "Why here?",
          draft: { pullRequest: reference, reviewComments: [] },
        });
        s.resolve(
          OpenAskDraft,
          AppMessage.OpenedAskDraft({ draftId, thread, reviewComments: [], keepGuide: true }),
        );
        const pushed = s.pending.find(({ command }) => command.name === "effect/ui/Router/Push");
        assert.deepStrictEqual(pushed?.command.args, {
          route: AppRoute.Draft({ params: { draftId } }),
        });
        s.resolve(
          RightPanelStore.set({
            state: {
              threadPanelVisibilityByThreadKey: {},
              byThreadKey: { [scopedThreadKey(thread)]: { isOpen: true } },
            },
            version: 16,
          }),
          Component.noop,
        )
          .resolve(DraftReviewComments.set("draft:draft-1", []), Component.noop)
          .resolve(Router.Push, "navigated");
      }),
  );
  it.effect("a header question opens its draft without a right panel, as apps/web", () =>
    Effect.gen(function* () {
      const draftId = DraftId.make("draft-2");
      const s = yield* appStory({
        rightPanel: emptyStore("rightPanel"),
        terminal: emptyStore("terminal"),
      });
      s.send(
        AppMessage.RequestedOpenAskDraft({
          project: { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("proj-1") },
          prompt: "",
          draft: { reviewComments: [] },
        }),
      );
      s.resolve(
        OpenAskDraft,
        AppMessage.OpenedAskDraft({
          draftId,
          thread: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: ThreadId.make("draft-thread") },
          reviewComments: [],
          keepGuide: false,
        }),
      );
      assert.isUndefined(
        s.pending.find(({ command }) => command.name === RightPanelStore.set(rightPanel).name),
      );
      s.resolve(DraftReviewComments.set("draft:draft-2", []), Component.noop).resolve(
        Router.Push,
        "navigated",
      );
    }),
  );
});

describe("App kept thread views", () => {
  it.effect("keeps every thread left within its retention mounted, until its time runs out", () =>
    Effect.gen(function* () {
      const s = yield* appStory({ rightPanel, terminal });
      s.shared(SidebarOpenPreference, true);
      const threads = Array.from({ length: 8 }, (_, index) => ({
        environmentId: LOCAL_ENVIRONMENT_ID,
        threadId: ThreadId.make(`thread-${index + 2}`),
      }));
      for (const next of threads) {
        s.send(AppMessage.ChangedRoute({ route: AppRoute.EnvironmentThread({ params: next }) }));
      }
      // More than the five apps/web-era kept views: switching back to any of them remounts nothing.
      assert.strictEqual(s.model.keptThreadViews.length, 9);
      const expiries = s.current
        .subscriptions()
        .filter((entry) => entry.includes("kept-thread-view-expiry"));
      // The open thread keeps no timer; every hidden one counts down.
      assert.strictEqual(expiries.length, 8);
      const expiry = expiries.find((entry) => entry.includes(scopedThreadKey(thread)));
      assert.isDefined(expiry);
      s.subscription(expiry!, AppMessage.ExpiredKeptThreadView({ thread }));
      assert.isFalse(
        s.model.keptThreadViews.some((ref) => scopedThreadKey(ref) === scopedThreadKey(thread)),
      );
    }),
  );
});

describe("App thread pop-outs", () => {
  it.effect("pops a thread out, raises its window again, and takes it back, as apps/web", () =>
    Effect.gen(function* () {
      const s = yield* appStory({ rightPanel, terminal });
      s.send(AppMessage.RequestedThreadPopout({ thread, open: true }));
      assert.deepStrictEqual(s.model.threadPopouts, [{ thread, name: null }]);
      s.send(AppMessage.OpenedThreadPopout({ thread, name: "t3-thread-popout:1" }));
      const raise = RevealDesktopWindow.make({ name: "t3-thread-popout:1" });
      // Popping it out again, or "Show window", raises the window it has.
      s.send(AppMessage.RequestedThreadPopout({ thread, open: true }))
        .expectExact(raise)
        .resolve(raise, Component.noop);
      s.send(AppMessage.PressedShowThreadPopout({ thread }))
        .expectExact(raise)
        .resolve(raise, Component.noop);
      s.send(AppMessage.RequestedThreadPopout({ thread, open: false }));
      assert.deepStrictEqual(s.model.threadPopouts, []);
    }),
  );

  it.effect(
    "a thread opened from a pop-out comes forward in its window, or else in the main one, as apps/web (#51939)",
    () =>
      Effect.gen(function* () {
        const s = yield* appStory({ rightPanel, terminal });
        s.send(AppMessage.RequestedThreadPopout({ thread, open: true }));
        s.send(AppMessage.OpenedThreadPopout({ thread, name: "t3-thread-popout:1" }));
        const raise = RevealDesktopWindow.make({ name: "t3-thread-popout:1" });
        s.send(AppMessage.SelectedThread({ thread, fromPopout: true }))
          .expectExact(raise)
          .resolve(raise, Component.noop);
        const other = { ...thread, threadId: ThreadId.make("thread-other") };
        s.send(AppMessage.SelectedThread({ thread: other, fromPopout: true }));
        const pushed = s.pending.find(({ command }) => command.name === "effect/ui/Router/Push");
        assert.deepStrictEqual(pushed?.command.args, {
          route: AppRoute.EnvironmentThread({ params: other }),
        });
        s.resolve(Router.Push, "navigated").resolve(
          RevealDesktopWindow.make({ name: null }),
          Component.noop,
        );
      }),
  );

  it.effect("a pop-out opens its own right panel and terminal, as apps/web (#51939)", () =>
    Effect.gen(function* () {
      const s = yield* appStory({
        rightPanel: emptyStore("rightPanel"),
        terminal: emptyStore("terminal"),
      });
      s.send(AppMessage.RequestedThreadPopout({ thread, open: true }));
      s.send(AppMessage.RequestedPopoutPanel({ thread, panel: "right" }));
      s.expectExact(
        RightPanelStore.set(withRightPanelOpen(emptyStore("rightPanel"), key, true)),
      ).resolve(
        RightPanelStore.set(withRightPanelOpen(emptyStore("rightPanel"), key, true)),
        Component.noop,
      );
      s.send(AppMessage.RequestedPopoutPanel({ thread, panel: "terminal", open: true }));
      s.expectExact(TerminalStore.set(withTerminalOpen(emptyStore("terminal"), key, true))).resolve(
        TerminalStore.set(withTerminalOpen(emptyStore("terminal"), key, true)),
        Component.noop,
      );
      // The thread stays in its window: no route change and no main window raise.
      assert.deepStrictEqual(s.model.threadPopouts, [{ thread, name: null }]);
      assert.isUndefined(s.pending.find(({ command }) => command.name === "effect/ui/Router/Push"));
    }),
  );
});
