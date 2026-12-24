import { expect, it } from "vite-plus/test";

import {
  readSettingsTextDrafts,
  settleSettingsTextDrafts,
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

it("keeps text typed during a save that fails, and forgets a saved text", () => {
  const sent = withSettingsTextDraft<"prefix">(null, "a", "prefix", { text: "feat/", over: "t3" });
  const patch = { prefix: "feat/" };
  // The field shows the value on its way, so a later edit replaces that one.
  const edited = withSettingsTextDraft(sent, "a", "prefix", { text: "fix/", over: "feat/" });
  const patchOver = (drafts: typeof sent | null, prefix: string) =>
    readSettingsTextDrafts(drafts, "a", { prefix }).patch;

  const failed = settleSettingsTextDrafts(edited, sent, patch, false);
  expect(patchOver(failed, "t3")).toEqual({ prefix: "fix/" });
  // Another device puts the old value back; leaving the page must not send the text again.
  const saved = settleSettingsTextDrafts(sent, sent, patch, true);
  expect(patchOver(saved, "t3")).toEqual({});
});
