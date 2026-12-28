import { describe, expect, it } from "@effect/vitest";
import { normalizeStudioCommands } from "@t3tools/shared/studioCommands";

import { findCommands } from "./commandSearch.ts";

describe("findCommands", () => {
  it("ranks before cutting, so an exact id beats earlier partial matches under a limit", () => {
    const catalog = normalizeStudioCommands([
      ...Array.from({ length: 30 }, (_, index) => ({ id: `audio.view_${index}`, params: "{}" })),
      { id: "audio.view", params: "{kind, startSec, endSec, render}" },
    ]);
    const found = findCommands(catalog, { query: "audio.view" }, 5);
    expect(found.matched).toBe(31);
    expect(found.commands[0]).toEqual({
      id: "audio.view",
      params: "{kind, startSec, endSec, render}",
    });
    expect(found.commands).toHaveLength(5);
    expect(found.truncated).toBe(true);
    expect(found.next).toContain("Showing 5 of 31");
  });

  it("lists every command in the app's order without a query", () => {
    const catalog = normalizeStudioCommands([{ id: "b.two" }, { id: "a.one" }]);
    expect(findCommands(catalog, {}, 40).commands.map((command) => command.id)).toEqual([
      "b.two",
      "a.one",
    ]);
  });

  it("keeps disabled commands with the app's reason", () => {
    const catalog = normalizeStudioCommands({
      commands: [
        {
          id: "instrument.presets",
          enabled: false,
          disabled_reason: "select an instrument track",
        },
      ],
    });
    expect(findCommands(catalog, { query: "presets" }, 40).commands).toEqual([
      { id: "instrument.presets", enabled: false, disabledReason: "select an instrument track" },
    ]);
  });

  it("previews broad matches' hints with hintCut, keeping ids and the best hit whole", () => {
    const longId = `plugin.${"x".repeat(200)}`;
    const many = Array.from({ length: 11 }, (_, index) => ({
      id: `plugin.${index}`,
      params: "y".repeat(400),
    }));
    const catalog = normalizeStudioCommands([{ id: longId, params: "y".repeat(400) }, ...many]);
    const broad = findCommands(catalog, { query: "plugin" }, 40);
    // An id is passed back to studio_run_command, so a long one stays whole; only hints are cut.
    expect(broad.commands.find((command) => command.id === longId)?.params).toHaveLength(160);
    expect(broad.commands[0]).toEqual({ id: "plugin.0", params: "y".repeat(400) });
    expect(broad.commands[1]).toMatchObject({ params: "y".repeat(160), hintCut: true });
    expect(broad.next).toContain('search an exact id, e.g. "plugin.1"');
    // A narrow search gives whole hints: agents read them to call the command.
    const narrow = findCommands(normalizeStudioCommands(many.slice(0, 3)), { query: "plugin" }, 40);
    expect(narrow.commands.map((command) => command.params?.length)).toEqual([400, 400, 400]);
    expect(narrow.next).toBeUndefined();
    // An exact id gets its whole hint far past the old 4,000-character ceiling.
    const huge = normalizeStudioCommands([{ id: "shape.add", params: "y".repeat(9_000) }]);
    const exact = findCommands(huge, { query: "shape.add" }, 40);
    expect(exact.commands[0]?.params).toHaveLength(9_000);
    expect(exact.commands[0]?.hintCut).toBeUndefined();
    // Past what one result holds, the cut is marked and nothing says to ask again.
    const endless = normalizeStudioCommands([{ id: "shape.add", params: "y".repeat(40_000) }]);
    const marked = findCommands(endless, { query: "shape.add" }, 40);
    expect(marked.commands[0]?.hintCut).toBe(true);
    expect(JSON.stringify(marked).length).toBeLessThanOrEqual(20_000);
    expect(marked.next).toContain("longer than one result holds");
  });

  it("groups several searches, gives each its best hit first and counts distinct matches", () => {
    const catalog = normalizeStudioCommands([
      { id: "event.tempo", params: "{bpm, at?}" },
      { id: "event.tempo_constant", params: "{bpm, start?, end?}" },
      { id: "transport.tempo_tap" },
      { id: "track.new", label: "New Track", params: "{name?, kind?}" },
      { id: "track.inspect", label: "Inspect Track", params: "{track}" },
      { id: "track.rename", label: "Rename Track" },
    ]);
    const found = findCommands(catalog, { queries: ["tempo", "new track", "tempo.set"] }, 3);
    expect(found.commands.map((command) => command.id)).toEqual([
      "event.tempo",
      "track.new",
      "transport.tempo_tap",
    ]);
    expect(found.matched).toBe(4);
    expect(found.groups).toEqual([
      { query: "tempo", matched: 3, ids: ["event.tempo", "transport.tempo_tap"] },
      { query: "new track", matched: 1, ids: ["track.new"] },
      {
        query: "tempo.set",
        matched: 0,
        ids: [],
        suggestions: ["event.tempo", "transport.tempo_tap", "event.tempo_constant"],
      },
    ]);
    expect(found.truncated).toBe(true);
    expect(found.next).toContain('Nothing matched "tempo.set"');
  });

  it("suggests real ids when a single search matches nothing", () => {
    const catalog = normalizeStudioCommands([{ id: "track.new" }, { id: "clip.split" }]);
    const found = findCommands(catalog, { query: "trak.new" }, 40);
    expect(found).toMatchObject({ matched: 0, commands: [], suggestions: ["track.new"] });
    expect(found.next).toContain("Check the suggestions");
    expect(findCommands(catalog, { query: "zzz" }, 40).suggestions).toBeUndefined();
  });
});
