import { describe, expect, it } from "vite-plus/test";

import {
  normalizeStudioCommands,
  rankStudioCommands,
  suggestStudioCommands,
} from "./studioCommands.ts";

const soundcraft = normalizeStudioCommands([
  { id: "event.tempo_constant", label: "Constant Tempo", params: "{bpm, start?, end?}" },
  { id: "transport.tempo_tap", label: "Tap Tempo", menu: ["Transport"] },
  { id: "event.tempo", label: "Tempo", params: "{bpm, at?}" },
  { id: "track.new", label: "New Track", menu: ["Track"], params: "{name?, kind?}" },
  { id: "track.inspect", label: "Inspect Track", params: "{track}" },
  { id: "track.rename", label: "Rename Track", params: "{track, name}" },
  { id: "track.duplicate", label: "Duplicate Track", params: "{track}" },
  {
    id: "instrument.presets",
    label: "Instrument Presets",
    enabled: false,
    disabled_reason: "select an instrument track",
  },
]);

const ids = (query: string) =>
  rankStudioCommands(soundcraft, query).map(({ command }) => command.id);

describe("rankStudioCommands", () => {
  it("ranks before any cut: exact id, id segments, words, then substrings", () => {
    expect(ids("event.tempo")[0]).toBe("event.tempo");
    // Whole segments beat a longer id that only holds the word, then the shorter id wins.
    expect(ids("tempo")).toEqual(["event.tempo", "transport.tempo_tap", "event.tempo_constant"]);
    expect(ids("new track")).toEqual(["track.new"]);
    // Label words count after id segments; substrings come last.
    expect(ids("inspect")).toEqual(["track.inspect"]);
    expect(ids("dup")).toEqual(["track.duplicate"]);
    expect(ids("TRACK")[0]).toBe("track.new");
  });

  it("keeps disabled commands and their reason, and lists all in app order without a query", () => {
    expect(ids("presets")).toEqual(["instrument.presets"]);
    expect(soundcraft.find((command) => command.id === "instrument.presets")).toMatchObject({
      enabled: false,
      disabledReason: "select an instrument track",
    });
    expect(ids("  ")).toEqual(soundcraft.map((command) => command.id));
  });
});

describe("suggestStudioCommands", () => {
  it("names up to three real ids by shared rare words or close spelling", () => {
    const suggest = (query: string) =>
      suggestStudioCommands(soundcraft, query).map((command) => command.id);
    expect(suggest("tempo.set")).toEqual([
      "event.tempo",
      "transport.tempo_tap",
      "event.tempo_constant",
    ]);
    expect(suggest("trak.new")[0]).toBe("track.new");
    expect(suggest("track.add")).toHaveLength(3);
    expect(suggest("zzz")).toEqual([]);
    expect(suggest("track.new")).not.toContain("track.new");
  });
});
