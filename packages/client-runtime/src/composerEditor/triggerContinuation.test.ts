import type { ComposerTrigger } from "@t3tools/shared/composerTrigger";
import { describe, expect, it } from "vite-plus/test";

import {
  type ComposerTriggerSnapshot,
  continueComposerTrigger,
  resolveActiveComposerTrigger,
} from "./triggerContinuation.ts";

function typeSequence(steps: ReadonlyArray<{ text: string; cursor?: number }>) {
  let previous: ComposerTriggerSnapshot | null = null;
  let lastText = "";
  let lastCursor = 0;
  const triggers: Array<ComposerTrigger | null> = [];
  for (const step of steps) {
    const cursor = step.cursor ?? step.text.length;
    const trigger = continueComposerTrigger({ previous, text: step.text, cursor });
    triggers.push(trigger);
    previous = { text: step.text, cursor, trigger };
    lastText = step.text;
    lastCursor = cursor;
  }
  return { triggers, previous, lastText, lastCursor };
}

describe("continueComposerTrigger", () => {
  it("keeps an active @ search open across spaces and pins rangeStart to @", () => {
    const { triggers } = typeSequence([
      { text: "@" },
      { text: "@Foreign" },
      { text: "@Foreign " },
      { text: "@Foreign Subsidiaries" },
      { text: "@Foreign Subsidiaries Motion Video/Script" },
    ]);
    expect(triggers.at(-1)).toEqual({
      kind: "path",
      query: "Foreign Subsidiaries Motion Video/Script",
      rangeStart: 0,
      rangeEnd: "@Foreign Subsidiaries Motion Video/Script".length,
    });
  });

  it("keeps the search open while backspacing through a multi-word query", () => {
    const { triggers } = typeSequence([
      { text: "@Foreign" },
      { text: "@Foreign " },
      { text: "@Foreign Sub" },
      { text: "@Foreign Su" },
      { text: "@Foreign " },
      { text: "@Foreign" },
      { text: "@" },
      { text: "" },
    ]);
    expect(triggers[3]).toEqual({ kind: "path", query: "Foreign Su", rangeStart: 0, rangeEnd: 11 });
    expect(triggers[5]).toEqual({ kind: "path", query: "Foreign", rangeStart: 0, rangeEnd: 8 });
    expect(triggers[7]).toBeNull();
  });

  it("does not reopen an old @ in prose after the caret moves away", () => {
    const { triggers } = typeSequence([
      { text: "Check @Foreign and more", cursor: 14 },
      { text: "Check @Foreign and more", cursor: 23 },
      { text: "Check @Foreign and more!", cursor: 24 },
    ]);
    expect(triggers[0]).toMatchObject({ kind: "path", query: "Foreign", rangeStart: 6 });
    expect(triggers[1]).toBeNull();
    expect(triggers[2]).toBeNull();
  });

  it("does not trigger for email addresses or continue past a second @", () => {
    expect(
      typeSequence([{ text: "user" }, { text: "user@" }, { text: "user@example.com" }]).triggers,
    ).toEqual([null, null, null]);
    const { triggers } = typeSequence([
      { text: "@alice" },
      { text: "@alice and bob" },
      { text: "@alice and bob@" },
      { text: "@alice and bob@example.com" },
    ]);
    expect(triggers[1]).toMatchObject({ query: "alice and bob" });
    expect(triggers[2]).toBeNull();
    expect(triggers[3]).toBeNull();
  });

  it.each([
    ["newline", "@Foreign\n"],
    ["carriage return", "@Foreign\r"],
    ["tab", "@Foreign\t"],
    ["chip placeholder", "@Foreign\uFFFC"],
    ["line reference", "@Foreign:12"],
    ["closing parenthesis", "(@Foreign)"],
  ])("ends an active @ search at a %s", (_, nextText) => {
    const start = nextText.indexOf("@");
    const before = nextText.startsWith("(") ? "(@Foreign" : "@Foreign";
    const { triggers } = typeSequence([{ text: before }, { text: nextText }]);
    expect(triggers[0]).toMatchObject({ kind: "path", rangeStart: start });
    expect(triggers[1]).toBeNull();
  });

  it("does not continue /, $, or # triggers across spaces and lets a new token take over", () => {
    expect(
      typeSequence([{ text: "/model" }, { text: "/model " }, { text: "/model fast" }]).triggers,
    ).toEqual([{ kind: "slash-command", query: "model", rangeStart: 0, rangeEnd: 6 }, null, null]);
    expect(
      typeSequence([{ text: "$review" }, { text: "$review " }, { text: "$review now" }]).triggers,
    ).toEqual([{ kind: "skill", query: "review", rangeStart: 0, rangeEnd: 7 }, null, null]);
    expect(
      typeSequence([{ text: "#123" }, { text: "#123 " }, { text: "#123 fix" }]).triggers,
    ).toEqual([{ kind: "pull-request", query: "123", rangeStart: 0, rangeEnd: 4 }, null, null]);

    const { triggers } = typeSequence([
      { text: "@Foreign " },
      { text: "@Foreign /model" },
      { text: "@Foreign /model " },
    ]);
    expect(triggers[1]).toEqual({
      kind: "slash-command",
      query: "model",
      rangeStart: 9,
      rangeEnd: 15,
    });
    expect(triggers[2]).toBeNull();
  });
});

describe("resolveActiveComposerTrigger", () => {
  it("returns a continued @ trigger at its caret and clears it after selection or caret move", () => {
    const active: ComposerTrigger = {
      kind: "path",
      query: "Foreign Subsidiaries",
      rangeStart: 0,
      rangeEnd: 21,
    };
    expect(resolveActiveComposerTrigger(active, "@Foreign Subsidiaries", 21)).toEqual(active);
    expect(resolveActiveComposerTrigger(active, "@Foreign Subsidiaries", 10)).toBeNull();
    expect(
      resolveActiveComposerTrigger(
        active,
        "[Script Notes.md](Foreign%20Subsidiaries%20Motion%20Video/Script%20Notes.md) ",
        76,
      ),
    ).toBeNull();
  });
});
