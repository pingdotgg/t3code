import type { ServerSettings, UsageHostChoice } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

export interface UsageHostReport {
  readonly mtalkUsageHost: UsageHostChoice | null;
  readonly mtalkUsageHostWritable: boolean;
}

export function usageHostConfigUpdates<E, R>(
  changes: Stream.Stream<UsageHostReport>,
  initial: { readonly mtalkUsageHost?: unknown; readonly mtalkUsageHostWritable?: boolean },
  settings: Effect.Effect<ServerSettings, E, R>,
) {
  return Stream.concat(
    Stream.succeed({
      mtalkUsageHost: initial.mtalkUsageHost ?? null,
      mtalkUsageHostWritable: initial.mtalkUsageHostWritable ?? false,
    }),
    changes,
  ).pipe(
    Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
    Stream.drop(1),
    Stream.mapEffect((report) =>
      settings.pipe(
        Effect.map((settings) => ({
          version: 1 as const,
          type: "settingsUpdated" as const,
          payload: { settings, ...report },
        })),
      ),
    ),
  );
}
