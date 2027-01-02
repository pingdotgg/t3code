import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2LinkedThreadClaim } from "@t3tools/contracts/orchestrationV2";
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
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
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
import { isCaptainHere, readLastRunEnd, readRunsForCaptain } from "../orchestration-v2/captain.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

/**
 * Captains that run threads in linked environments they did not start. The thread stays and runs
 * there: that side notes which captain has it, and this side notes it on the captain. A takeover
 * that fails on the way is an error, with one try at undoing it.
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
    /** Records that the user took the thread back there. */
    readonly lost: (captainThreadId: ThreadId, claimId: string) => Effect.Effect<void>;
    /** Releases the linked threads of captains that end. */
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

const remoteMoveError = (error: OrchestratorMcpFailure): CaptainLinkedThreadError =>
  PeerMcpClient.isPeerTransportFailure(error)
    ? moveError("unreachable", error.diagnosis, error)
    : moveError("refused", error.message, error);

const make = Effect.gen(function* () {
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  /** This environment itself: the user moves the thread, and a captain can be gone by a release. */
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: hereId,
    requestNamespace: "captain-claim",
    thread: undefined,
    client: { sessionId: "captain-claim", label: "T3 Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  };

  const readCaptain = (captainThreadId: ThreadId) =>
    threads.getThreadRecords(captainThreadId, []).pipe(
      Effect.map(({ thread }) => thread),
      Effect.mapError((cause) => moveError("refused", "The captain was not found.", cause)),
    );

  const record = Effect.fnUntraced(function* (
    captainThreadId: ThreadId,
    change: Extract<
      Parameters<typeof threads.dispatch>[0],
      { readonly type: "thread.linked-thread.set" }
    >["change"],
    {
      byCaptain,
      releasedAt,
      workedUntil,
    }: Pick<OrchestratorMcpCaptainClaimResult, "releasedAt" | "workedUntil"> & {
      readonly byCaptain?: boolean | undefined;
    } = {},
  ) {
    yield* threads
      .dispatch({
        type: "thread.linked-thread.set",
        commandId: CommandId.make(`command:linked-thread:${yield* random.uuidV4()}`),
        threadId: captainThreadId,
        change,
        ...(byCaptain === undefined ? {} : { byCaptain }),
        ...(workedUntil === undefined ? {} : { workedUntil }),
        ...(releasedAt === undefined ? {} : { releasedAt }),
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

  const release = ({
    claimId,
    environmentId,
    threadId,
  }: Pick<OrchestrationV2LinkedThreadClaim, "claimId" | "environmentId" | "threadId">) =>
    forwarding.call(scope, RemoteCaptainClaimTool, environmentId, { threadId, claimId });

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
    const { label } = yield* checkLink(environmentId);
    const claimId = yield* random.uuidV4();
    yield* Effect.gen(function* () {
      const { releasedAt, taken, workedUntil } = yield* forwarding
        .call(scope, RemoteCaptainClaimTool, environmentId, {
          threadId,
          claimId,
          captain: { environmentId: hereId, threadId: captain.id, title: captain.title },
        })
        .pipe(Effect.mapError(remoteMoveError));
      if (taken === undefined) {
        return yield* moveError("refused", "The thread's machine did not hand it over.");
      }
      const { modelSelection, runs, title } = taken;
      yield* record(
        captainThreadId,
        {
          type: "add",
          linked: { claimId, environmentId, threadId, label, title, modelSelection },
          runs,
        },
        { byCaptain, releasedAt, workedUntil },
      );
    }).pipe(Effect.tapError(() => Effect.ignore(release({ claimId, environmentId, threadId }))));
    return { settled: true };
  }, Effect.uninterruptible);

  const giveBack = Effect.fn("CaptainClaims.giveBack")(function* ({
    byCaptain,
    captainThreadId,
    environmentId,
    threadId,
  }: Parameters<CaptainClaims["Service"]["move"]>[0]) {
    const claim = (yield* readCaptain(captainThreadId)).linkedThreads?.find(
      (candidate) => candidate.environmentId === environmentId && candidate.threadId === threadId,
    );
    if (claim === undefined) return { settled: false };
    const released = yield* Effect.result(Effect.mapError(release(claim), remoteMoveError));
    // Its machine still has the thread as taken. Without the row here neither machine would list
    // it, so the row stays for another try. Without a link, the user's client asks there itself.
    if (
      Result.isFailure(released) &&
      (byCaptain === true || released.failure.reason === "unreachable")
    ) {
      return yield* released.failure;
    }
    yield* record(
      captainThreadId,
      { type: "remove", claimId: claim.claimId },
      {
        byCaptain,
        workedUntil: Result.isSuccess(released) ? released.success.workedUntil : undefined,
      },
    );
    return { settled: Result.isSuccess(released) };
  }, Effect.uninterruptible);

  const claim: CaptainClaims["Service"]["claim"] = Effect.fn("CaptainClaims.claim")(function* ({
    captain,
    claimId,
    threadId,
  }) {
    const caller = yield* readCaller();
    if (caller.scope.client?.linked !== true) {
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
    // Also for a release: anyone who can read the thread can read its claim id.
    yield* assertSameLink({ scope: caller.scope, caller: undefined }, shell);
    yield* assertTargetWithinLimits(caller.limits, shell, caller.scope.client);
    // Read before a release and after a takeover, so a run that ends meanwhile counts as new work.
    const readWorkedUntil = readLastRunEnd(projections, threadId).pipe(
      Effect.map((endedAt) => (endedAt == null ? null : DateTime.formatIso(endedAt))),
      Effect.mapError(unavailable),
    );
    if (captain === undefined && shell.delegatedFrom?.claimId !== claimId) return {};
    const released = captain === undefined ? { workedUntil: yield* readWorkedUntil } : undefined;
    yield* threads
      .dispatch({
        type: "thread.captain-claim.set",
        commandId: CommandId.make(`command:captain-claim:${yield* random.uuidV4()}`),
        threadId,
        claimId,
        captain: captain ?? null,
      })
      .pipe(Effect.mapError(dispatchFailure));
    if (released !== undefined) return released;
    const runs = yield* readRunsForCaptain(projections, threadId).pipe(
      Effect.mapError(unavailable),
    );
    const { thread } = yield* projections
      .getThreadRecords(threadId, [])
      .pipe(Effect.mapError(unavailable));
    return {
      workedUntil: yield* readWorkedUntil,
      ...(thread.captainReleasedAt === undefined ? {} : { releasedAt: thread.captainReleasedAt }),
      taken: {
        title: shell.title,
        modelSelection: shell.modelSelection,
        runs: runs.map((run) => ({ runId: run.id, queued: run.status === "queued" })),
      },
    };
  });

  const lost: CaptainClaims["Service"]["lost"] = (captainThreadId, claimId) =>
    record(captainThreadId, { type: "remove", claimId }).pipe(Effect.ignoreCause({ log: true }));

  // A thread this misses shows in the user's list again, where they can remove it themselves.
  const start: CaptainClaims["Service"]["start"] = () =>
    forkParked(
      Stream.runForEach(threads.streamReactorEvents("lifecycle"), (event) =>
        (event.type === "thread.tool-overrides-updated" ||
          event.type === "thread.metadata-updated") &&
        !isCaptainHere(event.payload)
          ? Effect.forEach(
              event.payload.linkedThreads ?? [],
              (linked) =>
                release(linked).pipe(
                  Effect.andThen(lost(event.threadId, linked.claimId)),
                  Effect.ignoreCause({ log: true }),
                ),
              { discard: true },
            )
          : Effect.void,
      ).pipe(Effect.ignoreCause({ log: true })),
    );

  return CaptainClaims.of({
    move: Effect.fn("CaptainClaims.move")((input) =>
      input.move === "take" ? take(input) : giveBack(input),
    ),
    claim,
    lost,
    start,
  });
});

export const layer = Layer.effect(CaptainClaims, make);
