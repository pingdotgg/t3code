import { expect, it } from "vite-plus/test";

import {
  discardTextDrafts,
  forgetLandedTexts,
  readSettingsTextDrafts,
  type SettingsTextDrafts,
  withLandedTexts,
  withSentTexts,
  withSettingsTextDraft,
} from "./settingsTextDrafts.ts";

type Drafts = SettingsTextDrafts<"prefix">;

it("keeps typed text after a save that reached only some environments", () => {
  const drafts = withSettingsTextDraft<"prefix">({}, "a,b", "prefix", {
    text: "feat/",
    over: "t3",
  });
  const patchOver = (targetsKey: string, prefix: string | null) =>
    readSettingsTextDrafts(drafts, targetsKey, { prefix }).patch;

  expect(patchOver("a,b", "t3")).toEqual({ prefix: "feat/" });
  expect(patchOver("a,b", null)).toEqual({ prefix: "feat/" });
  expect(patchOver("a,b", "feat/")).toEqual({});
  expect(patchOver("a,b", "someone-else")).toEqual({});
  expect(patchOver("a", "t3")).toEqual({});
});

it("keeps text typed while saves run, whether they fail or not, and forgets a saved text", () => {
  const type = (drafts: Drafts, text: string, over: string) =>
    withSettingsTextDraft(drafts, "a", "prefix", { text, over });
  const patchOver = (drafts: Drafts, prefix: string) =>
    readSettingsTextDrafts(drafts, "a", { prefix }).patch;
  const land = (drafts: Drafts, sent: Drafts) =>
    forgetLandedTexts(withLandedTexts(drafts, "a", sent, { prefix: "feat/" }), "a", {
      prefix: "feat/",
    });

  // The field shows each value on its way, so the next edit replaces that one.
  const first = type({}, "feat/", "t3");
  const second = type(first, "fix/", "feat/");
  const third = type(second, "chore/", "fix/");
  expect(patchOver(third, "t3")).toEqual({ prefix: "chore/" });
  // A save the server has not reported yet still shows the old value; its late report is ours.
  const sent = withSentTexts(type({}, "feat/", "t3"), "a", { prefix: "feat/" });
  expect(patchOver(type(sent, "fix/", "t3"), "feat/")).toEqual({ prefix: "fix/" });
  expect(patchOver(land(second, first), "feat/")).toEqual({ prefix: "fix/" });
  // Another device puts the old value back; leaving the page must not send the text again.
  expect(patchOver(land(first, first), "t3")).toEqual({});
});

it("never saves a text again over a newer edit, save or reset of the same environment", () => {
  type Keys = "prefix" | "folder";
  const saved = { prefix: "t3", folder: "" };
  const type = (drafts: SettingsTextDrafts<Keys>, targetsKey: string, key: Keys, text: string) =>
    withSettingsTextDraft(drafts, targetsKey, key, { text, over: saved[key] });
  const patchFor = (drafts: SettingsTextDrafts<Keys>, targetsKey: string) =>
    readSettingsTextDrafts(drafts, targetsKey, saved).patch;

  const both = type(type({}, "a,b", "prefix", "feat/"), "a,b", "folder", "/work");
  const edited = type(type(both, "c", "prefix", "docs/"), "a", "prefix", "fix/");
  expect(patchFor(edited, "a,b")).toEqual({ folder: "/work" });
  expect(patchFor(edited, "c")).toEqual({ prefix: "docs/" });

  const reset = discardTextDrafts(edited, "b,a");
  expect(["a", "a,b", "c"].map((key) => patchFor(reset, key))).toEqual([
    {},
    {},
    { prefix: "docs/" },
  ]);

  // The save lands while "a" is shown, where another field is then edited.
  const landed = withLandedTexts(both, "a,b", both, { prefix: "feat/", folder: "/work" });
  const shown = forgetLandedTexts(type(landed, "a", "folder", "/other"), "a", saved);
  expect(patchFor(shown, "a,b")).toEqual({});
  expect(patchFor(shown, "a")).toEqual({ folder: "/other" });
});
