import { cursorRateModel } from "@t3tools/provider-cursor/server/accountUsage";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import { museUsageReader } from "@t3tools/provider-muse/server/usage";
import { openCodeUsageReader } from "@t3tools/provider-opencode/server/usage";
import { piUsageReader } from "@t3tools/provider-pi/server/usage";
import type {
  AnyProviderDriver,
  ProviderDriver,
  ProviderUsageReaderEnv,
} from "@t3tools/provider-core/server/driver";
import type { ProviderUsageReader } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";

import {
  LazyAntigravityDriver,
  LazyCodexDriver,
  LazyCursorDriver,
  LazyMuseDriver,
  LazyOpenCodeDriver,
  LazyPiDriver,
  type BuiltInDriversEnv,
} from "../provider/builtInDrivers.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import { ClaudeDriver } from "../provider/Drivers/ClaudeDriver.ts";
import { codexUsageReader } from "../provider/Drivers/codexUsage.ts";

function withUsage<Config, R, UsageR>(
  driver: ProviderDriver<Config, R, never>,
  usage: ProviderUsageReader<Config, UsageR>,
): ProviderDriver<Config, R, UsageR> {
  return { ...driver, usage };
}

const CodexUsageDriver = withUsage(LazyCodexDriver, codexUsageReader);

const CursorUsageDriver = withUsage(LazyCursorDriver, {
  kind: "scan",
  provider: "cursor",
  rateModel: cursorRateModel,
  scan: ({ instances, windowStartMs, retentionCutoffMs, awaitRefresh }) =>
    CursorUsageAccounts.CursorUsageAccounts.pipe(
      Effect.flatMap((accounts) =>
        accounts.scan({
          instances,
          windowStartMs,
          retentionCutoffMs,
          awaitRefresh,
        }),
      ),
    ),
});

const OpenCodeUsageDriver = withUsage(LazyOpenCodeDriver, openCodeUsageReader);

const AntigravityUsageDriver = withUsage(
  LazyAntigravityDriver,
  AntigravityUsage.antigravityUsageReader,
);

const PiUsageDriver = withUsage(LazyPiDriver, piUsageReader);

const MuseUsageDriver = withUsage(LazyMuseDriver, museUsageReader);

export type BuiltInUsageReadersEnv =
  | ProviderUsageReaderEnv<typeof ClaudeDriver>
  | ProviderUsageReaderEnv<typeof CodexUsageDriver>
  | ProviderUsageReaderEnv<typeof OpenCodeUsageDriver>
  | ProviderUsageReaderEnv<typeof AntigravityUsageDriver>
  | ProviderUsageReaderEnv<typeof CursorUsageDriver>
  | ProviderUsageReaderEnv<typeof PiUsageDriver>
  | ProviderUsageReaderEnv<typeof MuseUsageDriver>;

/** Order matters: aggregation keeps the first duplicate record. */
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [
  ClaudeDriver,
  CodexUsageDriver,
  PiUsageDriver,
  OpenCodeUsageDriver,
  MuseUsageDriver,
  AntigravityUsageDriver,
  CursorUsageDriver,
];
