import {
  OrchestrationV2GetSwarmBoardError,
  type OrchestrationV2GetSwarmBoardInput,
  type OrchestrationV2GetSwarmBoardResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { readAntigravitySwarmBoard } from "../provider/acp/AntigravityChildWork.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** Reads Antigravity's on-disk native swarm board for a coordinator or worker thread. */
export class SwarmBoardQuery extends Context.Service<
  SwarmBoardQuery,
  {
    readonly getSwarmBoard: (
      input: OrchestrationV2GetSwarmBoardInput,
    ) => Effect.Effect<OrchestrationV2GetSwarmBoardResult, OrchestrationV2GetSwarmBoardError>;
  }
>()("t3/orchestration-v2/SwarmBoardQuery") {}

const NO_BOARD: OrchestrationV2GetSwarmBoardResult = { board: null };

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;

  const readBoardForThread = Effect.fn("SwarmBoardQuery.readBoardForThread")(function* (
    threadId: ThreadId,
  ) {
    const { thread, providerThreads, runs, attempts } = yield* threads.getThreadRecords(threadId, [
      "providerThreads",
      "runs",
      "attempts",
    ]);

    const candidates = [...providerThreads]
      .filter((candidate) => candidate.nativeThreadRef?.driver === "antigravity")
      .sort((left, right) => {
        if (left.id === thread.activeProviderThreadId) return -1;
        if (right.id === thread.activeProviderThreadId) return 1;
        return 0;
      });

    for (const providerThread of candidates) {
      const latestRun = [...runs]
        .reverse()
        .find((run) => run.providerThreadId === providerThread.id);
      const attemptSessionId = latestRun?.activeAttemptId
        ? attempts.find((attempt) => attempt.id === latestRun.activeAttemptId)?.nativeThreadId
        : undefined;
      const rootSessionId = attemptSessionId ?? providerThread.nativeThreadRef?.nativeId;
      if (!rootSessionId) continue;

      const directories = yield* resolveAntigravityInstanceDirectories(
        stateDir,
        providerThread.providerInstanceId,
      ).pipe(Effect.provideService(Digest.Digest, digest), Effect.provideService(Path.Path, path));
      const board = yield* readAntigravitySwarmBoard({
        profileDirectory: directories.profile,
        rootSessionId,
      });
      if (board !== null) {
        return { board, parentThreadId: thread.lineage.parentThreadId };
      }
    }

    return { board: null, parentThreadId: thread.lineage.parentThreadId };
  });

  const getSwarmBoard = Effect.fn("SwarmBoardQuery.getSwarmBoard")(
    function* (input: OrchestrationV2GetSwarmBoardInput) {
      const first = yield* readBoardForThread(input.threadId);
      if (first.board !== null) return { board: first.board };
      if (first.parentThreadId !== null) {
        const parent = yield* readBoardForThread(first.parentThreadId);
        if (parent.board !== null) return { board: parent.board };
      }
      return NO_BOARD;
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestrationV2GetSwarmBoardError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  return SwarmBoardQuery.of({ getSwarmBoard });
});

export const layer = Layer.effect(SwarmBoardQuery, make);
