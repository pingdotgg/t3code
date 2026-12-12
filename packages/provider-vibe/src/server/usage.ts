import type { VibeAppServerClient } from "@t3tools/vibe-app-server/client";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  EMPTY_TOTALS,
  tokenCount,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { VibeSettings } from "../settings.ts";
import { resolveVibeInstanceEnvironment, withVibeAppServerClient } from "./appServerSupport.ts";

const SCAN_DEADLINE_MS = 19_000;

// Vibe pins this model to a revision the rate table does not list.
const vibeRateModel = (model: string) =>
  model === "mistral-large-4-0-3" ? "mistral/mistral-large-4-0" : model;

export const readVibeUsage = Effect.fn("VibeUsage.read")(function* (
  client: VibeAppServerClient,
  sinceMs: number,
  deadlineMs?: number,
) {
  const deadline = deadlineMs ?? (yield* Clock.currentTimeMillis) + SCAN_DEADLINE_MS;
  const records: UsageRecord[] = [];
  const sessions = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let partial = false;
  // A session without a model pin runs Vibe's default model.
  const defaultModel = yield* Effect.cached(
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      client.configRead().pipe(
        Effect.map((config) => {
          const alias = config.defaultModelAlias?.trim();
          return config.models?.find((entry) => entry.alias === alias)?.name.trim() || alias;
        }),
        Effect.timeout(Math.max(0, Math.min(2_000, deadline - now))),
        Effect.orElseSucceed(() => undefined),
      ),
    ),
  );
  do {
    const remaining = Math.max(0, deadline - (yield* Clock.currentTimeMillis));
    const listed = yield* client
      .sessionList({ cursor, limit: 100, includeArchived: true })
      .pipe(Effect.timeout(remaining), Effect.result);
    if (listed._tag === "Failure") {
      if (cursor === null) return yield* listed.failure;
      partial = true;
      break;
    }
    const page: Effect.Success<ReturnType<typeof client.sessionList>> = listed.success;
    const pageRecords = yield* Effect.forEach(
      page.items,
      Effect.fnUntraced(function* (session) {
        const timestampMs = session.updatedAt;
        if (timestampMs === undefined || timestampMs < sinceMs || sessions.has(session.id)) return;
        sessions.add(session.id);
        const usage = session.tokenUsage;
        const input = tokenCount(usage?.inputTokens);
        const cached = Math.min(input, tokenCount(usage?.cachedInputTokens ?? usage?.cachedTokens));
        const output = tokenCount(usage?.outputTokens);
        if (input + output === 0) return;
        // Vibe's list omits model pins. Read only the details of sessions with billable usage.
        let model = session.model?.trim();
        if (!model) {
          const lookupBudget = Math.min(2_000, deadline - (yield* Clock.currentTimeMillis));
          if (lookupBudget > 0) {
            model = yield* client
              .sessionRead({ sessionId: session.id, history: null, turns: null })
              .pipe(
                Effect.timeout(lookupBudget),
                Effect.flatMap(({ state }) => {
                  const pinned = state.session.model?.trim();
                  return pinned ? Effect.succeed(pinned) : defaultModel;
                }),
                Effect.orElseSucceed(() => undefined),
              );
          }
        }
        if (!model) partial = true;
        return {
          provider: "vibe",
          timestampMs,
          model: model || "vibe-unknown",
          ...(model && vibeRateModel(model) !== model ? { rateModel: vibeRateModel(model) } : {}),
          sessionId: session.id,
          totals: {
            ...EMPTY_TOTALS,
            uncachedInputTokens: input - cached,
            cachedInputTokens: cached,
            outputTokens: output,
          },
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: `vibe:${session.id}`,
        } satisfies UsageRecord;
      }),
      { concurrency: 4 },
    );
    records.push(...pageRecords.filter((record) => record !== undefined));
    // Vibe ranks sessions by bumpedAt, while usage is attributed to updatedAt.
    cursor = page.nextCursor ?? null;
    if (cursor !== null) {
      if (cursors.has(cursor)) {
        partial = true;
        break;
      }
      cursors.add(cursor);
    }
  } while (cursor !== null);
  return { records, partial };
});

export type VibeUsageEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path;

export const vibeUsageReader: ProviderUsageReader<VibeSettings, VibeUsageEnv> = {
  kind: "scan",
  provider: "vibe",
  resolveEnvironment: resolveVibeInstanceEnvironment,
  rateModel: vibeRateModel,
  scan: Effect.fn("VibeUsage.scan")(function* ({ instances, windowStartMs, retentionCutoffMs }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const cwd = yield* HostProcess.WorkingDirectory;
    const homes = new Map<string, Array<(typeof instances)[number]>>();
    for (const instance of instances) {
      const userHome = instance.environment.HOME || instance.environment.USERPROFILE || home;
      const vibeHome = instance.environment.VIBE_HOME?.trim();
      const dir = path.join(
        vibeHome
          ? path.resolve(cwd, expandHomePath(vibeHome, userHome))
          : path.join(userHome, ".vibe"),
        "logs",
        "session",
      );
      const canonical = yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir));
      homes.set(canonical, [...(homes.get(canonical) ?? []), instance]);
    }

    return yield* Effect.forEach(
      homes,
      ([dir, candidates]) =>
        Effect.gen(function* () {
          if (
            !candidates.some((instance) => instance.configured) &&
            !(yield* fileSystem.exists(dir).pipe(Effect.orElseSucceed(() => false)))
          ) {
            return { dir, files: null };
          }
          // Instances sharing a home report the same sessions, so the first that answers is enough.
          return yield* Effect.firstSuccessOf(
            candidates.map((instance) =>
              // Set before the app server starts, so pages already read are returned as partial
              // before the timeout below discards them. Stopping the process is not timed.
              Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
                Effect.scoped(
                  withVibeAppServerClient(
                    { settings: instance.config, environment: instance.environment, cwd },
                    (client) =>
                      readVibeUsage(
                        client,
                        Math.max(windowStartMs, retentionCutoffMs),
                        startedAt + SCAN_DEADLINE_MS,
                      ),
                  ).pipe(Effect.timeout("20 seconds")),
                ),
              ),
            ),
          ).pipe(
            Effect.map(({ records, partial }) => ({
              dir,
              files: [{ path: path.join(dir, "session-usage"), records }],
              status: partial ? ("partial" as const) : ("ok" as const),
              ...(partial ? { message: "Some Vibe session usage could not be read." } : {}),
            })),
            Effect.orElseSucceed(() => ({
              dir,
              status: "failed" as const,
              message: "Vibe session usage could not be read.",
              files: [],
            })),
          );
        }),
      { concurrency: 2 },
    );
  }),
};
