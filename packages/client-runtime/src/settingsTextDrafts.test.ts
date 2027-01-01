import { expect, it } from "vite-plus/test";

import {
  discardSettingsTextDrafts,
  forgetSavedTextDrafts,
  readSettingsTextDrafts,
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
  const late = type(
    withSentTexts(type(null, "feat/", "t3"), "a", { prefix: "feat/" }),
    "fix/",
    "t3",
  );
  expect(patchOver(late, "feat/")).toEqual({ prefix: "fix/" });
  const saved = forgetSavedTextDrafts(second, "a", first, { prefix: "feat/" });
  expect(patchOver(saved, "feat/")).toEqual({ prefix: "fix/" });
  // Another device puts the old value back; leaving the page must not send the text again.
  expect(patchOver(forgetSavedTextDrafts(first, "a", first, { prefix: "feat/" }), "t3")).toEqual(
    {},
  );
});

it("keeps text of other selections until an edit or reset reaches one of their targets", () => {
  type Drafts = Parameters<typeof withSettingsTextDraft<"prefix" | "folder">>[0];
  const type = (drafts: Drafts, targetsKey: string, key: "prefix" | "folder", text: string) =>
    withSettingsTextDraft(drafts, targetsKey, key, { text, over: "t3" });
  const textIn = (drafts: Drafts, targetsKey: string, key: "prefix" | "folder" = "prefix") =>
    readSettingsTextDrafts(drafts, targetsKey, { prefix: null, folder: null }).typed(key);

  const drafts = type(
    type(type(null, "a,b", "folder", "~/w"), "a,b", "prefix", "old/"),
    "c",
    "prefix",
    "fix/",
  );
  expect(textIn(drafts, "a,b")).toBe("old/");
  const newer = type(drafts, "b", "prefix", "new/");
  expect(textIn(newer, "a,b")).toBeNull();
  expect(textIn(newer, "a,b", "folder")).toBe("~/w");
  expect(textIn(newer, "c")).toBe("fix/");

  const reset = discardSettingsTextDrafts(drafts, "a");
  expect(textIn(reset, "a,b")).toBeNull();
  expect(textIn(reset, "a,b", "folder")).toBeNull();
  expect(textIn(reset, "c")).toBe("fix/");
});
