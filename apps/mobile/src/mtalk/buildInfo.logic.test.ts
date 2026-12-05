import { expect, it } from "vite-plus/test";
import { mobileBuildLabel, mobileVersionWithCommit } from "./buildInfo.logic.ts";

it("distinguishes installed commits and source builds in About and connection metadata", () => {
  const extra = { mtalkBuild: { commit: "abcdef1234567890", builtAt: "2026-12-05T12:00:00Z" } };
  expect(mobileBuildLabel(extra, false)).toEqual({
    commit: "abcdef123456",
    builtAt: extra.mtalkBuild.builtAt,
  });
  expect(mobileBuildLabel(extra, true)).toEqual({ commit: "dev", builtAt: null });
  expect(mobileBuildLabel(undefined, false)).toEqual({ commit: "dev", builtAt: null });
  expect(mobileVersionWithCommit("0.0.1", mobileBuildLabel(extra, false).commit)).toBe(
    "0.0.1 (abcdef123456)",
  );
});
