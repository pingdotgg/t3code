import { describe, expect, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { isConfirmRowArmed, transitionConfirmRow } from "./confirmRowState.ts";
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
  it("finds a page by a setting it holds and drops empty sections", () => {
    const result = filterSettingsSections(sections, "dark mode", mSource);
    expect(result.map((section) => section.rows.map((row) => row.id))).toEqual([["appearance"]]);
    expect(result[0]?.title).toBeUndefined();
  });

  it("matches a section title", () => {
    const result = filterSettingsSections(sections, "connections", mSource);
    expect(result.flatMap((section) => section.rows.map((row) => row.id))).toEqual([
      "environments",
      "connect",
    ]);
  });
});

describe("confirmRowState", () => {
  it("disarms while disabled and re-arms on the first tap after re-enabling", () => {
    const armed = transitionConfirmRow(false, "press", false);
    expect(armed).toEqual({ armed: true, effect: "arm" });
    expect(isConfirmRowArmed(armed.armed, true)).toBe(false);

    const disabled = transitionConfirmRow(armed.armed, "disable", true);
    expect(disabled).toEqual({ armed: false, effect: "none" });
    expect(transitionConfirmRow(armed.armed, "press", true)).toEqual({
      armed: false,
      effect: "none",
    });

    const reArmed = transitionConfirmRow(disabled.armed, "press", false);
    expect(reArmed).toEqual({ armed: true, effect: "arm" });
    expect(transitionConfirmRow(reArmed.armed, "press", false)).toEqual({
      armed: false,
      effect: "confirm",
    });
  });

  it("confirms on the second tap and disarms on cancel", () => {
    const armed = transitionConfirmRow(false, "press");
    expect(armed).toEqual({ armed: true, effect: "arm" });
    expect(transitionConfirmRow(armed.armed, "press")).toEqual({
      armed: false,
      effect: "confirm",
    });
    expect(transitionConfirmRow(armed.armed, "cancel")).toEqual({
      armed: false,
      effect: "none",
    });
  });
});
