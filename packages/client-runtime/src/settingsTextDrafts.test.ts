import { expect, it } from "vite-plus/test";

import {
  forgetSavedSelectionTexts,
  forgetSavedTextDrafts,
  putSettingsTextDrafts,
  readSettingsTextDrafts,
  type SettingsTextDraftsBySelection,
  settingsTextDraftsFor,
  typeSettingsText,
  withSentTexts,
  withSettingsTextDraft,
} from "./settingsTextDrafts.ts";

it("keeps typed text after a save that reached only some environments", () => {
  const drafts = withSettingsTextDraft<"prefix">(null, "a,b", "prefix", {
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
  type Drafts = Parameters<typeof withSettingsTextDraft<"prefix">>[0];
  const type = (drafts: Drafts, text: string, over: string) =>
    withSettingsTextDraft(drafts, "a", "prefix", { text, over });
  const patchOver = (drafts: Drafts, prefix: string) =>
    readSettingsTextDrafts(drafts, "a", { prefix }).patch;

  // The field shows each value on its way, so the next edit replaces that one.
  const first = type(null, "feat/", "t3");
  const second = type(first, "fix/", "feat/");
  const third = type(second, "chore/", "fix/");
  expect(patchOver(third, "t3")).toEqual({ prefix: "chore/" });
  // A save the server has not reported yet still shows the old value; its late report is ours.
  const late = type(withSentTexts(type(null, "feat/", "t3"), { prefix: "feat/" }), "fix/", "t3");
  expect(patchOver(late, "feat/")).toEqual({ prefix: "fix/" });
  const saved = forgetSavedTextDrafts(second, first, { prefix: "feat/" });
  expect(patchOver(saved, "feat/")).toEqual({ prefix: "fix/" });
  // Another device puts the old value back; leaving the page must not send the text again.
  expect(patchOver(forgetSavedTextDrafts(first, first, { prefix: "feat/" }), "t3")).toEqual({});
});

// regression: #70677 a save that fails after typing for another selection keeps its text
it("sets a left selection's texts aside until their save lands", () => {
  const none: SettingsTextDraftsBySelection<"prefix"> = { current: null, left: {} };
  const type = (all: typeof none, targetsKey: string, text: string) =>
    typeSettingsText(all, targetsKey, "prefix", { text, over: "t3" });
  const sent = withSentTexts(settingsTextDraftsFor(type(none, "a", "feat/"), "a")!, {
    prefix: "feat/",
  });
  const elsewhere = type(putSettingsTextDrafts(none, sent), "b", "fix/");

  // Typing on in one selection keeps no second copy.
  expect(type(type(none, "a", "f"), "a", "feat/").left).toEqual({});
  expect(settingsTextDraftsFor(elsewhere, "a")).toBe(sent);
  expect(settingsTextDraftsFor(elsewhere, "b")?.texts.prefix?.text).toBe("fix/");
  // The next edit of the first selection goes on from its text, and swaps the two.
  const back = type(elsewhere, "a", "feat/x");
  expect(back.current?.texts.prefix).toEqual({ text: "feat/x", over: ["t3", "feat/"] });
  expect(Object.keys(back.left)).toEqual(["b"]);
  // Saved texts are not kept, or a later visit would offer to save them over a newer value.
  expect(forgetSavedSelectionTexts(elsewhere, sent, { prefix: "feat/" }).left).toEqual({});
  const saved = forgetSavedSelectionTexts(putSettingsTextDrafts(none, sent), sent, {
    prefix: "feat/",
  });
  expect(type(saved, "b", "fix/").left).toEqual({});
});
