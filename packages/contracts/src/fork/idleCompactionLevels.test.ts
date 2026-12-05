import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { idleCompactionOf } from "../orchestrationV2.ts";
import { AntigravitySettings } from "../settings.ts";
import {
  ANTIGRAVITY_AUTO_COMPACT_WINDOW_DEFAULT,
  AUTO_WINDOW_COMPACTION_ID_PREFIX,
  parseAntigravityAutoCompactWindow,
} from "./idleCompactionLevels.ts";

const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);

describe("Antigravity auto-compact window", () => {
  it("defaults autoCompactWindow to empty string and accepts 0 or 100,000..1,000,000", () => {
    expect(Option.getOrUndefined(decodeAntigravitySettings({}))?.autoCompactWindow).toBe("");
    for (const valid of ["", "0", "100000", "256000", "999999", "1000000", " 300000 "]) {
      expect(
        Option.getOrUndefined(decodeAntigravitySettings({ autoCompactWindow: valid }))
          ?.autoCompactWindow,
      ).toBe(valid.trim());
    }
    for (const invalid of ["00", "1", "50000", "99999", "1000001", "256k", "-1", "256000.5"]) {
      expect(Option.isNone(decodeAntigravitySettings({ autoCompactWindow: invalid }))).toBe(true);
    }
  });

  it("parses unset or invalid as 256,000, 0 as disabled, and in-range integers as themselves", () => {
    expect(parseAntigravityAutoCompactWindow("")).toBe(ANTIGRAVITY_AUTO_COMPACT_WINDOW_DEFAULT);
    expect(parseAntigravityAutoCompactWindow("   ")).toBe(ANTIGRAVITY_AUTO_COMPACT_WINDOW_DEFAULT);
    expect(parseAntigravityAutoCompactWindow("0")).toBeNull();
    expect(parseAntigravityAutoCompactWindow(" 0 ")).toBeNull();
    expect(parseAntigravityAutoCompactWindow("100000")).toBe(100_000);
    expect(parseAntigravityAutoCompactWindow("256000")).toBe(256_000);
    expect(parseAntigravityAutoCompactWindow("1000000")).toBe(1_000_000);
    for (const invalid of ["00", "50000", "99999", "1000001", "256k"]) {
      expect(parseAntigravityAutoCompactWindow(invalid)).toBe(
        ANTIGRAVITY_AUTO_COMPACT_WINDOW_DEFAULT,
      );
    }
  });

  it("identifies autoWindow compaction messages while preserving the wire marker", () => {
    expect(
      idleCompactionOf({
        id: `${AUTO_WINDOW_COMPACTION_ID_PREFIX}thread-1:run-1`,
        role: "user",
        text: "/compact",
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        idleCompaction: "beforeCacheExpires",
      }),
    ).toBe("autoWindow");
  });
});
