import { expect, it } from "vite-plus/test";

import {
  discardTextDrafts,
  readSettingsTextDrafts,
  type SettingsTextDrafts,
  showSettingsTextDrafts,
  withLandedTexts,
  withSentTexts,
  withSettingsTextDraft,
} from "./settingsTextDrafts.ts";

type Drafts = SettingsTextDrafts<"prefix">;

it("keeps typed text after a save that reached only some environments", () => {
  const drafts = withSettingsTextDraft<"prefix">({ targetsKey: "a,b", texts: {} }, "prefix", {
    text: "feat/",
    over: "t3",
  });
  const patchOver = (targetsKey: string, prefix: string | null) => {
    const saved = { prefix };
    return readSettingsTextDrafts(showSettingsTextDrafts(drafts, targetsKey, saved), saved).patch;
  };

  expect(patchOver("a,b", "t3")).toEqual({ prefix: "feat/" });
  expect(patchOver("a,b", null)).toEqual({ prefix: "feat/" });
  expect(patchOver("a,b", "feat/")).toEqual({});
  expect(patchOver("a,b", "someone-else")).toEqual({});
  expect(patchOver("a", "t3")).toEqual({});
});

it("keeps text typed while saves run, whether they fail or not, and forgets a saved text", () => {
  const none: Drafts = { targetsKey: "a", texts: {} };
  const type = (drafts: Drafts, text: string, over: string) =>
    withSettingsTextDraft(drafts, "prefix", { text, over });
  const patchOver = (drafts: Drafts, prefix: string) =>
    readSettingsTextDrafts(drafts, { prefix }).patch;
  const land = (drafts: Drafts, sent: Drafts) =>
    showSettingsTextDrafts(withLandedTexts(drafts, sent, { prefix: "feat/" }), "a", {
      prefix: "feat/",
    });

  // The field shows each value on its way, so the next edit replaces that one.
  const first = type(none, "feat/", "t3");
  const second = type(first, "fix/", "feat/");
  const third = type(second, "chore/", "fix/");
  expect(patchOver(third, "t3")).toEqual({ prefix: "chore/" });
  // A save the server has not reported yet still shows the old value; its late report is ours.
  const sent = withSentTexts(first, { prefix: "feat/" });
  expect(patchOver(type(sent, "fix/", "t3"), "feat/")).toEqual({ prefix: "fix/" });
  expect(patchOver(land(second, first), "feat/")).toEqual({ prefix: "fix/" });
  // Another device puts the old value back; leaving the page must not send the text again.
  expect(patchOver(land(first, first), "t3")).toEqual({});
});

it("never saves a text again over a newer edit, save or reset of the same environment", () => {
  type Keys = "prefix" | "folder";
  const saved = { prefix: "t3", folder: "" };
  const show = (drafts: SettingsTextDrafts<Keys>, targetsKey: string) =>
    showSettingsTextDrafts(drafts, targetsKey, saved);
  const type = (drafts: SettingsTextDrafts<Keys>, targetsKey: string, key: Keys, text: string) =>
    withSettingsTextDraft(show(drafts, targetsKey), key, { text, over: saved[key] });
  const patchFor = (drafts: SettingsTextDrafts<Keys>, targetsKey: string) =>
    readSettingsTextDrafts(show(drafts, targetsKey), saved).patch;

  const none: SettingsTextDrafts<Keys> = { targetsKey: "a,b", texts: {} };
  const both = type(type(none, "a,b", "prefix", "feat/"), "a,b", "folder", "/work");
  const edited = type(type(both, "c", "prefix", "docs/"), "a", "prefix", "fix/");
  expect(patchFor(edited, "a,b")).toEqual({ folder: "/work" });
  expect(patchFor(edited, "c")).toEqual({ prefix: "docs/" });

  const reset = discardTextDrafts(show(edited, "b,a"));
  expect(["a", "a,b", "c"].map((key) => patchFor(reset, key))).toEqual([
    {},
    {},
    { prefix: "docs/" },
  ]);

  // The save lands before or after "a" is shown, where another field is then edited.
  const patch = { prefix: "feat/", folder: "/work" };
  for (const landed of [
    type(withLandedTexts(both, both, patch), "a", "folder", "/other"),
    withLandedTexts(type(both, "a", "folder", "/other"), both, patch),
  ]) {
    expect(patchFor(landed, "a,b")).toEqual({});
    expect(patchFor(landed, "a")).toEqual({ folder: "/other" });
  }
});
