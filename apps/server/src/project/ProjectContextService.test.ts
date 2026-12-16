import {
  EnvironmentId,
  formatProjectContextForPrompt,
  formatProjectMemoriesForPrompt,
  ProjectId,
  ProjectMemoryId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ProjectContextService from "./ProjectContextService.ts";

const makeTestLayer = () =>
  ProjectContextService.layer.pipe(
    Layer.provideMerge(
      Layer.effectDiscard(runMigrations()).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
    Layer.provideMerge(NodeCrypto.layer),
  );

it.effect("stores, updates, clears, and formats project instructions per project", () =>
  Effect.gen(function* () {
    const service = yield* ProjectContextService.ProjectContextService;
    const projectA = ProjectId.make("project-a");
    const projectB = ProjectId.make("project-b");

    const empty = yield* service.get(projectA);
    expect(empty.instructions).toBe("");
    expect(empty.instructionsUpdatedAt).toBeNull();
    expect(empty.memories).toEqual([]);
    expect(empty.libraryItems).toEqual([]);
    expect(yield* service.formatPromptContext({ projectId: projectA })).toBe("");

    const saved = yield* service.setInstructions({
      projectId: projectA,
      instructions: "  Always run targeted vp tests before committing.  ",
    });
    expect(saved.instructions).toBe("Always run targeted vp tests before committing.");
    expect(saved.updatedAt).not.toBeNull();

    const fetchedA = yield* service.get(projectA);
    const fetchedB = yield* service.get(projectB);
    expect(fetchedA.instructions).toBe("Always run targeted vp tests before committing.");
    expect(fetchedB.instructions).toBe("");

    const initialPrompt = yield* service.formatPromptContext({ projectId: projectA });
    expect(initialPrompt).toContain("<project_context>");
    expect(initialPrompt).toContain("<project_instructions>");
    expect(initialPrompt).toContain("Always run targeted vp tests before committing.");

    const unchangedPrompt = yield* service.formatPromptContext({
      projectId: projectA,
      sinceIso: saved.updatedAt,
    });
    expect(unchangedPrompt).toBe("");

    const remotePrompt = yield* service.formatPromptContext({
      projectId: projectA,
      remoteHome: {
        environmentId: EnvironmentId.make("env-home"),
        projectId: projectA,
      },
    });
    expect(remotePrompt).toContain('environmentId="env-home"');
    expect(remotePrompt).toContain('projectId="project-a"');

    const cleared = yield* service.setInstructions({
      projectId: projectA,
      instructions: "   ",
    });
    expect(cleared.instructions).toBe("");
    expect(cleared.updatedAt).toBeNull();
    expect(yield* service.formatPromptContext({ projectId: projectA })).toBe("");
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("appends, versions, archives, and restores shared memories without silent deletion", () =>
  Effect.gen(function* () {
    const service = yield* ProjectContextService.ProjectContextService;
    const projectId = ProjectId.make("project-mem");
    const threadId = ThreadId.make("thread-worker-1");
    const envId = EnvironmentId.make("env-gcp");

    const created = yield* service.upsertMemory({
      projectId,
      category: "decision",
      title: "SQLite storage",
      content: "Store project context in SQLite instead of settings.json.",
      actor: { kind: "coordinator", label: "[Coordinator] Demo", threadId, environmentId: envId },
    });
    expect(created.revision).toBe(1);
    expect(created.status).toBe("active");
    expect(created.source.kind).toBe("coordinator");
    expect(created.updatedBy.threadId).toBe(threadId);

    const updated = yield* service.upsertMemory({
      projectId,
      memoryId: created.id,
      category: "convention",
      title: "SQLite storage convention",
      content: "Keep project context tables in statev2.sqlite with Effect services.",
      actor: { kind: "subagent", label: "Implementer", environmentId: envId },
    });
    expect(updated.id).toBe(created.id);
    expect(updated.revision).toBe(2);
    expect(updated.source.kind).toBe("coordinator");
    expect(updated.updatedBy.kind).toBe("subagent");
    expect(updated.createdAt).toBe(created.createdAt);

    const missingExit = yield* Effect.exit(
      service.upsertMemory({
        projectId,
        memoryId: ProjectMemoryId.make("pmem_missing"),
        category: "context",
        title: "Missing",
        content: "Should not silently create.",
        actor: { kind: "user" },
      }),
    );
    expect(Exit.isFailure(missingExit)).toBe(true);

    const promptWithMemory = yield* service.formatPromptContext({ projectId });
    expect(promptWithMemory).toContain("<project_memory>");
    expect(promptWithMemory).toContain("SQLite storage convention");
    expect(promptWithMemory).toContain("source=subagent");

    const archived = yield* service.setMemoryStatus({
      projectId,
      memoryId: created.id,
      status: "archived",
      actor: { kind: "user" },
    });
    expect(archived.status).toBe("archived");
    expect(archived.revision).toBe(3);
    expect(yield* service.listMemories({ projectId })).toEqual([]);
    expect((yield* service.listMemories({ projectId, includeArchived: true })).length).toBe(1);
    expect(yield* service.formatPromptContext({ projectId })).toBe("");

    const restored = yield* service.setMemoryStatus({
      projectId,
      memoryId: created.id,
      status: "active",
      actor: { kind: "user" },
    });
    expect(restored.status).toBe("active");
    expect(restored.revision).toBe(4);
    expect((yield* service.listMemories({ projectId })).length).toBe(1);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("caps injected instructions and memories to configured prompt budgets", () =>
  Effect.sync(() => {
    const longInstructions = "a".repeat(200);
    const formatted = formatProjectContextForPrompt({
      instructions: longInstructions,
      maxInstructionChars: 50,
    });
    expect(formatted).toContain("<project_instructions>");
    expect(formatted).toContain("...(truncated to fit context budget)");
    expect(formatted.length).toBeLessThan(200);

    const baseProject = ProjectId.make("project-budget");
    const memories = Array.from({ length: 5 }, (_, index) => ({
      id: ProjectMemoryId.make(`pmem_${index}`),
      projectId: baseProject,
      category: "decision" as const,
      title: `Decision ${index}`,
      content: `Detailed rationale for item ${index} `.repeat(3).trim(),
      status: "active" as const,
      revision: 1 as never,
      source: { kind: "user" as const },
      updatedBy: { kind: "user" as const },
      createdAt: `2026-12-0${index + 1}T00:00:00.000Z` as never,
      updatedAt: `2026-12-0${index + 1}T00:00:00.000Z` as never,
    }));
    const bounded = formatProjectMemoriesForPrompt(memories, { maxChars: 240, maxEntries: 3 });
    expect(bounded.includedCount).toBeLessThan(5);
    expect(bounded.omittedCount).toBe(5 - bounded.includedCount);
    expect(bounded.text).toContain("t3_project_memory_list");
    expect(bounded.text).toContain("Decision 4");

    // Prefix stability: appending a new memory appends to the tail without mutating prior lines.
    const beforeAppend = formatProjectMemoriesForPrompt(memories.slice(0, 3), {
      maxChars: 4_000,
      maxEntries: 20,
    });
    const afterAppend = formatProjectMemoriesForPrompt(memories.slice(0, 4), {
      maxChars: 4_000,
      maxEntries: 20,
    });
    const beforeLines = beforeAppend.text.split("\n").slice(1, -1);
    const afterLines = afterAppend.text.split("\n").slice(1, -1);
    expect(afterLines.slice(0, beforeLines.length)).toEqual(beforeLines);
  }),
);

it.effect("stores, archives, restores, and removes project library items with environmentId", () =>
  Effect.gen(function* () {
    const service = yield* ProjectContextService.ProjectContextService;
    const projectId = ProjectId.make("project-lib");
    const remoteEnv = EnvironmentId.make("env-gcp-devbox");
    const workerThread = ThreadId.make("thread-remote-worker");

    const pinned = yield* service.addLibraryItem({
      projectId,
      kind: "reference",
      origin: "user_pinned",
      title: "Design spec",
      summary: "Primary system spec",
      filePath: "docs/spec.md",
      url: "https://example.com/spec",
      environmentId: EnvironmentId.make("env-local"),
      threadId: null,
    });
    const deliverable = yield* service.addLibraryItem({
      projectId,
      kind: "report",
      origin: "agent_registered",
      title: "Benchmark report",
      summary: "Latency results from GCP",
      filePath: "/home/xusen/reports/bench.md",
      url: null,
      environmentId: remoteEnv,
      threadId: workerThread,
    });

    const snapshot = yield* service.get(projectId);
    expect(snapshot.libraryItems).toHaveLength(2);
    expect(deliverable.environmentId).toBe(remoteEnv);
    expect(deliverable.threadId).toBe(workerThread);

    const reports = yield* service.listLibraryItems({ projectId, kind: "report" });
    expect(reports).toHaveLength(1);
    expect(reports[0]?.id).toBe(deliverable.id);

    const archived = yield* service.setLibraryItemArchived({
      projectId,
      itemId: deliverable.id,
      archived: true,
    });
    expect(archived.archivedAt).not.toBeNull();
    expect(yield* service.listLibraryItems({ projectId })).toHaveLength(1);
    expect(yield* service.listLibraryItems({ projectId, includeArchived: true })).toHaveLength(2);

    const restored = yield* service.setLibraryItemArchived({
      projectId,
      itemId: deliverable.id,
      archived: false,
    });
    expect(restored.archivedAt).toBeNull();

    expect(yield* service.removeLibraryItem({ projectId, itemId: pinned.id })).toBe(true);
    expect(yield* service.removeLibraryItem({ projectId, itemId: pinned.id })).toBe(false);
    expect(yield* service.listLibraryItems({ projectId })).toHaveLength(1);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "delivers explicit removal notices once when previously delivered instructions or last active memory are cleared",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectContextService.ProjectContextService;
      const projectId = ProjectId.make("project-removal");
      const deliveryKey = "pthread-1:native-1";

      // Fresh empty session gets no spurious removal notices.
      const freshEmpty = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: "pthread-fresh:native-fresh",
      });
      expect(freshEmpty.text).toBe("");

      // Initial delivery with instructions and one active memory.
      yield* service.setInstructions({
        projectId,
        instructions: "Always reply in concise bullet points.",
      });
      const mem = yield* service.upsertMemory({
        projectId,
        category: "decision",
        title: "API transport",
        content: "Use Effect RPC over WebSocket.",
        actor: { kind: "user" },
      });
      const initial = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(initial.text).toContain("<project_instructions>");
      expect(initial.text).toContain("Always reply in concise bullet points.");
      expect(initial.text).toContain("<project_memory>");
      expect(initial.text).toContain("Use Effect RPC over WebSocket.");
      yield* service.recordPromptContextDelivery(initial.watermark);

      // Clearing instructions emits an explicit removal notice for instructions only.
      yield* service.setInstructions({ projectId, instructions: "   " });
      const instrClearedAttempt1 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
      });
      expect(instrClearedAttempt1.text).toContain("<project_instructions>");
      expect(instrClearedAttempt1.text).toContain("Project instructions were cleared.");
      expect(instrClearedAttempt1.text).not.toContain("<project_memory>");

      // If the turn was not accepted (watermark not recorded), the next preparation retries the notice.
      const instrClearedAttempt2 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
      });
      expect(instrClearedAttempt2.text).toContain("Project instructions were cleared.");
      yield* service.recordPromptContextDelivery(instrClearedAttempt2.watermark);

      // Once recorded, subsequent turns send nothing while still cleared.
      const afterInstrClear = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
      });
      expect(afterInstrClear.text).toBe("");

      // Archiving the last active memory emits an explicit removal notice for memories only.
      yield* service.setMemoryStatus({
        projectId,
        memoryId: mem.id,
        status: "archived",
        actor: { kind: "user" },
      });
      const memCleared = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(memCleared.text).toContain("<project_memory>");
      expect(memCleared.text).toContain("All active project memories were archived or cleared.");
      expect(memCleared.text).not.toContain("<project_instructions>");
      yield* service.recordPromptContextDelivery(memCleared.watermark);

      // Once recorded, subsequent turns send nothing.
      const afterMemClear = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
      });
      expect(afterMemClear.text).toBe("");

      // Re-adding instructions and restoring the memory delivers them again.
      yield* service.setInstructions({ projectId, instructions: "New rule v2." });
      yield* service.setMemoryStatus({
        projectId,
        memoryId: mem.id,
        status: "active",
        actor: { kind: "user" },
      });
      const restored = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(restored.text).toContain("New rule v2.");
      expect(restored.text).toContain("Use Effect RPC over WebSocket.");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("emits per-project change revisions on mutations and ignores other projects", () =>
  Effect.gen(function* () {
    const service = yield* ProjectContextService.ProjectContextService;
    const projectA = ProjectId.make("project-stream-a");
    const projectB = ProjectId.make("project-stream-b");
    const revisions = yield* Queue.unbounded<number>();
    const streamFiber = yield* service.subscribeChanges(projectA).pipe(
      Stream.runForEach((revision) => Queue.offer(revisions, revision)),
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.addFinalizer(() => Fiber.interrupt(streamFiber));

    const takeNextRevision = () => Queue.take(revisions);

    // Unrelated project mutations must not notify projectA subscribers.
    yield* service.setInstructions({ projectId: projectB, instructions: "Other project rule" });
    yield* service.addLibraryItem({
      projectId: projectB,
      kind: "report",
      origin: "agent_registered",
      title: "Other deliverable",
      filePath: "docs/other.md",
    });

    // Instructions set + clear.
    yield* service.setInstructions({ projectId: projectA, instructions: "Project A rule" });
    const rev1 = yield* takeNextRevision();
    expect(rev1).toBeGreaterThan(0);

    yield* service.setInstructions({ projectId: projectA, instructions: "   " });
    const rev2 = yield* takeNextRevision();
    expect(rev2).toBeGreaterThan(rev1);

    // Memory create, update, and status change.
    const memory = yield* service.upsertMemory({
      projectId: projectA,
      category: "decision",
      title: "Live invalidation",
      content: "Broadcast project context changes over WS.",
      actor: { kind: "mcp" },
    });
    const rev3 = yield* takeNextRevision();
    expect(rev3).toBeGreaterThan(rev2);

    yield* service.upsertMemory({
      projectId: projectA,
      memoryId: memory.id,
      category: "decision",
      title: "Live invalidation",
      content: "Broadcast per-project revisions over WS.",
      actor: { kind: "mcp" },
    });
    const rev4 = yield* takeNextRevision();
    expect(rev4).toBeGreaterThan(rev3);

    yield* service.setMemoryStatus({
      projectId: projectA,
      memoryId: memory.id,
      status: "archived",
      actor: { kind: "user" },
    });
    const rev5 = yield* takeNextRevision();
    expect(rev5).toBeGreaterThan(rev4);

    // Library add, archive, remove, and no-op remove.
    const item = yield* service.addLibraryItem({
      projectId: projectA,
      kind: "report",
      origin: "agent_registered",
      title: "Worker report",
      filePath: "reports/audit.md",
    });
    const rev6 = yield* takeNextRevision();
    expect(rev6).toBeGreaterThan(rev5);

    yield* service.setLibraryItemArchived({
      projectId: projectA,
      itemId: item.id,
      archived: true,
    });
    const rev7 = yield* takeNextRevision();
    expect(rev7).toBeGreaterThan(rev6);

    expect(yield* service.removeLibraryItem({ projectId: projectA, itemId: item.id })).toBe(true);
    const rev8 = yield* takeNextRevision();
    expect(rev8).toBeGreaterThan(rev7);

    // Removing a missing item returns false and does not emit a spurious revision.
    expect(yield* service.removeLibraryItem({ projectId: projectA, itemId: item.id })).toBe(false);
    yield* Effect.yieldNow;
    expect(yield* Queue.clear(revisions)).toEqual([]);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "invalidates rolled-back delivery records and resends reverted updates, partial memory archives, and clears against the surviving turn",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectContextService.ProjectContextService;
      const projectId = ProjectId.make("project-rollback-delivery");
      const providerThreadId = ProviderThreadId.make("pthread_rollback_1");
      const otherProviderThreadId = ProviderThreadId.make("pthread_rollback_other");
      const baseKey = `${providerThreadId}:native-codex-1`;
      const att1Key = `${baseKey}:attempt:att-1`;
      const att2Key = `${baseKey}:attempt:att-2`;
      const att3Key = `${baseKey}:attempt:att-3`;
      const otherKey = `${otherProviderThreadId}:native-other:attempt:att-other`;

      // Turn 1 delivers initial instructions + two memories.
      yield* service.setInstructions({ projectId, instructions: "Rule A" });
      const mem1 = yield* service.upsertMemory({
        projectId,
        category: "decision",
        title: "Keep SQLite",
        content: "SQLite stays primary.",
        actor: { kind: "user" },
      });
      const mem2 = yield* service.upsertMemory({
        projectId,
        category: "decision",
        title: "Temporary flag",
        content: "Enable beta flag.",
        actor: { kind: "user" },
      });

      const turn1 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: att1Key,
        priorDeliveryKeys: [],
      });
      expect(turn1.text).toContain("Rule A");
      expect(turn1.text).toContain("SQLite stays primary.");
      expect(turn1.text).toContain("Enable beta flag.");
      yield* service.recordPromptContextDelivery(turn1.watermark);

      // Seed a legacy non-attempt row on the same provider thread and a row on another thread.
      yield* service.recordPromptContextDelivery({
        ...turn1.watermark,
        deliveryKey: baseKey,
      });
      const otherInitial = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: otherKey,
        priorDeliveryKeys: [],
      });
      yield* service.recordPromptContextDelivery(otherInitial.watermark);

      // Update instructions and archive mem2 before Turn 2.
      yield* service.setInstructions({ projectId, instructions: "Rule B" });
      yield* service.setMemoryStatus({
        projectId,
        memoryId: mem2.id,
        status: "archived",
        actor: { kind: "user" },
      });

      const turn2 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: att2Key,
        priorDeliveryKeys: [att1Key, baseKey],
      });
      expect(turn2.text).toContain("Rule B");
      expect(turn2.text).toContain("SQLite stays primary.");
      expect(turn2.text).not.toContain("Enable beta flag.");
      yield* service.recordPromptContextDelivery(turn2.watermark);

      // Roll back Turn 2 (preserving Turn 1 on the same native thread).
      yield* service.invalidatePromptContextDeliveries({
        projectId,
        providerThreadId,
        attemptIds: ["att-2"],
      });

      // Turn 3 compares against surviving Turn 1 and resends both Rule B and the narrowed [mem1] list.
      const turn3 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: att3Key,
        priorDeliveryKeys: [att1Key, baseKey],
      });
      expect(turn3.text).toContain("Rule B");
      expect(turn3.text).toContain("SQLite stays primary.");
      expect(turn3.text).not.toContain("Enable beta flag.");

      // If instructions were cleared in Turn 2 and rolled back, Turn 3 still emits the removal notice.
      yield* service.setInstructions({ projectId, instructions: "   " });
      const turn3AfterClear = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: att3Key,
        priorDeliveryKeys: [att1Key, baseKey],
      });
      expect(turn3AfterClear.text).toContain("Project instructions were cleared.");

      // Full rollback to thread start clears all records for providerThreadId without touching other threads.
      yield* service.setInstructions({ projectId, instructions: "Rule C" });
      yield* service.invalidatePromptContextDeliveries({
        projectId,
        providerThreadId,
      });
      const turnAfterFullRewind = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: `${baseKey}:attempt:att-4`,
        priorDeliveryKeys: [],
      });
      expect(turnAfterFullRewind.text).toContain("Rule C");
      expect(turnAfterFullRewind.text).toContain(mem1.content);

      // Unrelated provider thread still sees its intact prior delivery (instructions unchanged vs Rule A).
      yield* service.setInstructions({ projectId, instructions: "Rule A" });
      const otherNext = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: `${otherProviderThreadId}:native-other:attempt:att-other-2`,
        priorDeliveryKeys: [otherKey],
      });
      expect(otherNext.text).not.toContain("<project_instructions>");
      expect(otherNext.text).toContain("<project_memory>");
    }).pipe(Effect.provide(makeTestLayer())),
);
