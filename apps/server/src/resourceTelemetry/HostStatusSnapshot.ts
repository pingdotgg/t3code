import { ThreadId, UsageDay } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Config from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as HostResources from "./HostResources.ts";

const TIME_ZONE = "Europe/Sofia";
const REPORT_INTERVAL = "60 seconds";
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

const issueBranch = (branch: string | null): string | null =>
  branch?.startsWith("agent/issue-") ? branch.replace(/-try2$/, "") : null;
const dayFormat = new Intl.DateTimeFormat("sv-SE", { timeZone: TIME_ZONE });
const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

interface ReportThread {
  readonly projectId: string;
  readonly branch: string | null;
  readonly status: string;
  readonly worktreePath: string | null;
  readonly pendingRuntimeRequest: unknown;
}

export function selectFactoryThreads<T extends ReportThread>(
  threads: readonly T[],
  present: ReadonlySet<string>,
) {
  const retained = new Set<string>();
  for (const thread of threads) {
    const branch = issueBranch(thread.branch);
    if (
      branch &&
      (!TERMINAL_STATUSES.has(thread.status) ||
        thread.pendingRuntimeRequest !== null ||
        (thread.worktreePath !== null && present.has(thread.worktreePath)))
    ) {
      retained.add(`${thread.projectId}/${branch}`);
    }
  }
  const omitted = new Set<string>();
  const selected = threads.filter((thread) => {
    if (!TERMINAL_STATUSES.has(thread.status) || thread.pendingRuntimeRequest !== null) {
      return true;
    }
    const branch = issueBranch(thread.branch);
    if (branch === null) return false;
    const key = `${thread.projectId}/${branch}`;
    // Keep both attempts together. An unsuccessful new attempt can mask an earlier one.
    if (retained.has(key)) return true;
    omitted.add(key);
    return false;
  });
  return { selected, omittedIssueBranches: [...omitted] };
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const config = yield* Config.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const reportJob =
      platform === "linux"
        ? path.join(home, ".config", "systemd", "user", "caria-host-status.service")
        : path.join(home, "Library", "LaunchAgents", "com.caria.host-status.plist");
    if (!(yield* fs.exists(reportJob).pipe(Effect.orElseSucceed(() => false)))) return;
    const sql = yield* SqlClient.SqlClient;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const usage = yield* UsageService.UsageService;
    const host = yield* HostResources.HostResources;

    const readShell = Effect.fn("HostStatusSnapshot.readShell")(function* () {
      // Factory can still pair an older attempt with a registered worktree.
      const ids = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE archived_at IS NULL AND deleted_at IS NULL
          AND json_extract(payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
          AND (json_extract(payload_json, '$.branch') GLOB 'agent/issue-*'
            OR json_extract(payload_json, '$.branch') GLOB 'supervisor/*'
            OR title GLOB 'spec: ?*')
      `.pipe(NodeSqliteClient.readOnly);
      const projectShells = yield* projects.listShells();
      const threadShells =
        ids.length === 0
          ? []
          : yield* threads
              .readShellSnapshot({
                location: "active",
                threadIds: ids.map(({ thread_id }) => ThreadId.make(thread_id)),
              })
              .pipe(
                Effect.flatten,
                Effect.map((snapshot) => snapshot.threads),
              );
      const paths = new Set(
        threadShells.flatMap((thread) =>
          TERMINAL_STATUSES.has(thread.status) && issueBranch(thread.branch) && thread.worktreePath
            ? [thread.worktreePath]
            : [],
        ),
      );
      const present = new Set(
        yield* Effect.filter(
          paths,
          (worktree) => fs.exists(worktree).pipe(Effect.orElseSucceed(() => true)),
          { concurrency: 16 },
        ),
      );
      const { selected, omittedIssueBranches } = selectFactoryThreads(threadShells, present);
      return {
        projects: projectShells.map(({ id, workspaceRoot }) => ({ id, workspaceRoot })),
        omittedIssueBranches,
        threads: selected.map((thread) => ({
          id: thread.id,
          projectId: thread.projectId,
          title: thread.title,
          status: thread.status,
          branch: thread.branch,
          worktreePath: thread.worktreePath,
          createdAt: DateTime.formatIso(thread.createdAt),
          updatedAt: DateTime.formatIso(thread.updatedAt),
          modelSelection: { model: thread.modelSelection.model },
          pendingRuntimeRequest: thread.pendingRuntimeRequest !== null,
          lineage: { relationshipToParent: thread.lineage.relationshipToParent },
        })),
      };
    });
    const readUsage = Effect.fn("HostStatusSnapshot.readUsage")(function* (
      threadIds: readonly ThreadId[],
    ) {
      const day = UsageDay.make(dayFormat.format(yield* Clock.currentTimeMillis));
      const summary =
        threadIds.length === 0
          ? null
          : yield* usage.readSummary(
              {
                sinceDay: day,
                untilDay: day,
                timeZone: TIME_ZONE,
                includeThreadUsage: true,
              },
              threadIds,
            );
      return {
        day,
        summary: {
          readAt: summary?.readAt ?? DateTime.formatIso(yield* DateTime.now),
          threadUsage:
            summary?.threadUsage?.map(({ threadId, costUsd, totals }) => ({
              threadId,
              costUsd,
              totals,
            })) ?? [],
          threadContexts:
            summary?.threadContexts?.map(({ threadId, updatedAt, usage }) => ({
              threadId,
              updatedAt,
              usage: { usedTokens: usage.usedTokens, maxTokens: usage.maxTokens },
            })) ?? [],
        },
      };
    });
    const readPressure = Effect.gen(function* () {
      const observation = yield* host.observe;
      const refreshedProviders = (yield* providers.getProviders)
        .filter(({ driver }) => ["claudeAgent", "codex", "antigravity"].includes(driver))
        .map(({ instanceId, driver, enabled, status, auth, models, usageLimits }) => ({
          instanceId,
          driver,
          enabled,
          status,
          auth: { status: auth.status },
          models: driver === "antigravity" ? models.map(({ slug }) => ({ slug })) : [],
          usageLimits: usageLimits && {
            checkedAt: usageLimits.checkedAt,
            windows: usageLimits.windows.map(({ id, kind, usedPercent, resetsAt }) => ({
              id,
              kind,
              usedPercent,
              resetsAt,
            })),
            resetCredits: usageLimits.resetCredits && {
              availableCount: usageLimits.resetCredits.availableCount,
              nextExpiresAt: usageLimits.resetCredits.nextExpiresAt,
            },
          },
        }));
      return { version: 1, ...observation, config: { providers: refreshedProviders } };
    });
    const latestPressure = yield* Ref.make<Effect.Success<typeof readPressure> | null>(null);

    const writeSnapshot = Effect.fnUntraced(function* (name: string, snapshot: unknown) {
      // The rename lets a reader see a whole snapshot while the next one is being written.
      const bytes = yield* encodeSnapshot(snapshot);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* fs.makeTempDirectoryScoped({
            directory: config.stateDir,
            prefix: "host-status-",
          });
          const staged = path.join(directory, "snapshot");
          yield* fs.writeFileString(staged, bytes, { mode: 0o600 });
          yield* fs.rename(staged, path.join(config.stateDir, name));
        }),
      );
    });

    const publishPressure = Effect.fn("HostStatusSnapshot.publishPressure")(function* () {
      const snapshot = yield* readPressure;
      yield* Ref.set(latestPressure, snapshot);
      yield* writeSnapshot("host-pressure-v1.json", snapshot);
    });

    const publish = Effect.fn("HostStatusSnapshot.publish")(function* () {
      const pressure = (yield* Ref.get(latestPressure)) ?? (yield* readPressure);
      const startedAt = yield* Clock.currentTimeMillis;
      const shell = yield* readShell().pipe(Effect.orElseSucceed(() => undefined));
      const shellReadAt = yield* Clock.currentTimeMillis;
      const latestUsage = shell
        ? yield* readUsage(shell.threads.map(({ id }) => id)).pipe(Effect.orElseSucceed(() => null))
        : null;
      const reportedAt = yield* Clock.currentTimeMillis;
      yield* writeSnapshot("host-status-v1.json", {
        ...pressure,
        reportedAt,
        shell,
        usage: latestUsage,
        timings: {
          shellMs: shellReadAt - startedAt,
          usageMs: reportedAt - shellReadAt,
        },
      });
    });

    yield* publishPressure().pipe(
      Effect.ignore,
      Effect.repeat(Schedule.spaced(HostResources.HOST_SAMPLE_INTERVAL)),
      Effect.forkScoped,
    );
    yield* publish().pipe(
      Effect.ignore,
      Effect.repeat(Schedule.spaced(REPORT_INTERVAL)),
      Effect.forkScoped,
    );
  }),
);
