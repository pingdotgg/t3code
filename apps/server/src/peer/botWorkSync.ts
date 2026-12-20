import {
  BotPeerWorkSnapshot,
  botThreadId,
  type BotDigest,
  type BotSyncedAgentGroup,
  type BotSyncedCodingAgent,
  type BotSyncedPullRequest,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as BotTokenUsage from "../orchestration-v2/BotTokenUsage.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as Documents from "./botDocuments.ts";

const MAX_SYNCED_CODING_AGENTS = 200;
const MAX_WORK_SNAPSHOT_BYTES = 512 * 1024;
const MAX_STORED_PEER_SNAPSHOTS = 4;
const SNAPSHOT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PEER_WORK_FILE = "bot-peer-work.json";

const PeerWorkStoreFile = Schema.Struct({
  version: Schema.Literal(1),
  snapshots: Schema.Array(BotPeerWorkSnapshot),
});
type PeerWorkStoreFile = typeof PeerWorkStoreFile.Type;

const decodeStore = Schema.decodeUnknownEffect(Schema.fromJsonString(PeerWorkStoreFile));
const encodeStore = Schema.encodeEffect(Schema.fromJsonString(PeerWorkStoreFile));
const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(BotPeerWorkSnapshot));

interface CandidateThreadRow {
  readonly thread_id: ThreadId;
  readonly project_title: string | null;
}

interface SubagentExportRow {
  readonly subagent_id: string;
  readonly child_thread_id: ThreadId | null;
  readonly origin: string;
  readonly status: string;
  readonly title: string | null;
  readonly model: string | null;
  readonly executed_model: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly updated_at: string;
  readonly remote_environment_id: EnvironmentId | null;
  readonly remote_thread_id: ThreadId | null;
  readonly remote_label: string | null;
  readonly remote_title: string | null;
}

const ACTIVE_SUBAGENT_STATUSES = new Set([
  "pending",
  "running",
  "waiting",
  "starting",
  "preparing",
]);

function sanitizeText(raw: string | null | undefined, fallback: string, maxLength: number): string {
  const trimmed = (raw ?? "").replace(/\s+/g, " ").trim();
  if (trimmed.length === 0 || Documents.sensitive(trimmed)) {
    return fallback.slice(0, maxLength);
  }
  return trimmed.slice(0, maxLength);
}

function sanitizeOptionalText(raw: string | null | undefined, maxLength: number): string | null {
  const trimmed = (raw ?? "").replace(/\s+/g, " ").trim();
  if (trimmed.length === 0 || Documents.sensitive(trimmed)) return null;
  return trimmed.slice(0, maxLength);
}

function isoOfUtc(value: DateTime.Utc | null | undefined): string | null {
  return value == null ? null : DateTime.formatIso(value);
}

function currentPullRequestOf(shell: OrchestrationV2ThreadShell): BotSyncedPullRequest | null {
  const links = shell.pullRequests;
  if (!links || links.length === 0) return null;
  const preferred = links.find((link) => link.snapshot?.state === "open") ?? links.at(-1);
  if (!preferred || preferred.snapshot === null) return null;
  return {
    number: preferred.number,
    state: preferred.snapshot.state.slice(0, 32),
    isDraft: preferred.snapshot.isDraft,
  };
}

function classifyShellAgent(shell: OrchestrationV2ThreadShell): {
  readonly group: BotSyncedAgentGroup;
  readonly status: string;
  readonly activityAt: string;
  readonly startedAt: string | null;
  readonly settledAt: string | null;
  readonly pullRequest: BotSyncedPullRequest | null;
} {
  const pullRequest = currentPullRequestOf(shell);
  const settled = shell.settledOverride === "settled";
  const settledAt = settled ? isoOfUtc(shell.settledAt) : null;
  const startedAt = isoOfUtc(shell.activityRunStartedAt ?? shell.latestRunStartedAt);
  const completedAt = isoOfUtc(shell.latestRunCompletedAt);
  const updatedAt = DateTime.formatIso(shell.updatedAt);

  if (shell.pendingRuntimeRequest !== null) {
    const reqKind =
      shell.pendingRuntimeRequest.kind === "user_input" ||
      shell.pendingRuntimeRequest.kind === "auth_refresh"
        ? "input"
        : "approval";
    return {
      group: "needsYou",
      status: reqKind,
      activityAt: updatedAt,
      startedAt,
      settledAt: null,
      pullRequest,
    };
  }
  if (shell.hasActionableProposedPlan) {
    return {
      group: "needsYou",
      status: "action",
      activityAt: updatedAt,
      startedAt,
      settledAt: null,
      pullRequest,
    };
  }
  if (
    shell.activeRunId !== null ||
    shell.activityRunStatus !== null ||
    shell.status === "preparing" ||
    shell.status === "starting" ||
    shell.status === "running" ||
    shell.status === "waiting"
  ) {
    const status =
      shell.activityRunStatus === "waiting" || shell.status === "waiting"
        ? "waiting"
        : shell.activityRunStatus === "preparing" || shell.status === "preparing"
          ? "preparing"
          : "working";
    return {
      group: "running",
      status,
      activityAt: startedAt ?? updatedAt,
      startedAt: startedAt ?? updatedAt,
      settledAt: null,
      pullRequest,
    };
  }
  if (shell.status === "failed") {
    const status = shell.limitRecovery != null ? "limited" : "failed";
    return {
      group: settled ? "settled" : "needsYou",
      status,
      activityAt: settled ? (settledAt ?? completedAt ?? updatedAt) : (completedAt ?? updatedAt),
      startedAt: null,
      settledAt,
      pullRequest,
    };
  }
  if (settled) {
    return {
      group: "settled",
      status: "ready",
      activityAt: settledAt ?? completedAt ?? updatedAt,
      startedAt: null,
      settledAt,
      pullRequest,
    };
  }
  if (pullRequest?.state === "open") {
    return {
      group: "mergeWaiting",
      status: "ready",
      activityAt: completedAt ?? updatedAt,
      startedAt: null,
      settledAt: null,
      pullRequest,
    };
  }
  return {
    group: "finished",
    status: "ready",
    activityAt: completedAt ?? updatedAt,
    startedAt: null,
    settledAt: null,
    pullRequest,
  };
}

function snapshotContentHash(
  payload: Omit<BotPeerWorkSnapshot, "capturedAt" | "contentHash">,
): BotDigest {
  return Documents.digest(JSON.stringify(payload));
}

const trimSnapshotToBudget = Effect.fn("BotWorkSync.trimSnapshotToBudget")(function* (
  snapshot: BotPeerWorkSnapshot,
) {
  let current = snapshot;
  for (;;) {
    const encoded = yield* encodeSnapshot(current).pipe(Effect.orElseSucceed(() => ""));
    if (Buffer.byteLength(encoded) <= MAX_WORK_SNAPSHOT_BYTES) return current;
    if (current.tokenBuckets.length > 60) {
      const nextBuckets = current.tokenBuckets.slice(Math.ceil(current.tokenBuckets.length / 4));
      const usedKeys = new Set(nextBuckets.map((bucket) => bucket.itemKey));
      usedKeys.add("main");
      const nextItems = current.tokenItems.filter((item) => usedKeys.has(item.key));
      const body = {
        version: 1 as const,
        sourceEnvironmentId: current.sourceEnvironmentId,
        sourceMachineLabel: current.sourceMachineLabel,
        agents: current.agents,
        tokenItems: nextItems,
        tokenBuckets: nextBuckets,
        pricing: current.pricing,
      };
      current = {
        ...body,
        capturedAt: current.capturedAt,
        contentHash: snapshotContentHash(body),
      };
      continue;
    }
    if (current.agents.length > 20) {
      const nextAgents = current.agents.slice(0, Math.floor(current.agents.length * 0.75));
      const body = {
        version: 1 as const,
        sourceEnvironmentId: current.sourceEnvironmentId,
        sourceMachineLabel: current.sourceMachineLabel,
        agents: nextAgents,
        tokenItems: current.tokenItems,
        tokenBuckets: current.tokenBuckets,
        pricing: current.pricing,
      };
      current = {
        ...body,
        capturedAt: current.capturedAt,
        contentHash: snapshotContentHash(body),
      };
      continue;
    }
    return current;
  }
});

/**
 * Exports lightweight coding-session and finished-turn token metadata for this machine's bot.
 * Never exports conversation text, prompts, filesystem paths, secrets, or session IDs.
 */
export const exportLocalBotWorkSnapshot = Effect.fn("BotWorkSync.exportLocal")(function* (input: {
  readonly id: EnvironmentId;
  readonly label: string | null;
}) {
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sqlOpt)) return null;
  const sql = sqlOpt.value;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const usageOpt = yield* Effect.serviceOption(UsageService.UsageService);
  const priceTurns: UsageService.UsageService["Service"]["priceTurns"] = Option.isSome(usageOpt)
    ? usageOpt.value.priceTurns
    : (turns) =>
        Effect.succeed({
          costsUsd: turns.map(() => null),
          status: "unavailable" as const,
        });

  const now = yield* DateTime.now;
  const nowIso = DateTime.formatIso(now);
  const cutoffIso = DateTime.formatIso(DateTime.subtract(now, { days: 30 }));
  const localBotThreadId = botThreadId(input.id);
  const botShell = yield* store.getThreadShell(localBotThreadId);
  const botGroupId = botShell?.group?.id ?? null;
  const machineLabel = sanitizeOptionalText(input.label, 120);

  const { launchedRows, subagentRows } = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const launchedRows =
          botGroupId === null
            ? ([] as ReadonlyArray<CandidateThreadRow>)
            : yield* sql<CandidateThreadRow>`
                SELECT t.thread_id, p.title AS project_title
                FROM orchestration_v2_projection_threads t
                LEFT JOIN projection_projects p ON p.project_id = t.project_id
                WHERE t.deleted_at IS NULL
                  AND t.archived_at IS NULL
                  AND json_valid(t.payload_json)
                  AND json_extract(t.payload_json, '$.group.id') = ${botGroupId}
                  AND json_extract(t.payload_json, '$.createdBy') = 'agent'
                  AND json_extract(t.payload_json, '$.creationSource') = 'mcp'
                  AND COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
                  AND json_extract(t.payload_json, '$.delegatedFrom') IS NULL
                ORDER BY t.updated_at DESC
                LIMIT ${MAX_SYNCED_CODING_AGENTS}
              `;

        const subagentRows = yield* sql<SubagentExportRow>`
          SELECT
            s.subagent_id,
            s.child_thread_id,
            s.origin,
            s.status,
            json_extract(s.payload_json, '$.title') AS title,
            json_extract(s.payload_json, '$.model') AS model,
            json_extract(s.payload_json, '$.executedModel') AS executed_model,
            s.started_at,
            s.completed_at,
            s.updated_at,
            json_extract(s.payload_json, '$.remoteChild.environmentId') AS remote_environment_id,
            json_extract(s.payload_json, '$.remoteChild.threadId') AS remote_thread_id,
            json_extract(s.payload_json, '$.remoteChild.label') AS remote_label,
            json_extract(s.payload_json, '$.remoteChild.title') AS remote_title
          FROM orchestration_v2_projection_subagents s
          WHERE s.thread_id = ${localBotThreadId}
          ORDER BY s.updated_at DESC, s.subagent_id DESC
          LIMIT ${MAX_SYNCED_CODING_AGENTS}
        `;
        return { launchedRows, subagentRows };
      }),
    )
    .pipe(NodeSqliteClient.readOnly);

  const agents: BotSyncedCodingAgent[] = [];
  const seenAgentKeys = new Set<string>();

  for (const row of launchedRows) {
    const shell = yield* store.getThreadShell(row.thread_id);
    if (!shell || shell.deletedAt !== null || shell.archivedAt !== null) continue;
    const classified = classifyShellAgent(shell);
    if (classified.group === "settled" && classified.activityAt < cutoffIso) continue;
    const key = `thread:${input.id}:${shell.id}`.slice(0, 160);
    if (seenAgentKeys.has(key)) continue;
    seenAgentKeys.add(key);
    agents.push({
      kind: "thread",
      key,
      environmentId: input.id,
      machineLabel,
      threadId: shell.id,
      subagentId: null,
      title: sanitizeText(shell.title, "Thread", 200),
      projectTitle: sanitizeOptionalText(row.project_title, 120),
      model: sanitizeOptionalText(shell.modelSelection.model, 120),
      group: classified.group,
      status: classified.status,
      pullRequest: classified.pullRequest,
      activityAt: classified.activityAt,
      startedAt: classified.startedAt,
      settledAt: classified.settledAt,
    });
  }

  // Deduplicate repeated delegations for the same child or remote thread (newest row wins).
  const seenSubagentTargetKeys = new Set<string>();
  for (const row of subagentRows) {
    const targetKey =
      row.child_thread_id !== null
        ? `local:${row.child_thread_id}`
        : row.remote_environment_id !== null && row.remote_thread_id !== null
          ? `remote:${row.remote_environment_id}:${row.remote_thread_id}`
          : `native:${row.subagent_id}`;
    if (seenSubagentTargetKeys.has(targetKey)) continue;
    seenSubagentTargetKeys.add(targetKey);

    if (row.child_thread_id !== null) {
      const childShell = yield* store.getThreadShell(row.child_thread_id);
      if (childShell && (childShell.deletedAt !== null || childShell.archivedAt !== null)) {
        continue;
      }
      const classified = childShell ? classifyShellAgent(childShell) : null;
      const active = ACTIVE_SUBAGENT_STATUSES.has(row.status) || classified?.group === "running";
      const asksUser =
        classified?.group === "needsYou" && childShell?.pendingRuntimeRequest != null;
      const settled = !active && !asksUser && childShell?.settledOverride === "settled";
      const settledAt = settled ? isoOfUtc(childShell?.settledAt) : null;
      const group: BotSyncedAgentGroup = asksUser
        ? "needsYou"
        : active
          ? "running"
          : settled
            ? "settled"
            : "finished";
      const activityAt =
        group === "settled"
          ? (settledAt ?? row.completed_at ?? row.updated_at)
          : active
            ? (row.started_at ?? classified?.startedAt ?? row.updated_at)
            : (row.completed_at ?? row.updated_at);
      if (group === "settled" && activityAt < cutoffIso) continue;
      const key = `task:${input.id}:${row.child_thread_id}`.slice(0, 160);
      if (seenAgentKeys.has(key)) continue;
      seenAgentKeys.add(key);
      agents.push({
        kind: "task",
        key,
        environmentId: input.id,
        machineLabel,
        threadId: row.child_thread_id,
        subagentId: row.subagent_id.slice(0, 120),
        title: sanitizeText(childShell?.title ?? row.title, "Delegated task", 200),
        projectTitle: null,
        model: sanitizeOptionalText(
          row.executed_model ?? row.model ?? childShell?.modelSelection.model,
          120,
        ),
        group,
        status: (classified?.status ?? row.status).slice(0, 40),
        pullRequest: classified?.pullRequest ?? null,
        activityAt,
        startedAt: row.started_at ?? classified?.startedAt ?? null,
        settledAt,
      });
      continue;
    }

    const active = ACTIVE_SUBAGENT_STATUSES.has(row.status);
    const group: BotSyncedAgentGroup = active ? "running" : "finished";
    const activityAt = active
      ? (row.started_at ?? row.updated_at)
      : (row.completed_at ?? row.updated_at);
    if (!active && activityAt < cutoffIso) continue;
    const remoteEnvId = row.remote_environment_id;
    const remoteThreadId = row.remote_thread_id;
    const key =
      remoteEnvId !== null && remoteThreadId !== null
        ? `task:${input.id}:remote:${remoteEnvId}:${remoteThreadId}`.slice(0, 160)
        : `task:${input.id}:${row.subagent_id}`.slice(0, 160);
    if (seenAgentKeys.has(key)) continue;
    seenAgentKeys.add(key);
    agents.push({
      kind: "task",
      key,
      environmentId: remoteEnvId ?? input.id,
      machineLabel:
        remoteEnvId !== null ? sanitizeOptionalText(row.remote_label, 120) : machineLabel,
      threadId: remoteThreadId,
      subagentId: row.subagent_id.slice(0, 120),
      title: sanitizeText(row.remote_title ?? row.title, "Delegated task", 200),
      projectTitle: null,
      model: sanitizeOptionalText(row.executed_model ?? row.model, 120),
      group,
      status: row.status.slice(0, 40),
      pullRequest: null,
      activityAt,
      startedAt: row.started_at,
      settledAt: null,
    });
  }

  // Keep all unsettled agents first, then newest settled agents, capped to MAX_SYNCED_CODING_AGENTS.
  const boundedAgents = agents
    .toSorted((left, right) => {
      const leftSettled = left.group === "settled" ? 1 : 0;
      const rightSettled = right.group === "settled" ? 1 : 0;
      if (leftSettled !== rightSettled) return leftSettled - rightSettled;
      return right.activityAt.localeCompare(left.activityAt) || left.key.localeCompare(right.key);
    })
    .slice(0, MAX_SYNCED_CODING_AGENTS);

  const tokenSummary = yield* BotTokenUsage.readFinishedBuckets(
    {
      threadId: localBotThreadId,
      sanitizeTitle: (title, fallback) => sanitizeText(title, fallback, 200),
    },
    priceTurns,
  ).pipe(Effect.provideService(SqlClient.SqlClient, sql));

  const body = {
    version: 1 as const,
    sourceEnvironmentId: input.id,
    sourceMachineLabel: machineLabel,
    agents: boundedAgents,
    tokenItems: tokenSummary.items,
    tokenBuckets: tokenSummary.buckets,
    pricing: tokenSummary.pricing,
  };
  const snapshot: BotPeerWorkSnapshot = {
    ...body,
    capturedAt: nowIso,
    contentHash: snapshotContentHash(body),
  };
  return yield* trimSnapshotToBudget(snapshot);
});

const loadStore = Effect.fn("BotWorkSync.loadStore")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, PEER_WORK_FILE);
  if (!(yield* fs.exists(filePath))) {
    return { version: 1 as const, snapshots: [] } satisfies PeerWorkStoreFile;
  }
  const raw = yield* fs.readFileString(filePath);
  return yield* decodeStore(raw).pipe(
    Effect.orElseSucceed(
      () => ({ version: 1 as const, snapshots: [] }) satisfies PeerWorkStoreFile,
    ),
  );
});

export const listPeerWorkSnapshots = Effect.fn("BotWorkSync.listPeerSnapshots")(function* (
  stateDir: string,
) {
  const store = yield* loadStore(stateDir);
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  return store.snapshots.filter((snapshot) => {
    const capturedMs = Date.parse(snapshot.capturedAt);
    return Number.isFinite(capturedMs) && nowMs - capturedMs <= SNAPSHOT_RETENTION_MS;
  });
});

export const getPeerWorkHash = Effect.fn("BotWorkSync.getPeerHash")(function* (
  stateDir: string,
  peerEnvironmentId: EnvironmentId,
) {
  const snapshots = yield* listPeerWorkSnapshots(stateDir);
  return (
    snapshots.find((snapshot) => snapshot.sourceEnvironmentId === peerEnvironmentId)?.contentHash ??
    null
  );
});

/** Validates and atomically persists one peer's lightweight coding/token snapshot. */
export const savePeerWorkSnapshot = Effect.fn("BotWorkSync.savePeerSnapshot")(function* (
  stateDir: string,
  expectedSourceEnvironmentId: EnvironmentId,
  snapshot: BotPeerWorkSnapshot,
) {
  if (snapshot.sourceEnvironmentId !== expectedSourceEnvironmentId) return false;
  const encoded = yield* encodeSnapshot(snapshot).pipe(Effect.orElseSucceed(() => null));
  if (encoded === null || Buffer.byteLength(encoded) > MAX_WORK_SNAPSHOT_BYTES) return false;

  const current = yield* listPeerWorkSnapshots(stateDir);
  const others = current.filter(
    (entry) => entry.sourceEnvironmentId !== expectedSourceEnvironmentId,
  );
  const nextSnapshots = [snapshot, ...others]
    .toSorted((left, right) => right.capturedAt.localeCompare(left.capturedAt))
    .slice(0, MAX_STORED_PEER_SNAPSHOTS);

  const path = yield* Path.Path;
  const filePath = path.join(stateDir, PEER_WORK_FILE);
  const contents = yield* encodeStore({ version: 1, snapshots: nextSnapshots });
  yield* writeFileStringAtomically({ filePath, contents });
  return true;
});

export const removePeerWorkSnapshots = Effect.fn("BotWorkSync.removePeerSnapshots")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, PEER_WORK_FILE);
  if (yield* fs.exists(filePath)) {
    yield* fs.remove(filePath).pipe(Effect.ignore);
  }
});
