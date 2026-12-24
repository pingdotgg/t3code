import {
  type EnvironmentId,
  IsoDateTime,
  type MessageId,
  EnvironmentId as EnvironmentIdSchema,
  NonNegativeInt,
  ProjectId,
  ThreadId as ThreadIdSchema,
  type ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  SandboxOperationError,
  type SandboxSearchSessionsInput,
  type SandboxSearchSessionsResult,
  type SandboxShowSessionInput,
  type SandboxShowSessionResult,
  type SandboxStoredSession,
  type SandboxSyncSessionsInput,
  type SandboxSyncSessionsResult,
} from "@t3tools/contracts/sandbox";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { callControlPlane } from "@t3tools/shared/sandbox/controlPlane";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { type McpInvocationScope, threadLinkFor } from "../mcp/McpInvocationContext.ts";
import {
  budgetTimelineItems,
  DEFAULT_THREAD_ITEM_MAX_CHARS,
  DEFAULT_THREAD_LIST_LIMIT,
  DEFAULT_THREAD_READ_LIMIT,
  DEFAULT_THREAD_RUN_LIMIT,
  listItemFromShell,
  sliceStoredTimelineItem,
  THREAD_READ_TRUNCATED_NOTE,
  threadDetail,
  threadRun,
  timelineItem,
} from "../mcp/threadMcpProjection.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { fromControlPlanePromise } from "../sandbox/SandboxControlPlane.ts";
import { resolveSbxBinary } from "./resolveSbxBinary.ts";
import { forkParked } from "../serverActivation.ts";

const SHARED_EXPORT_MAX_THREADS = 200;
const SHARED_TIMELINE_PAGE_LIMIT = 500;
const SHARED_RUN_LIMIT = 50;
const SHARED_TIMELINE_ITEM_MAX_CHARS = 200_000;
const MODE_CACHE_TTL_MS = 30_000;
const EXPORT_DEBOUNCE_DELAY = Duration.millis(500);
const SYNC_DEBOUNCE_DELAY = Duration.seconds(5);
const PERIODIC_SYNC_INTERVAL = Duration.seconds(60);

const IGNORED_DOMAIN_EVENT_TYPES = new Set([
  "thread.visited",
  "thread.visit-recorded",
  "thread.marked-unread",
]);

const DEFAULT_SBX_SESSIONS_DIR = "/var/lib/sbx/knowledge/sessions";
const DEFAULT_SESSION_SEARCH_LIMIT = 20;
const DEFAULT_SESSION_SHOW_MAX_CHARS = 60_000;

type SharedMode =
  | { readonly kind: "direct"; readonly dir: string }
  | { readonly kind: "mirror"; readonly dir: string; readonly binary: string }
  | { readonly kind: "knowledge-dir"; readonly dir: string }
  | { readonly kind: "knowledge-cli"; readonly binary: string }
  | { readonly kind: "disabled" };

interface KnowledgeIndexEntry {
  readonly id: string;
  readonly title: string;
  readonly harness: string;
  readonly sandbox: string;
  readonly person: string;
  readonly updatedAt: string;
  readonly file: string;
  readonly repo?: string;
  readonly branch?: string;
  readonly commit?: string;
}

interface SharedThreadManifestEntry {
  readonly threadId: ThreadId;
  readonly file: string;
  readonly listItem: OrchestratorMcpThreadListItem;
}

interface SharedEnvironmentManifest {
  readonly version: 1;
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly exportedAt: IsoDateTime;
  readonly threads: ReadonlyArray<SharedThreadManifestEntry>;
}

interface SharedThreadRecord {
  readonly version: 1;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly exportedAt: IsoDateTime;
  readonly listItem: OrchestratorMcpThreadListItem;
  readonly detail: OrchestratorMcpThreadDetail;
  readonly recentRuns: ReadonlyArray<OrchestratorMcpThreadRun>;
  readonly totalItems: number;
  readonly hasEarlier: boolean;
  readonly activityItems: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
}

export interface SharedSessionsStatus {
  readonly enabled: boolean;
  readonly backend?: "shared-volume" | "sbx-sessions" | "modal-volume";
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: typeof TrimmedNonEmptyString.Type;
  }>;
}

export class SharedSessionStore extends Context.Service<
  SharedSessionStore,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly getStatus: () => Effect.Effect<SharedSessionsStatus>;
    readonly getCachedStatus: () => Effect.Effect<Option.Option<SharedSessionsStatus>>;
    readonly exportLocalNow: () => Effect.Effect<void>;
    readonly syncNow: (
      input?: SandboxSyncSessionsInput,
    ) => Effect.Effect<SandboxSyncSessionsResult, SandboxOperationError>;
    readonly searchSessions: (
      input: SandboxSearchSessionsInput,
    ) => Effect.Effect<SandboxSearchSessionsResult, SandboxOperationError>;
    readonly showSession: (
      input: SandboxShowSessionInput,
    ) => Effect.Effect<SandboxShowSessionResult, SandboxOperationError>;
    readonly listThreads: (
      scope: McpInvocationScope,
      targetEnvironmentId: EnvironmentId,
      input: OrchestratorMcpThreadListInput,
    ) => Effect.Effect<Option.Option<OrchestratorMcpThreadListResult>, OrchestratorMcpFailure>;
    readonly readThread: (
      scope: McpInvocationScope,
      targetEnvironmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
    ) => Effect.Effect<Option.Option<OrchestratorMcpThreadReadResult>, OrchestratorMcpFailure>;
    readonly findThread: (
      scope: McpInvocationScope,
      input: OrchestratorMcpThreadReadInput,
    ) => Effect.Effect<Option.Option<OrchestratorMcpThreadReadResult>, OrchestratorMcpFailure>;
  }
>()("t3/sharedSessions/SharedSessionStore") {}

function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.startsWith(".") &&
    !segment.includes("/") &&
    !segment.includes("\\")
  );
}

function hashHex12(value: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const combined = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return combined.toString(16).padStart(12, "0").slice(0, 12);
}

function randomHexToken(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function threadFilename(threadId: string): string {
  const stem =
    threadId
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 64) || "thread";
  return `${stem}-${hashHex12(threadId)}.json`;
}

function normalizeLabel(label: string | null | undefined): string | null {
  if (typeof label !== "string") return null;
  const trimmed = label.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isRelevantDomainEvent(event: OrchestrationV2DomainEvent): boolean {
  if (IGNORED_DOMAIN_EVENT_TYPES.has(event.type)) return false;
  return (
    event.type.startsWith("thread.") ||
    event.type.startsWith("run.") ||
    event.type.startsWith("turn-item.") ||
    event.type.startsWith("message.")
  );
}

function isValidManifest(value: unknown): value is SharedEnvironmentManifest {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SharedEnvironmentManifest>;
  return (
    candidate.version === 1 &&
    typeof candidate.environmentId === "string" &&
    isSafePathSegment(candidate.environmentId) &&
    Array.isArray(candidate.threads)
  );
}

function isValidThreadRecord(value: unknown): value is SharedThreadRecord {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SharedThreadRecord>;
  return (
    candidate.version === 1 &&
    typeof candidate.environmentId === "string" &&
    candidate.listItem !== undefined &&
    candidate.detail !== undefined &&
    Array.isArray(candidate.recentRuns) &&
    typeof candidate.totalItems === "number" &&
    Array.isArray(candidate.activityItems)
  );
}

const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isSandboxOperationError = Schema.is(SandboxOperationError);

function parseJsonRecord(text: string): unknown | null {
  return Option.getOrNull(decodeJsonUnknown(text));
}

function parseJsonObjectFromStdout(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const parsed = parseJsonRecord(trimmed.slice(start, end + 1));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

function stringField(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  return typeof value === "string" ? value : "";
}

function optionalStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function parseKnowledgeEntry(raw: unknown): KnowledgeIndexEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = stringField(obj, "id").trim();
  if (!id) return null;
  const title = stringField(obj, "title").trim() || id;
  const repo = optionalStringField(obj, "repo");
  const branch = optionalStringField(obj, "branch");
  const commit = optionalStringField(obj, "commit");
  return {
    id,
    title,
    harness: stringField(obj, "harness"),
    sandbox: stringField(obj, "sandbox"),
    person: stringField(obj, "person"),
    updatedAt: stringField(obj, "updatedAt"),
    file: stringField(obj, "file"),
    ...(repo ? { repo } : {}),
    ...(branch ? { branch } : {}),
    ...(commit ? { commit } : {}),
  };
}

function parseStoredSession(raw: unknown): SandboxStoredSession | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = stringField(obj, "id").trim();
  if (!id) return null;
  const title = stringField(obj, "title").trim() || id;
  const repo = optionalStringField(obj, "repo");
  const branch = optionalStringField(obj, "branch");
  const commit = optionalStringField(obj, "commit");
  const snippet = optionalStringField(obj, "snippet");
  return {
    id,
    title,
    harness: stringField(obj, "harness"),
    sandbox: stringField(obj, "sandbox"),
    person: stringField(obj, "person"),
    updatedAt: stringField(obj, "updatedAt"),
    ...(repo ? { repo } : {}),
    ...(branch ? { branch } : {}),
    ...(commit ? { commit } : {}),
    ...(snippet ? { snippet } : {}),
  };
}

function toStoredSession(entry: KnowledgeIndexEntry, snippet?: string): SandboxStoredSession {
  return {
    id: entry.id,
    title: entry.title,
    harness: entry.harness,
    sandbox: entry.sandbox,
    person: entry.person,
    updatedAt: entry.updatedAt,
    ...(entry.repo ? { repo: entry.repo } : {}),
    ...(entry.branch ? { branch: entry.branch } : {}),
    ...(entry.commit ? { commit: entry.commit } : {}),
    ...(snippet ? { snippet } : {}),
  };
}

export function parseSbxSearchSessionsStdout(stdout: string): Array<SandboxStoredSession> {
  const parsed = parseJsonObjectFromStdout(stdout);
  if (!parsed) return [];
  const rawSessions = Array.isArray(parsed.results)
    ? parsed.results
    : Array.isArray(parsed.sessions)
      ? parsed.sessions
      : [];
  const sessions: Array<SandboxStoredSession> = [];
  for (const item of rawSessions) {
    const parsedSession = parseStoredSession(item);
    if (parsedSession) {
      sessions.push(parsedSession);
    }
  }
  return sessions;
}

export function parseSbxShowSessionStdout(
  stdout: string,
  maxChars: number,
): SandboxShowSessionResult {
  const parsed = parseJsonObjectFromStdout(stdout);
  if (!parsed) {
    return { found: false, session: null, transcript: null, truncated: false };
  }
  const wrapped =
    parsed.session && typeof parsed.session === "object" && !Array.isArray(parsed.session)
      ? (parsed.session as Record<string, unknown>)
      : parsed;
  const session = parseStoredSession(wrapped);
  if (!session) {
    return { found: false, session: null, transcript: null, truncated: false };
  }
  const transcript = stringField(wrapped, "transcript");
  const truncated = wrapped.truncated === true || transcript.length > maxChars;
  return {
    found: true,
    session,
    transcript: transcript.slice(0, maxChars),
    truncated,
  };
}

function storedSessionMatchTier(
  session: SandboxStoredSession,
  lowerQuery: string,
  words: ReadonlyArray<string>,
): number {
  const titleLower = session.title.toLowerCase();
  if (titleLower.includes(lowerQuery)) return 0;
  if (words.length > 1 && words.every((word) => titleLower.includes(word))) return 1;
  const sandboxLower = session.sandbox.toLowerCase();
  if (
    words.some((word) => titleLower.includes(word)) ||
    (sandboxLower.length > 0 && words.every((word) => sandboxLower.includes(word)))
  ) {
    return 2;
  }
  return 3;
}

export function rankAndFilterStoredSessions(
  sessions: ReadonlyArray<SandboxStoredSession>,
  query: string,
  limit: number,
): Array<SandboxStoredSession> {
  const cappedLimit = Math.max(0, limit);
  if (cappedLimit === 0) return [];

  const t3Keys = new Set<string>();
  for (const session of sessions) {
    if (session.harness === "t3") {
      t3Keys.add(`${session.sandbox.toLowerCase()}\0${session.title.trim().toLowerCase()}`);
    }
  }

  const seenIds = new Set<string>();
  const filtered: Array<{ readonly session: SandboxStoredSession; readonly index: number }> = [];
  for (let index = 0; index < sessions.length; index += 1) {
    const session = sessions[index]!;
    if (session.harness !== "t3" && session.title.trim().startsWith("<t3_code_instructions>")) {
      continue;
    }
    if (seenIds.has(session.id)) continue;
    const key = `${session.sandbox.toLowerCase()}\0${session.title.trim().toLowerCase()}`;
    if (session.harness !== "t3" && t3Keys.has(key)) {
      continue;
    }
    seenIds.add(session.id);
    filtered.push({ session, index });
  }

  const lowerQuery = query.trim().toLowerCase();
  if (!lowerQuery) {
    return filtered.slice(0, cappedLimit).map((entry) => entry.session);
  }
  const words = lowerQuery.split(/\s+/).filter(Boolean);
  return filtered
    .map((entry) => ({
      ...entry,
      tier: storedSessionMatchTier(entry.session, lowerQuery, words),
    }))
    .toSorted((left, right) => {
      if (left.tier !== right.tier) return left.tier - right.tier;
      const leftHarnessRank = left.session.harness === "t3" ? 0 : 1;
      const rightHarnessRank = right.session.harness === "t3" ? 0 : 1;
      if (leftHarnessRank !== rightHarnessRank) return leftHarnessRank - rightHarnessRank;
      return left.index - right.index;
    })
    .slice(0, cappedLimit)
    .map((entry) => entry.session);
}

function formatKnowledgeReadResult(
  scope: McpInvocationScope,
  session: SandboxStoredSession,
  transcript: string,
  truncated: boolean,
  maxChars: number,
): OrchestratorMcpThreadReadResult {
  const threadId = ThreadIdSchema.make(session.id);
  const envId = EnvironmentIdSchema.make(
    session.sandbox ? `sbx-session:${session.sandbox}` : "sbx-session",
  );
  const timestamp = IsoDateTime.make(
    session.updatedAt && Number.isFinite(Date.parse(session.updatedAt))
      ? session.updatedAt
      : "1970-01-01T00:00:00.000Z",
  );
  const clipped = transcript.slice(0, maxChars);
  const textTruncated = truncated || transcript.length > maxChars;
  const targetScope = { environmentId: envId, client: scope.client };
  const thread: OrchestratorMcpThreadDetail = {
    threadId,
    projectId: ProjectId.make(session.repo ?? session.sandbox ?? "sbx-sessions"),
    title: session.title,
    link: threadLinkFor(targetScope, threadId, session.title),
    createdBy: "user",
    creationSource: "web",
    status: "idle",
    latestRunId: null,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make(session.harness || "sbx-sessions"),
    model: session.harness || "sbx-sessions",
    runtimeMode: "full-access",
    interactionMode: "default",
    linkedPullRequest: null,
    titleRegeneration: null,
    branch: session.branch ?? null,
    worktreePath: null,
    parentThreadId: null,
    relationshipToParent: null,
    runCount: NonNegativeInt.make(0),
    itemCount: NonNegativeInt.make(1),
    pendingRequestCount: NonNegativeInt.make(0),
    archived: false,
    settled: true,
    settledAt: timestamp,
    snoozed: false,
    snoozedUntil: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  return {
    thread,
    recentRuns: [],
    items: [
      {
        position: NonNegativeInt.make(0),
        visibility: "local",
        sourceThreadId: threadId,
        itemId: TurnItemId.make(`sbx-session:${session.id}`),
        runId: null,
        messageId: null,
        createdBy: "agent",
        creationSource: "web",
        type: "assistant_message",
        status: "completed",
        title: `${session.harness || "session"} · ${session.sandbox || "sandbox"}`,
        text: clipped,
        textTruncated,
        updatedAt: timestamp,
      },
    ],
    nextPosition: NonNegativeInt.make(0),
    hasMore: false,
    earlierPosition: null,
    ...(textTruncated ? { note: THREAD_READ_TRUNCATED_NOTE } : {}),
  };
}

function parseSyncJsonOutput(text: string): {
  readonly ok: boolean;
  readonly uploaded: ReadonlyArray<string>;
  readonly downloaded: ReadonlyArray<string>;
  readonly reloaded: ReadonlyArray<string>;
} | null {
  const obj = parseJsonObjectFromStdout(text);
  if (!obj) return null;
  const stringArray = (value: unknown) =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  return {
    ok: obj.ok !== false,
    uploaded: stringArray(obj.uploaded),
    downloaded: stringArray(obj.downloaded),
    reloaded: stringArray(obj.reloaded),
  };
}

function isSnoozedAt(
  item: Pick<OrchestratorMcpThreadListItem, "snoozed" | "snoozedUntil">,
  nowMs: number,
): boolean {
  if (!item.snoozed) return false;
  if (item.snoozedUntil === null) return false;
  const untilMs = Date.parse(item.snoozedUntil);
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const backgroundPolicy = Option.getOrUndefined(
    yield* Effect.serviceOption(BackgroundPolicy.BackgroundPolicy),
  );

  const exportSemaphore = yield* Semaphore.make(1);
  const syncSemaphore = yield* Semaphore.make(1);
  const modeSemaphore = yield* Semaphore.make(1);
  const findSbxBinary = resolveSbxBinary.pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );
  const cachedModesRef = yield* Ref.make<
    ReadonlyMap<string, { readonly mode: SharedMode; readonly checkedAtMs: number }>
  >(new Map());

  const runBuffered = (
    binary: string,
    args: ReadonlyArray<string>,
    cwd: string | undefined,
    timeout: Duration.Input,
  ): Effect.Effect<
    { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
    SandboxOperationError
  > =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(binary, [...args], {
            ...(cwd ? { cwd } : {}),
            extendEnv: true,
            forceKillAfter: "1 second",
          }),
        );
        let stdout = "";
        let stderr = "";
        const readStdout = child.stdout.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              stdout += chunk;
            }),
          ),
        );
        const readStderr = child.stderr.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              stderr += chunk;
            }),
          ),
        );
        const [exitCode] = yield* Effect.all([child.exitCode, readStdout, readStderr], {
          concurrency: "unbounded",
        });
        return { exitCode, stdout, stderr };
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new SandboxOperationError({
              message: `sbx command timed out: ${args.join(" ")}`,
            }),
          ),
      }),
      Effect.mapError((cause) =>
        isSandboxOperationError(cause)
          ? cause
          : new SandboxOperationError({
              message: `Failed to execute sbx ${args.join(" ")}: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
      ),
    );

  const resolveExistingCwd = (projectCwd?: string): Effect.Effect<string | undefined> => {
    const trimmed = projectCwd?.trim();
    if (!trimmed) return Effect.undefined;
    return fs.stat(trimmed).pipe(
      Effect.map((info) => (info.type === "Directory" ? trimmed : undefined)),
      Effect.orElseSucceed(() => undefined),
    );
  };

  const probeSbxSessionsInfo = (binary: string, cwd?: string): Effect.Effect<boolean> =>
    runBuffered(binary, ["sessions", "info", "--json"], cwd, Duration.seconds(5)).pipe(
      Effect.map((res) => {
        if (res.exitCode !== 0) return false;
        const parsed = parseJsonRecord(res.stdout.trim());
        return Boolean(
          parsed &&
          typeof parsed === "object" &&
          (parsed as { enabled?: unknown }).enabled === true,
        );
      }),
      Effect.orElseSucceed(() => false),
    );

  const probeSbxSessionsCli = (binary: string, cwd?: string): Effect.Effect<boolean> =>
    runBuffered(
      binary,
      ["sessions", "ls", "--limit", "1", "--json"],
      cwd,
      Duration.seconds(5),
    ).pipe(
      Effect.map((res) => {
        if (res.exitCode !== 0) return false;
        const parsed = parseJsonObjectFromStdout(res.stdout);
        return Boolean(parsed && Array.isArray(parsed.sessions));
      }),
      Effect.orElseSucceed(() => false),
    );

  const resolveKnowledgeSessionsDir = Effect.fn("SharedSessionStore.resolveKnowledgeSessionsDir")(
    function* (): Effect.fn.Return<string | null> {
      const configured = yield* Config.String("SBX_SESSIONS_DIR").pipe(
        Config.withDefault(""),
        Effect.orElseSucceed(() => ""),
      );
      const candidate = configured.trim() || DEFAULT_SBX_SESSIONS_DIR;
      const indexExists = yield* fs
        .exists(path.join(candidate, "index.jsonl"))
        .pipe(Effect.orElseSucceed(() => false));
      return indexExists ? candidate : null;
    },
  );

  const probeMode = Effect.fn("SharedSessionStore.probeMode")(function* (
    projectCwd: string | undefined,
  ): Effect.fn.Return<SharedMode> {
    const knowledgeDir = yield* resolveKnowledgeSessionsDir();
    if (knowledgeDir !== null) {
      return { kind: "knowledge-dir", dir: knowledgeDir } satisfies SharedMode;
    }
    const binary = yield* findSbxBinary;
    const cwd = yield* resolveExistingCwd(projectCwd);
    if (binary !== null) {
      const hasKnowledgeCli = yield* probeSbxSessionsCli(binary, cwd);
      if (hasKnowledgeCli) {
        return { kind: "knowledge-cli", binary } satisfies SharedMode;
      }
      const enabled = yield* probeSbxSessionsInfo(binary, cwd);
      if (enabled) {
        return {
          kind: "mirror",
          dir: path.join(config.baseDir, "shared-sessions"),
          binary,
        } satisfies SharedMode;
      }
    }
    return { kind: "disabled" } satisfies SharedMode;
  });

  const resolveMode = Effect.fn("SharedSessionStore.resolveMode")(function* (options?: {
    readonly forceRefresh?: boolean;
    readonly projectCwd?: string;
  }): Effect.fn.Return<SharedMode> {
    const explicitDir = config.sharedSessionsDir?.trim();
    if (explicitDir) {
      return { kind: "direct", dir: explicitDir } satisfies SharedMode;
    }

    const resolvedCwd = options?.projectCwd
      ? yield* resolveExistingCwd(options.projectCwd)
      : undefined;
    const cacheKey = resolvedCwd ?? "";

    if (!options?.forceRefresh) {
      const nowMs = yield* Clock.currentTimeMillis;
      const cached = (yield* Ref.get(cachedModesRef)).get(cacheKey) ?? null;
      if (cached !== null && nowMs - cached.checkedAtMs < MODE_CACHE_TTL_MS) {
        return cached.mode;
      }
    }

    return yield* modeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        if (!options?.forceRefresh) {
          const nowMs = yield* Clock.currentTimeMillis;
          const cached = (yield* Ref.get(cachedModesRef)).get(cacheKey) ?? null;
          if (cached !== null && nowMs - cached.checkedAtMs < MODE_CACHE_TTL_MS) {
            return cached.mode;
          }
        }
        const mode = yield* probeMode(resolvedCwd);
        const checkedAtMs = yield* Clock.currentTimeMillis;
        yield* Ref.update(cachedModesRef, (prev) => {
          const next = new Map(prev);
          if (!next.has(cacheKey) && next.size >= 32) {
            const oldestKey = next.keys().next().value;
            if (oldestKey !== undefined) next.delete(oldestKey);
          }
          next.set(cacheKey, { mode, checkedAtMs });
          return next;
        });
        return mode;
      }),
    );
  });

  const readKnowledgeIndex = Effect.fn("SharedSessionStore.readKnowledgeIndex")(function* (
    dir: string,
  ): Effect.fn.Return<ReadonlyArray<KnowledgeIndexEntry>> {
    const raw = yield* fs
      .readFileString(path.join(dir, "index.jsonl"))
      .pipe(Effect.orElseSucceed(() => null));
    if (raw === null) return [];
    const entries: Array<KnowledgeIndexEntry> = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = parseKnowledgeEntry(parseJsonRecord(trimmed));
      if (parsed) entries.push(parsed);
    }
    return entries;
  });

  const readKnowledgeBody = Effect.fn("SharedSessionStore.readKnowledgeBody")(function* (
    dir: string,
    file: string,
  ): Effect.fn.Return<string> {
    if (!file) return "";
    const resolvedRoot = path.resolve(dir);
    const resolvedTarget = path.resolve(resolvedRoot, file);
    if (
      resolvedTarget !== resolvedRoot &&
      !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
    ) {
      return "";
    }
    return yield* fs.readFileString(resolvedTarget).pipe(Effect.orElseSucceed(() => ""));
  });

  const writeFileAtomic = Effect.fn("SharedSessionStore.writeFileAtomic")(function* (
    targetPath: string,
    contents: string,
  ) {
    const dir = path.dirname(targetPath);
    const base = path.basename(targetPath);
    const token = randomHexToken();
    const tmpPath = path.join(dir, `.${base}.tmp-${token}`);
    yield* fs.writeFileString(tmpPath, contents);
    yield* fs.rename(tmpPath, targetPath);
  });

  const readManifest = Effect.fn("SharedSessionStore.readManifest")(function* (
    dir: string,
    environmentId: EnvironmentId,
  ): Effect.fn.Return<SharedEnvironmentManifest | null> {
    if (!isSafePathSegment(environmentId)) return null;
    const manifestPath = path.join(dir, environmentId, "manifest.json");
    const raw = yield* fs.readFileString(manifestPath).pipe(Effect.orElseSucceed(() => null));
    if (raw === null) return null;
    const parsed = parseJsonRecord(raw);
    return isValidManifest(parsed) ? parsed : null;
  });

  const readThreadFile = Effect.fn("SharedSessionStore.readThreadFile")(function* (
    dir: string,
    environmentId: EnvironmentId,
    file: string,
  ): Effect.fn.Return<SharedThreadRecord | null> {
    if (!isSafePathSegment(environmentId) || !isSafePathSegment(file)) return null;
    const filePath = path.join(dir, environmentId, "threads", file);
    const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));
    if (raw === null) return null;
    const parsed = parseJsonRecord(raw);
    return isValidThreadRecord(parsed) ? parsed : null;
  });

  const listAllManifests = Effect.fn("SharedSessionStore.listAllManifests")(function* (
    dir: string,
  ): Effect.fn.Return<ReadonlyArray<SharedEnvironmentManifest>> {
    const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    const manifests = yield* Effect.forEach(
      entries.filter(isSafePathSegment).toSorted(),
      (entry) => readManifest(dir, entry as EnvironmentId),
      { concurrency: 4 },
    );
    return manifests.filter((manifest): manifest is SharedEnvironmentManifest => manifest !== null);
  });

  const exportThreadRecord = Effect.fn("SharedSessionStore.exportThreadRecord")(function* (
    descriptor: { readonly environmentId: EnvironmentId; readonly label: string | null },
    shell: OrchestrationV2ThreadShell,
    nowMs: number,
    exportedAt: IsoDateTime,
  ) {
    const input = { projectId: shell.projectId, threadId: shell.id };
    const loaded = yield* Effect.all([
      threadManagement.getProjectThreadRecords(input, ["runs", "runtimeRequests"], {
        latestRunLimit: SHARED_RUN_LIMIT,
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        runtimeRequestStatuses: ["pending"],
      }),
      threadManagement.getRunCount(shell.id),
      threadManagement.getTimelinePage(shell.id, {
        beforePosition: Number.POSITIVE_INFINITY,
        limit: SHARED_TIMELINE_PAGE_LIMIT,
        view: "activity",
      }),
    ]).pipe(
      Effect.asSome,
      Effect.catch((cause) =>
        Effect.logDebug("SharedSessionStore skipped thread during export", {
          threadId: shell.id,
          cause,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(loaded)) return null;
    const [records, runCount, timeline] = loaded.value;

    const attemptIds = records.runs.flatMap((run) => run.activeAttemptId ?? []);
    const { providerTurns } = yield* threadManagement
      .getProjectThreadRecords(input, ["providerTurns"], {
        providerTurnAttemptIds: attemptIds,
      })
      .pipe(Effect.orElseSucceed(() => ({ providerTurns: [] as const })));

    const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
    for (const row of timeline.items) {
      if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
      const ids = messageIdsByThread.get(row.sourceThreadId) ?? [];
      ids.push(row.item.messageId);
      messageIdsByThread.set(row.sourceThreadId, ids);
    }
    const sourceMessages = yield* Effect.forEach(
      [...messageIdsByThread],
      ([sourceThreadId, messageIds]) =>
        threadManagement.getThreadRecords(sourceThreadId, ["messages"], { messageIds }).pipe(
          Effect.map((result) => [sourceThreadId, result.messages] as const),
          Effect.orElseSucceed(() => [sourceThreadId, [] as const] as const),
        ),
      { concurrency: 1 },
    );
    const messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]> =
      new Map(sourceMessages);

    const target = {
      ...records,
      providerTurns,
      contextTransfers: [],
    };
    const scope = { environmentId: descriptor.environmentId, client: undefined };
    const listItem = listItemFromShell(scope, shell, nowMs);
    const detail = threadDetail(scope, target, runCount, timeline.totalItems, shell, nowMs, true);
    const recentRuns = target.runs
      .toSorted((left, right) => right.ordinal - left.ordinal)
      .slice(0, SHARED_RUN_LIMIT)
      .map((run) => threadRun(target, run));
    const activityItems = timeline.items.map((row) =>
      timelineItem({
        row,
        maxChars: SHARED_TIMELINE_ITEM_MAX_CHARS,
        messagesByThreadId,
      }),
    );

    const record: SharedThreadRecord = {
      version: 1,
      environmentId: descriptor.environmentId,
      environmentLabel: descriptor.label,
      exportedAt,
      listItem,
      detail,
      recentRuns,
      totalItems: timeline.totalItems,
      hasEarlier: timeline.hasEarlier,
      activityItems,
    };
    return record;
  });

  const exportLocalIntoDir = (dir: string): Effect.Effect<EnvironmentId> =>
    exportSemaphore.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const descriptor = yield* serverEnvironment.getDescriptor;
          const ownEnvId = descriptor.environmentId;
          const label = normalizeLabel(descriptor.label);
          if (!isSafePathSegment(ownEnvId)) {
            return ownEnvId;
          }

          const envDir = path.join(dir, ownEnvId);
          const threadsDir = path.join(envDir, "threads");
          yield* fs.makeDirectory(threadsDir, { recursive: true });

          const projectThreads = yield* threadManagement.listProjectThreads({
            includeSubagents: true,
          });
          const snapshot =
            projectThreads.length === 0
              ? { threads: [] as ReadonlyArray<OrchestrationV2ThreadShell> }
              : yield* threadManagement.getShellSnapshot({
                  location: "active",
                  threadIds: projectThreads.map(({ id }) => id),
                });

          const activeShells = snapshot.threads
            .filter((shell) => shell.deletedAt === null)
            .toSorted((left, right) => {
              const delta =
                DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt);
              return delta !== 0 ? delta : left.id.localeCompare(right.id);
            })
            .slice(0, SHARED_EXPORT_MAX_THREADS);

          const now = yield* DateTime.now;
          const nowMs = DateTime.toEpochMillis(now);
          const exportedAt = IsoDateTime.make(DateTime.formatIso(now));
          const exported = yield* Effect.forEach(
            activeShells,
            (shell) =>
              exportThreadRecord({ environmentId: ownEnvId, label }, shell, nowMs, exportedAt),
            { concurrency: 4 },
          );

          const manifestThreads: Array<SharedThreadManifestEntry> = [];
          const writtenFiles = new Set<string>();

          for (const record of exported) {
            if (record === null) continue;
            const file = threadFilename(record.listItem.threadId);
            writtenFiles.add(file);
            yield* writeFileAtomic(path.join(threadsDir, file), encodeJsonUnknown(record));
            manifestThreads.push({
              threadId: record.listItem.threadId,
              file,
              listItem: record.listItem,
            });
          }

          const existingFiles = yield* fs
            .readDirectory(threadsDir)
            .pipe(Effect.orElseSucceed(() => []));
          yield* Effect.forEach(
            existingFiles.filter(
              (entry) =>
                !entry.startsWith(".") && entry.endsWith(".json") && !writtenFiles.has(entry),
            ),
            (staleFile) => fs.remove(path.join(threadsDir, staleFile)).pipe(Effect.ignore),
            { concurrency: 4 },
          );

          const manifest: SharedEnvironmentManifest = {
            version: 1,
            environmentId: ownEnvId,
            label,
            exportedAt,
            threads: manifestThreads,
          };
          yield* writeFileAtomic(path.join(envDir, "manifest.json"), encodeJsonUnknown(manifest));
          return ownEnvId;
        }),
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("SharedSessionStore.exportLocalNow failed", { cause }).pipe(
            Effect.andThen(serverEnvironment.getEnvironmentId),
          ),
        ),
      ),
    );

  const exportLocalNow = Effect.fn("SharedSessionStore.exportLocalNow")(function* () {
    const mode = yield* resolveMode();
    if (mode.kind !== "direct" && mode.kind !== "mirror") return;
    yield* exportLocalIntoDir(mode.dir);
  });

  const syncNow = Effect.fn("SharedSessionStore.syncNow")(function* (
    input?: SandboxSyncSessionsInput,
  ): Effect.fn.Return<SandboxSyncSessionsResult, SandboxOperationError> {
    const mode = yield* resolveMode({
      forceRefresh: true,
      ...(input?.projectCwd ? { projectCwd: input.projectCwd } : {}),
    });
    if (mode.kind === "disabled") {
      return {
        ok: false,
        enabled: false,
        uploaded: [],
        downloaded: [],
        reloaded: [],
        message: "Shared sessions are not enabled.",
      };
    }

    if (mode.kind === "knowledge-dir") {
      return {
        ok: true,
        enabled: true,
        uploaded: [],
        downloaded: [],
        reloaded: [],
        message: "Sessions are synced automatically by sbx on wake and sleep.",
      };
    }

    if (mode.kind === "knowledge-cli") {
      return yield* syncSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const cwd = yield* resolveExistingCwd(input?.projectCwd);
          const lsRes = yield* runBuffered(
            mode.binary,
            ["ls", "--json"],
            cwd,
            Duration.seconds(30),
          );
          if (lsRes.exitCode !== 0) {
            const detail =
              lsRes.stderr.trim() || lsRes.stdout.trim() || `exit code ${lsRes.exitCode}`;
            return yield* new SandboxOperationError({
              message: `sbx ls failed while syncing sessions: ${detail}`,
            });
          }
          const parsedLs = parseJsonObjectFromStdout(lsRes.stdout);
          const rawSandboxes = Array.isArray(parsedLs?.sandboxes)
            ? parsedLs.sandboxes
            : Array.isArray(parseJsonRecord(lsRes.stdout.trim()))
              ? (parseJsonRecord(lsRes.stdout.trim()) as ReadonlyArray<unknown>)
              : [];
          const awakeNames: Array<string> = [];
          for (const item of rawSandboxes) {
            if (!item || typeof item !== "object" || Array.isArray(item)) continue;
            const entry = item as Record<string, unknown>;
            const name = stringField(entry, "name").trim();
            const status = stringField(entry, "status").trim().toLowerCase();
            if (name && status === "awake") {
              awakeNames.push(name);
            }
          }
          const synced: Array<string> = [];
          for (const name of awakeNames) {
            const syncRes = yield* runBuffered(
              mode.binary,
              ["sessions", "sync", name, "--json"],
              cwd,
              Duration.seconds(120),
            ).pipe(Effect.orElseSucceed(() => null));
            if (syncRes && syncRes.exitCode === 0) {
              synced.push(name);
            }
          }
          return {
            ok: true,
            enabled: true,
            uploaded: synced,
            downloaded: [],
            reloaded: synced,
            message:
              synced.length > 0
                ? `Synced sessions for ${synced.length} awake sandbox(es).`
                : "No awake sandboxes to sync; sleeping sandboxes sync on wake/sleep.",
          } satisfies SandboxSyncSessionsResult;
        }),
      );
    }

    const ownEnvId =
      input?.pullOnly === true
        ? yield* serverEnvironment.getEnvironmentId
        : yield* exportLocalIntoDir(mode.dir);

    if (mode.kind === "direct") {
      return {
        ok: true,
        enabled: true,
        uploaded: input?.pullOnly === true ? [] : [ownEnvId],
        downloaded: [],
        reloaded: [],
        message: "Exported local sessions to shared volume.",
      };
    }

    return yield* syncSemaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* fs.makeDirectory(mode.dir, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new SandboxOperationError({
                message: `Failed to prepare shared sessions directory: ${cause instanceof Error ? cause.message : String(cause)}`,
              }),
          ),
        );
        const cwd = yield* resolveExistingCwd(input?.projectCwd);
        const args = [
          "sessions",
          "sync",
          "--dir",
          mode.dir,
          "--own-env",
          ownEnvId,
          ...(input?.pushOnly === true ? ["--push-only"] : []),
          ...(input?.pullOnly === true ? ["--pull-only"] : []),
          "--json",
        ];
        const res = yield* runBuffered(mode.binary, args, cwd, Duration.seconds(120));
        if (res.exitCode !== 0) {
          const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
          return yield* new SandboxOperationError({
            message: `sbx sessions sync failed: ${detail}`,
          });
        }
        const parsed = parseSyncJsonOutput(res.stdout);
        return {
          ok: parsed?.ok ?? true,
          enabled: true,
          uploaded: parsed?.uploaded ?? [],
          downloaded: parsed?.downloaded ?? [],
          reloaded: parsed?.reloaded ?? [],
          message: "Synced shared sessions with shared volume.",
        } satisfies SandboxSyncSessionsResult;
      }),
    );
  });

  const searchSessions = Effect.fn("SharedSessionStore.searchSessions")(function* (
    input: SandboxSearchSessionsInput,
  ): Effect.fn.Return<SandboxSearchSessionsResult, SandboxOperationError> {
    const mode = yield* resolveMode(
      input.projectCwd ? { projectCwd: input.projectCwd } : undefined,
    );
    const limit = Math.max(1, Math.min(50, input.limit ?? DEFAULT_SESSION_SEARCH_LIMIT));
    const trimmedQuery = input.query.trim();
    const trimmedHarness = input.harness?.trim() ?? "";
    const safeHarness = /^[a-z0-9_-]+$/i.test(trimmedHarness) ? trimmedHarness : undefined;

    if (mode.kind === "knowledge-dir") {
      const entries = (yield* readKnowledgeIndex(mode.dir)).filter(
        (entry) => !safeHarness || entry.harness === safeHarness,
      );
      const words = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
      if (words.length === 0) {
        return {
          enabled: true,
          sessions: rankAndFilterStoredSessions(
            entries.map((entry) => toStoredSession(entry)),
            "",
            limit,
          ),
        };
      }
      const scanLimit = Math.max(limit * 5, 100);
      const found: Array<SandboxStoredSession> = [];
      for (const entry of entries) {
        const meta =
          `${entry.title}\n${entry.sandbox}\n${entry.harness}\n${entry.person}`.toLowerCase();
        const body = yield* readKnowledgeBody(mode.dir, entry.file);
        const haystack = `${meta}\n${body.toLowerCase()}`;
        if (!words.every((w) => haystack.includes(w))) continue;
        const hit = body.toLowerCase().indexOf(words[0]!);
        const snippet =
          hit >= 0
            ? body
                .slice(Math.max(0, hit - 80), hit + 180)
                .replace(/\s+/g, " ")
                .trim()
            : undefined;
        found.push(toStoredSession(entry, snippet));
        if (found.length >= scanLimit) break;
      }
      return {
        enabled: true,
        sessions: rankAndFilterStoredSessions(found, trimmedQuery, limit),
      };
    }

    const words = trimmedQuery
      .split(/\s+/)
      .map((word) => word.replace(/^-+/, ""))
      .filter(Boolean);
    const fetchLimit = Math.min(50, Math.max(limit * 3, 25));
    const harnessArgs = safeHarness ? ["--harness", safeHarness] : [];
    const argv =
      words.length === 0
        ? ["sessions", "ls", "--json", ...harnessArgs, "--limit", String(fetchLimit)]
        : ["sessions", "search", "--json", ...harnessArgs, "--limit", String(fetchLimit), ...words];

    if (mode.kind === "knowledge-cli") {
      const cwd = yield* resolveExistingCwd(input.projectCwd);
      const res = yield* runBuffered(mode.binary, argv, cwd, Duration.seconds(20));
      if (res.exitCode !== 0) {
        return { enabled: true, sessions: [] };
      }
      return {
        enabled: true,
        sessions: rankAndFilterStoredSessions(
          parseSbxSearchSessionsStdout(res.stdout),
          trimmedQuery,
          limit,
        ),
      };
    }

    if (input.controlPlane) {
      const res = yield* fromControlPlanePromise(() =>
        callControlPlane(input.controlPlane!, { argv }),
      ).pipe(Effect.orElseSucceed(() => null));
      if (res && res.exit === 0) {
        return {
          enabled: true,
          sessions: rankAndFilterStoredSessions(
            parseSbxSearchSessionsStdout(res.stdout),
            trimmedQuery,
            limit,
          ),
        };
      }
    }

    return { enabled: false, sessions: [] };
  });

  const showSession = Effect.fn("SharedSessionStore.showSession")(function* (
    input: SandboxShowSessionInput,
  ): Effect.fn.Return<SandboxShowSessionResult, SandboxOperationError> {
    const id = input.id.trim();
    if (!id) {
      return { found: false, session: null, transcript: null, truncated: false };
    }
    const mode = yield* resolveMode(
      input.projectCwd ? { projectCwd: input.projectCwd } : undefined,
    );
    const maxChars = Math.max(
      1_000,
      Math.min(200_000, input.maxChars ?? DEFAULT_SESSION_SHOW_MAX_CHARS),
    );

    if (mode.kind === "knowledge-dir") {
      const entries = yield* readKnowledgeIndex(mode.dir);
      const exact = entries.filter((entry) => entry.id === id);
      const matches = exact.length > 0 ? exact : entries.filter((entry) => entry.id.startsWith(id));
      if (matches.length !== 1) {
        return { found: false, session: null, transcript: null, truncated: false };
      }
      const entry = matches[0]!;
      const body = yield* readKnowledgeBody(mode.dir, entry.file);
      return {
        found: true,
        session: toStoredSession(entry),
        transcript: body.slice(0, maxChars),
        truncated: body.length > maxChars,
      };
    }

    const safeId = id.replace(/^-+/, "");
    if (!safeId) {
      return { found: false, session: null, transcript: null, truncated: false };
    }
    const argv = ["sessions", "show", safeId, "--max-chars", String(maxChars), "--json"];

    if (mode.kind === "knowledge-cli") {
      const cwd = yield* resolveExistingCwd(input.projectCwd);
      const res = yield* runBuffered(mode.binary, argv, cwd, Duration.seconds(20));
      if (res.exitCode !== 0) {
        return { found: false, session: null, transcript: null, truncated: false };
      }
      return parseSbxShowSessionStdout(res.stdout, maxChars);
    }

    if (input.controlPlane) {
      const res = yield* fromControlPlanePromise(() =>
        callControlPlane(input.controlPlane!, { argv }),
      ).pipe(Effect.orElseSucceed(() => null));
      if (res && res.exit === 0) {
        return parseSbxShowSessionStdout(res.stdout, maxChars);
      }
    }

    return { found: false, session: null, transcript: null, truncated: false };
  });

  const statusForMode = Effect.fn("SharedSessionStore.statusForMode")(function* (
    mode: SharedMode,
  ): Effect.fn.Return<SharedSessionsStatus> {
    if (mode.kind === "disabled") {
      return { enabled: false, environments: [] } satisfies SharedSessionsStatus;
    }
    if (mode.kind === "knowledge-dir") {
      const entries = yield* readKnowledgeIndex(mode.dir);
      const seen = new Map<string, string>();
      for (const entry of entries) {
        const sandbox = entry.sandbox.trim();
        if (sandbox && !seen.has(sandbox)) {
          seen.set(sandbox, sandbox);
        }
      }
      return {
        enabled: true,
        backend: "sbx-sessions",
        environments: Array.from(seen.entries(), ([sandbox, label]) => ({
          environmentId: EnvironmentIdSchema.make(`sbx-session:${sandbox}`),
          label: TrimmedNonEmptyString.make(label),
        })),
      } satisfies SharedSessionsStatus;
    }
    if (mode.kind === "knowledge-cli") {
      return {
        enabled: true,
        backend: "sbx-sessions",
        environments: [],
      } satisfies SharedSessionsStatus;
    }
    const manifests = yield* listAllManifests(mode.dir);
    return {
      enabled: true,
      // Omit `backend` in volume mode for wire compatibility with clients only accepting `"modal-volume"` or `"sbx-sessions"`.
      environments: manifests.map((manifest) => ({
        environmentId: manifest.environmentId,
        label: TrimmedNonEmptyString.make(normalizeLabel(manifest.label) ?? manifest.environmentId),
      })),
    } satisfies SharedSessionsStatus;
  });

  const getCachedStatus = Effect.fn("SharedSessionStore.getCachedStatus")(function* () {
    const explicitDir = config.sharedSessionsDir?.trim();
    if (explicitDir) {
      return Option.some(yield* statusForMode({ kind: "direct", dir: explicitDir }));
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const cached = (yield* Ref.get(cachedModesRef)).get("") ?? null;
    if (cached === null || nowMs - cached.checkedAtMs >= MODE_CACHE_TTL_MS) {
      return Option.none<SharedSessionsStatus>();
    }
    return Option.some(yield* statusForMode(cached.mode));
  });

  const getStatus = Effect.fn("SharedSessionStore.getStatus")(function* () {
    const mode = yield* resolveMode();
    return yield* statusForMode(mode);
  });

  const listThreads = Effect.fn("SharedSessionStore.listThreads")(function* (
    scope: McpInvocationScope,
    targetEnvironmentId: EnvironmentId,
    input: OrchestratorMcpThreadListInput,
  ): Effect.fn.Return<Option.Option<OrchestratorMcpThreadListResult>, OrchestratorMcpFailure> {
    const mode = yield* resolveMode();
    if (mode.kind !== "direct" && mode.kind !== "mirror") return Option.none();
    const manifest = yield* readManifest(mode.dir, targetEnvironmentId);
    if (manifest === null) return Option.none();

    const nowMs = yield* Clock.currentTimeMillis;
    const projectId = !input.allProjects && input.projectId !== undefined ? input.projectId : null;
    const statuses =
      input.statuses === undefined || input.statuses.length === 0 ? null : new Set(input.statuses);
    const titleContains = input.titleContains?.toLocaleLowerCase();

    const targetScope = { environmentId: targetEnvironmentId, client: scope.client };
    const filtered = manifest.threads
      .map((entry) => entry.listItem)
      .filter((item) => projectId === null || item.projectId === projectId)
      .filter(
        (item) => input.includeSubagents !== false || item.relationshipToParent !== "subagent",
      )
      .filter((item) => input.settled === undefined || item.settled === input.settled)
      .filter(
        (item) =>
          titleContains === undefined || item.title.toLocaleLowerCase().includes(titleContains),
      )
      .filter((item) => input.snoozed === undefined || isSnoozedAt(item, nowMs) === input.snoozed)
      .filter((item) => statuses === null || statuses.has(item.status))
      .map((item) => ({
        ...item,
        link: threadLinkFor(targetScope, item.threadId, item.title),
      }));

    const cursor = input.cursor ?? 0;
    const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
    const page = filtered.slice(cursor, cursor + limit);
    const total = filtered.length;
    const nextCursor = cursor + limit < total ? cursor + limit : null;

    return Option.some({
      projectId,
      currentThreadId: null,
      threads: page,
      nextCursor,
      total,
    } satisfies OrchestratorMcpThreadListResult);
  });

  const readThreadFromManifest = Effect.fn("SharedSessionStore.readThreadFromManifest")(function* (
    dir: string,
    scope: McpInvocationScope,
    manifest: SharedEnvironmentManifest,
    input: OrchestratorMcpThreadReadInput,
  ): Effect.fn.Return<Option.Option<OrchestratorMcpThreadReadResult>, OrchestratorMcpFailure> {
    const entry = manifest.threads.find((candidate) => candidate.threadId === input.threadId);
    if (!entry) return Option.none();
    const record = yield* readThreadFile(dir, manifest.environmentId, entry.file);
    if (record === null) return Option.none();

    const view = input.view ?? "messages";
    const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
    const runLimit = input.runLimit ?? DEFAULT_THREAD_RUN_LIMIT;
    const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
    const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;

    const inView =
      input.itemId !== undefined
        ? record.activityItems.filter((item) => item.itemId === input.itemId)
        : view === "activity"
          ? record.activityItems
          : record.activityItems.filter(
              (item) =>
                item.type === "user_message" ||
                item.type === "assistant_message" ||
                item.type === "proposed_plan",
            );

    const after = input.afterPosition ?? -1;
    const before = input.beforePosition ?? Number.POSITIVE_INFINITY;
    const matching =
      input.itemId === undefined
        ? inView.filter((item) => item.position > after && item.position < before)
        : inView;
    const window = newestFirst
      ? matching.slice(Math.max(0, matching.length - limit))
      : matching.slice(0, limit);

    const pageStart = window[0]?.position ?? after + 1;
    const timelineHasMore = newestFirst
      ? (inView.at(-1)?.position ?? -1) >= before
      : matching.length > window.length;
    const timelineHasEarlier =
      record.hasEarlier || (inView[0]?.position ?? Number.POSITIVE_INFINITY) < pageStart;

    const targetScope = { environmentId: manifest.environmentId, client: scope.client };
    const firstPage =
      input.afterPosition === undefined &&
      input.itemId === undefined &&
      (input.beforePosition === undefined || input.beforePosition >= record.totalItems);
    const baseDetail: OrchestratorMcpThreadDetail = firstPage
      ? record.detail
      : (() => {
          const {
            pullRequests: _pullRequests,
            openPullRequestCount: _openPullRequestCount,
            ...rest
          } = record.detail;
          return rest;
        })();
    const thread: OrchestratorMcpThreadDetail = {
      ...baseDetail,
      link: threadLinkFor(targetScope, record.detail.threadId, record.detail.title),
    };
    const recentRuns = record.recentRuns.slice(0, runLimit);
    const textOffset = input.itemId === undefined ? 0 : (input.textOffset ?? 0);

    const { items, start } = budgetTimelineItems(
      {
        thread,
        recentRuns,
        nextPosition: null,
        hasMore: false,
        earlierPosition: null,
        note: THREAD_READ_TRUNCATED_NOTE,
      },
      window.map((storedItem) => ({
        maxChars,
        initialTitle: storedItem.title,
        build: (chars, titleOverride) =>
          sliceStoredTimelineItem({
            item: storedItem,
            maxChars: chars,
            ...(textOffset === 0 ? {} : { textOffset }),
            ...(titleOverride === undefined ? {} : { titleOverride }),
          }),
      })),
      newestFirst,
    );

    return Option.some({
      thread,
      recentRuns,
      items,
      nextPosition: items.at(-1)?.position ?? null,
      hasMore: timelineHasMore || (!newestFirst && items.length < window.length),
      earlierPosition: timelineHasEarlier || start > 0 ? (items[0]?.position ?? null) : null,
      ...(items.some((item) => item.textTruncated) ? { note: THREAD_READ_TRUNCATED_NOTE } : {}),
    } satisfies OrchestratorMcpThreadReadResult);
  });

  const readThread = Effect.fn("SharedSessionStore.readThread")(function* (
    scope: McpInvocationScope,
    targetEnvironmentId: EnvironmentId,
    input: OrchestratorMcpThreadReadInput,
  ): Effect.fn.Return<Option.Option<OrchestratorMcpThreadReadResult>, OrchestratorMcpFailure> {
    const mode = yield* resolveMode();
    if (mode.kind === "disabled") return Option.none();
    if (mode.kind === "knowledge-dir" || mode.kind === "knowledge-cli") {
      const shown = yield* showSession({
        id: input.threadId,
        ...(input.maxCharsPerItem !== undefined ? { maxChars: input.maxCharsPerItem } : {}),
      }).pipe(Effect.orElseSucceed(() => null));
      if (!shown || !shown.found || !shown.session || shown.transcript === null) {
        return Option.none();
      }
      return Option.some(
        formatKnowledgeReadResult(
          scope,
          shown.session,
          shown.transcript,
          shown.truncated,
          input.maxCharsPerItem ?? DEFAULT_SESSION_SHOW_MAX_CHARS,
        ),
      );
    }
    const manifest = yield* readManifest(mode.dir, targetEnvironmentId);
    if (manifest === null) return Option.none();
    return yield* readThreadFromManifest(mode.dir, scope, manifest, input);
  });

  const findThread = Effect.fn("SharedSessionStore.findThread")(function* (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ): Effect.fn.Return<Option.Option<OrchestratorMcpThreadReadResult>, OrchestratorMcpFailure> {
    const mode = yield* resolveMode();
    if (mode.kind === "disabled") return Option.none();
    if (mode.kind === "knowledge-dir" || mode.kind === "knowledge-cli") {
      const shown = yield* showSession({
        id: input.threadId,
        ...(input.maxCharsPerItem !== undefined ? { maxChars: input.maxCharsPerItem } : {}),
      }).pipe(Effect.orElseSucceed(() => null));
      if (!shown || !shown.found || !shown.session || shown.transcript === null) {
        return Option.none();
      }
      return Option.some(
        formatKnowledgeReadResult(
          scope,
          shown.session,
          shown.transcript,
          shown.truncated,
          input.maxCharsPerItem ?? DEFAULT_SESSION_SHOW_MAX_CHARS,
        ),
      );
    }
    const ownEnvId = yield* serverEnvironment.getEnvironmentId;
    const manifests = yield* listAllManifests(mode.dir);
    for (const manifest of manifests) {
      if (manifest.environmentId === ownEnvId) continue;
      if (!manifest.threads.some((entry) => entry.threadId === input.threadId)) continue;
      const result = yield* readThreadFromManifest(mode.dir, scope, manifest, input);
      if (Option.isSome(result)) return result;
    }
    return Option.none();
  });

  const start = Effect.fn("SharedSessionStore.start")(function* (): Effect.fn.Return<
    void,
    never,
    Scope.Scope
  > {
    yield* forkParked(
      Effect.gen(function* () {
        const mode = yield* resolveMode();
        if (mode.kind !== "direct" && mode.kind !== "mirror") return;

        yield* fs.makeDirectory(mode.dir, { recursive: true }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("SharedSessionStore failed to create directory", {
              dir: mode.dir,
              cause,
            }),
          ),
        );

        const debounce = yield* FiberMap.make<"export" | "sync">();

        yield* Effect.forkScoped(exportLocalIntoDir(mode.dir).pipe(Effect.asVoid));
        if (mode.kind === "mirror") {
          yield* Effect.forkScoped(
            syncNow().pipe(
              Effect.asVoid,
              Effect.catch((cause) =>
                Effect.logWarning("SharedSessionStore initial remote sync failed", { cause }),
              ),
            ),
          );
          yield* Effect.forkScoped(
            Effect.sleep(PERIODIC_SYNC_INTERVAL).pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  if (
                    backgroundPolicy !== undefined &&
                    !(yield* backgroundPolicy.shouldRunOpportunisticWork)
                  ) {
                    return;
                  }
                  yield* syncNow();
                }).pipe(
                  Effect.asVoid,
                  Effect.catch((cause) =>
                    Effect.logWarning("SharedSessionStore periodic remote sync failed", { cause }),
                  ),
                ),
              ),
              Effect.forever,
            ),
          );
        }

        yield* Effect.forkScoped(
          Stream.runForEach(threadManagement.streamDomainEvents, (event) => {
            if (!isRelevantDomainEvent(event)) return Effect.void;
            return FiberMap.run(
              debounce,
              "export",
              Effect.sleep(EXPORT_DEBOUNCE_DELAY).pipe(
                Effect.andThen(exportLocalIntoDir(mode.dir).pipe(Effect.asVoid)),
              ),
            ).pipe(
              Effect.andThen(
                mode.kind === "mirror"
                  ? FiberMap.run(
                      debounce,
                      "sync",
                      Effect.sleep(SYNC_DEBOUNCE_DELAY).pipe(
                        Effect.andThen(
                          syncNow().pipe(
                            Effect.asVoid,
                            Effect.catch((cause) =>
                              Effect.logWarning("SharedSessionStore debounced sync failed", {
                                cause,
                              }),
                            ),
                          ),
                        ),
                      ),
                    )
                  : Effect.void,
              ),
            );
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("SharedSessionStore event listener stopped", { cause }),
            ),
          ),
        );
      }),
    );
  });

  return SharedSessionStore.of({
    start,
    getStatus,
    getCachedStatus,
    exportLocalNow,
    syncNow,
    searchSessions,
    showSession,
    listThreads,
    readThread,
    findThread,
  });
});

export const layer: Layer.Layer<
  SharedSessionStore,
  never,
  | ServerConfig.ServerConfig
  | ServerEnvironment.ServerEnvironment
  | ThreadManagementService.ThreadManagementService
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
> = Layer.effect(SharedSessionStore, make);
