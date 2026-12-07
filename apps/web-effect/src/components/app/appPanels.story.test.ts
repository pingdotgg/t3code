import { ProjectId, ThreadId } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { Component, Router } from "effect/ui";
import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AppRoute, DraftId } from "../../routes.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { AppNoDeps } from "../App.ts";
import { DraftReviewComments } from "../composer/reviewComments.ts";
import { CheckAuth, OpenAskDraft, RightPanelStore, TerminalStore } from "./appCommands.ts";
import { AppMessage } from "./appSchema.ts";
import { emptyStore } from "./appState.ts";

const thread = { environmentId: memoryEnvironmentId, threadId: ThreadId.make("thread-1") };
const key = scopedThreadKey(thread);
const reference = {
  environmentId: memoryEnvironmentId,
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

  it.effect(
    "a question asked from a pull request's Guide opens a draft with the Guide beside it",
    () =>
      Effect.gen(function* () {
        const thread = {
          environmentId: memoryEnvironmentId,
          threadId: ThreadId.make("draft-thread"),
        };
        const draftId = DraftId.make("draft-1");
        const s = yield* appStory({
          rightPanel: emptyStore("rightPanel"),
          terminal: emptyStore("terminal"),
        });
        s.send(
          AppMessage.RequestedOpenAskDraft({
            project: { environmentId: memoryEnvironmentId, projectId: ProjectId.make("proj-1") },
            prompt: "Why here?",
            draft: { pullRequest: reference, reviewComments: [] },
          }),
        );
        assert.deepStrictEqual(s.pending.at(-1)?.command.args, {
          project: { environmentId: memoryEnvironmentId, projectId: ProjectId.make("proj-1") },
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
          project: { environmentId: memoryEnvironmentId, projectId: ProjectId.make("proj-1") },
          prompt: "",
          draft: { reviewComments: [] },
        }),
      );
      s.resolve(
        OpenAskDraft,
        AppMessage.OpenedAskDraft({
          draftId,
          thread: { environmentId: memoryEnvironmentId, threadId: ThreadId.make("draft-thread") },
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
