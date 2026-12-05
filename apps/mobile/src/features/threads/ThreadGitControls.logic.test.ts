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
  [
    "Devanagari conjunct at the head cut",
    "a".repeat(10) + "क्ष" + "z".repeat(20),
    "aaaaaaaaaa…zzzzzzzzzzz",
  ],
  [
    "Bengali conjunct at the tail cut",
    "a".repeat(20) + "ক্ষ" + "z".repeat(10),
    "aaaaaaaaaaaa…zzzzzzzzzz",
  ],
  [
    "Malayalam chillu conjunct at the head cut",
    "a".repeat(10) + "ൻ്റ" + "z".repeat(20),
    "aaaaaaaaaa…zzzzzzzzzzz",
  ],
  [
    "Malayalam dot reph before a conjunct",
    "a".repeat(11) + "ൎക്ത" + "z".repeat(10),
    "aaaaaaaaaaa…zzzzzzzzzz",
  ],
  [
    "ZWNJ breaking a conjunct at the head cut",
    "a".repeat(9) + "क्\u200cष" + "z".repeat(20),
    "aaaaaaaaaक्\u200c…zzzzzzzzzzz",
  ],
])("omits a split character sequence: %s", (_description, branch, expected) => {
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
