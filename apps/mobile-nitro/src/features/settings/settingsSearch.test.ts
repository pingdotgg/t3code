import { describe, expect, it } from "@effect/vitest";
import { mFallback } from "gt-i18n";

import { filterSettingsSections } from "./settingsSearch.ts";

const sections = [
  {
    title: "Connections",
    rows: [
      { id: "environments", title: "Environments", terms: ["servers", "pair", "tailscale"] },
      { id: "connect", title: "T3 Connect", terms: ["sign in"] },
    ],
  },
  {
    rows: [
      { id: "appearance", title: "Appearance", terms: ["theme", "dark mode"] },
      { id: "voice", title: "Voice", terms: ["microphone", "transcription model"] },
    ],
  },
];

describe("filterSettingsSections", () => {
  it("keeps every section for an empty query", () => {
    expect(filterSettingsSections(sections, "  ", mFallback)).toEqual(sections);
  });

  it("finds a page by a setting it holds and drops empty sections", () => {
    const result = filterSettingsSections(sections, "dark mode", mFallback);
    expect(result.map((section) => section.rows.map((row) => row.id))).toEqual([["appearance"]]);
    expect(result[0]?.title).toBeUndefined();
  });

  it("matches a section title", () => {
    const result = filterSettingsSections(sections, "connections", mFallback);
    expect(result.flatMap((section) => section.rows.map((row) => row.id))).toEqual([
      "environments",
      "connect",
    ]);
  });

  it("returns nothing when no row matches", () => {
    expect(filterSettingsSections(sections, "zzzz", mFallback)).toEqual([]);
  });
});
