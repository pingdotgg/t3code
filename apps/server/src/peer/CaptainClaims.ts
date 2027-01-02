import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2LinkedThreadClaim,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpCaptainClaimInput,
  OrchestratorMcpCaptainClaimResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  CaptainLinkedThreadError,
  type CaptainLinkedThreadInput,
  type CaptainLinkedThreadResult,
} from "@t3tools/contracts/peerLink";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { assertSameLink } from "../mcp/linkOrigin.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  assertTargetWithinLimits,
  dispatchFailure,
  readCaller,
  unavailable,
} from "../mcp/threadAccess.ts";
import { captainClaimCommandId, readRunsForCaptain } from "../orchestration-v2/captain.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

/** How a release the other side has not confirmed is retried. */
const releaseRetry = Schedule.exponential(Duration.seconds(5)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
);

/**
 * Captains that run threads in linked environments they did not start. The thread stays there.
 * This side keeps each takeover on the captain (`linkedThreads`) and is the only one to move it:
 * it saves what it is about to do, asks the other side, then records the answer. What a crash or
 * a lost reply leaves open is given back, never kept.
 */
export class CaptainClaims extends Context.Service<
  CaptainClaims,
  {
    /** Hands a linked thread to a captain here, or takes it back. */
    readonly move: (
      input: CaptainLinkedThreadInput & { readonly byCaptain?: boolean },
    ) => Effect.Effect<CaptainLinkedThreadResult, CaptainLinkedThreadError>;
    /** The other side: a linked environment's captain takes over a thread here, or releases it. */
    readonly claim: (
      input: OrchestratorMcpCaptainClaimInput,
    ) => Effect.Effect<
      OrchestratorMcpCaptainClaimResult,
      OrchestratorMcpFailure,
      McpInvocationContext.McpInvocationContext | ThreadManagement.ThreadManagementService
    >;
    /** Records that the thread there is no longer under this takeover: its user took it back. */
    readonly lost: (captainThreadId: ThreadId, claimId: string) => Effect.Effect<void>;
    /** Settles what a restart left open, and releases the threads of captains that end. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/CaptainClaims") {}

/** `t3_thread_captain_claim` there. Its toolkit imports this module, so it is described here. */
const RemoteCaptainClaimTool = Tool.make("t3_thread_captain_claim", {
  parameters: OrchestratorMcpCaptainClaimInput,
  success: OrchestratorMcpCaptainClaimResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

const moveError = (
  reason: CaptainLinkedThreadError["reason"],
  message: string,
  cause?: unknown,
): CaptainLinkedThreadError =>
  new CaptainLinkedThreadError({ reason, message, ...(cause === undefined ? {} : { cause }) });

/** Whether the call can have run there although it failed here. */
const mayHaveRun = (error: OrchestratorMcpFailure) =>
  error.code === "orchestration_error" &&
  !(
    PeerMcpClient.isPeerTransportFailure(error) &&
    (error.loss.kind === "unreachable" || error.loss.kind === "sessionNotStarted")
  );

const userMessage = (error: OrchestratorMcpFailure) =>
  PeerMcpClient.isPeerTransportFailure(error) ? error.diagnosis : error.message;

const make = Effect.gen(function* () {
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Moves live as long as this service: a client that leaves does not cut one short.
  const moves = yield* Scope.Scope;
  const locks = yield* KeyedLock.make<string>();
  const releasing = new Set<string>();

  const captainScope = (
    captain: Pick<OrchestrationV2AppThread, "id" | "providerInstanceId">,
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: hereId,
    requestNamespace: `captain-claim:${captain.id}`,
    thread: {
      threadId: captain.id,
      providerSessionId: `captain-claim:${captain.id}`,
      providerInstanceId: captain.providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  /** This environment itself: a release goes out also for a thread that is no captain any more. */
  const releaseScope: McpInvocationContext.McpInvocationScope = {
    environmentId: hereId,
    requestNamespace: "captain-claim-release",
    thread: undefined,
    client: { sessionId: "captain-claim-release", label: "T3 Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  };

  const readCaptain = (captainThreadId: ThreadId) =>
    threads.getThreadRecords(captainThreadId, []).pipe(
      Effect.map(({ thread }) => thread),
      Effect.mapError((cause) => moveError("refused", "The captain was not found.", cause)),
    );

  type Change = Extract<
    Parameters<typeof threads.dispatch>[0],
    { readonly type: "thread.linked-thread.update" }
  >["change"];
  const update = Effect.fnUntraced(function* (
    captainThreadId: ThreadId,
    claimId: string,
    change: Change,
    byCaptain?: boolean,
  ) {
    yield* threads
      .dispatch({
        type: "thread.linked-thread.update",
        commandId: CommandId.make(`command:linked-thread:${change.type}:${yield* random.uuidV4()}`),
        threadId: captainThreadId,
        claimId,
        change,
        ...(byCaptain === undefined ? {} : { byCaptain }),
      })
      .pipe(
        Effect.mapError((cause) =>
          moveError(
            "refused",
            userFacingDispatchErrorMessage(cause) ?? "The captain could not be updated.",
            cause,
          ),
        ),
      );
  });

  /** Asks the thread's environment to release it once. True when nothing is left to release. */
  const releaseOnce = Effect.fn("CaptainClaims.releaseOnce")(function* (
    captainThreadId: ThreadId,
    { claimId, environmentId, threadId }: OrchestrationV2LinkedThreadClaim,
  ) {
    yield* forwarding
      .call(releaseScope, RemoteCaptainClaimTool, environmentId, { threadId, claimId })
      .pipe(
        Effect.asVoid,
        Effect.catchIf(
          (error) => error.code === "thread_not_found",
          () => Effect.void,
        ),
      );
    yield* update(captainThreadId, claimId, { type: "remove" });
  });

  const findClaim = (captainThreadId: ThreadId, claimId: string) =>
    readCaptain(captainThreadId).pipe(
      Effect.map((thread) => thread.linkedThreads?.find((claim) => claim.claimId === claimId)),
    );

  /** Retries a release in the background until the other side confirms it. */
  const keepReleasing = (captainThreadId: ThreadId, claimId: string) =>
    Effect.suspend(() => {
      if (releasing.has(claimId)) return Effect.void;
      releasing.add(claimId);
      return Effect.gen(function* () {
        const claim = yield* findClaim(captainThreadId, claimId);
        if (claim?.state !== "returning") return;
        yield* releaseOnce(captainThreadId, claim);
      }).pipe(
        Effect.retry(releaseRetry),
        // A restart takes up what is still open after that.
        Effect.timeout("14 days"),
        Effect.ignoreCause({ log: true }),
        Effect.ensuring(Effect.sync(() => releasing.delete(claimId))),
        Effect.forkIn(moves),
        Effect.asVoid,
      );
    });

  /** The link to take a thread over, or what the user has to fix first. Writes nothing. */
  const checkLink = Effect.fn("CaptainClaims.checkLink")(function* (
    environmentId: CaptainLinkedThreadInput["environmentId"],
  ) {
    if (links.disabled !== undefined) return yield* moveError("refused", links.disabled);
    const link = Option.getOrUndefined(
      yield* links
        .get(environmentId)
        .pipe(Effect.mapError((cause) => moveError("refused", cause.message, cause))),
    );
    if (link === undefined) {
      return yield* moveError(
        "link_missing",
        "This captain's machine is not linked to the thread's machine.",
      );
    }
    if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
      return yield* moveError("link_expired", `The link to ${link.label} expired.`);
    }
    // Below full access a link may change only the threads it started.
    if (link.access !== "full-access") {
      return yield* moveError(
        "link_access",
        `The link to ${link.label} has ${link.access} access. A captain needs full access to run threads there.`,
      );
    }
    const peer = yield* links
      .resolve(environmentId)
      .pipe(
        Effect.mapError((cause) =>
          moveError(
            cause.reason === "expired"
              ? "link_expired"
              : cause.reason === "pairing_rejected" || cause.reason === "unknown_link"
                ? "link_missing"
                : cause.reason === "unreachable"
                  ? "unreachable"
                  : "refused",
            cause.message,
            cause,
          ),
        ),
      );
    if (peer.capabilities.captainClaims !== true) {
      return yield* moveError(
        "incompatible",
        `Update T3 Code on ${link.label} to move its threads to a captain on another machine.`,
      );
    }
    return link;
  });

  const take = Effect.fn("CaptainClaims.take")(function* ({
    byCaptain,
    captainThreadId,
    environmentId,
    threadId,
  }: Parameters<CaptainClaims["Service"]["move"]>[0]) {
    const captain = yield* readCaptain(captainThreadId);
    if (
      captain.linkedThreads?.some(
        (claim) =>
          claim.environmentId === environmentId &&
          claim.threadId === threadId &&
          claim.state === "held",
      )
    ) {
      return { settled: true };
    }
    const link = yield* checkLink(environmentId);
    const claimId = yield* random.uuidV4();
    yield* update(captainThreadId, claimId, {
      type: "take",
      environmentId,
      linkedThreadId: threadId,
      label: link.label,
    });
    const giveUp = update(captainThreadId, claimId, { type: "return" }).pipe(
      Effect.andThen(keepReleasing(captainThreadId, claimId)),
      Effect.ignoreCause({ log: true }),
    );
    const { taken } = yield* forwarding
      .call(captainScope(captain), RemoteCaptainClaimTool, environmentId, {
        threadId,
        claimId,
        captain: { environmentId: hereId, threadId: captain.id, title: captain.title },
      })
      .pipe(
        Effect.tapError((error) =>
          mayHaveRun(error)
            ? giveUp
            : update(captainThreadId, claimId, { type: "remove" }).pipe(
                Effect.ignoreCause({ log: true }),
              ),
        ),
        Effect.mapError((error) =>
          moveError(
            error.code === "orchestration_error" ? "unreachable" : "refused",
            userMessage(error),
            error,
          ),
        ),
      );
    if (taken === undefined) {
      yield* giveUp;
      return yield* moveError("refused", "The thread's machine did not hand the thread over.");
    }
    yield* update(captainThreadId, claimId, { type: "hold", ...taken }, byCaptain).pipe(
      // It stopped being a captain, or the user gave the thread back, while the other side answered.
      Effect.tapError(() => giveUp),
    );
    return { settled: true };
  });

  const giveBack = Effect.fn("CaptainClaims.giveBack")(function* ({
    byCaptain,
    captainThreadId,
    environmentId,
    threadId,
  }: Parameters<CaptainClaims["Service"]["move"]>[0]) {
    const captain = yield* readCaptain(captainThreadId);
    // The newest: an older one of the same thread can still wait for its release.
    const claim = captain.linkedThreads?.findLast(
      (candidate) => candidate.environmentId === environmentId && candidate.threadId === threadId,
    );
    // Nothing to confirm from here: the thread's own environment may still show one.
    if (claim === undefined) return { settled: false };
    if (claim.state !== "returning") {
      yield* update(captainThreadId, claim.claimId, { type: "return" }, byCaptain);
    }
    return yield* releaseOnce(captainThreadId, claim).pipe(
      Effect.as({ settled: true }),
      Effect.catch((error) =>
        Effect.logInfo("A linked thread's release is not confirmed yet", {
          environmentId,
          threadId,
          error,
        }).pipe(
          Effect.andThen(keepReleasing(captainThreadId, claim.claimId)),
          Effect.as({ settled: false }),
        ),
      ),
    );
  });

  const move: CaptainClaims["Service"]["move"] = (input) =>
    locks
      .withLock(
        `${input.environmentId}:${input.threadId}`,
        input.move === "take" ? take(input) : giveBack(input),
      )
      .pipe(Effect.forkIn(moves), Effect.flatMap(Fiber.join));

  const claim: CaptainClaims["Service"]["claim"] = Effect.fn("CaptainClaims.claim")(function* ({
    captain,
    claimId,
    threadId,
  }) {
    const { limits, scope } = yield* readCaller();
    if (scope.client?.linked !== true) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Only a captain in a linked environment can take over threads this way.",
      });
    }
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
    if (shell === null || shell.deletedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The thread was not found.",
      });
    }
    if (captain === undefined) {
      // Giving a thread up needs no more than the claim's own id.
      yield* threads
        .dispatch({
          type: "thread.captain-claim.release",
          commandId: captainClaimCommandId("release", claimId),
          threadId,
          claimId,
        })
        .pipe(Effect.mapError(dispatchFailure));
      return {};
    }
    yield* assertSameLink({ scope, caller: undefined }, shell);
    yield* assertTargetWithinLimits(limits, shell, scope.client);
    yield* threads
      .dispatch({
        type: "thread.captain-claim.take",
        commandId: captainClaimCommandId("take", claimId),
        threadId,
        claimId,
        captain,
      })
      .pipe(Effect.mapError(dispatchFailure));
    const { thread } = yield* threads
      .getThreadRecords(threadId, [])
      .pipe(Effect.mapError(unavailable));
    if (thread.delegatedFrom?.claimId !== claimId) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "This takeover was already undone.",
      });
    }
    const runs = yield* readRunsForCaptain(projections, threadId).pipe(
      Effect.mapError(unavailable),
    );
    return {
      taken: {
        title: thread.title,
        modelSelection: thread.modelSelection,
        runs: runs.map((run) => ({ runId: run.id, queued: run.status === "queued" })),
      },
    };
  });

  const lost: CaptainClaims["Service"]["lost"] = (captainThreadId, claimId) =>
    update(captainThreadId, claimId, { type: "remove" }).pipe(Effect.ignoreCause({ log: true }));

  const start: CaptainClaims["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // Ending the role or moving the captain marks its threads in that same command.
        yield* Stream.runForEach(threads.streamReactorEvents("lifecycle"), (event) =>
          event.type === "thread.tool-overrides-updated" || event.type === "thread.metadata-updated"
            ? Effect.forEach(
                event.payload.linkedThreads?.filter((entry) => entry.state === "returning") ?? [],
                (entry) => keepReleasing(event.threadId, entry.claimId),
                { discard: true },
              )
            : Effect.void,
        ).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(moves, { startImmediately: true }));
        for (const { linkedThreads, threadId } of yield* projections.listUnsettledLinkedThreads) {
          for (const entry of linkedThreads) {
            if (entry.state === "held") continue;
            // No move of this process is under way for one that an earlier process was taking.
            if (entry.state === "taking") {
              yield* update(threadId, entry.claimId, { type: "return" }).pipe(
                Effect.ignoreCause({ log: true }),
              );
            }
            yield* keepReleasing(threadId, entry.claimId);
          }
        }
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return CaptainClaims.of({ move, claim, lost, start });
});

export const layer = Layer.effect(CaptainClaims, make);
