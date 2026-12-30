import { expect, it } from "vite-plus/test";

import {
  forgetSavedTextDrafts,
  readSettingsTextDrafts,
  withSentTexts,
  withSettingsTextDraft,
} from "./settingsTextDrafts.ts";

it("keeps typed text after a save that reached only some environments", () => {
  const drafts = withSettingsTextDraft<"prefix">(null, "a,b", "prefix", {
    text: "feat/",
    over: "dume",
  });
  const patchOver = (targetsKey: string, prefix: string | null) =>
    readSettingsTextDrafts(drafts, targetsKey, { prefix }).patch;

  expect(patchOver("a,b", "dume")).toEqual({ prefix: "feat/" });
  expect(patchOver("a,b", null)).toEqual({ prefix: "feat/" });
  expect(patchOver("a,b", "feat/")).toEqual({});
  expect(patchOver("a,b", "someone-else")).toEqual({});
  expect(patchOver("a", "dume")).toEqual({});
});

it("keeps text typed while saves run, whether they fail or not, and forgets a saved text", () => {
  type Drafts = Parameters<typeof withSettingsTextDraft<"prefix">>[0];
  const type = (drafts: Drafts, text: string, over: string) =>
    withSettingsTextDraft(drafts, "a", "prefix", { text, over });
  const patchOver = (drafts: Drafts, prefix: string) =>
    readSettingsTextDrafts(drafts, "a", { prefix }).patch;

  // The field shows each value on its way, so the next edit replaces that one.
  const first = type(null, "feat/", "dume");
  const second = type(first, "fix/", "feat/");
  const third = type(second, "chore/", "fix/");
  expect(patchOver(third, "dume")).toEqual({ prefix: "chore/" });
  // A save the server has not reported yet still shows the old value; its late report is ours.
  const late = type(
    withSentTexts(type(null, "feat/", "dume"), { prefix: "feat/" }),
    "fix/",
    "dume",
  );
  expect(patchOver(late, "feat/")).toEqual({ prefix: "fix/" });
  const saved = forgetSavedTextDrafts(second, first, { prefix: "feat/" });
  expect(patchOver(saved, "feat/")).toEqual({ prefix: "fix/" });
  // Another device puts the old value back; leaving the page must not send the text again.
  expect(patchOver(forgetSavedTextDrafts(first, first, { prefix: "feat/" }), "dume")).toEqual({});
});
