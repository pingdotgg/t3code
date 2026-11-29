import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ServerSettings, ServerSettingsPatch } from "./settings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);

it("kinSessionCarry is on when settings leave it out", () => {
  expect(decodeServerSettings({}).kinSessionCarry).toBe(true);
});

it("an explicit false stays off", () => {
  const saved = encodeServerSettings(decodeServerSettings({ kinSessionCarry: false }));
  expect(decodeServerSettings(saved).kinSessionCarry).toBe(false);
});

it("defaults Claude instructions to the first block and round-trips explicit placement", () => {
  expect(decodeServerSettings({}).kinInstructionPlacement).toBe("first_block");
  for (const kinInstructionPlacement of ["first_block", "system"] as const) {
    const patch = decodeServerSettingsPatch({ kinInstructionPlacement });
    expect(patch).toEqual({ kinInstructionPlacement });
    const saved = encodeServerSettings(decodeServerSettings(patch));
    expect(decodeServerSettings(saved).kinInstructionPlacement).toBe(kinInstructionPlacement);
  }
});

it("defaults upkeep on and accepts bounded compaction patches", () => {
  expect(decodeServerSettings({})).toMatchObject({
    kinSessionUpkeep: true,
    kinSessionCompactAtTokens: 500_000,
  });
  expect(
    decodeServerSettingsPatch({
      kinSessionCarry: true,
      kinSessionUpkeep: true,
      kinSessionCompactAtTokens: 1,
    }),
  ).toEqual({
    kinSessionCarry: true,
    kinSessionUpkeep: true,
    kinSessionCompactAtTokens: 100_000,
  });
  expect(
    decodeServerSettings(encodeServerSettings(decodeServerSettings({ kinSessionUpkeep: false })))
      .kinSessionUpkeep,
  ).toBe(false);
  expect(
    decodeServerSettings({ kinSessionCompactAtTokens: 900_000 }).kinSessionCompactAtTokens,
  ).toBe(800_000);
});

it("keeps progress updates by default and round-trips the switch that clears them", () => {
  expect(decodeServerSettings({}).kinClearUpdatesAfterReply).toBe(false);
  expect(decodeServerSettingsPatch({ kinClearUpdatesAfterReply: true })).toEqual({
    kinClearUpdatesAfterReply: true,
  });
  const saved = encodeServerSettings(decodeServerSettings({ kinClearUpdatesAfterReply: true }));
  expect(decodeServerSettings(saved).kinClearUpdatesAfterReply).toBe(true);
});
