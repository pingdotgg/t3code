import { expect, it } from "vite-plus/test";

import {
  discardTextDrafts,
  readSettingsTextDrafts,
  type SettingsTextDrafts,
  showSettingsTextDrafts,
  withSentTexts,
  withSettingsTextDraft,
  withSettledTexts,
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
  const patch = { prefix: "feat/" };
  const land = (drafts: Drafts) =>
    showSettingsTextDrafts(withSettledTexts(drafts, "a", patch, true), "a", patch);

  // The field shows each value on its way, so the next edit replaces that one.
  const first = type(none, "feat/", "t3");
  const second = type(first, "fix/", "feat/");
  const third = type(second, "chore/", "fix/");
  expect(patchOver(third, "t3")).toEqual({ prefix: "chore/" });
  // A save the server has not reported yet still shows the old value; its late report is ours.
  const sent = withSentTexts(first, patch);
  expect(patchOver(type(sent, "fix/", "t3"), "feat/")).toEqual({ prefix: "fix/" });
  expect(patchOver(land(type(sent, "fix/", "t3")), "feat/")).toEqual({ prefix: "fix/" });
  // Another device puts the old value back; leaving the page must not send the text again.
  expect(patchOver(land(sent), "t3")).toEqual({});
});

it("sends nothing another selection holds over a newer save, a reset or an undone edit", () => {
  type Keys = "prefix" | "folder";
  type Held = SettingsTextDrafts<Keys>;
  const saved = { prefix: "t3", folder: "" };
  const none: Held = { targetsKey: "a,b", texts: {} };
  const show = (drafts: Held, targetsKey: string) =>
    showSettingsTextDrafts(drafts, targetsKey, saved);
  const type = (drafts: Held, targetsKey: string, key: Keys, text: string) =>
    withSettingsTextDraft(show(drafts, targetsKey), key, { text, over: saved[key] });
  const patchFor = (drafts: Held, targetsKey: string, now: Record<Keys, string | null> = saved) =>
    readSettingsTextDrafts(showSettingsTextDrafts(drafts, targetsKey, now), now).patch;
  const fail = (drafts: Held, patch: Partial<Record<Keys, string>>) =>
    withSettledTexts(withSentTexts(drafts, patch), drafts.targetsKey, patch, false);

  const typed = type(type(none, "a,b", "prefix", "feat/"), "a,b", "folder", "/work");
  const both = { prefix: "feat/", folder: "/work" };
  const failed = fail(typed, both);
  const edited = fail(type(failed, "c", "prefix", "docs/"), { prefix: "docs/" });
  const newer = withSentTexts(type(edited, "a", "prefix", "fix/"), { prefix: "fix/" });
  expect(patchFor(newer, "a,b")).toEqual({ folder: "/work" });
  expect(patchFor(newer, "c")).toEqual({ prefix: "docs/" });

  const reset = discardTextDrafts(show(newer, "b,a"));
  expect(["a", "a,b", "c"].map((key) => patchFor(reset, key))).toEqual([
    {},
    {},
    { prefix: "docs/" },
  ]);

  // The save lands before or after "a" is shown, where another field is then edited.
  const sent = withSentTexts(typed, both);
  for (const landed of [
    type(withSettledTexts(sent, "a,b", both, true), "a", "folder", "/other"),
    withSettledTexts(type(sent, "a", "folder", "/other"), "a,b", both, true),
  ]) {
    expect(patchFor(landed, "a,b")).toEqual({});
    expect(patchFor(landed, "a")).toEqual({ folder: "/other" });
  }

  // Typed back to the saved value: no edit, even once "a" and "b" differ.
  const mixed = { prefix: null, folder: "" };
  const undo = (drafts: Held) => type(drafts, "a,b", "prefix", "t3");
  expect(patchFor(show(undo(type(none, "a,b", "prefix", "t3x")), "c"), "a,b", mixed)).toEqual({});
  // After a save went out it is one, unless that save fails.
  const out = { prefix: "t3x" };
  const left = show(undo(withSentTexts(type(none, "a,b", "prefix", "t3x"), out)), "c");
  const after = (done: boolean) => withSettledTexts(left, "a,b", out, done);
  expect(patchFor(after(true), "a,b", { prefix: "t3x", folder: "" })).toEqual({ prefix: "t3" });
  expect(patchFor(after(false), "a,b", mixed)).toEqual({});
  expect(
    patchFor(show(undo(fail(type(none, "a,b", "prefix", "t3x"), out)), "c"), "a,b", mixed),
  ).toEqual({});
});
