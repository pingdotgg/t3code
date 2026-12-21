import {
  CommandId,
  EnvironmentId,
  OrchestrationV2ThreadShellJson,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { vi } from "vite-plus/test";

import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  StoredOrchestrationShellSnapshot,
} from "./orchestrationCache.ts";
import { makeStoredShellSnapshotEncoder } from "./shellCacheEncoding.ts";
import { decodeStoredShellSnapshot } from "../state/shellPullRequests.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const NOW = DateTime.makeUnsafe("2026-07-29T12:00:00.000Z");
const SHELL_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 3,
  projects: [
    {
      id: PROJECT_ID,
      title: "Project",
      workspaceRoot: "/repo",
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-07-29T12:00:00.000Z",
      updatedAt: "2026-07-29T12:00:00.000Z",
    },
  ],
  threads: [
    {
      id: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Thread",
      providerInstanceId: PROVIDER_INSTANCE_ID,
      modelSelection: {
        instanceId: PROVIDER_INSTANCE_ID,
        model: "gpt-5.4",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: THREAD_ID,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "mobile",
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: NOW,
      activityRunStartedAt: NOW,
      activityRunStatus: "running",
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: NOW,
      unsettledAt: NOW,
      lastVisitedAt: null,
      titleRegeneration: {
        requestId: CommandId.make("title-regeneration-1"),
        startedAt: NOW,
      },
      deletedAt: null,
    },
  ],
  archivedThreads: [],
};

describe("cooperative shell cache encoding", () => {
  // A fresh encoder per call keeps these cases cold; the cache has its own cases below.
  const encodeStoredShellSnapshot = (stored: typeof StoredOrchestrationShellSnapshot.Type) =>
    makeStoredShellSnapshotEncoder()(stored);
  const encodeOriginal = Schema.encodeEffect(
    Schema.fromJsonString(StoredOrchestrationShellSnapshot),
  );
  const stored = {
    schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
    environmentId: ENVIRONMENT_ID,
    snapshot: {
      ...SHELL_SNAPSHOT,
      projects: SHELL_SNAPSHOT.projects.map((project) => ({
        ...project,
        title: "  Project  ",
        unexpected: "drop this field",
      })),
      threads: Array.from({ length: 64 }, (_, index) => ({
        ...SHELL_SNAPSHOT.threads[0]!,
        id: ThreadId.make(`thread-${index}`),
        branch: "  main  ",
        activityRunStartedAt: index % 2 === 0 ? NOW : null,
        unsettledAt: index % 2 === 0 ? NOW : null,
        modelSelection: {
          instanceId: PROVIDER_INSTANCE_ID,
          model: "  gpt-5.4  ",
          unexpected: "drop this field",
        },
        unexpected: "drop this field",
      })),
      archivedThreads: [{ ...SHELL_SNAPSHOT.threads[0]!, archivedAt: NOW }],
      unexpected: "drop this field",
    },
    unexpected: "drop this field",
  };

  it.effect("preserves exact JSON, transforms, nulls, dates, and unknown-field stripping", () =>
    Effect.gen(function* () {
      const expected = yield* encodeOriginal(stored);
      const actual = yield* encodeStoredShellSnapshot(stored);
      expect(actual).toBe(expected);
      const parsed = JSON.parse(actual);
      expect(parsed).not.toHaveProperty("unexpected");
      expect(parsed.snapshot).not.toHaveProperty("unexpected");
      expect(parsed.snapshot.projects[0]).not.toHaveProperty("unexpected");
      expect(parsed.snapshot.projects[0].title).toBe("Project");
      expect(parsed.snapshot.threads[0]).not.toHaveProperty("unexpected");
      expect(parsed.snapshot.threads[0].branch).toBe("main");
      expect(parsed.snapshot.threads[0].modelSelection).toEqual({
        instanceId: "codex",
        model: "gpt-5.4",
      });
      expect(parsed.snapshot.threads[0].activityRunStartedAt).toBe(DateTime.formatIso(NOW));
      expect(parsed.snapshot.threads[1].activityRunStartedAt).toBeNull();
      expect(parsed.snapshot.archivedThreads[0].archivedAt).toBe(DateTime.formatIso(NOW));
    }),
  );

  it.effect("encodes replaced, added, and moved-to-archive rows on a warm encoder", () =>
    Effect.gen(function* () {
      const encode = makeStoredShellSnapshotEncoder();
      yield* encode(stored);
      const [first, second, ...rest] = stored.snapshot.threads;
      const next = {
        ...stored,
        snapshot: {
          ...stored.snapshot,
          threads: [
            { ...first!, title: "Renamed", itemCount: 9 },
            ...rest,
            { ...first!, id: ThreadId.make("thread-new"), branch: "  feature  " },
          ],
          archivedThreads: [
            ...stored.snapshot.archivedThreads,
            { ...second!, archivedAt: DateTime.add(NOW, { hours: 1 }) },
          ],
        },
      };
      const actual = yield* encode(next);
      expect(actual).toBe(yield* encodeOriginal(next));
      const parsed = JSON.parse(actual);
      expect(parsed.snapshot.threads[0].title).toBe("Renamed");
      expect(parsed.snapshot.threads.at(-1).branch).toBe("feature");
      expect(parsed.snapshot.archivedThreads).toHaveLength(2);
    }),
  );
});

describe("stored shell cache decoding", () => {
  const encodeOriginal = Schema.encodeSync(StoredOrchestrationShellSnapshot);
  const decodeOriginal = Schema.decodeUnknownExit(StoredOrchestrationShellSnapshot);
  const thread = (index: number) => ({
    ...SHELL_SNAPSHOT.threads[0]!,
    id: ThreadId.make(`thread-${index}`),
    lineage: {
      rootThreadId: ThreadId.make(`thread-${index}`),
      parentThreadId: null,
      relationshipToParent: null,
    },
    branch: "t3/feature",
    titleRegeneration: null,
    providerInstanceHistory: [PROVIDER_INSTANCE_ID],
    pendingBackgroundTasks: [],
    group: { id: "pair", name: "Pinned pair" },
    opens: { openedAt: 1, score: 2, picks: [{ query: "fix", at: 1 }] },
    lastError: null,
    tags: ["one"],
  });
  const encodedShell = (rows: number) =>
    encodeOriginal({
      schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
      environmentId: ENVIRONMENT_ID,
      snapshot: { ...SHELL_SNAPSHOT, threads: Array.from({ length: rows }, (_, i) => thread(i)) },
      origin: {
        serverVersion: "0.1.20",
        databaseMigration: 160,
        omitIdleSubagents: true,
        omitOlderSettled: true,
        snapshotAt: 1_000,
      },
    });
  // The full schema after detaching links, as `decodeStoredShellSnapshot` did before.
  const decodeReference = (json: unknown) => {
    const parsed = JSON.parse(JSON.stringify(json));
    for (const row of Array.isArray(parsed?.snapshot?.threads) ? parsed.snapshot.threads : []) {
      if (typeof row === "object" && row !== null) delete row.pullRequests;
    }
    return decodeOriginal(parsed);
  };
  // A defect fails the test, since the cache's discard path would not catch it.
  const expectSameDecode = Effect.fnUntraced(function* (json: unknown) {
    const actual = yield* decodeStoredShellSnapshot(JSON.stringify(json)).pipe(Effect.option);
    const expected = decodeReference(json);
    expect(Option.isSome(actual), JSON.stringify(json)).toBe(Exit.isSuccess(expected));
    if (Option.isSome(actual) && Exit.isSuccess(expected)) {
      const snapshot = { ...actual.value.snapshot, loadPullRequests: undefined };
      expect({ ...actual.value, snapshot }).toEqual(expected.value);
    }
  });

  it.effect("reads common cached rows without running the row schema for each one", () =>
    Effect.gen(function* () {
      const raw = JSON.stringify(encodedShell(64));
      const trim = vi.spyOn(String.prototype, "trim");
      const { stored, trims } = yield* decodeStoredShellSnapshot(raw).pipe(
        Effect.map((stored) => ({ stored, trims: trim.mock.calls.length })),
        Effect.ensuring(Effect.sync(() => trim.mockRestore())),
      );
      expect(stored.snapshot.threads).toHaveLength(64);
      expect(trims, "schema id normalizations across 64 rows").toBeLessThan(64);
    }),
  );

  it.effect("decodes every row variant exactly as the full stored shell schema", () =>
    Effect.gen(function* () {
      const base = encodedShell(3);
      const { lineage } = base.snapshot.threads[1]!;
      const row: Record<string, unknown> = base.snapshot.threads[1]!;
      const withRow = (next: unknown) => ({
        ...base,
        snapshot: {
          ...base.snapshot,
          threads: [base.snapshot.threads[0], next, base.snapshot.threads[2]],
        },
      });
      yield* expectSameDecode(base);
      // Both decoders detach pull request links before rows are validated.
      for (const [key, field] of Object.entries(OrchestrationV2ThreadShellJson.fields)) {
        if (key === "pullRequests") continue;
        if (row[key] === undefined) {
          expect(SchemaAST.isOptional(field.ast), key).toBe(true);
        } else {
          const { [key]: _removed, ...without } = row;
          yield* expectSameDecode(withRow(without));
        }
        if (row[key] !== null) yield* expectSameDecode(withRow({ ...row, [key]: null }));
      }
      const variants: ReadonlyArray<Record<string, unknown>> = [
        { id: "  thread-1  " },
        { id: "   " },
        { projectId: "\u00a0project-1" },
        { branch: "  main  " },
        { branch: "\u00a0main" },
        { worktreePath: "  /repo  " },
        { title: 7 },
        { createdAt: "2026-07-29T12:00:00Z" },
        { createdAt: "2026-13-01T00:00:00.000Z" },
        { createdAt: "not a date" },
        { settledAt: "2026-07-29 12:00:00" },
        { itemCount: -1 },
        { itemCount: 1.5 },
        { itemCount: "3" },
        { status: "sleeping" },
        { activityRunStatus: "waiting" },
        { handoffBlocked: true },
        { handoffBlocked: false },
        { lineage: { ...lineage, sideChat: true } },
        { lineage: { ...lineage, parentThreadId: " parent " } },
        { lineage: { rootThreadId: "thread-1", parentThreadId: null } },
        { lineage: { ...lineage, relationshipToParent: "fork", parentThreadId: "thread-0" } },
        { opens: { openedAt: "soon" } },
        { tags: [1] },
        { group: { id: "bad id", name: "x" } },
        { modelSelection: { provider: "codex", model: "  gpt  ", options: null } },
        {
          modelSelection: {
            instanceId: "codex",
            model: "gpt",
            options: [{ id: "effort", value: "high" }],
          },
        },
        { modelSelection: JSON.stringify(row.modelSelection) },
        { providerInstanceHistory: ["codex", "  "] },
        { pendingBackgroundTasks: [{ kind: "nope" }] },
        { issues: [] },
        { unexpected: "drop this field" },
        {
          pendingRuntimeRequest: {
            id: "request-1",
            kind: "user_input",
            createdAt: "2026-07-29T12:00:00.000Z",
          },
        },
        { latestVisibleMessage: { id: "m", role: "assistant", text: "hi", updatedAt: "nope" } },
        { titleRegeneration: { requestId: "r", startedAt: "2026-07-29T12:00:00.000Z" } },
      ];
      for (const variant of variants) yield* expectSameDecode(withRow({ ...row, ...variant }));
      for (const invalid of [null, [], "row"]) yield* expectSameDecode(withRow(invalid));
      const archived = { ...row, archivedAt: "2026-07-29T12:00:00.000Z" };
      for (const archivedRow of [archived, { ...archived, status: "sleeping" }]) {
        yield* expectSameDecode({
          ...base,
          snapshot: { ...base.snapshot, archivedThreads: [archivedRow] },
        });
      }
      yield* expectSameDecode({ ...base, schemaVersion: 3 });
      yield* expectSameDecode({ ...base, snapshot: { ...base.snapshot, threads: {} } });
    }),
  );
});
