import { DEFAULT_CLIENT_SETTINGS, DEFAULT_TERMINAL_ID, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";

import { DEFAULT_CORE_DEVICE_PREFERENCES } from "../domain/settings/CoreSettingsDomain.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "../lib/keybindings.ts";
import { PersistStoredValue } from "../lib/storage.ts";
import {
  ControlTerminal,
  TerminalDrawer,
  TerminalDrawerEvents,
  TerminalDrawerMessage,
} from "./TerminalDrawer.ts";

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
      .resolve(ControlTerminal, Component.noop)
      .resolve(PersistStoredValue, Component.noop);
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
      .resolve(ControlTerminal, Component.noop)
      .resolve(PersistStoredValue, Component.noop);
  }),
);
