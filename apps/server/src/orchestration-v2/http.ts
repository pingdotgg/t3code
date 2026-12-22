import {
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  type EnvironmentOrchestrationThreadBoundedSnapshotQuery,
  type EnvironmentOrchestrationThreadLatestPagesQuery,
  OrchestrationV2ThreadBoundedSnapshot,
  type OrchestrationProjectShell,
} from "@t3tools/contracts";
import { dedupeHistoryPageBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { HttpApiSchemaError } from "effect/http-api/HttpApiError";
import * as SqlClient from "effect/sql/SqlClient";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import { matchesIfNoneMatch } from "../httpConditional.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import {
  buildBoundedThreadProjection,
  decodeThreadHistoryCursor,
  InvalidThreadHistoryCursorError,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
  THREAD_HISTORY_PAGE_POLICY,
  OLDER_THREAD_USER_TURN_LIMIT,
  type DeferredWorkMode,
} from "./threadHistoryPaging.ts";
import { estimateSerializedBytes } from "./LiveStreamBudget.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProjectStore from "./ProjectStore.ts";
import {
  loadShellUnlessResumable,
  loadSubscriberShellSnapshot,
  projectIdentitiesDigest,
} from "./ShellStream.ts";
import { encodeThreadSnapshotBody } from "./threadSnapshotBody.ts";
import { boundedSnapshotResponseFields } from "./ThreadStream.ts";
import { compactHistoryPageForWire, projectThreadProjectionForWire } from "./WireProjection.ts";

const isInvalidThreadHistoryCursorError = Schema.is(InvalidThreadHistoryCursorError);

const isThreadTranscriptTooLargeError = Schema.is(
  ThreadManagementService.ThreadTranscriptTooLargeError,
);

const LATEST_PAGES_BUILD_MS = 1_500;
/** One page's own limit: several short threads fit, and a long one is left to load by itself. */
const MAX_LATEST_PAGES_BYTES = THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes;

const encodeBoundedThreadSnapshotJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot)),
);

function isThreadNotFound(error: unknown): boolean {
  return (
    Predicate.hasProperty(error, "cause") &&
    Predicate.hasProperty(error.cause, "_tag") &&
    error.cause._tag === "ProjectionStoreThreadNotFoundError"
  );
}

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "orchestration",
  Effect.fnUntraced(function* (handlers) {
    const sql = yield* SqlClient.SqlClient;
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
    const digest = yield* Digest.Digest;

    const enrichProjectShells = Effect.fn("http.orchestration.enrichProjectShells")(
      (projects: ReadonlyArray<OrchestrationProjectShell>) =>
        Effect.forEach(
          projects,
          (project) =>
            // Use available enrichment only; git probes can take a minute and exceed shell-snapshot budgets.
            projectEnrichment.getAvailable(project.workspaceRoot).pipe(
              Effect.map((enrichment) => ({
                ...project,
                repositoryIdentity: enrichment.repositoryIdentity,
              })),
            ),
          { concurrency: 16 },
        ),
    );

    const loadShellSnapshot = Effect.fn("http.orchestration.loadShellSnapshot")(
      function* (options: {
        readonly omitIdleSubagents: boolean;
        readonly omitOlderSettled: boolean;
        readonly compactShell: boolean;
        readonly compactIds: boolean;
      }) {
        const { snapshot } = yield* loadSubscriberShellSnapshot({
          sql,
          listShellIndex: threadManagement.listActiveShellIndex(),
          readThreads: (threadIds) =>
            threadManagement.readShellSnapshot({
              location: "active",
              ...(threadIds === undefined ? {} : { threadIds }),
            }),
          listProjects: projectStore.listShells(),
          latestSequence: applicationEvents.latestApplicationSequence,
          options,
        });
        const projects = yield* enrichProjectShells(snapshot.projects);
        return {
          ...snapshot,
          projects,
          projectIdentities: projectIdentitiesDigest(projects),
          ...(options.compactShell ? { compactShell: true as const } : {}),
          ...(options.compactIds ? { idTable: true as const } : {}),
        };
      },
    );

    // A client that holds rows names their cursor; a small answer tells it to keep them.
    const answerShellSnapshot = Effect.fn("http.orchestration.answerShellSnapshot")((query: {
      readonly omitIdleSubagents?: string;
      readonly omitOlderSettled?: string;
      readonly resumeFrom?: string;
      readonly compactShell?: string;
      readonly compactIds?: string;
    }) => {
      const resumeFrom = query.resumeFrom === undefined ? Number.NaN : Number(query.resumeFrom);
      return loadShellUnlessResumable({
        events: applicationEvents,
        resumeFrom: Number.isSafeInteger(resumeFrom) && resumeFrom >= 0 ? resumeFrom : undefined,
        loadSnapshot: loadShellSnapshot({
          omitIdleSubagents: query.omitIdleSubagents === "1",
          omitOlderSettled: query.omitOlderSettled === "1",
          compactShell: query.compactShell === "1",
          compactIds: query.compactIds === "1",
        }),
      });
    });

    const loadThreadSnapshot = Effect.fn("http.orchestration.loadThreadSnapshot")(function* (
      threadId: Parameters<typeof threadManagement.getThreadSnapshot>[0],
      failureReason:
        | "orchestration_thread_snapshot_failed"
        | "orchestration_thread_bounded_snapshot_failed"
        | "orchestration_thread_history_failed",
    ) {
      return yield* threadManagement.getThreadSnapshot(threadId).pipe(
        Effect.map((snapshot) => ({
          ...snapshot,
          projection: projectThreadProjectionForWire(snapshot.projection),
        })),
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            if (isThreadNotFound(error)) {
              return yield* failEnvironmentNotFound("thread_not_found");
            }
            return yield* failEnvironmentInternal(failureReason, error);
          }),
        ),
      );
    });

    const loadThreadSnapshotWindow = Effect.fn("http.orchestration.loadThreadSnapshotWindow")(
      function* (
        threadId: Parameters<typeof threadManagement.getThreadSnapshot>[0],
        anchorItemId?: Parameters<
          typeof threadManagement.getThreadSnapshotWindow
        >[1]["anchorItemId"],
        anchorThreadId?: Parameters<
          typeof threadManagement.getThreadSnapshotWindow
        >[1]["anchorThreadId"],
        deferWork: boolean | DeferredWorkMode = false,
        pruneOffWindowMessages = false,
        detachPrompt = false,
      ) {
        return yield* threadManagement
          .getThreadSnapshotWindow(threadId, {
            rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
            deferWork,
            pruneOffWindowMessages,
            detachPrompt,
            userTurnLimit:
              anchorItemId === undefined
                ? THREAD_HISTORY_PAGE_POLICY.maxUserTurns
                : OLDER_THREAD_USER_TURN_LIMIT,
            ...(anchorItemId === undefined ? {} : { anchorItemId }),
            ...(anchorThreadId === undefined ? {} : { anchorThreadId }),
          })
          .pipe(
            Effect.map((snapshot) => ({
              ...snapshot,
              projection: projectThreadProjectionForWire(snapshot.projection),
            })),
            Effect.catch(
              Effect.fnUntraced(function* (error) {
                if (isThreadNotFound(error)) {
                  return yield* failEnvironmentNotFound("thread_not_found");
                }
                return yield* failEnvironmentInternal("orchestration_thread_history_failed", error);
              }),
            ),
          );
      },
    );

    const loadBoundedThreadSnapshot = Effect.fn("http.orchestration.loadBoundedThreadSnapshot")(
      function* (
        threadId: Parameters<typeof threadManagement.getThreadSnapshot>[0],
        query: typeof EnvironmentOrchestrationThreadBoundedSnapshotQuery.Type,
      ) {
        const deferWork = query.deferWork === "1";
        const pruneOffWindowMessages = query.pruneOffWindowMessages === "1";
        const snapshot = yield* loadThreadSnapshotWindow(
          threadId,
          undefined,
          undefined,
          deferWork ? (query.deferTurns === "1" ? "turn" : true) : false,
          pruneOffWindowMessages,
          query.historyGap === "1",
        );
        const bounded = buildBoundedThreadProjection({
          projection: snapshot.projection,
          snapshotSequence: snapshot.snapshotSequence,
          pruneOffWindowMessages,
          detachedPrompt: snapshot.detachedPrompt,
        });
        return {
          snapshotSequence: snapshot.snapshotSequence,
          ...boundedSnapshotResponseFields({
            bounded,
            compactTurnItems: query.compactTurnItems === "1",
            dedupeBodies: query.dedupeBodies === "1",
            compactIds: query.compactIds === "1",
            compactItemBodies: query.compactItemBodies === "1",
          }),
        };
      },
    );

    const loadLatestThreadPages = Effect.fn("http.orchestration.loadLatestThreadPages")(function* (
      input: typeof EnvironmentOrchestrationThreadLatestPagesQuery.Type,
    ) {
      const { threadIds, ...query } = input;
      // One at a time, so building them never holds the event loop for more than one thread.
      // A busy server answers with the pages it built in time; the client loads the rest singly.
      const pages: Array<Effect.Success<ReturnType<typeof loadBoundedThreadSnapshot>>> = [];
      let bytes = 0;
      const startedAt = yield* Clock.currentTimeMillis;
      for (const threadId of threadIds) {
        if ((yield* Clock.currentTimeMillis) - startedAt > LATEST_PAGES_BUILD_MS) break;
        // A missing or unreadable thread costs its own page only.
        const page = yield* loadBoundedThreadSnapshot(threadId, query).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (page === null) continue;
        const size = estimateSerializedBytes(page);
        if (bytes + size > MAX_LATEST_PAGES_BYTES) continue;
        bytes += size;
        pages.push(page);
      }
      return { pages };
    });

    return handlers
      .handle(
        "shellSnapshot",
        Effect.fn("environment.orchestration.shellSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* answerShellSnapshot(args.query).pipe(
            traceLocalHandlerWork,
            Effect.catch((cause) =>
              failEnvironmentInternal("orchestration_snapshot_failed", cause),
            ),
          );
        }),
      )
      .handle(
        "threadSnapshot",
        Effect.fn("environment.orchestration.threadSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const body = yield* loadThreadSnapshot(
            args.params.threadId,
            "orchestration_thread_snapshot_failed",
          ).pipe(
            Effect.flatMap((snapshot) =>
              encodeThreadSnapshotBody({
                snapshotSequence: snapshot.snapshotSequence,
                projection: snapshot.projection,
              }).pipe(
                // The same defect, and the same empty 500, as a failed response encoding.
                Effect.catch((cause) =>
                  Effect.die(new HttpApiSchemaError({ kind: "Body", cause })),
                ),
              ),
            ),
            traceLocalHandlerWork,
          );
          return HttpServerResponse.stream(body, { contentType: "application/json" });
        }),
      )
      .handle(
        "threadTranscript",
        Effect.fn("environment.orchestration.threadTranscript")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* threadManagement.getThreadTranscript(args.params.threadId).pipe(
            Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, environment),
            traceLocalHandlerWork,
            Effect.catch(
              Effect.fnUntraced(function* (error) {
                if (isThreadTranscriptTooLargeError(error)) {
                  return yield* failEnvironmentInvalidRequest("thread_transcript_too_large");
                }
                if (isThreadNotFound(error)) {
                  return yield* failEnvironmentNotFound("thread_not_found");
                }
                return yield* failEnvironmentInternal(
                  "orchestration_thread_snapshot_failed",
                  error,
                );
              }),
            ),
          );
        }),
      )
      .handle(
        "threadBoundedSnapshot",
        Effect.fn("environment.orchestration.threadBoundedSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const payload = yield* loadBoundedThreadSnapshot(args.params.threadId, args.query).pipe(
            traceLocalHandlerWork,
          );
          const json = yield* encodeBoundedThreadSnapshotJson(payload).pipe(
            Effect.catch((cause) => Effect.die(new HttpApiSchemaError({ kind: "Body", cause }))),
          );
          const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(json));
          const etag = `W/"tbs-${hash.slice(0, 32)}"`;
          if (matchesIfNoneMatch(args.request.headers["if-none-match"], etag)) {
            return HttpServerResponse.empty({
              status: 304,
              headers: {
                etag,
                "cache-control": "private, no-cache",
                vary: "Accept-Encoding",
              },
            });
          }
          return HttpServerResponse.text(json, {
            contentType: "application/json",
            headers: {
              etag,
              "cache-control": "private, no-cache",
            },
          });
        }),
      )
      .handle(
        "threadLatestPages",
        Effect.fn("environment.orchestration.threadLatestPages")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* loadLatestThreadPages(args.query).pipe(traceLocalHandlerWork);
        }),
      )
      .handle(
        "threadHistoryPage",
        Effect.fn("environment.orchestration.threadHistoryPage")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const decoded = Result.try(() => decodeThreadHistoryCursor(args.query.cursor));
          if (Result.isFailure(decoded)) {
            const cause = decoded.failure;
            if (isInvalidThreadHistoryCursorError(cause))
              return yield* failEnvironmentInvalidRequest("invalid_history_cursor");
            return yield* failEnvironmentInternal("orchestration_thread_history_failed", cause);
          }
          const conversationOnly = args.query.view === "conversation";
          const deferTurns =
            !conversationOnly && args.query.deferWork === "1" && args.query.deferTurns === "1";
          return yield* threadManagement
            .getThreadHistoryPage(
              args.params.threadId,
              args.query.cursor,
              args.query.throughEntryId,
              conversationOnly,
              args.query.view === "work"
                ? "work"
                : args.query.detach === "1"
                  ? deferTurns
                    ? "detached-turns"
                    : "detached"
                  : deferTurns
                    ? "deferred-turns"
                    : args.query.deferWork === "1"
                      ? "deferred"
                      : undefined,
              args.query.throughStart === "1",
            )
            .pipe(
              Effect.map((page) => {
                const compacted =
                  args.query.compactItemBodies === "1" ? compactHistoryPageForWire(page) : page;
                const deduped =
                  args.query.dedupeBodies === "1" ? dedupeHistoryPageBodies(compacted) : compacted;
                return args.query.compactIds === "1"
                  ? { ...deduped, idTable: true as const }
                  : deduped;
              }),
              traceLocalHandlerWork,
              Effect.catch(
                Effect.fnUntraced(function* (cause) {
                  if (isThreadNotFound(cause))
                    return yield* failEnvironmentNotFound("thread_not_found");
                  return yield* failEnvironmentInternal(
                    "orchestration_thread_history_failed",
                    cause,
                  );
                }),
              ),
            );
        }),
      );
  }),
);
