import type {
  OrchestrationV2SummarizeCommandInput,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  commandCanUseModelSummary,
  commandSummaryRevision,
  usableCommandDescription,
} from "@t3tools/shared/toolActivity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export interface CommandSummaryResult {
  readonly summary: string | null;
}

export class CommandSummaryService extends Context.Service<
  CommandSummaryService,
  {
    readonly summarizeCommand: (
      input: OrchestrationV2SummarizeCommandInput,
    ) => Effect.Effect<CommandSummaryResult>;
  }
>()("t3/orchestration-v2/CommandSummaryService") {}

const MAX_ITEM_CACHE_ENTRIES = 1_000;
const MAX_CONTENT_CACHE_ENTRIES = 500;
const FAILURE_CACHE_TTL_MS = 60_000;
const MAX_CONCURRENT_SUMMARIES = 3;
const SUMMARY_TIMEOUT = "5 seconds";
const MAX_CONTEXT_CHARS = 400;

interface CachedSummary {
  readonly summary: string | null;
  readonly expiresAt: number | null;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const semaphore = yield* Semaphore.make(MAX_CONCURRENT_SUMMARIES);

  const itemCache = new Map<string, CachedSummary>();
  const contentCache = new Map<string, string>();
  const inFlight = new Map<string, Deferred.Deferred<CommandSummaryResult>>();

  const computeSummary = Effect.fn("CommandSummaryService.computeSummary")(function* (
    input: OrchestrationV2SummarizeCommandInput,
    item: Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
    command: string,
  ): Effect.fn.Return<CommandSummaryResult> {
    const records = yield* threads
      .getThreadRecords(
        input.threadId,
        item.runId !== null ? ["runs", "turnItems"] : [],
        item.runId !== null
          ? {
              runIds: [item.runId],
              turnItemRunId: item.runId,
              turnItemTypes: ["reasoning"],
            }
          : undefined,
      )
      .pipe(Effect.option);
    if (Option.isNone(records)) {
      return { summary: null };
    }
    const { thread, runs, turnItems } = records.value;
    const run =
      item.runId !== null ? runs.find((candidate) => candidate.id === item.runId) : undefined;
    // Reopening a historical session can reuse labels but must not start new model work.
    if (item.runId !== null && (!run || !ThreadManagementService.isActiveRun(run))) {
      return { summary: null };
    }
    if (item.runId === null && item.status !== "running") return { summary: null };
    const sourceSelection = run?.modelSelection ?? thread.modelSelection;
    // Strip heavy reasoning options while preserving the thread's/agent's own provider and model.
    const modelSelection: ModelSelection = {
      instanceId: sourceSelection.instanceId,
      model: sourceSelection.model,
    };

    let precedingReasoning: string | undefined;
    let bestOrdinal = -1;
    for (const candidate of turnItems) {
      if (
        candidate.type === "reasoning" &&
        candidate.ordinal < item.ordinal &&
        candidate.ordinal > bestOrdinal
      ) {
        const text = candidate.text.trim();
        if (text.length > 0) {
          bestOrdinal = candidate.ordinal;
          precedingReasoning =
            text.length > MAX_CONTEXT_CHARS ? text.slice(-MAX_CONTEXT_CHARS) : text;
        }
      }
    }

    const contentKey = `${modelSelection.instanceId}\0${modelSelection.model}\0${command}\0${precedingReasoning ?? ""}`;
    const cachedByContent = contentCache.get(contentKey);
    if (cachedByContent !== undefined) {
      return { summary: cachedByContent };
    }

    const project = yield* projects
      .get(thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const worktreePath = thread.worktreePath;
    const worktreeExists =
      worktreePath !== null &&
      (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));
    const cwd = worktreeExists
      ? worktreePath
      : Option.isSome(project)
        ? project.value.workspaceRoot
        : process.cwd();

    // A status label loses its value while waiting behind a backlog of other turns.
    const generated = yield* semaphore
      .withPermitsIfAvailable(1)(
        textGeneration
          .generateCommandSummary({
            cwd,
            command,
            ...(precedingReasoning === undefined ? {} : { context: precedingReasoning }),
            modelSelection,
            projectId: thread.projectId,
            responseTimeout: SUMMARY_TIMEOUT,
          })
          .pipe(
            Effect.tapError((cause) =>
              Effect.logDebug("Command summary generation failed", {
                threadId: input.threadId,
                itemId: input.itemId,
                modelSelection,
                cause,
              }),
            ),
            Effect.timeoutOption(SUMMARY_TIMEOUT),
            Effect.orElseSucceed(() => Option.none()),
          ),
      )
      .pipe(Effect.map(Option.flatten));
    if (Option.isNone(generated)) {
      return { summary: null };
    }
    const summary = usableCommandDescription(generated.value.summary, command) ?? null;
    if (summary !== null) {
      setBounded(contentCache, contentKey, summary, MAX_CONTENT_CACHE_ENTRIES);
    }
    return { summary };
  });

  const summarizeCommand: CommandSummaryService["Service"]["summarizeCommand"] = Effect.fn(
    "CommandSummaryService.summarizeCommand",
  )(function* (input) {
    const { item } = yield* threads
      .getTurnItem({ threadId: input.threadId, itemId: input.itemId })
      .pipe(Effect.orElseSucceed(() => ({ item: null })));
    if (item?.type !== "command_execution") return { summary: null };
    const command = item.input.trim();
    if (
      !command ||
      (input.revision !== undefined && input.revision !== commandSummaryRevision(command))
    ) {
      return { summary: null };
    }
    const nativeSummary = usableCommandDescription(item.description, command);
    if (nativeSummary) return { summary: nativeSummary };
    if (!commandCanUseModelSummary(command)) return { summary: null };
    const key = `${input.threadId}\0${input.itemId}\0${command}`;
    const now = yield* Clock.currentTimeMillis;
    const cached = itemCache.get(key);
    if (cached !== undefined && (cached.expiresAt === null || cached.expiresAt > now)) {
      return { summary: cached.summary };
    }
    const existingFlight = inFlight.get(key);
    if (existingFlight !== undefined) {
      return yield* Deferred.await(existingFlight);
    }

    const deferred = yield* Deferred.make<CommandSummaryResult>();
    inFlight.set(key, deferred);
    return yield* computeSummary(input, item, command).pipe(
      Effect.tap((result) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((completedAt) =>
            Effect.sync(() => {
              setBounded(
                itemCache,
                key,
                {
                  summary: result.summary,
                  expiresAt: result.summary === null ? completedAt + FAILURE_CACHE_TTL_MS : null,
                },
                MAX_ITEM_CACHE_ENTRIES,
              );
            }),
          ),
          Effect.andThen(Deferred.succeed(deferred, result)),
        ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (inFlight.get(key) === deferred) {
            inFlight.delete(key);
          }
        }).pipe(Effect.andThen(Deferred.succeed(deferred, { summary: null }))),
      ),
    );
  });

  return CommandSummaryService.of({ summarizeCommand });
});

export const layer = Layer.effect(CommandSummaryService, make);
