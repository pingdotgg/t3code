import { DEFAULT_CLIENT_SETTINGS, DEFAULT_TERMINAL_ID, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";

import { DEFAULT_CORE_DEVICE_PREFERENCES } from "../domain/settings/CoreSettingsDomain.ts";
import { ConfirmCloseTerminal, TerminalDrawer, TerminalDrawerMessage } from "./TerminalDrawer.ts";

const props = { threadId: ThreadId.make("thread-1"), cwd: "/workspace/codething-mvp" };

const closeWith = (confirmTerminalClose: boolean) =>
  Effect.map(Story.make(TerminalDrawer, props), (s) =>
    s
      .loaded("client", { ...DEFAULT_CLIENT_SETTINGS, confirmTerminalClose })
      .loaded("device", DEFAULT_CORE_DEVICE_PREFERENCES)
      .send(TerminalDrawerMessage.PressedCloseTerminal({ terminalId: DEFAULT_TERMINAL_ID })),
  );

it.effect("closing a terminal asks first, as the client setting says", () =>
  Effect.gen(function* () {
    for (const [setting, ask] of [
      [true, true],
      [false, false],
    ] as const) {
      const s = yield* closeWith(setting);
      const confirm = s.pending.find((pending) => pending.command.name === "ConfirmCloseTerminal");
      assert.deepStrictEqual(confirm?.command.args, {
        terminalId: DEFAULT_TERMINAL_ID,
        ask,
        title: 'Close terminal "Terminal 1"?',
        description: "This stops the running process and clears its history.",
        confirmLabel: "Confirm",
      });
      // Declined: closing is the drawer's next step, not what this covers.
      s.resolve(ConfirmCloseTerminal, Component.noop);
    }
  }),
);
