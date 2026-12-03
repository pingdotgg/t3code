import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { CommandPaletteMessage, CommandPaletteNoDeps } from "./CommandPalette.ts";

const props = {
  open: true,
  primaryEnvironmentId: memoryEnvironmentId,
  projects: [],
  threads: [],
  theme: "dark",
} as const;

const NOW = "2026-12-02T12:00:00.000Z";

const messageSearchArgs = (s: {
  readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }>;
}) => s.queryInfo.find((info) => info.name === "messages")?.args;

describe("CommandPalette", () => {
  it.effect("arrow keys scroll the row they move to into view", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommandPaletteNoDeps, props);
      s.keepPending("theme").keepPending("config");
      s.send(CommandPaletteMessage.Ticked({ now: NOW }))
        .send(CommandPaletteMessage.MovedSelection({ delta: 1 }))
        .expectExact(HtmlCommand.ScrollIntoView);
      assert.strictEqual(s.model.activeIndex, 1);
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })
        .send(CommandPaletteMessage.MovedSelection({ delta: -1 }))
        .expectExact(HtmlCommand.ScrollIntoView)
        .resolve(HtmlCommand.ScrollIntoView, { found: true });
      assert.strictEqual(s.model.activeIndex, 0);
    }),
  );

  it.effect("searches messages only for a typed query of two letters or more", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommandPaletteNoDeps, props);
      s.keepPending("theme").keepPending("config");
      s.send(CommandPaletteMessage.Ticked({ now: NOW })).send(
        CommandPaletteMessage.UpdatedQuery({ value: "a" }),
      );
      assert.isUndefined(messageSearchArgs(s));
      s.send(CommandPaletteMessage.UpdatedQuery({ value: " ab " })).keepPending("messages");
      assert.deepStrictEqual(messageSearchArgs(s), {
        environmentId: memoryEnvironmentId,
        query: "ab",
      });
      s.send(CommandPaletteMessage.UpdatedQuery({ value: ">ab" }));
      assert.isUndefined(messageSearchArgs(s));
    }),
  );
});
