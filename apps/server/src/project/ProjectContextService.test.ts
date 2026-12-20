import {
  EnvironmentId,
  extractPreExpandedProjectContextIds,
  formatPinnedProjectMemoriesForPrompt,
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

      // Re-adding instructions and restoring the pinned memory delivers them again.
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
