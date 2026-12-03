import { expect, it } from "vite-plus/test";

import { compactMenuBranchLabel } from "./ThreadGitControls.logic";

it("keeps emoji whole at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("feature/abc😀-long-branch-name-😀-for-menus")).toBe(
    "feature/abc…-for-menus",
  );
});

it.each([
  [
    "ZWJ sequence at the head cut",
    "a".repeat(10) + "\u{1f469}\u200d\u{1f4bb}" + "z".repeat(20),
    "aaaaaaaaaa…zzzzzzzzzzz",
  ],
  ["skin tone at the tail cut", "a".repeat(20) + "👍🏽" + "z".repeat(9), "aaaaaaaaaaaa…zzzzzzzzz"],
])("omits a split emoji: %s", (_description, branch, expected) => {
  expect(compactMenuBranchLabel(branch)).toBe(expected);
});

it("keeps flag emoji whole at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("feature/ab🇺🇸-12345678901234567890")).toBe(
    "feature/ab…01234567890",
  );
  expect(compactMenuBranchLabel("feature/12345678901234567890-🇺🇸123456789")).toBe(
    "feature/1234…123456789",
  );
  expect(compactMenuBranchLabel("feature/12345678901234567890-🇺🇸\u{1D165}1234567")).toBe(
    "feature/1234…1234567",
  );
});

it("keeps combining marks with their letter at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("t3/परीक्षणशाखाबदलावनयापेजसंपादकमनक")).toBe("t3/परीक्षणशा…जसंपादकमनक");
  expect(compactMenuBranchLabel("t3/abcdefghe\u0301-ijklmnopqrstuvwxyz")).toBe(
    "t3/abcdefgh…pqrstuvwxyz",
  );
  expect(compactMenuBranchLabel("t3/abcdefgha\u0302\u0309\u0301pqrstuvwxy")).toBe(
    "t3/abcdefgh…pqrstuvwxy",
  );
});

it("omits split Indic conjuncts at both cuts of a long branch name", () => {
  for (const conjunct of ["क्ष", "ক্ষ", "ൻ്റ"]) {
    expect(compactMenuBranchLabel("a".repeat(10) + conjunct + "z".repeat(20)), conjunct).toBe(
      "aaaaaaaaaa…zzzzzzzzzzz",
    );
    expect(compactMenuBranchLabel("a".repeat(20) + conjunct + "z".repeat(10)), conjunct).toBe(
      "aaaaaaaaaaaa…zzzzzzzzzz",
    );
  }
});

it("omits split Indic conjuncts with their attached Malayalam dot reph", () => {
  expect(compactMenuBranchLabel("a".repeat(11) + "ൎക്ത" + "z".repeat(10))).toBe(
    "aaaaaaaaaaa…zzzzzzzzzz",
  );
});

it("honors a ZWNJ break inside a long Indic branch name", () => {
  const separatedLetters = "क्\u200cष";
  expect(compactMenuBranchLabel("a".repeat(9) + separatedLetters + "z".repeat(20))).toBe(
    "aaaaaaaaaक्\u200c…zzzzzzzzzzz",
  );
  expect(compactMenuBranchLabel("a".repeat(20) + separatedLetters + "z".repeat(10))).toBe(
    "aaaaaaaaaaaa…षzzzzzzzzzz",
  );
});
