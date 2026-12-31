import * as FileSystem from "effect/FileSystem";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { threadToolOverridesEqual } from "@t3tools/shared/agentTools";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import {
  CommandId,
  MessageId,
  TurnItemId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TeamPeerSpeaker,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { EventSinkV2 } from "./EventSink.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { ThreadLaunchService } from "./ThreadLaunchService.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import { PeerAdmission, PeerBinding } from "./PeerRoomDispatch.ts";
import {
  buildPeerRound1Prompt,
  buildPeerRound2Prompt,
  buildSharedRound1Transcript,
  buildTurnsDriverInitialPrompt,
  buildTurnsDriverRevisionPrompt,
  buildTurnsReviewerPrompt,
  turnsReminder,
  isPeerRoom,
  isSuppressedPeerAddition,
  isTurnsApproved,
  peerLabel,
  resolveTeamMaxTurns,
  resolveTeamMode,
  teamKey,
} from "./teamCollaborationContext.ts";

const MAX_CONCURRENT_PEERS = 4;

class RoomError extends Schema.TaggedError<RoomError>()("RoomError", { message: Schema.String }) {}
interface RoomTurn {
  readonly threadId: ThreadId;
  readonly runId: RunId;
}
interface ActiveRoom {
  stopped: boolean;
  readonly stopSignal: Deferred.Deferred<void>;
  readonly children: Map<ThreadId, RunId>;
}
interface PeerDispatchSpec {
  readonly peer: ModelSelection;
  readonly round: number;
  readonly ordinal: number;
  readonly key: string;
  readonly text: string;
  readonly forwardAttachments: boolean;
  readonly forwardFreshContext: boolean;
  readonly showInitialPlaceholder: boolean;
  readonly suppressNoAddition: boolean;
  readonly role?: OrchestrationV2TeamPeerSpeaker["role"];
}
interface PeerOutcome {
  readonly peer: ModelSelection;
  readonly speaker: string;
  readonly text: string;
  readonly verdict?: OrchestrationV2TeamPeerSpeaker["verdict"];
}

export class TeamRoomService extends Context.Service<
  TeamRoomService,
  {
    readonly runRoomTurn: (input: RoomTurn) => Effect.Effect<void, unknown>;
    readonly stopRoomRun: (input: RoomTurn) => Effect.Effect<void, unknown>;
  }
>()("t3/orchestration-v2/TeamRoomService") {}

export const TeamRoomServiceLive = Layer.effect(
  TeamRoomService,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const sink = yield* EventSinkV2;
    const store = yield* ProjectionStoreV2;
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver;
    const launch = yield* ThreadLaunchService;
    const threads = yield* ThreadManagementService;
    const ids = yield* IdAllocatorV2;
    const rooms = new Map<RunId, ActiveRoom>();
    // The scoped coordinator owns each accepted run until commit or supersession.
    // Service shutdown interrupts these retries and startup recovery cuts unfinished runs.
    const retryOwnedWrite = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
      // oxlint-disable-next-line t3code/no-unbounded-retry -- abandoning settlement would orphan accepted runs
      Effect.retry(operation, { schedule: Schedule.spaced("1 second") });
    // Reuse the command receipt on retries, including an ambiguous post-commit failure.
    const interrupt = Effect.fn("TeamRoom.interrupt")(function* (threadId: ThreadId, runId: RunId) {
      const shell = yield* store.getThreadShell(threadId);
      if (!shell || shell.deletedAt) return;
      const { runs } = yield* store.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      const run = runs[0];
      if (
        !run ||
        ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(run.status)
      )
        return;
      if (run.status === "queued") {
        yield* threads.dispatch({
          type: "queued-run.cancel",
          threadId,
          runId,
          commandId: CommandId.make(`peer-cancel:${runId}`),
        });
        return;
      }
      yield* threads.dispatch({
        type: "run.interrupt",
        threadId,
        runId,
        commandId: CommandId.make(`peer-stop:${runId}`),
        holdQueue: true,
      });
    }, retryOwnedWrite);
    const stopRoomRun = Effect.fn("TeamRoom.stop")(function* ({ runId }: RoomTurn) {
      const room = rooms.get(runId);
      if (!room) return;
      room.stopped = true;
      yield* Deferred.succeed(room.stopSignal, undefined);
      yield* Effect.forEach([...room.children], ([child, id]) => interrupt(child, id), {
        concurrency: MAX_CONCURRENT_PEERS,
        discard: true,
      });
    });
    const runRoomTurn = Effect.fn("TeamRoom.start")(function* ({ threadId, runId }: RoomTurn) {
      const projection = yield* store.getThreadRecords(
        threadId,
        ["runs", "nodes", "attempts", "messages", "turnItems"],
        { runIds: [runId], nodeRunId: runId, messageRunIds: [runId], turnItemRunId: runId },
      );
      const { thread } = projection;
      const run = projection.runs.find((r) => r.id === runId);
      if (!run || run.status !== "starting") return;
      if (!isPeerRoom(thread))
        return yield* new RoomError({ message: "Team roster missing at startup" });
      const attempt = projection.attempts.find((a) => a.id === run.activeAttemptId);
      const node = projection.nodes.find((n) => n.id === run.rootNodeId);
      const message = projection.messages.find((m) => m.id === run.userMessageId);
      if (!attempt || !node || !message)
        return yield* new RoomError({ message: "Missing peer room run records" });
      const allPeers = thread.teamMembers ?? [];
      const teamMode = resolveTeamMode(thread);
      const maxTurns = resolveTeamMaxTurns(thread);
      const admission = {
        threadId,
        runId,
        activeAttemptId: attempt.id,
        projectId: thread.projectId,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
      };
      const startedAt = yield* DateTime.now;
      const eventBase = Effect.gen(function* () {
        return {
          threadId,
          runId,
          nodeId: node.id,
          providerInstanceId: run.providerInstanceId,
          id: yield* ids.allocate.event({ threadId }),
          occurredAt: yield* DateTime.now,
        };
      });
      const write = (
        events: readonly OrchestrationV2DomainEvent[],
        expectedStatus: "starting" | "running" = "running",
      ) =>
        sink.writeIfRunCurrent({
          expectedRootNodeId: node.id,
          ...(teamMode === "turns" &&
          node.checkpointScopeId &&
          events.some(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          )
            ? {
                effects: [
                  {
                    id: `effect:checkpoint.capture:${runId}`,
                    commandId: CommandId.make(`command:effect:checkpoint.capture:${runId}`),
                    threadId,
                    request: { type: "checkpoint.capture", runId, scopeId: node.checkpointScopeId },
                  },
                ],
              }
            : {}),
          threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus,
          closePeerReplies: events.some(
            (event) => event.type === "run.updated" && event.payload.status !== "running",
          ),
          events,
        });
      const transition = Effect.fn("TeamRoom.transition")(function* (
        status: "running" | "failed" | "completed" | "interrupted",
        expectedStatus: "starting" | "running" = status === "running" ? "starting" : "running",
      ) {
        const completedAt = status === "running" ? null : yield* DateTime.now;
        const lifecycle = { status, startedAt, completedAt };
        return yield* write(
          [
            {
              ...(yield* eventBase),
              type: "run-attempt.updated",
              payload: { ...attempt, ...lifecycle },
            },
            { ...(yield* eventBase), type: "node.updated", payload: { ...node, ...lifecycle } },
            { ...(yield* eventBase), type: "run.updated", payload: { ...run, ...lifecycle } },
          ],
          expectedStatus,
        );
      });
      const detachedPath = teamMode === "team" && !thread.branch ? thread.worktreePath : null;
      const detachedStrategy = detachedPath
        ? yield* Effect.gen(function* () {
            if (!(yield* fs.exists(detachedPath))) return null;
            const { commitSha } = yield* git.resolveCommit({ cwd: detachedPath, revision: "HEAD" });
            const strategy = { type: "worktree" as const, baseRef: commitSha };
            yield* launch.checkWorktreeBase({
              projectId: thread.projectId,
              workspaceStrategy: strategy,
            });
            return strategy;
          }).pipe(
            Effect.catchIf(
              (cause) =>
                (cause._tag === "GitCommandError" &&
                  (cause.reason === "not_a_repository" || cause.reason === "ref_not_found")) ||
                cause._tag === "ThreadLaunchBaseRefError" ||
                cause._tag === "ThreadLaunchNotRepositoryError",
              (cause) =>
                Effect.logWarning("Cannot isolate detached Team workspace", { runId, cause }).pipe(
                  Effect.as(null),
                ),
            ),
          )
        : undefined;
      if (detachedStrategy === null) {
        yield* transition("failed", "starting");
        return;
      }
      // Team peers run concurrently and isolate Git worktrees; Turns peers alternate sequentially
      // in the same workspace so the reviewer inspects the driver's actual changes on disk.
      const workspaceStrategy =
        teamMode === "turns"
          ? thread.worktreePath
            ? { type: "existing_worktree" as const, worktreePath: thread.worktreePath }
            : { type: "root" as const }
          : thread.branch
            ? yield* launch.resolveClientWorkspaceStrategy({
                projectId: thread.projectId,
                workspaceStrategy: { type: "worktree", baseRef: thread.branch },
              })
            : (detachedStrategy ?? { type: "root" as const });
      if (!(yield* transition("running")).committed) return;
      const room: ActiveRoom = {
        stopped: false,
        stopSignal: yield* Deferred.make<void>(),
        children: new Map(),
      };
      rooms.set(runId, room);
      const settle = (status: "failed" | "completed" | "interrupted") =>
        transition(status).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Retrying room settlement", { runId, cause }),
          ),
          retryOwnedWrite,
        );
      const isRoomCurrent = Effect.fnUntraced(function* () {
        if (room.stopped) return false;
        const parent = yield* store.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
        if (
          parent.thread.deletedAt ||
          parent.runs[0]?.status !== "running" ||
          parent.runs[0].activeAttemptId !== attempt.id
        ) {
          room.stopped = true;
          yield* Deferred.succeed(room.stopSignal, undefined);
          return false;
        }
        return true;
      });
      const firstOrdinal = projection.turnItems.reduce((n, i) => Math.max(n, i.ordinal + 1), 0);
      const bindings = new Map(
        thread.teamPeers?.map((b) => [teamKey(b.modelSelection), b] as const),
      );
      const runPeerStep = Effect.fn("TeamRoom.peer")(function* (spec: PeerDispatchSpec) {
        const { peer, round, ordinal, key, text } = spec;
        const messageId = MessageId.make(key);
        const commandId = CommandId.make(key);
        const input = {
          text,
          messageId,
          ...(spec.forwardFreshContext && run.freshContext ? { freshContext: true } : {}),
          attachments: spec.forwardAttachments ? message.attachments : [],
          ...(spec.forwardAttachments && message.context ? { context: message.context } : {}),
        };
        const binding = bindings.get(teamKey(peer));
        let childThreadId = binding?.threadId;
        const itemStart = yield* DateTime.now;
        let last: string | undefined;
        const mirror = Effect.fn("TeamRoom.mirror")(function* (
          body: string,
          status: "running" | "failed" | "completed",
          verdict?: OrchestrationV2TeamPeerSpeaker["verdict"],
        ) {
          if (!childThreadId || room.stopped) return;
          const streaming = status === "running";
          if (streaming && last === body) return;
          const suppressed =
            spec.suppressNoAddition && status !== "failed" && isSuppressedPeerAddition(body);
          if (
            !spec.showInitialPlaceholder &&
            spec.suppressNoAddition &&
            status !== "failed" &&
            ((suppressed && (streaming || last === undefined)) ||
              (streaming && "[NO_ADDITION]".startsWith(body.trim())))
          )
            return;
          if (
            spec.showInitialPlaceholder &&
            spec.suppressNoAddition &&
            streaming &&
            body.trim() !== "" &&
            "[NO_ADDITION]".startsWith(body.trim())
          )
            return;
          const base = yield* eventBase;
          const item: OrchestrationV2TurnItem = {
            type: "assistant_message",
            id: TurnItemId.make(key),
            messageId: MessageId.make(key + ":reply"),
            threadId,
            runId,
            nodeId: node.id,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status,
            title: null,
            startedAt: itemStart,
            completedAt: streaming ? null : base.occurredAt,
            updatedAt: base.occurredAt,
            streaming,
            text: suppressed ? "" : body,
            teamPeer: {
              modelSelection: peer,
              childThreadId,
              round,
              ...(spec.role !== undefined ? { role: spec.role } : {}),
              ...(verdict !== undefined ? { verdict } : {}),
            },
          };
          if (!(yield* write([{ ...base, type: "turn-item.updated", payload: item }])).committed) {
            room.stopped = true;
            yield* Deferred.succeed(room.stopSignal, undefined);
          }
          last = body;
        });
        const work = Effect.gen(function* () {
          if (room.stopped) return;
          if (childThreadId) {
            const shell = yield* store.getThreadShell(childThreadId);
            if (
              !shell ||
              shell.deletedAt ||
              shell.archivedAt ||
              shell.projectId !== thread.projectId ||
              shell.linkOrigin?.sessionId !== thread.linkOrigin?.sessionId ||
              shell.linkOrigin?.access !== thread.linkOrigin?.access ||
              shell.linkOrigin?.adopted !== thread.linkOrigin?.adopted ||
              shell.worktreePath !== binding?.worktreePath ||
              (workspaceStrategy.type === "worktree" &&
                (!shell.worktreePath || shell.worktreePath === thread.worktreePath)) ||
              shell.lineage.relationshipToParent !== "peer" ||
              shell.lineage.parentThreadId !== threadId
            )
              childThreadId = undefined;
            else {
              const target = { threadId: childThreadId };
              const childAdmission = {
                ...admission,
                childPath: binding?.worktreePath ?? null,
              };
              if (!threadToolOverridesEqual(shell.toolOverrides, thread.toolOverrides))
                yield* threads
                  .dispatch({
                    ...target,
                    type: "thread.tool-overrides.set",
                    commandId: CommandId.make(key + ":tools"),
                    toolOverrides: thread.toolOverrides ?? {},
                  })
                  .pipe(Effect.provideService(PeerAdmission, childAdmission));
              if (shell.runtimeMode !== thread.runtimeMode)
                yield* threads
                  .dispatch({
                    ...target,
                    type: "thread.runtime-mode.set",
                    commandId: CommandId.make(key + ":runtime"),
                    runtimeMode: thread.runtimeMode,
                  })
                  .pipe(Effect.provideService(PeerAdmission, childAdmission));
              if (shell.interactionMode !== thread.interactionMode)
                yield* threads
                  .dispatch({
                    ...target,
                    type: "thread.interaction-mode.set",
                    commandId: CommandId.make(key + ":interaction"),
                    interactionMode: thread.interactionMode,
                  })
                  .pipe(Effect.provideService(PeerAdmission, childAdmission));
            }
          }
          const create = !childThreadId;
          childThreadId ??= yield* ids.allocate.thread({ projectId: thread.projectId });
          if (spec.showInitialPlaceholder) yield* mirror("", "running");
          if (room.stopped) return;
          const child = childThreadId;
          if (create) {
            yield* launch
              .launch({
                commandId,
                threadId: child,
                projectId: thread.projectId,
                title: peerLabel(peer),
                modelSelection: peer,
                runtimeMode: thread.runtimeMode,
                interactionMode: thread.interactionMode,
                ...(thread.toolOverrides ? { toolOverrides: thread.toolOverrides } : {}),
                ...(thread.linkOrigin ? { linkOrigin: thread.linkOrigin } : {}),
                lineage: {
                  relationshipToParent: "peer",
                  parentThreadId: threadId,
                  rootThreadId: thread.lineage.rootThreadId,
                },
                workspaceStrategy,
                createdBy: "agent",
                creationSource: "server",
                initialMessage: input,
              })
              .pipe(Effect.provideService(PeerAdmission, admission));
          } else {
            yield* threads
              .dispatch({
                type: "message.dispatch",
                commandId,
                threadId: child,
                ...input,
                modelSelection: peer,
                dispatchMode: { type: "start_immediately" },
                createdBy: "agent",
                creationSource: "server",
              })
              .pipe(
                Effect.provideService(PeerAdmission, {
                  ...admission,
                  childPath: binding?.worktreePath ?? null,
                }),
                Effect.provideService(DispatchModeLimit, {
                  runtimeMode: thread.runtimeMode,
                  interactionMode: thread.interactionMode,
                }),
              );
          }
          const { runs } = yield* store.getThreadRecords(child, ["runs"], {
            runForMessageId: messageId,
          });
          const childRun = runs[0];
          if (!childRun) return yield* new RoomError({ message: "Peer run was not created" });
          room.children.set(child, childRun.id);
          let needsBinding = create;
          let timerExpired = false;
          const reminderFor = spec.role ? turnsReminder(text) : undefined;
          const evaluate = Effect.fnUntraced(function* () {
            if (!(yield* isRoomCurrent())) return { done: true as const, outcome: undefined };
            const snapshot = yield* store.getThreadRecords(child, ["runs", "turnItems"], {
              runIds: [childRun.id],
              turnItemRunId: childRun.id,
              turnItemTypes: spec.role
                ? ["assistant_message", "compaction"]
                : ["assistant_message"],
            });
            // A new Git worktree gets its path asynchronously during preparation.
            if (
              needsBinding &&
              (workspaceStrategy.type !== "worktree" || snapshot.thread.worktreePath !== null)
            ) {
              const next = {
                modelSelection: peer,
                threadId: child,
                worktreePath: snapshot.thread.worktreePath,
              };
              yield* threads
                .dispatch({
                  type: "thread.metadata.update",
                  threadId,
                  commandId: CommandId.make(key + ":bind"),
                  expectedBranch: thread.branch,
                  expectedWorktreePath: thread.worktreePath,
                })
                .pipe(
                  Effect.provideService(PeerBinding, next),
                  Effect.provideService(PeerAdmission, admission),
                );
              bindings.set(teamKey(peer), next);
              needsBinding = false;
            }
            const status = snapshot.runs[0]?.status;
            const reply = snapshot.turnItems
              .flatMap((i) =>
                i.type === "assistant_message" && i.delivery !== "async" ? [i.text] : [],
              )
              .join("\n\n");
            const timedOut = timerExpired && (status === "interrupted" || status === "cancelled");
            if (status === "completed" || timedOut) {
              room.children.delete(child);
              const verdict: OrchestrationV2TeamPeerSpeaker["verdict"] | undefined =
                spec.role === "reviewer"
                  ? isTurnsApproved(reply)
                    ? "approved"
                    : "changes_requested"
                  : undefined;
              const handoff = timedOut
                ? [
                    reply,
                    "Driver time limit reached. Review the current workspace and any partial progress.",
                  ]
                    .filter(Boolean)
                    .join("\n\n")
                : reply;
              yield* mirror(handoff, "completed", verdict);
              const outcome: PeerOutcome = {
                peer,
                speaker: peerLabel(peer),
                text: handoff,
                ...(verdict !== undefined ? { verdict } : {}),
              };
              return {
                done: true as const,
                outcome,
              };
            }
            if (
              !status ||
              status === "failed" ||
              status === "cancelled" ||
              status === "interrupted" ||
              status === "rolled_back"
            ) {
              room.children.delete(child);
              return yield* new RoomError({ message: `Peer run ${status ?? "missing"}` });
            }
            if (reminderFor && status === "running" && !timerExpired) {
              for (const item of snapshot.turnItems) {
                const reminder = reminderFor(item);
                if (!reminder) continue;
                const id = key + ":compact:" + item.id;
                yield* threads
                  .dispatch({
                    type: "message.dispatch",
                    threadId: child,
                    commandId: CommandId.make(id),
                    messageId: MessageId.make(id),
                    text: reminder,
                    attachments: [],
                    dispatchMode: { type: "steer_active", targetRunId: childRun.id },
                    createdBy: "agent",
                    creationSource: "server",
                  })
                  .pipe(
                    Effect.provideService(PeerAdmission, {
                      ...admission,
                      childPath: snapshot.thread.worktreePath,
                    }),
                    Effect.catch((cause) =>
                      Effect.logWarning("Could not steer compacted Turns peer", { child, cause }),
                    ),
                  );
              }
            }
            yield* mirror(reply, "running");
            return { done: false as const, outcome: undefined };
          });
          // Capture the sequence cursor before the initial snapshot so no committed event
          // between the snapshot and stream subscription can be missed.
          const startSequence = yield* sink.latestSequence();
          const firstCheck = yield* evaluate();
          let settled: PeerOutcome | undefined = firstCheck.done ? firstCheck.outcome : undefined;
          if (!firstCheck.done) {
            const watch = sink
              .stream({ afterSequence: startSequence, reactor: "withTurnItems" })
              .pipe(
                Stream.filter(
                  (stored) => stored.event.threadId === child || stored.event.threadId === threadId,
                ),
                Stream.takeUntilEffect(() =>
                  evaluate().pipe(
                    Effect.map((step) => {
                      if (step.done) {
                        settled = step.outcome;
                        return true;
                      }
                      return false;
                    }),
                  ),
                ),
                Stream.runDrain,
              );
            const minutes = spec.role === "driver" ? thread.teamDriverMinutes : undefined;
            const wait = Effect.raceFirst(watch, Deferred.await(room.stopSignal));
            if (minutes) {
              // Keep watching until the provider acknowledges interruption before sharing the workspace.
              yield* Effect.raceFirst(
                wait,
                Effect.gen(function* () {
                  yield* Effect.sleep(minutes * 60_000);
                  if (yield* isRoomCurrent()) {
                    timerExpired = true;
                    yield* interrupt(child, childRun.id);
                  }
                  return yield* Effect.never;
                }),
              );
            } else yield* wait;
          }
          if (room.stopped) {
            yield* interrupt(child, childRun.id);
            return undefined;
          }
          return settled;
        });
        return yield* work.pipe(
          Effect.catchCauseIf(
            (c) => !Cause.hasInterruptsOnly(c),
            (cause) =>
              Effect.gen(function* () {
                // Launch can fail reading its result after the child message committed.
                if (childThreadId) {
                  const child = childThreadId;
                  const active =
                    room.children.get(child) ??
                    (yield* Effect.gen(function* () {
                      const shell = yield* store.getThreadShell(child);
                      if (!shell || shell.deletedAt) return;
                      const records = yield* store.getThreadRecords(child, ["runs"], {
                        runForMessageId: messageId,
                      });
                      return records.runs[0]?.id;
                    }).pipe(retryOwnedWrite));
                  if (active) {
                    yield* interrupt(child, active);
                    room.children.delete(child);
                  }
                }
                yield* Effect.logWarning("Team peer failed", { childThreadId, runId, cause });
                yield* mirror("Peer failed: unable to complete the turn.", "failed");
                return undefined;
              }),
          ),
        );
      });

      const runTeamMode = Effect.gen(function* () {
        const dispatchPeer = (peer: ModelSelection, sharedTranscript?: string) => {
          const round = sharedTranscript === undefined ? 1 : 2;
          const index = allPeers.indexOf(peer);
          const prompt = { userPrompt: message.text, peer, allPeers };
          return runPeerStep({
            peer,
            round,
            ordinal: firstOrdinal + (round - 1) * allPeers.length + index,
            key: `peer:${runId}:${round}:${index}`,
            text:
              sharedTranscript === undefined
                ? buildPeerRound1Prompt(prompt)
                : buildPeerRound2Prompt({ ...prompt, sharedTranscript }),
            forwardAttachments: round === 1,
            forwardFreshContext: round === 1,
            showInitialPlaceholder: round === 1,
            suppressNoAddition: true,
          });
        };
        const results = yield* Effect.forEach(allPeers, (peer) => dispatchPeer(peer), {
          concurrency: MAX_CONCURRENT_PEERS,
        });
        const replies = results
          .filter((r): r is PeerOutcome => r !== undefined)
          .filter((r) => !isSuppressedPeerAddition(r.text));
        if (!room.stopped && replies.length >= 2) {
          // Stop commits before the interrupt job is claimed. Honor it at the round boundary.
          if (!(yield* isRoomCurrent())) return;
          const transcript = buildSharedRound1Transcript(replies);
          yield* Effect.forEach(replies, (r) => dispatchPeer(r.peer, transcript), {
            concurrency: MAX_CONCURRENT_PEERS,
            discard: true,
          });
        }
        yield* settle(
          room.stopped ? "interrupted" : results.some(Boolean) ? "completed" : "failed",
        );
      });

      const runTurnsMode = Effect.gen(function* () {
        const driver = allPeers[0];
        const reviewers = allPeers.slice(1);
        if (!driver || reviewers.length === 0) {
          yield* settle("failed");
          return;
        }
        const seenFreshPeers = new Set<string>();
        const claimFreshContext = (peer: ModelSelection) => {
          const id = teamKey(peer);
          if (seenFreshPeers.has(id)) return false;
          seenFreshPeers.add(id);
          return true;
        };
        let step = 1;
        let lastDriverReply: PeerOutcome | undefined = yield* runPeerStep({
          peer: driver,
          round: step,
          ordinal: firstOrdinal + (step - 1),
          key: `turns:${runId}:${step}:0`,
          text: buildTurnsDriverInitialPrompt({
            userPrompt: message.text,
            driver,
            reviewers,
            step,
            maxTurns,
          }),
          forwardAttachments: true,
          forwardFreshContext: claimFreshContext(driver),
          showInitialPlaceholder: true,
          suppressNoAddition: false,
          role: "driver",
        });
        // End at a peer boundary so the normal run-end reaction starts the next user
        // request with its own attachments, context, checkpoint and queue ordering intact.
        const yieldToQueue = Effect.gen(function* () {
          const { runs } = yield* store.getThreadRecords(threadId, ["runs"], {
            runStatuses: ["queued"],
          });
          const pending = runs.filter((r) => !r.queueHeld);
          if (!pending.length) return false;
          const messages = yield* store.getMessagesById(
            threadId,
            pending.map((r) => r.userMessageId),
          );
          return pending.some((r) => messages.get(r.userMessageId)?.createdBy === "user");
        });
        let reviewerFailed = false;
        turns: while (!room.stopped && lastDriverReply !== undefined && step < maxTurns) {
          if (!(yield* isRoomCurrent())) break;
          const feedback: Array<{ speaker: string; text: string }> = [];
          let allApproved = true;

          for (const [reviewerIndex, reviewer] of reviewers.entries()) {
            if (room.stopped || step >= maxTurns) break;
            if (!(yield* isRoomCurrent())) break;
            if (yield* yieldToQueue) break turns;
            step += 1;
            const review = yield* runPeerStep({
              peer: reviewer,
              round: step,
              ordinal: firstOrdinal + (step - 1),
              key: `turns:${runId}:${step}:${reviewerIndex + 1}`,
              text: buildTurnsReviewerPrompt({
                userPrompt: message.text,
                driver,
                reviewer,
                reviewers,
                step,
                maxTurns,
                driverReply: lastDriverReply.text,
              }),
              forwardAttachments: false,
              forwardFreshContext: claimFreshContext(reviewer),
              showInitialPlaceholder: true,
              suppressNoAddition: false,
              role: "reviewer",
            });
            if (review === undefined) {
              reviewerFailed = true;
              break;
            }

            if (review.verdict !== "approved") {
              allApproved = false;
              if (review.text.trim()) {
                feedback.push({ speaker: review.speaker, text: review.text });
              }
            }
          }
          if (room.stopped || reviewerFailed || allApproved || step >= maxTurns) break;
          if (!(yield* isRoomCurrent())) break;
          if (yield* yieldToQueue) break;
          step += 1;
          lastDriverReply = yield* runPeerStep({
            peer: driver,
            round: step,
            ordinal: firstOrdinal + (step - 1),
            key: `turns:${runId}:${step}:0`,
            text: buildTurnsDriverRevisionPrompt({
              userPrompt: message.text,
              driver,
              reviewers,
              step,
              maxTurns,
              reviewerFeedback: feedback,
            }),
            forwardAttachments: false,
            forwardFreshContext: claimFreshContext(driver),
            showInitialPlaceholder: true,
            suppressNoAddition: false,
            role: "driver",
          });
        }
        yield* settle(
          room.stopped
            ? "interrupted"
            : lastDriverReply && !reviewerFailed
              ? "completed"
              : "failed",
        );
      });

      // Release the worker slot before waiting for child outbox jobs, even with concurrency one.
      yield* (teamMode === "turns" ? runTurnsMode : runTeamMode).pipe(
        Effect.catchCauseIf(
          (c) => !Cause.hasInterruptsOnly(c),
          (cause) =>
            Effect.gen(function* () {
              yield* Effect.logError("Peer room failed", cause);
              yield* stopRoomRun({ threadId, runId });
              yield* settle("failed");
            }),
        ),
        Effect.ensuring(Effect.sync(() => rooms.delete(runId))),
        Effect.forkIn(scope),
      );
    });
    return TeamRoomService.of({ runRoomTurn, stopRoomRun });
  }),
);
