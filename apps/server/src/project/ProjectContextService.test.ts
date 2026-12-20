import {
  EnvironmentId,
  extractPreExpandedProjectContextIds,
  formatPinnedProjectMemoriesForPrompt,
  formatProjectContextForPrompt,
  formatProjectMemoriesForPrompt,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ProjectMemoryId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  TextGenerationError,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProjectMemoryAuditGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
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

it.effect(
  "appends, versions, pins, archives, and restores shared memories without silent deletion",
  () =>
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
      expect(created.pinned).toBe(false);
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
      expect(updated.pinned).toBe(false);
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

      // Unpinned memories render as a compact L1 manifest (title + id + rev), not full prose.
      const promptWithUnpinned = yield* service.formatPromptContext({ projectId });
      expect(promptWithUnpinned).toContain("<project_context_index>");
      expect(promptWithUnpinned).toContain("SQLite storage convention");
      expect(promptWithUnpinned).toContain(`id=${created.id}, rev=2`);
      expect(promptWithUnpinned).not.toContain("Keep project context tables in statev2.sqlite");

      // Pinning promotes the memory to L0 with full body.
      const pinned = yield* service.setMemoryPinned({
        projectId,
        memoryId: created.id,
        pinned: true,
        actor: { kind: "user" },
      });
      expect(pinned.pinned).toBe(true);
      expect(pinned.revision).toBe(3);

      const promptWithPinned = yield* service.formatPromptContext({ projectId });
      expect(promptWithPinned).toContain("<project_memory_pinned>");
      expect(promptWithPinned).toContain("Keep project context tables in statev2.sqlite");
      expect(promptWithPinned).not.toContain("<project_context_index>");

      const archived = yield* service.setMemoryStatus({
        projectId,
        memoryId: created.id,
        status: "archived",
        actor: { kind: "user" },
      });
      expect(archived.status).toBe("archived");
      expect(archived.revision).toBe(4);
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
      expect(restored.revision).toBe(5);
      expect((yield* service.listMemories({ projectId })).length).toBe(1);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "caps injected instructions, L0 pinned memories, and legacy formatter to configured prompt budgets",
  () =>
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
        pinned: true,
        revision: 1 as never,
        source: { kind: "user" as const },
        updatedBy: { kind: "user" as const },
        archivedAt: null,
        lastUsedAt: null,
        hitCount: NonNegativeInt.make(0),
        createdAt: `2026-12-0${index + 1}T00:00:00.000Z` as never,
        updatedAt: `2026-12-0${index + 1}T00:00:00.000Z` as never,
      }));
      const bounded = formatProjectMemoriesForPrompt(memories, { maxChars: 240, maxEntries: 3 });
      expect(bounded.includedCount).toBeLessThan(5);
      expect(bounded.omittedCount).toBe(5 - bounded.includedCount);
      expect(bounded.text).toContain("t3_project_memory_list");
      expect(bounded.text).toContain("Decision 4");

      const pinnedBounded = formatPinnedProjectMemoriesForPrompt(memories, {
        maxChars: 240,
        maxEntries: 3,
      });
      expect(pinnedBounded.includedCount).toBeLessThan(5);
      expect(pinnedBounded.overflowedMemories.length).toBe(5 - pinnedBounded.includedCount);
      expect(pinnedBounded.text).toContain("<project_memory_pinned>");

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

      // Initial delivery with instructions and one pinned L0 memory.
      yield* service.setInstructions({
        projectId,
        instructions: "Always reply in concise bullet points.",
      });
      const mem = yield* service.upsertMemory({
        projectId,
        category: "decision",
        title: "API transport",
        content: "Use Effect RPC over WebSocket.",
        pinned: true,
        actor: { kind: "user" },
      });
      const initial = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(initial.text).toContain("<project_instructions>");
      expect(initial.text).toContain("Always reply in concise bullet points.");
      expect(initial.text).toContain("<project_memory_pinned>");
      expect(initial.text).toContain("Use Effect RPC over WebSocket.");
      yield* service.recordPromptContextDelivery(initial.watermark);

      // Clearing instructions emits an explicit removal notice for instructions only.
      yield* service.setInstructions({ projectId, instructions: "   " });
      const instrClearedAttempt1 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
      });
      expect(instrClearedAttempt1.text).toContain("<project_context_delta>");
      expect(instrClearedAttempt1.text).toContain("<project_instructions>");
      expect(instrClearedAttempt1.text).toContain("Project instructions were cleared.");
      expect(instrClearedAttempt1.text).not.toContain("<project_memory_pinned>");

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

      // Re-adding instructions and restoring the archived memory returns it to L1 active (exited L0 on archive).
      yield* service.setInstructions({ projectId, instructions: "New rule v2." });
      const restoredEntry = yield* service.setMemoryStatus({
        projectId,
        memoryId: mem.id,
        status: "active",
        actor: { kind: "user" },
      });
      expect(restoredEntry.pinned).toBe(false);
      expect(restoredEntry.archivedAt).toBeNull();
      const restored = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(restored.text).toContain("New rule v2.");
      expect(restored.text).toContain("API transport");
      expect(restored.text).not.toContain("<project_memory_pinned>");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "delivers progressive L0+L1 initially and per-item (id, revision) deltas without re-sending unchanged items",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectContextService.ProjectContextService;
      const projectId = ProjectId.make("project-progressive-delta");
      const deliveryKey = "pthread-delta:native-1";

      yield* service.setInstructions({
        projectId,
        instructions: "L0 invariant: never touch live user DB.",
      });
      const pinnedMem = yield* service.upsertMemory({
        projectId,
        category: "convention",
        title: "Pinned rule",
        content: "Always keep PRs focused on one problem.",
        pinned: true,
        actor: { kind: "coordinator" },
      });
      const unpinnedA = yield* service.upsertMemory({
        projectId,
        category: "decision",
        title: "Architecture A",
        content: "Long unpinned body A that should stay at L2 until requested.",
        actor: { kind: "coordinator" },
      });
      const unpinnedB = yield* service.upsertMemory({
        projectId,
        category: "context",
        title: "Background B",
        content: "Long unpinned body B that should stay at L2 until requested.",
        actor: { kind: "coordinator" },
      });
      const libDoc = yield* service.addLibraryItem({
        projectId,
        kind: "report",
        origin: "agent_registered",
        title: "Perf audit report",
        summary: "Full latency breakdown.",
        filePath: "reports/perf.md",
      });

      // Turn 1: delivers L0 (instructions + pinned body) + L1 compact manifest (titles/ids only).
      const turn1 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn1.text).toContain("<project_context>");
      expect(turn1.text).toContain("L0 invariant: never touch live user DB.");
      expect(turn1.text).toContain("<project_memory_pinned>");
      expect(turn1.text).toContain("Always keep PRs focused on one problem.");
      expect(turn1.text).toContain("<project_context_index>");
      expect(turn1.text).toContain(`id=${unpinnedA.id}, rev=1`);
      expect(turn1.text).toContain(`id=${unpinnedB.id}, rev=1`);
      expect(turn1.text).toContain(`id=${libDoc.id}`);
      expect(turn1.text).not.toContain("Long unpinned body A");
      expect(turn1.text).not.toContain("Long unpinned body B");
      expect(turn1.text).not.toContain("Full latency breakdown.");
      yield* service.recordPromptContextDelivery(turn1.watermark);

      // Turn 2 (unchanged): emits empty string.
      const turn2 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn2.text).toBe("");
      yield* service.recordPromptContextDelivery(turn2.watermark);

      // Edit only unpinnedA -> Turn 3 emits ONLY unpinnedA's updated L1 entry.
      yield* service.upsertMemory({
        projectId,
        memoryId: unpinnedA.id,
        category: "decision",
        title: "Architecture A v2",
        content: "Updated long body A still kept out of L1.",
        actor: { kind: "coordinator" },
      });
      const turn3 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn3.text).toContain("<project_context_delta>");
      expect(turn3.text).toContain(`Architecture A v2 (id=${unpinnedA.id}, rev=2, updated)`);
      expect(turn3.text).not.toContain("Updated long body A");
      expect(turn3.text).not.toContain(unpinnedB.id);
      expect(turn3.text).not.toContain(pinnedMem.id);
      expect(turn3.text).not.toContain(libDoc.id);
      expect(turn3.text).not.toContain("<project_instructions>");
      yield* service.recordPromptContextDelivery(turn3.watermark);

      // Pin unpinnedB -> Turn 4 emits ONLY unpinnedB promoted to <project_memory_pinned>.
      yield* service.setMemoryPinned({
        projectId,
        memoryId: unpinnedB.id,
        pinned: true,
        actor: { kind: "user" },
      });
      const turn4 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn4.text).toContain("<project_context_delta>");
      expect(turn4.text).toContain("<project_memory_pinned>");
      expect(turn4.text).toContain("Long unpinned body B that should stay at L2 until requested.");
      expect(turn4.text).not.toContain(pinnedMem.id);
      expect(turn4.text).not.toContain(unpinnedA.id);
      yield* service.recordPromptContextDelivery(turn4.watermark);

      // Unpin unpinnedB -> Turn 5 emits ONLY unpinnedB moved back to L1 index.
      yield* service.setMemoryPinned({
        projectId,
        memoryId: unpinnedB.id,
        pinned: false,
        actor: { kind: "user" },
      });
      const turn5 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn5.text).toContain("<project_context_delta>");
      expect(turn5.text).toContain("<project_context_index>");
      expect(turn5.text).toContain(`id=${unpinnedB.id}, rev=3, unpinned, updated`);
      expect(turn5.text).not.toContain("<project_memory_pinned>");
      yield* service.recordPromptContextDelivery(turn5.watermark);

      // Archive unpinnedA -> Turn 6 emits ONLY <project_memory_removed> for unpinnedA.
      yield* service.setMemoryStatus({
        projectId,
        memoryId: unpinnedA.id,
        status: "archived",
        actor: { kind: "user" },
      });
      const turn6 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn6.text).toContain("<project_memory_removed>");
      expect(turn6.text).toContain(unpinnedA.id);
      expect(turn6.text).not.toContain(unpinnedB.id);
      expect(turn6.text).not.toContain(pinnedMem.id);
      yield* service.recordPromptContextDelivery(turn6.watermark);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "re-anchors strictly L0 (never L1/L2) after compaction, token span, or turn span and resets counters",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectContextService.ProjectContextService;
      const projectId = ProjectId.make("project-reanchor");
      const deliveryKey = "pthread-reanchor:native-1";

      yield* service.setInstructions({
        projectId,
        instructions: "Hard rule: never drop SQLite tables.",
      });
      yield* service.upsertMemory({
        projectId,
        category: "convention",
        title: "Pinned safety",
        content: "Keep L0 concise and deterministic.",
        pinned: true,
        actor: { kind: "user" },
      });
      const unpinned = yield* service.upsertMemory({
        projectId,
        category: "context",
        title: "Large history note",
        content: "SECRET_UNPINNED_L2_BODY_MUST_NEVER_REANCHOR",
        actor: { kind: "coordinator" },
      });
      const lib = yield* service.addLibraryItem({
        projectId,
        kind: "plan",
        origin: "user_pinned",
        title: "Long rollout plan",
        summary: "SECRET_LIBRARY_SUMMARY_MUST_NEVER_REANCHOR",
        filePath: "docs/plan.md",
      });

      // Turn 1: initial delivery at 10k tokens.
      const turn1 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: { usedTokens: 10_000, maxTokens: 200_000, compactionOrdinal: 0 },
      });
      expect(turn1.text).toContain("<project_context>");
      expect(turn1.reanchoredReason).toBeUndefined();
      yield* service.recordPromptContextDelivery(turn1.watermark);

      // Turn 2: token growth below threshold (40k delta < 64k) -> no re-anchor.
      const turn2 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: { usedTokens: 50_000, maxTokens: 200_000, compactionOrdinal: 0 },
      });
      expect(turn2.text).toBe("");
      expect(turn2.reanchoredReason).toBeUndefined();
      yield* service.recordPromptContextDelivery(turn2.watermark);

      // Turn 3: token growth exceeds 64k threshold (80k - 10k = 70k) -> L0-only re-anchor!
      const turn3 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: { usedTokens: 80_000, maxTokens: 200_000, compactionOrdinal: 0 },
      });
      expect(turn3.reanchoredReason).toBe("token_span");
      expect(turn3.text).toContain('<project_context_reanchor reason="token_span">');
      expect(turn3.text).toContain("Hard rule: never drop SQLite tables.");
      expect(turn3.text).toContain("Keep L0 concise and deterministic.");
      expect(turn3.text).not.toContain("SECRET_UNPINNED_L2_BODY_MUST_NEVER_REANCHOR");
      expect(turn3.text).not.toContain("SECRET_LIBRARY_SUMMARY_MUST_NEVER_REANCHOR");
      expect(turn3.text).not.toContain(unpinned.id);
      expect(turn3.text).not.toContain(lib.id);
      expect(turn3.text).not.toContain("<project_context_index>");
      yield* service.recordPromptContextDelivery(turn3.watermark);

      // Turn 4: immediately after re-anchor at 85k tokens -> counter reset, no spam!
      const turn4 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: { usedTokens: 85_000, maxTokens: 200_000, compactionOrdinal: 0 },
      });
      expect(turn4.text).toBe("");
      expect(turn4.reanchoredReason).toBeUndefined();
      yield* service.recordPromptContextDelivery(turn4.watermark);

      // Turn 5: compaction event (compactionOrdinal 0 -> 4) -> L0-only re-anchor!
      const turn5 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: { usedTokens: 18_000, maxTokens: 200_000, compactionOrdinal: 4 },
      });
      expect(turn5.reanchoredReason).toBe("compaction");
      expect(turn5.text).toContain('<project_context_reanchor reason="compaction">');
      expect(turn5.text).toContain("Hard rule: never drop SQLite tables.");
      expect(turn5.text).toContain("Keep L0 concise and deterministic.");
      expect(turn5.text).not.toContain(unpinned.id);
      expect(turn5.text).not.toContain("<project_context_index>");
      yield* service.recordPromptContextDelivery(turn5.watermark);

      // Turn 6: same compactionOrdinal -> no duplicate compaction re-anchor!
      const turn6 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: { usedTokens: 22_000, maxTokens: 200_000, compactionOrdinal: 4 },
      });
      expect(turn6.text).toBe("");
      yield* service.recordPromptContextDelivery(turn6.watermark);

      // Turn span fallback when token usage is unavailable (custom policy turnSpanThreshold: 2).
      const turn7 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: {
          usedTokens: null,
          compactionOrdinal: 4,
          reanchorPolicy: { turnSpanThreshold: 2 },
        },
      });
      expect(turn7.reanchoredReason).toBe("turn_span");
      expect(turn7.text).toContain('<project_context_reanchor reason="turn_span">');
      expect(turn7.text).not.toContain(unpinned.id);
      yield* service.recordPromptContextDelivery(turn7.watermark);

      // Next turn after turn_span reset emits nothing.
      const turn8 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: {
          usedTokens: null,
          compactionOrdinal: 4,
          reanchorPolicy: { turnSpanThreshold: 2 },
        },
      });
      expect(turn8.text).toBe("");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "supports selective worker pre-expansion (contextIds) and strict project-isolated L2 reads",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectContextService.ProjectContextService;
      const projectA = ProjectId.make("project-select-a");
      const projectB = ProjectId.make("project-select-b");

      yield* service.setInstructions({ projectId: projectA, instructions: "Rule A" });
      const memA1 = yield* service.upsertMemory({
        projectId: projectA,
        category: "decision",
        title: "Relevant decision",
        content: "Use progressive disclosure for workers.",
        actor: { kind: "coordinator" },
      });
      const memA2 = yield* service.upsertMemory({
        projectId: projectA,
        category: "context",
        title: "Unrelated history",
        content: "UNRELATED_BODY_SHOULD_STAY_L1",
        actor: { kind: "coordinator" },
      });
      const memB = yield* service.upsertMemory({
        projectId: projectB,
        category: "decision",
        title: "Other project secret",
        content: "CROSS_PROJECT_SECRET",
        actor: { kind: "user" },
      });
      const libA = yield* service.addLibraryItem({
        projectId: projectA,
        kind: "reference",
        origin: "user_pinned",
        title: "Worker spec",
        summary: "Detailed worker protocol notes.",
        filePath: "docs/worker.md",
      });

      // Remote-style preExpandIds puts only requested IDs in <project_context_expanded>.
      const remotePrompt = yield* service.formatPromptContext({
        projectId: projectA,
        preExpandIds: [memA1.id, libA.id, memB.id],
      });
      expect(remotePrompt).toContain("<project_context_expanded>");
      expect(remotePrompt).toContain("Use progressive disclosure for workers.");
      expect(remotePrompt).toContain("Detailed worker protocol notes.");
      expect(remotePrompt).toContain("<project_context_index>");
      expect(remotePrompt).toContain(`id=${memA2.id}`);
      expect(remotePrompt).not.toContain("UNRELATED_BODY_SHOULD_STAY_L1");
      expect(remotePrompt).not.toContain("CROSS_PROJECT_SECRET");

      // Local-style formatSelectedContextForPrompt + extractPreExpandedProjectContextIds + watermark.
      const selectedBlock = yield* service.formatSelectedContextForPrompt({
        projectId: projectA,
        ids: [memA1.id, libA.id, memB.id],
      });
      expect(selectedBlock).toContain("Use progressive disclosure for workers.");
      expect(selectedBlock).not.toContain("CROSS_PROJECT_SECRET");
      const extractedIds = extractPreExpandedProjectContextIds(selectedBlock);
      expect(extractedIds).toEqual([memA1.id, libA.id]);

      const workerKey = "pthread-worker:native-1";
      const workerTurn1 = yield* service.preparePromptContextDelivery({
        projectId: projectA,
        deliveryKey: workerKey,
        preExpandedIds: extractedIds,
      });
      // memA1 and libA were already pre-expanded inline -> omitted from L1 index on Turn 1!
      expect(workerTurn1.text).toContain("Rule A");
      expect(workerTurn1.text).toContain(`id=${memA2.id}`);
      expect(workerTurn1.text).not.toContain(memA1.id);
      expect(workerTurn1.text).not.toContain(libA.id);
      yield* service.recordPromptContextDelivery(workerTurn1.watermark);

      // Turn 2 with no edits -> empty (L2 watermark remembers memA1 & libA).
      const workerTurn2 = yield* service.preparePromptContextDelivery({
        projectId: projectA,
        deliveryKey: workerKey,
      });
      expect(workerTurn2.text).toBe("");
      yield* service.recordPromptContextDelivery(workerTurn2.watermark);

      // L2 readContextItems enforces strict project isolation and reports missing/cross-project IDs.
      const readResult = yield* service.readContextItems({
        projectId: projectA,
        memoryIds: [memA1.id, memB.id, ProjectMemoryId.make("pmem_nonexistent")],
        libraryItemIds: [libA.id],
        includeInstructions: true,
      });
      expect(readResult.instructions).toBe("Rule A");
      expect(readResult.memories.map((m) => m.id)).toEqual([memA1.id]);
      expect(readResult.libraryItems.map((item) => item.id)).toEqual([libA.id]);
      expect(readResult.missingIds).toEqual([memB.id, "pmem_nonexistent"]);

      // P2-1: formatSelectedContextForPrompt excludes already-pinned L0 memories to prevent duplication.
      const pinnedA = yield* service.upsertMemory({
        projectId: projectA,
        category: "convention",
        title: "Pinned L0 invariant",
        content: "ALREADY_IN_L0_PINNED",
        pinned: true,
        actor: { kind: "user" },
      });
      const selectedWithPinned = yield* service.formatSelectedContextForPrompt({
        projectId: projectA,
        ids: [pinnedA.id, memA1.id],
      });
      expect(selectedWithPinned).toContain(memA1.id);
      expect(selectedWithPinned).not.toContain(pinnedA.id);
      expect(selectedWithPinned).not.toContain("ALREADY_IN_L0_PINNED");
      expect(
        yield* service.formatSelectedContextForPrompt({
          projectId: projectA,
          ids: [pinnedA.id],
        }),
      ).toBe("");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "records omitted L1 watermarks on overflow so unchanged turns emit zero delta and bounded deltas stay capped",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectContextService.ProjectContextService;
      const projectId = ProjectId.make("project-l1-overflow");
      const deliveryKey = "pthread-overflow:native-1";

      const createdMemories: Array<ProjectMemoryId> = [];
      for (let index = 0; index < 45; index += 1) {
        const mem = yield* service.upsertMemory({
          projectId,
          category: "context",
          title: `Background memory entry number ${String(index).padStart(2, "0")} with extra title length`,
          content: `Detailed body ${index}`,
          actor: { kind: "coordinator" },
        });
        createdMemories.push(mem.id);
      }

      // Turn 1 truncates L1 manifest at budget and records omitted items at tier "omitted".
      const turn1 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn1.text).toContain("<project_context_index>");
      expect(turn1.text).toContain("more memories; call t3_project_memory_list to browse");
      yield* service.recordPromptContextDelivery(turn1.watermark);

      // Turn 2 with no changes MUST emit empty string (no dump of previously omitted entries).
      const turn2 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn2.text).toBe("");
      yield* service.recordPromptContextDelivery(turn2.watermark);

      // Find an omitted memory and edit it -> Turn 3 emits ONLY that single edited memory.
      const omittedId = createdMemories.find((id) => !turn1.text.includes(id));
      expect(omittedId).toBeDefined();
      yield* service.upsertMemory({
        projectId,
        memoryId: omittedId!,
        category: "decision",
        title: "Edited previously omitted memory",
        content: "Updated content",
        actor: { kind: "user" },
      });
      const turn3 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn3.text).toContain("<project_context_delta>");
      expect(turn3.text).toContain(`Edited previously omitted memory (id=${omittedId!}, rev=2)`);
      expect(turn3.text.length).toBeLessThan(400);
      yield* service.recordPromptContextDelivery(turn3.watermark);

      // Turn 4 with no changes again emits empty string.
      const turn4 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn4.text).toBe("");
      yield* service.recordPromptContextDelivery(turn4.watermark);

      // Burst of 50 new memories in one turn caps the delta manifest and does not loop-dump on the next turn.
      for (let index = 0; index < 50; index += 1) {
        yield* service.upsertMemory({
          projectId,
          category: "context",
          title: `Burst memory entry ${String(index).padStart(2, "0")} with descriptive title text`,
          content: `Burst body ${index}`,
          actor: { kind: "coordinator" },
        });
      }
      const turn5 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn5.text).toContain("<project_context_delta>");
      expect(turn5.text).toContain(
        "more updated/added memories; call t3_project_memory_list to browse",
      );
      expect(turn5.text.length).toBeLessThan(3_200);
      yield* service.recordPromptContextDelivery(turn5.watermark);

      const turn6 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn6.text).toBe("");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "preserves full updated L0 instructions and newly pinned memories during concurrent re-anchor and detects sharp token drops via lastObservedTokens",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectContextService.ProjectContextService;
      const projectId = ProjectId.make("project-reanchor-concurrent");
      const deliveryKey = "pthread-reanchor-concurrent:native-1";

      yield* service.setInstructions({
        projectId,
        instructions: "Initial short rule.",
      });
      yield* service.upsertMemory({
        projectId,
        category: "convention",
        title: "Pinned rule 1",
        content: "A".repeat(900),
        pinned: true,
        actor: { kind: "user" },
      });

      // Turn 1 starts with unknown token telemetry (usedTokens: null -> l0AnchoredAtTokens: 0, lastObservedTokens: null).
      const turn1 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: { usedTokens: null, compactionOrdinal: 0 },
      });
      expect(turn1.text).toContain("Initial short rule.");
      yield* service.recordPromptContextDelivery(turn1.watermark);

      // Turns 2 & 3 grow observed tokens to 30k then 50k (below 64k token_span threshold).
      const turn2 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: { usedTokens: 30_000, maxTokens: 200_000, compactionOrdinal: 0 },
      });
      expect(turn2.text).toBe("");
      yield* service.recordPromptContextDelivery(turn2.watermark);

      const turn3 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: { usedTokens: 50_000, maxTokens: 200_000, compactionOrdinal: 0 },
      });
      expect(turn3.text).toBe("");
      yield* service.recordPromptContextDelivery(turn3.watermark);

      // Before Turn 4: update instructions to >2000 chars AND pin a second large L0 memory,
      // while native token count drops sharply from 50k -> 12k (>=40% drop, no compaction turn item).
      const longRuleMarker = "TAIL_MARKER_BEYOND_2000_CHARS";
      const longInstructions = `${"R".repeat(2_300)} ${longRuleMarker}`;
      yield* service.setInstructions({ projectId, instructions: longInstructions });
      const newPinned = yield* service.upsertMemory({
        projectId,
        category: "decision",
        title: "Pinned rule 2",
        content: `${"B".repeat(900)} SECOND_PINNED_TAIL`,
        pinned: true,
        actor: { kind: "user" },
      });

      const turn4 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: { usedTokens: 12_000, maxTokens: 200_000, compactionOrdinal: 0 },
      });
      // P1-4: sharp drop vs lastObservedTokens (50k -> 12k) triggers compaction re-anchor even though l0AnchoredAtTokens was 0.
      expect(turn4.reanchoredReason).toBe("compaction");
      expect(turn4.text).toContain('<project_context_reanchor reason="compaction">');
      // P1-2: freshly updated >2000-char instructions and newly pinned L0 memory are preserved intact.
      expect(turn4.text).toContain(longRuleMarker);
      expect(turn4.text).toContain(newPinned.id);
      expect(turn4.text).toContain("SECOND_PINNED_TAIL");
      yield* service.recordPromptContextDelivery(turn4.watermark);

      // Turn 5 at 15k tokens does not repeat re-anchor or emit duplicate delta.
      const turn5 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey,
        sessionMetrics: { usedTokens: 15_000, maxTokens: 200_000, compactionOrdinal: 0 },
      });
      expect(turn5.text).toBe("");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("clips UTF-16 surrogate pairs cleanly without leaving lone high surrogates", () =>
  Effect.sync(() => {
    const emojiInstructions = `${"a".repeat(9)}🚀tail`;
    const formatted = formatProjectContextForPrompt({
      instructions: emojiInstructions,
      maxInstructionChars: 10,
    });
    // Index 9 is the high surrogate of 🚀; safeUtf16Slice must drop it rather than splitting the pair.
    expect(formatted).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(formatted).toContain("aaaaaaaaa\n...(truncated to fit context budget)");
  }),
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

    // Memory create, update, pin, and status change.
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

    yield* service.setMemoryPinned({
      projectId: projectA,
      memoryId: memory.id,
      pinned: true,
      actor: { kind: "user" },
    });
    const revPin = yield* takeNextRevision();
    expect(revPin).toBeGreaterThan(rev4);

    yield* service.setMemoryStatus({
      projectId: projectA,
      memoryId: memory.id,
      status: "archived",
      actor: { kind: "user" },
    });
    const rev5 = yield* takeNextRevision();
    expect(rev5).toBeGreaterThan(revPin);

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

      // Turn 1 delivers initial instructions + two memories (one pinned, one unpinned).
      yield* service.setInstructions({ projectId, instructions: "Rule A" });
      const mem1 = yield* service.upsertMemory({
        projectId,
        category: "decision",
        title: "Keep SQLite",
        content: "SQLite stays primary.",
        pinned: true,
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
      expect(turn1.text).toContain(`id=${mem2.id}`);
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
      expect(turn2.text).toContain("<project_memory_removed>");
      expect(turn2.text).toContain(mem2.id);
      expect(turn2.text).not.toContain("SQLite stays primary.");
      yield* service.recordPromptContextDelivery(turn2.watermark);

      // Roll back Turn 2 (preserving Turn 1 on the same native thread).
      yield* service.invalidatePromptContextDeliveries({
        projectId,
        providerThreadId,
        attemptIds: ["att-2"],
      });

      // Turn 3 compares against surviving Turn 1 and resends Rule B + mem2 removal delta.
      const turn3 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: att3Key,
        priorDeliveryKeys: [att1Key, baseKey],
      });
      expect(turn3.text).toContain("Rule B");
      expect(turn3.text).toContain("<project_memory_removed>");
      expect(turn3.text).toContain(mem2.id);
      expect(turn3.text).not.toContain("SQLite stays primary.");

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
      expect(otherNext.text).toContain("<project_memory_removed>");
      expect(otherNext.text).toContain(mem2.id);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "migrates pre-173 databases cleanly and enforces strict 0-token isolation for archived memories",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 172 });
      const projectId = ProjectId.make("project-mig-173");

      // Seed an active memory and a previously archived+pinned memory under schema 172.
      yield* sql`
        INSERT INTO project_memories
          (id, project_id, category, title, content, status, pinned, revision, source_json, updated_by_json, created_at, updated_at)
        VALUES
          ('pmem_legacy_active', ${projectId}, 'decision', 'Active legacy', 'Still active', 'active', 1, 1, '{"kind":"user"}', '{"kind":"user"}', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'),
          ('pmem_legacy_archived', ${projectId}, 'convention', 'Archived legacy', 'SECRET_ARCHIVED_LEGACY', 'archived', 1, 2, '{"kind":"user"}', '{"kind":"user"}', '2026-10-01T00:00:00.000Z', '2026-10-15T00:00:00.000Z')
      `;

      // Upgrade to head (173) and verify backfill + defaults.
      const applied = yield* runMigrations();
      expect(applied).toEqual([[173, "ProjectMemoryLifecycleAndHygiene"]]);

      const service = yield* ProjectContextService.ProjectContextService;
      const snapshot = yield* service.get(projectId);
      expect(snapshot.lastMemoryAuditAt).toBeNull();
      const legacyArchived = snapshot.memories.find((m) => m.id === "pmem_legacy_archived");
      const legacyActive = snapshot.memories.find((m) => m.id === "pmem_legacy_active");
      expect(legacyArchived?.pinned).toBe(false);
      expect(legacyArchived?.archivedAt).toBe("2026-10-15T00:00:00.000Z");
      expect(legacyArchived?.hitCount).toBe(0);
      expect(legacyArchived?.lastUsedAt).toBeNull();
      expect(legacyActive?.pinned).toBe(true);
      expect(legacyActive?.archivedAt).toBeNull();

      // Archiving an L0 pinned memory forces it out of L0 and sets archivedAt.
      const archivedNow = yield* service.setMemoryStatus({
        projectId,
        memoryId: ProjectMemoryId.make("pmem_legacy_active"),
        status: "archived",
        actor: { kind: "user" },
      });
      expect(archivedNow.status).toBe("archived");
      expect(archivedNow.pinned).toBe(false);
      expect(archivedNow.archivedAt).not.toBeNull();

      // Pinning an archived memory is rejected cleanly.
      const pinArchivedExit = yield* Effect.exit(
        service.setMemoryPinned({
          projectId,
          memoryId: archivedNow.id,
          pinned: true,
          actor: { kind: "user" },
        }),
      );
      expect(Exit.isFailure(pinArchivedExit)).toBe(true);

      // Fresh session prompt delivery and watermarks contain ZERO tokens/watermarks for archived memories.
      const freshDelivery = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: "pthread-archived-zero:native-1",
      });
      expect(freshDelivery.text).toBe("");
      expect(freshDelivery.watermark.deliveredItemsJson).toBe(
        JSON.stringify({ version: 1, memories: {}, library: {} }),
      );

      // L2 read excludes archived memories.
      const readRes = yield* service.readContextItems({
        projectId,
        memoryIds: [archivedNow.id, ProjectMemoryId.make("pmem_legacy_archived")],
      });
      expect(readRes.memories).toEqual([]);
      expect(readRes.missingIds).toEqual([archivedNow.id, "pmem_legacy_archived"]);

      // Physical deletion works and is idempotent.
      const removed = yield* service.removeMemory({
        projectId,
        memoryId: ProjectMemoryId.make("pmem_legacy_archived"),
      });
      expect(removed).toEqual({ removed: true, title: "Archived legacy" });
      expect(
        yield* service.removeMemory({
          projectId,
          memoryId: ProjectMemoryId.make("pmem_legacy_archived"),
        }),
      ).toEqual({ removed: false, title: null });
    }).pipe(
      Effect.provide(
        ProjectContextService.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          Layer.provideMerge(NodeCrypto.layer),
        ),
      ),
    ),
);

it.effect(
  "tracks L2 memory hits silently with cooldown without bumping revision, replaying context, or emitting change chatter",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectContextService.ProjectContextService;
      const projectId = ProjectId.make("project-usage-tracking");
      const deliveryKey = "pthread-usage:native-1";
      const revisions = yield* Queue.unbounded<number>();
      const streamFiber = yield* service.subscribeChanges(projectId).pipe(
        Stream.runForEach((rev) => Queue.offer(revisions, rev)),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.addFinalizer(() => Fiber.interrupt(streamFiber));

      const mem = yield* service.upsertMemory({
        projectId,
        category: "decision",
        title: "Track read frequency",
        content: "Increment hitCount without mutating revision.",
        actor: { kind: "coordinator" },
      });
      yield* Queue.take(revisions);
      expect(mem.hitCount).toBe(0);
      expect(mem.lastUsedAt).toBeNull();

      // Deliver Turn 1 watermark.
      const turn1 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn1.text).toContain(mem.id);
      yield* service.recordPromptContextDelivery(turn1.watermark);

      // First L2 read records hitCount=1 and lastUsedAt without bumping revision or updatedAt.
      const read1 = yield* service.readContextItems({ projectId, memoryIds: [mem.id] });
      expect(read1.memories).toHaveLength(1);
      expect(read1.memories[0]?.hitCount).toBe(1);
      expect(read1.memories[0]?.lastUsedAt).not.toBeNull();
      expect(read1.memories[0]?.revision).toBe(1);
      expect(read1.memories[0]?.updatedAt).toBe(mem.updatedAt);

      // Next turn produces 0-token empty delta (no context replay triggered by usage telemetry).
      const turn2 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn2.text).toBe("");
      yield* service.recordPromptContextDelivery(turn2.watermark);

      // Immediate repeated read within 60s cooldown does not amplify writes.
      const read2 = yield* service.readContextItems({ projectId, memoryIds: [mem.id] });
      expect(read2.memories[0]?.hitCount).toBe(1);

      // After 61s cooldown expires, a subsequent read increments hitCount to 2 cleanly.
      yield* TestClock.adjust("61 seconds");
      const read3 = yield* service.readContextItems({ projectId, memoryIds: [mem.id] });
      expect(read3.memories[0]?.hitCount).toBe(2);
      expect(read3.memories[0]?.revision).toBe(1);
      expect(read3.memories[0]?.updatedAt).toBe(mem.updatedAt);

      // Still zero change stream chatter and zero spurious context replay.
      yield* Effect.yieldNow;
      expect(yield* Queue.clear(revisions)).toEqual([]);
      const turn3 = yield* service.preparePromptContextDelivery({ projectId, deliveryKey });
      expect(turn3.text).toBe("");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "runs rule-based fallback memory audit when no model is available without mutating state",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ProjectContextService.ProjectContextService;
      const projectId = ProjectId.make("project-audit-fallback");

      yield* TestClock.setTime(Date.parse("2026-12-20T12:00:00.000Z"));
      const dupA = yield* service.upsertMemory({
        projectId,
        category: "convention",
        title: "Coordinator 派单规则",
        content: "派单必须附带用户原话。",
        actor: { kind: "coordinator" },
      });
      const dupB = yield* service.upsertMemory({
        projectId,
        category: "convention",
        title: "Coordinator 派单规则补充",
        content: "明确说明验收标准与目标分支。",
        actor: { kind: "coordinator" },
      });
      const coldL1 = yield* service.upsertMemory({
        projectId,
        category: "context",
        title: "Temporary Q3 rollout checklist",
        content: "Old checklist from months ago.",
        actor: { kind: "user" },
      });
      const coldPinnedL0 = yield* service.upsertMemory({
        projectId,
        category: "decision",
        title: "Core database invariant",
        content: "Never drop tables.",
        pinned: true,
        actor: { kind: "user" },
      });
      const freshL1 = yield* service.upsertMemory({
        projectId,
        category: "decision",
        title: "Fresh architecture decision",
        content: "Use transactional batch apply.",
        actor: { kind: "user" },
      });

      // Backdate coldL1 and coldPinnedL0 by 45 days.
      yield* sql`
        UPDATE project_memories
        SET updated_at = '2026-11-05T12:00:00.000Z', created_at = '2026-11-05T12:00:00.000Z'
        WHERE id IN (${coldL1.id}, ${coldPinnedL0.id})
      `;

      const report = yield* service.runMemoryAudit({ projectId });
      expect(report.mode).toBe("rule_based");
      expect(report.modelLabel).toBeNull();
      expect(report.fallbackReason).toBe("no_model_available");
      expect(report.analyzedActiveCount).toBe(5);

      const mergeSuggestion = report.suggestions.find((item) => item.kind === "merge");
      expect(mergeSuggestion).toBeDefined();
      if (mergeSuggestion?.kind === "merge") {
        expect(new Set(mergeSuggestion.sourceMemoryIds)).toEqual(new Set([dupA.id, dupB.id]));
        expect(mergeSuggestion.mergedContent).toContain("派单必须附带用户原话");
        expect(mergeSuggestion.mergedContent).toContain("明确说明验收标准与目标分支");
      }

      const archiveSuggestions = report.suggestions.filter((item) => item.kind === "archive");
      expect(archiveSuggestions.map((item) => item.memoryId)).toEqual([coldL1.id]);
      // L0 pinned and fresh L1 memories are never suggested for cold archiving, and fallback never proposes delete.
      expect(report.suggestions.some((item) => item.kind === "delete")).toBe(false);
      expect(
        report.suggestions.some(
          (item) =>
            item.kind !== "merge" &&
            (item.memoryId === coldPinnedL0.id || item.memoryId === freshL1.id),
        ),
      ).toBe(false);

      // Running audit never mutates memories or stamps lastMemoryAuditAt.
      const snapshotAfterAudit = yield* service.get(projectId);
      expect(snapshotAfterAudit.lastMemoryAuditAt).toBeNull();
      expect(snapshotAfterAudit.memories.filter((m) => m.status === "active")).toHaveLength(5);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "parses and sanitizes LLM memory audit suggestions, falls back on model failure, and applies selected actions transactionally",
  () =>
    Effect.gen(function* () {
      let failModel = false;
      let targetPinnedId = "";
      let targetMergeAId = "";
      let targetMergeBId = "";
      let targetJunkId = "";
      const makeLlmLayer = () => {
        const db = Layer.effectDiscard(runMigrations()).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        );
        const settingsLayer = ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              displayName: "Antigravity",
              enabled: true,
              config: {},
            },
          },
        });
        const registryLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([
            {
              instanceId: ProviderInstanceId.make("antigravity"),
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              installed: true,
              status: "ready",
              auth: { status: "authenticated" },
              models: [
                {
                  slug: "gemini-2.5-flash-lite",
                  name: "Gemini 2.5 Flash Lite",
                  supportsTextGeneration: true,
                },
              ],
            } as unknown as ServerProvider,
          ]),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]);
        const textGenLayer = Layer.succeed(TextGeneration.TextGeneration, {
          generateProjectMemoryAudit: (input: ProjectMemoryAuditGenerationInput) => {
            if (failModel) {
              return Effect.fail(
                new TextGenerationError({
                  operation: "generateProjectMemoryAudit",
                  detail: "model quota exhausted",
                }),
              );
            }
            expect(input.prompt).toContain(targetPinnedId);
            expect(input.prompt).toContain(targetMergeAId);
            expect(input.prompt).toContain(targetMergeBId);
            expect(input.prompt).toContain(targetJunkId);
            return Effect.succeed({
              suggestions: [
                {
                  kind: "archive" as const,
                  memoryIds: [targetPinnedId],
                  reason: "Completed milestone note; safe to archive.",
                  mergedCategory: "context" as const,
                  mergedTitle: "",
                  mergedContent: "",
                  mergedPinned: false,
                },
                {
                  kind: "merge" as const,
                  memoryIds: [targetMergeAId, targetMergeBId, "pmem_foreign_invalid"],
                  reason: "Combine two duplicate build notes.",
                  mergedCategory: "convention" as const,
                  mergedTitle: "Unified build convention",
                  mergedContent: "Run targeted vp test and check:changed before PR.",
                  mergedPinned: false,
                },
                {
                  // Duplicate/conflicting target already claimed by archive above -> must be stripped.
                  kind: "delete" as const,
                  memoryIds: [targetPinnedId],
                  reason: "Conflicting duplicate suggestion.",
                  mergedCategory: "context" as const,
                  mergedTitle: "",
                  mergedContent: "",
                  mergedPinned: false,
                },
                {
                  kind: "delete" as const,
                  memoryIds: [targetJunkId],
                  reason: "Broken empty placeholder entry.",
                  mergedCategory: "context" as const,
                  mergedTitle: "",
                  mergedContent: "",
                  mergedPinned: false,
                },
              ],
            });
          },
        } as unknown as TextGeneration.TextGeneration["Service"]);

        return ProjectContextService.layer.pipe(
          Layer.provideMerge(db),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provide(Layer.mergeAll(settingsLayer, registryLayer, textGenLayer)),
        );
      };

      yield* Effect.gen(function* () {
        const service = yield* ProjectContextService.ProjectContextService;
        const projectId = ProjectId.make("project-audit-llm");
        yield* TestClock.setTime(Date.parse("2026-12-20T12:00:00.000Z"));

        const mPinned = yield* service.upsertMemory({
          projectId,
          category: "context",
          title: "Completed beta migration",
          content: "Pinned temporary rollout checklist.",
          pinned: true,
          actor: { kind: "user" },
        });
        const mMergeA = yield* service.upsertMemory({
          projectId,
          category: "convention",
          title: "Build rule A",
          content: "Run vp test run on modified specs.",
          actor: { kind: "coordinator" },
        });
        const mMergeB = yield* service.upsertMemory({
          projectId,
          category: "convention",
          title: "Build rule B",
          content: "Run vp run check:changed before pushing.",
          actor: { kind: "coordinator" },
        });
        const mJunk = yield* service.upsertMemory({
          projectId,
          category: "context",
          title: "asdf test",
          content: "placeholder",
          actor: { kind: "user" },
        });
        targetPinnedId = mPinned.id;
        targetMergeAId = mMergeA.id;
        targetMergeBId = mMergeB.id;
        targetJunkId = mJunk.id;
        // Seed a read hit on mMergeA so we verify merged memory carries usage history.
        yield* service.readContextItems({ projectId, memoryIds: [mMergeA.id] });

        const llmReport = yield* service.runMemoryAudit({ projectId });
        expect(llmReport.mode).toBe("llm");
        expect(llmReport.modelLabel).toBe("Antigravity · gemini-2.5-flash-lite");
        expect(llmReport.fallbackReason).toBeNull();
        expect(llmReport.suggestions).toHaveLength(3);
        expect(llmReport.suggestions.map((s) => s.kind)).toEqual(["archive", "merge", "delete"]);
        const mergeItem = llmReport.suggestions[1];
        expect(mergeItem?.kind).toBe("merge");
        if (mergeItem?.kind === "merge") {
          expect(mergeItem.sourceMemoryIds).toEqual([mMergeA.id, mMergeB.id]);
        }

        // Model failure gracefully degrades to rule-based without crashing.
        failModel = true;
        const failedFallback = yield* service.runMemoryAudit({ projectId });
        expect(failedFallback.mode).toBe("rule_based");
        expect(failedFallback.fallbackReason).toBe("model_failed");
        expect(failedFallback.modelLabel).toBeNull();

        // Atomic rollback: invalid target in batch leaves valid targets untouched.
        const badApply = yield* Effect.exit(
          service.applyMemoryAudit({
            projectId,
            actor: { kind: "user" },
            actions: [
              { kind: "archive", memoryId: mPinned.id },
              { kind: "delete", memoryId: ProjectMemoryId.make("pmem_missing_rollback") },
            ],
          }),
        );
        expect(Exit.isFailure(badApply)).toBe(true);
        const afterRollback = yield* service.get(projectId);
        expect(afterRollback.lastMemoryAuditAt).toBeNull();
        expect(afterRollback.memories.find((m) => m.id === mPinned.id)?.status).toBe("active");
        expect(afterRollback.memories.find((m) => m.id === mPinned.id)?.pinned).toBe(true);

        // Apply valid batch: archive pinned, merge A+B, delete junk.
        const applied = yield* service.applyMemoryAudit({
          projectId,
          actor: { kind: "user" },
          actions: [
            { kind: "archive", memoryId: mPinned.id },
            {
              kind: "merge",
              sourceMemoryIds: [mMergeA.id, mMergeB.id],
              category: "convention",
              title: "Unified build convention",
              content: "Run targeted vp test and check:changed before PR.",
              pinned: false,
            },
            { kind: "delete", memoryId: mJunk.id },
          ],
        });
        expect(applied.archivedCount).toBe(1);
        expect(applied.mergedCount).toBe(1);
        expect(applied.deletedCount).toBe(1);
        expect(applied.createdMemoryIds).toHaveLength(1);
        expect(applied.lastMemoryAuditAt).toBe(IsoDateTime.make("2026-12-20T12:00:00.000Z"));

        const finalSnapshot = yield* service.get(projectId);
        expect(finalSnapshot.lastMemoryAuditAt).toBe(applied.lastMemoryAuditAt);
        const archivedPinned = finalSnapshot.memories.find((m) => m.id === mPinned.id);
        expect(archivedPinned?.status).toBe("archived");
        expect(archivedPinned?.pinned).toBe(false);
        expect(archivedPinned?.archivedAt).not.toBeNull();
        expect(finalSnapshot.memories.find((m) => m.id === mMergeA.id)?.status).toBe("archived");
        expect(finalSnapshot.memories.find((m) => m.id === mMergeB.id)?.status).toBe("archived");
        expect(finalSnapshot.memories.find((m) => m.id === mJunk.id)).toBeUndefined();

        const consolidated = finalSnapshot.memories.find(
          (m) => m.id === applied.createdMemoryIds[0],
        );
        expect(consolidated?.status).toBe("active");
        expect(consolidated?.title).toBe("Unified build convention");
        expect(consolidated?.hitCount).toBe(1);
        expect(consolidated?.lastUsedAt).not.toBeNull();

        // Fresh prompt delivery contains ONLY the consolidated active memory (0 tokens for archived/deleted).
        const prompt = yield* service.preparePromptContextDelivery({
          projectId,
          deliveryKey: "pthread-post-audit:native-1",
        });
        expect(prompt.text).toContain("Unified build convention");
        expect(prompt.text).not.toContain(mPinned.id);
        expect(prompt.text).not.toContain(mMergeA.id);
        expect(prompt.text).not.toContain(mMergeB.id);
        expect(prompt.text).not.toContain(mJunk.id);
      }).pipe(Effect.provide(makeLlmLayer()));
    }),
);
