import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts/terminal";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Story from "effect/ui/testing/Story";
import { vi } from "vite-plus/test";

import { DEFAULT_CORE_DEVICE_PREFERENCES } from "../domain/settings/CoreSettingsDomain.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "../lib/keybindings.ts";
import {
  ControlTerminal,
  TerminalDrawer,
  TerminalDrawerEvents,
  TerminalDrawerMessage,
} from "./TerminalDrawer.ts";
import { TerminalStore } from "./app/appCommands.ts";
import { ChangeRightPanel } from "./panel/rightPanelStore.ts";
import { GhosttyTerminalEvent, TerminalFindAction } from "./terminal/GhosttyTerminal.ts";
import { draftTerminalProps } from "./NewThreadView.ts";

const props = {
  threadId: ThreadId.make("thread-1"),
  cwd: "/workspace/codething-mvp",
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
};

const closeWith = (confirmTerminalClose: boolean) =>
  Effect.map(Story.make(TerminalDrawer, props), (s) =>
    s
      .loaded("client", { ...DEFAULT_CLIENT_SETTINGS, confirmTerminalClose })
      .loaded("device", DEFAULT_CORE_DEVICE_PREFERENCES)
      .keepPending("access")
      .keepPending("terminals")
      .send(TerminalDrawerMessage.PressedCloseTerminal({ terminalId: DEFAULT_TERMINAL_ID })),
  );

const question = {
  title: 'Close terminal "Terminal 1"?',
  description: "This stops the running process and clears its history.",
  confirmLabel: "Confirm",
  destructive: true,
};

it.effect("closing a terminal asks first, as the client setting says", () =>
  Effect.gen(function* () {
    const asked = yield* closeWith(true);
    assert.deepStrictEqual(asked.model.confirmingClose, {
      open: true,
      question,
      subject: DEFAULT_TERMINAL_ID,
    });
    asked.expectNone();

    const unasked = yield* closeWith(false);
    assert.isNull(unasked.model.confirmingClose);
    unasked
      // The only terminal: closing it closes the drawer.
      .emitted(TerminalDrawerEvents.RequestedClose())
      .resolve(ControlTerminal, Component.noop);
  }),
);

it.effect("cancelling keeps the terminal; confirming closes it", () =>
  Effect.gen(function* () {
    const cancelled = (yield* closeWith(true)).send(TerminalDrawerMessage.CancelledCloseTerminal());
    // Closed but kept, so the dialog's exit transition still has its text.
    assert.deepStrictEqual(cancelled.model.confirmingClose, {
      open: false,
      question,
      subject: DEFAULT_TERMINAL_ID,
    });
    cancelled.expectNone();

    const confirmed = (yield* closeWith(true)).send(TerminalDrawerMessage.ConfirmedCloseTerminal());
    assert.isFalse(confirmed.model.confirmingClose?.open);
    confirmed
      .emitted(TerminalDrawerEvents.RequestedClose())
      .resolve(ControlTerminal, Component.noop);
  }),
);

interface TerminalGroupLike {
  readonly terminalIds: ReadonlyArray<string>;
}

const opened = Effect.map(Story.make(TerminalDrawer, props), (s) =>
  s
    .loaded("client", DEFAULT_CLIENT_SETTINGS)
    .loaded("device", DEFAULT_CORE_DEVICE_PREFERENCES)
    .keepPending("terminals"),
);

it.effect("a process that exits closes its terminal without asking", () =>
  Effect.gen(function* () {
    const s = (yield* opened)
      .keepPending("access")
      .send(TerminalDrawerMessage.PressedNewTerminal())
      .send(
        TerminalDrawerMessage.ReportedTerminal({
          terminalId: "term-2",
          event: GhosttyTerminalEvent.ChangedStatus({ status: "exited", exitCode: 0 }),
        }),
      );
    assert.isNull(s.model.confirmingClose);
    assert.deepStrictEqual(
      s.model.groups.map((group) => group.terminalIds),
      [[DEFAULT_TERMINAL_ID]],
    );
    s.resolve(ControlTerminal, Component.noop);
  }),
);

it.effect("terminals the server gains join the drawer, and ones it drops close", () =>
  Effect.gen(function* () {
    const listed = (ids: ReadonlyArray<string>) =>
      TerminalDrawerMessage.ReceivedServerTerminals({ ids, snapshotId: "manager-1" });
    const layout = (story: {
      readonly model: { readonly groups: ReadonlyArray<TerminalGroupLike> };
    }) => story.model.groups.map((group) => group.terminalIds);
    const gained = (yield* opened)
      .keepPending("access")
      .send(listed([DEFAULT_TERMINAL_ID, "term-3"]));
    assert.deepStrictEqual(layout(gained), [[DEFAULT_TERMINAL_ID], ["term-3"]]);

    const dropped = gained.send(listed([DEFAULT_TERMINAL_ID]));
    assert.deepStrictEqual(layout(dropped), [[DEFAULT_TERMINAL_ID]]);

    // A new manager's first listing can be empty before its sessions reattach.
    const restarted = dropped.send(
      TerminalDrawerMessage.ReceivedServerTerminals({ ids: [], snapshotId: "manager-2" }),
    );
    assert.deepStrictEqual(layout(restarted), [[DEFAULT_TERMINAL_ID]]);
    restarted.expectNone();
  }),
);

it.effect("without the operate grant, nothing closes", () =>
  Effect.gen(function* () {
    const s = (yield* opened)
      .loaded("access", { operate: false, preview: false, openPaths: false })
      .send(TerminalDrawerMessage.PressedCloseTerminal({ terminalId: DEFAULT_TERMINAL_ID }));
    assert.isNull(s.model.confirmingClose);
    s.expectNone();
  }),
);

it.effect(
  "a thread's drawer opens with the terminals and height apps/web's store keeps for it",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("local");
      // As apps/web's terminalUiStateStore saves it (version 4).
      const values = new Map([
        [
          "t3code:terminal-state:v1",
          JSON.stringify({
            state: {
              terminalUiStateByThreadKey: {
                [scopedThreadKey({ environmentId, threadId: props.threadId })]: {
                  terminalOpen: true,
                  terminalHeight: 412,
                  terminalIds: ["default", "term-2", "term-3"],
                  activeTerminalId: "term-3",
                  terminalGroups: [
                    { id: "group-default", terminalIds: ["default", "term-2"] },
                    { id: "group-term-3", terminalIds: ["term-3"], splitDirection: "vertical" },
                  ],
                  activeTerminalGroupId: "group-term-3",
                },
              },
            },
            version: 4,
          }),
        ],
      ]);
      vi.stubGlobal("window", {
        localStorage: { getItem: (key: string) => values.get(key) ?? null },
      });
      const s = yield* Story.make(TerminalDrawer, { ...props, environmentId }).pipe(
        Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals())),
      );
      assert.strictEqual(s.model.height, 412);
      assert.strictEqual(s.model.activeId, "term-3");
      assert.deepStrictEqual(s.model.groups, [
        { terminalIds: ["default", "term-2"], splitDirection: "horizontal" },
        { terminalIds: ["term-3"], splitDirection: "vertical" },
      ]);
      s.loaded("client", DEFAULT_CLIENT_SETTINGS)
        .loaded("device", DEFAULT_CORE_DEVICE_PREFERENCES)
        .keepPending("access")
        .keepPending("terminals")
        .keepPending("config");
    }),
);

it.effect("a split saves the drawer into apps/web's terminal store, keeping its other fields", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("local");
    const key = scopedThreadKey({ environmentId, threadId: props.threadId });
    const store = {
      state: { terminalUiStateByThreadKey: { [key]: { terminalOpen: true, terminalHeight: 300 } } },
      version: 4,
    };
    const s = (yield* Story.make(TerminalDrawer, { ...props, environmentId }))
      .shared(TerminalStore, store)
      .loaded("client", DEFAULT_CLIENT_SETTINGS)
      .loaded("device", DEFAULT_CORE_DEVICE_PREFERENCES)
      .loaded("access", { operate: true, preview: false, openPaths: false })
      .keepPending("terminals")
      .keepPending("config")
      .send(TerminalDrawerMessage.PressedSplit({ direction: "vertical" }));
    const saved = TerminalStore.set({
      state: {
        terminalUiStateByThreadKey: {
          [key]: {
            terminalOpen: true,
            terminalHeight: 300,
            terminalIds: [DEFAULT_TERMINAL_ID, "term-2"],
            activeTerminalId: "term-2",
            terminalGroups: [
              {
                id: `group-${DEFAULT_TERMINAL_ID}`,
                terminalIds: [DEFAULT_TERMINAL_ID, "term-2"],
                splitDirection: "vertical",
              },
            ],
            activeTerminalGroupId: `group-${DEFAULT_TERMINAL_ID}`,
          },
        },
      },
      version: 4,
    });
    s.expectExact(saved).resolve(saved, Component.noop);
  }),
);

it.effect("a split in the right panel saves its terminals in apps/web's right-panel store", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("local");
    const key = scopedThreadKey({ environmentId, threadId: props.threadId });
    const s = (yield* Story.make(TerminalDrawer, { ...props, environmentId, placement: "panel" }))
      .shared(TerminalStore, { state: { terminalUiStateByThreadKey: {} }, version: 4 })
      .loaded("client", DEFAULT_CLIENT_SETTINGS)
      .loaded("device", DEFAULT_CORE_DEVICE_PREFERENCES)
      .loaded("access", { operate: true, preview: false, openPaths: false })
      .keepPending("terminals")
      .keepPending("config")
      .send(TerminalDrawerMessage.PressedSplit({ direction: "vertical" }));
    const saved = ChangeRightPanel.make({
      change: {
        _tag: "SetTerminals",
        key,
        groups: [{ terminalIds: [DEFAULT_TERMINAL_ID, "term-2"], splitDirection: "vertical" }],
        activeId: "term-2",
      },
    });
    s.expectExact(saved).resolve(saved, Component.noop);
  }),
);

it.effect("a new-thread draft's drawer has what apps/web kept for the draft's thread", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("build-box");
    const draftThread = ThreadId.make("draft-thread");
    const values = new Map([
      [
        "t3code:terminal-state:v1",
        JSON.stringify({
          state: {
            terminalUiStateByThreadKey: {
              [scopedThreadKey({ environmentId, threadId: draftThread })]: {
                terminalOpen: true,
                terminalHeight: 333,
                terminalIds: ["default"],
                activeTerminalId: "default",
                terminalGroups: [{ id: "group-default", terminalIds: ["default"] }],
                activeTerminalGroupId: "group-default",
              },
            },
          },
          version: 4,
        }),
      ],
    ]);
    vi.stubGlobal("window", {
      localStorage: { getItem: (key: string) => values.get(key) ?? null },
    });
    const s = yield* Story.make(TerminalDrawer, {
      ...props,
      ...draftTerminalProps(environmentId, draftThread),
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals())));
    assert.strictEqual(s.model.height, 333);
    s.loaded("client", DEFAULT_CLIENT_SETTINGS)
      .loaded("device", DEFAULT_CORE_DEVICE_PREFERENCES)
      .keepPending("access")
      .keepPending("terminals")
      .keepPending("config");
  }),
);

it.effect(
  "the find shortcut opens find over its terminal, which searches and steps there, as apps/web (#53160)",
  () =>
    Effect.gen(function* () {
      const s = (yield* opened).keepPending("access");
      const report = (event: GhosttyTerminalEvent) =>
        s.send(TerminalDrawerMessage.ReportedTerminal({ terminalId: DEFAULT_TERMINAL_ID, event }));
      const sentAction = () => s.model.findAction?.action;
      report(GhosttyTerminalEvent.RequestedFind());
      assert.deepStrictEqual(s.model.find, {
        terminalId: DEFAULT_TERMINAL_ID,
        query: "",
        active: -1,
        total: 0,
        request: 1,
      });
      s.send(TerminalDrawerMessage.ChangedFindQuery({ value: "error" }));
      assert.deepStrictEqual(s.model.findAction, {
        terminalId: DEFAULT_TERMINAL_ID,
        action: TerminalFindAction.Query({ query: "error" }),
        seq: 1,
      });
      report(GhosttyTerminalEvent.FoundMatches({ seq: 1, active: 2, total: 3 }));
      assert.isNull(s.model.findAction);
      assert.include(s.model.find, { query: "error", active: 2, total: 3 });

      s.send(TerminalDrawerMessage.PressedFindStep({ forward: false }));
      assert.deepStrictEqual(sentAction(), TerminalFindAction.Step({ forward: false }));
      // A shortcut pressed again takes focus back without losing the query.
      report(GhosttyTerminalEvent.RequestedFind());
      assert.include(s.model.find, { query: "error", request: 2 });

      s.send(TerminalDrawerMessage.ClosedFind());
      assert.isNull(s.model.find);
      assert.deepStrictEqual(sentAction(), TerminalFindAction.Close());
    }),
);

it.effect("the find shortcut inside the find bar takes the query again, as apps/web (#56055)", () =>
  Effect.gen(function* () {
    const s = (yield* opened).keepPending("access");
    s.send(TerminalDrawerMessage.PressedFindShortcut({ terminalId: DEFAULT_TERMINAL_ID }));
    assert.strictEqual(s.model.find, null);
    s.send(
      TerminalDrawerMessage.ReportedTerminal({
        terminalId: DEFAULT_TERMINAL_ID,
        event: GhosttyTerminalEvent.RequestedFind(),
      }),
    ).send(TerminalDrawerMessage.ChangedFindQuery({ value: "needle" }));
    s.send(TerminalDrawerMessage.PressedFindShortcut({ terminalId: DEFAULT_TERMINAL_ID }));
    assert.include(s.model.find, { query: "needle", request: 2 });
  }),
);
