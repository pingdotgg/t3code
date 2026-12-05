import {
  isProviderNativeSubagentThread,
  OrchestrationV2GetNativeChildWorkError,
  type OrchestrationV2GetNativeChildWorkInput,
  type OrchestrationV2GetNativeChildWorkResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { readAntigravitySessionState } from "../fork/antigravityCliRuntime/antigravityCliRuntime.ts";
import {
  type AntigravityChildWorkReadError,
  readAntigravityChildWork,
} from "../provider/acp/AntigravityChildWork.ts";
import type { AntigravityStateLocation } from "../provider/acp/AntigravityProfilePaths.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import { resolveAntigravityUserHome } from "../provider/Drivers/AntigravitySkills.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** Reads what a provider-native subagent's children did, on demand. Other providers stream real child sessions. */
export class NativeChildWorkQuery extends Context.Service<
  NativeChildWorkQuery,
  {
    readonly getNativeChildWork: (
      input: OrchestrationV2GetNativeChildWorkInput,
    ) => Effect.Effect<
      OrchestrationV2GetNativeChildWorkResult,
      OrchestrationV2GetNativeChildWorkError
    >;
  }
>()("t3/orchestration-v2/NativeChildWorkQuery") {}

const NO_CHILDREN: OrchestrationV2GetNativeChildWorkResult = { children: [] };

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const getNativeChildWork = Effect.fn("NativeChildWorkQuery.getNativeChildWork")(
    function* (input: OrchestrationV2GetNativeChildWorkInput) {
      const { thread } = yield* threads.getThreadRecords(input.threadId, []);
      const parentThreadId = thread.lineage.parentThreadId;
      if (
        !isProviderNativeSubagentThread(thread) ||
        parentThreadId === null ||
        thread.forkedFrom?.type !== "node"
      ) {
        return NO_CHILDREN;
      }
      const subagentId = thread.forkedFrom.nodeId;
      const { subagents } = yield* threads.getThreadRecords(parentThreadId, ["subagents"]);
      const subagent = subagents.find(
        (candidate) => candidate.id === subagentId && candidate.childThreadId === thread.id,
      );
      const nativeTaskId = subagent?.nativeTaskRef?.nativeId;
      if (
        subagent?.driver !== "antigravity" ||
        subagent.origin !== "provider_native" ||
        subagent.runId === null ||
        !nativeTaskId
      ) {
        return NO_CHILDREN;
      }
      const others = subagents.filter(
        (candidate) =>
          candidate.id !== subagent.id &&
          candidate.driver === "antigravity" &&
          candidate.origin === "provider_native" &&
          candidate.providerInstanceId === subagent.providerInstanceId,
      );
      const { runs, attempts, providerThreads } = yield* threads.getThreadRecords(
        parentThreadId,
        ["runs", "attempts", "providerThreads"],
        { runIds: [subagent.runId, ...others.flatMap((other) => other.runId ?? [])] },
      );
      const runOf = (candidate: (typeof subagents)[number]) =>
        runs.find((run) => run.id === candidate.runId);
      const attemptOf = (candidate: (typeof subagents)[number]) => {
        if (candidate.parentNodeId != null) {
          return attempts.find(
            (attempt) =>
              attempt.runId === candidate.runId && attempt.rootNodeId === candidate.parentNodeId,
          );
        }
        const activeAttemptId = runOf(candidate)?.activeAttemptId;
        return attempts.find((attempt) => attempt.id === activeAttemptId);
      };
      const providerThreadOf = (candidate: (typeof subagents)[number]) => {
        const providerThreadId =
          attemptOf(candidate)?.providerThreadId ?? runOf(candidate)?.providerThreadId;
        return providerThreads.find((entry) => entry.id === providerThreadId);
      };
      // Rollback moves the provider thread to a fresh session; a batch's records stay where it ran.
      const sessionOf = (candidate: (typeof subagents)[number]) =>
        attemptOf(candidate)?.nativeThreadId ??
        providerThreadOf(candidate)?.nativeThreadRef?.nativeId;
      const attempt = attemptOf(subagent);
      const providerThread = providerThreadOf(subagent);
      const providerInstanceId = attempt?.providerInstanceId ?? providerThread?.providerInstanceId;
      const rootSessionId = sessionOf(subagent);
      if (!rootSessionId || providerInstanceId !== subagent.providerInstanceId) {
        return NO_CHILDREN;
      }
      const launch = { title: subagent.title, prompt: subagent.prompt };
      // Only batches from the same agent session can share its records.
      const siblings = others.flatMap((other) => {
        const id = other.nativeTaskRef?.nativeId;
        return id && sessionOf(other) === rootSessionId
          ? [{ nativeTaskId: id, title: other.title, prompt: other.prompt }]
          : [];
      });
      const recorded = yield* readAntigravitySessionState({
        stateDir,
        sessionId: rootSessionId,
      }).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      if (recorded._tag === "found") {
        const children = yield* readAntigravityChildWork({
          state: recorded.state,
          rootSessionId,
          nativeTaskId,
          launch,
          siblings,
        });
        return { children };
      }
      const directories = yield* resolveAntigravityInstanceDirectories(
        stateDir,
        subagent.providerInstanceId,
      ).pipe(Effect.provideService(Digest.Digest, digest), Effect.provideService(Path.Path, path));
      const defaultUserHome = resolveAntigravityUserHome(
        yield* HostProcess.Platform,
        yield* HostProcess.Environment,
        yield* HostProcess.HomeDirectory,
      );
      const candidates: ReadonlyArray<AntigravityStateLocation> = [
        { root: directories.profile, appFolder: "antigravity-acp" },
        { root: path.join(defaultUserHome, ".gemini"), appFolder: "antigravity-cli" },
      ];
      let firstError: AntigravityChildWorkReadError | undefined;
      for (const state of candidates) {
        const result = yield* readAntigravityChildWork({
          state,
          rootSessionId,
          nativeTaskId,
          launch,
          siblings,
        }).pipe(
          Effect.map((children) => ({ _tag: "ok" as const, children })),
          Effect.catchTags({
            AntigravityChildWorkReadError: (error) =>
              Effect.succeed({ _tag: "error" as const, error }),
          }),
        );
        if (result._tag === "ok") {
          if (result.children.length > 0) {
            return { children: result.children };
          }
        } else {
          firstError ??= result.error;
        }
      }
      if (firstError !== undefined) {
        return yield* firstError;
      }
      return NO_CHILDREN;
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetNativeChildWorkError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  return NativeChildWorkQuery.of({ getNativeChildWork });
});

export const layer = Layer.effect(NativeChildWorkQuery, make);
