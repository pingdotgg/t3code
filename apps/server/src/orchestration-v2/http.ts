import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  OrchestrationV2ThreadBoundedSnapshot,
  type OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { dedupeHistoryPageBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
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
import { subscribeOrchestrationV2Shell } from "../ws.ts";
import {
  buildBoundedThreadProjection,
  decodeThreadHistoryCursor,
  InvalidThreadHistoryCursorError,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
  THREAD_HISTORY_PAGE_POLICY,
  OLDER_THREAD_USER_TURN_LIMIT,
  type DeferredWorkMode,
} from "./threadHistoryPaging.ts";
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
    const shellServices =
      yield* Effect.context<Effect.Services<ReturnType<typeof subscribeOrchestrationV2Shell>>>();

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
          eventLogId: applicationEvents.eventLogId,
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
      readonly eventLogId?: string;
      readonly compactShell?: string;
      readonly compactIds?: string;
    }) => {
      const resumeFrom = query.resumeFrom === undefined ? Number.NaN : Number(query.resumeFrom);
      return loadShellUnlessResumable({
        events: applicationEvents,
        resumeFrom: Number.isSafeInteger(resumeFrom) && resumeFrom >= 0 ? resumeFrom : undefined,
        eventLogId: query.eventLogId,
        listActiveSubagentThreadIds: threadManagement.listActiveSubagentThreadIds(),
        loadSnapshot: loadShellSnapshot({
          omitIdleSubagents: query.omitIdleSubagents === "1",
          omitOlderSettled: query.omitOlderSettled === "1",
          compactShell: query.compactShell === "1",
          compactIds: query.compactIds === "1",
        }),
      });
    });

    // The socket's own replay, cut where it has caught up.
    const loadShellChanges = Effect.fn("http.orchestration.loadShellChanges")(
      function* (input: Parameters<typeof subscribeOrchestrationV2Shell>[0]) {
        const replay = yield* subscribeOrchestrationV2Shell({
          ...input,
          httpSnapshotFallback: true,
          changesOnly: true,
          requestCompletionMarker: true,
          acceptShellDeltas: true,
        });
        const items = yield* replay.pipe(
          Stream.takeUntil(
            (item) => item.kind === "synchronized" || item.kind === "snapshot-required",
          ),
          Stream.runCollect,
        );
        if (items.some((item) => item.kind === "snapshot-required")) return { changes: null };
        return {
          changes: items.flatMap((item): ReadonlyArray<OrchestrationV2ShellStreamItem> => {
            if (item.kind !== "synchronized") return [item];
            return item.throughSequence === undefined
              ? []
              : [{ kind: "cursor", sequence: item.throughSequence }];
          }),
        };
      },
      Effect.scoped,
      Effect.provideContext(shellServices),
    );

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
        "shellChanges",
        Effect.fn("environment.orchestration.shellChanges")(function* ({ endpoint, query }) {
          yield* annotateEnvironmentRequest(endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const after = Number(query.after);
          if (!Number.isSafeInteger(after) || after < 0) return { changes: null };
          return yield* loadShellChanges({
            afterSequence: after,
            ...(query.eventLogId === undefined ? {} : { eventLogId: query.eventLogId }),
            omitIdleSubagents: query.omitIdleSubagents === "1",
            omitOlderSettled: query.omitOlderSettled === "1",
            compactShell: query.compactShell === "1",
          }).pipe(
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
                  Effect.die(new HttpApiError.HttpApiSchemaError({ kind: "Body", cause })),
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
          const deferWork = args.query.deferWork === "1";
          const compactTurnItems = args.query.compactTurnItems === "1";
          const dedupeBodies = args.query.dedupeBodies === "1";
          const compactIds = args.query.compactIds === "1";
          const compactItemBodies = args.query.compactItemBodies === "1";
          const pruneOffWindowMessages = args.query.pruneOffWindowMessages === "1";
          const snapshot = yield* loadThreadSnapshotWindow(
            args.params.threadId,
            undefined,
            undefined,
            deferWork ? (args.query.deferTurns === "1" ? "turn" : true) : false,
            pruneOffWindowMessages,
            args.query.historyGap === "1",
          ).pipe(traceLocalHandlerWork);
          const bounded = buildBoundedThreadProjection({
            projection: snapshot.projection,
            snapshotSequence: snapshot.snapshotSequence,
            pruneOffWindowMessages,
            detachedPrompt: snapshot.detachedPrompt,
          });
          const payload = {
            snapshotSequence: snapshot.snapshotSequence,
            ...boundedSnapshotResponseFields({
              bounded,
              compactTurnItems,
              dedupeBodies,
              compactIds,
              compactItemBodies,
            }),
          };
          const json = yield* encodeBoundedThreadSnapshotJson(payload).pipe(
            Effect.catch((cause) =>
              Effect.die(new HttpApiError.HttpApiSchemaError({ kind: "Body", cause })),
            ),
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
          // Left out of the ETag, so a restarted server still answers 304 for an unchanged thread.
          const body = `{"eventLogId":"${applicationEvents.eventLogId}",${json.slice(1)}`;
          return HttpServerResponse.text(body, {
            contentType: "application/json",
            headers: {
              etag,
              "cache-control": "private, no-cache",
            },
          });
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
