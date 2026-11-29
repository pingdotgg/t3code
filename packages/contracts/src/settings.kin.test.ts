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

it("defaults upkeep off and accepts bounded compaction patches", () => {
  expect(decodeServerSettings({})).toMatchObject({
    kinSessionUpkeep: false,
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
