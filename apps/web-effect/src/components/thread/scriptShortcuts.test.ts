import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { Story } from "effect/ui/testing";

import { snapshotFromDetail } from "../../domain/thread/timeline.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "../../lib/keybindings.ts";
import { AppRoute } from "../../routes.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { AppNoDeps } from "../App.ts";
import { CheckAuth } from "../app/appCommands.ts";
import { AppMessage } from "../app/appSchema.ts";
import { stateOf } from "../app/appShells.ts";
import { shortcutOf } from "../app/appShortcuts.ts";
import { emptyStore } from "../app/appState.ts";
import { ThreadView, ThreadViewEvents, ThreadViewMessage } from "../ThreadView.ts";
import { StoredLastInvokedScripts } from "./lastInvokedScripts.ts";
import { ThreadAsk } from "./messages.ts";

const noShells = Object.assign([], { get: () => Option.none() });
const threadId = ThreadId.make("thread-1");

const keybindings: ResolvedKeybindingsConfig = [
  ...DEFAULT_RESOLVED_KEYBINDINGS,
  {
    command: "script.test.run",
    shortcut: {
      key: "t",
      metaKey: false,
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      modKey: false,
    },
  },
];

const press = {
  key: "T",
  code: "KeyT",
  shift: true,
  ctrl: true,
  alt: false,
  meta: false,
  composing: false,
  repeat: false,
  altGraph: false,
  editable: false,
  selectionStart: null,
  selectionEnd: null,
  selectionDirection: null,
  defaultPrevented: false,
  timeStamp: 0,
  modal: false,
};

it.effect("a script shortcut on a thread asks the thread to run the script, as apps/web", () =>
  Effect.gen(function* () {
    const thread = { environmentId: EnvironmentId.make("local"), threadId };
    const s = yield* Effect.map(
      Story.make(AppNoDeps, { route: AppRoute.EnvironmentThread({ params: thread }) }),
      (story) =>
        story
          .keepPending("clientSettings")
          .resolve(CheckAuth, AppMessage.CheckedAuth({ authenticated: true, reason: "" })),
    );
    const state = stateOf(s.model, {
      shells: noShells,
      clientSettings: AsyncResult.initial(),
      config: AsyncResult.initial(),
      environmentConfigs: noShells,
    });
    const stores = { rightPanel: emptyStore("rightPanel"), terminal: emptyStore("terminal") };
    assert.deepStrictEqual(
      shortcutOf(state, keybindings, press, "bubble", stores),
      AppMessage.PressedShortcut({ command: "script.test.run" }),
    );
    // Only a thread runs them.
    const home = yield* Effect.map(Story.make(AppNoDeps, { route: AppRoute.Usage() }), (story) =>
      story
        .keepPending("clientSettings")
        .resolve(CheckAuth, AppMessage.CheckedAuth({ authenticated: true, reason: "" })),
    );
    assert.isUndefined(
      shortcutOf(
        stateOf(home.model, {
          shells: noShells,
          clientSettings: AsyncResult.initial(),
          config: AsyncResult.initial(),
          environmentConfigs: noShells,
        }),
        keybindings,
        press,
        "bubble",
        stores,
      ),
    );
  }),
);

it("a thread runs a shortcut's script and remembers it for the scripts row", () => {
  const s = Story.start(ThreadView, {
    threadId,
    projectTitle: "codething-mvp",
    projectIcon: null,
    environmentId: memoryEnvironmentId,
    cwd: "/workspace/codething-mvp",
    modelOptions: [],
    diffPanelOpen: false,
    terminalOpen: false,
    theme: "dark" as const,
    scripts: [
      { id: "dev", name: "Dev", command: "vp run dev" },
      { id: "test", name: "Test", command: "vp test" },
    ],
    fallbackThread: {
      id: threadId,
      environmentId: memoryEnvironmentId,
      projectId: ProjectId.make("project-1"),
      title: "Scripts",
      status: "idle",
      provider: ProviderInstanceId.make("devReplay"),
      model: "showcase",
      interactionMode: "default",
      runtimeMode: "full-access",
      branch: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
      latestMessagePreview: null,
      hasPendingApproval: false,
      lastError: null,
    },
  });
  s.shared(StoredLastInvokedScripts, { "project-1": "dev" })
    .keepPending("config")
    .keepPending("serverOrigin")
    .keepPending("settings")
    .loaded("worktreeSetup", null)
    .loaded("childInputs", [])
    .loaded(
      "thread",
      snapshotFromDetail({
        threadId,
        title: "Scripts",
        status: "idle",
        provider: ProviderInstanceId.make("devReplay"),
        model: "showcase",
        interactionMode: "default",
        runtimeMode: "full-access",
        branch: null,
        items: [],
      }),
    )
    .send(
      ThreadViewMessage.ReceivedRequest({
        seq: 1,
        ask: ThreadAsk.RunProjectScript({ scriptId: "test" }),
      }),
    )
    .emitted(
      ThreadViewEvents.RequestedOpenTerminal({}),
      ThreadViewEvents.HandledRequest({ seq: 1 }),
    );
  assert.deepStrictEqual(
    s.current.pending.map((pending) => [pending.command.name, pending.command.args]),
    [
      ["t3/RunProjectScript", { threadId, command: "vp test" }],
      ["StoredLastInvokedScripts.set", { value: { "project-1": "test" } }],
    ],
  );
});
