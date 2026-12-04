import {
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type MessageId,
  type OrchestrationV2AppThread,
  type OrchestratorMcpThreadSendHeldResult,
  type OrchestratorMcpThreadSendInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type * as ProcessRunner from "../../processRunner.ts";
import { validateThreadSendOptions } from "./threadSend.ts";

const encodeFyiForwardPayloadJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const FYI_FORWARD_COMMAND_ENV = "T3CODE_FYI_FORWARD_COMMAND";
const FYI_FORWARD_DESCRIPTION = " `fyi`: non-urgent note; starts no turn.";
const FYI_FORWARD_TIMEOUT = "5 seconds";
const FYI_FORWARD_MAX_OUTPUT_BYTES = 4096;

export interface FyiForwardPayload {
  readonly version: 1;
  readonly threadId: ThreadId;
  readonly baseDir: string;
  readonly messageId: MessageId;
  readonly message: string;
  readonly targetTitle: string;
  readonly sender?: {
    readonly threadId: ThreadId;
    readonly title: string;
    readonly environmentId?: EnvironmentId;
  };
  readonly clientRequestId?: string;
  readonly silent?: true;
}

export function configuredFyiForwardCommand(env: NodeJS.ProcessEnv): string | undefined {
  const command = env[FYI_FORWARD_COMMAND_ENV]?.trim();
  return command ? command : undefined;
}

function stripFyiFromModeSchema<S>(inputSchema: S): S {
  if (!Predicate.isObject(inputSchema) || !Predicate.isObject(inputSchema.properties)) {
    return inputSchema;
  }
  const mode = inputSchema.properties.mode;
  if (!Predicate.isObject(mode) || !Array.isArray(mode.enum)) return inputSchema;
  return {
    ...inputSchema,
    properties: {
      ...inputSchema.properties,
      mode: {
        ...mode,
        enum: mode.enum.filter((value) => value !== "fyi"),
      },
    },
  };
}

/** Hides `fyi` from advertised `t3_thread_send` metadata unless a forwarder is configured. */
export const customizeThreadSendToolMetadata = Effect.fn(
  "fork.threadSend.customizeThreadSendToolMetadata",
)(function* <S>(name: string, description: string | undefined, inputSchema: S) {
  if (name !== "t3_thread_send") return { description, inputSchema };
  if (configuredFyiForwardCommand(yield* HostProcess.Environment) !== undefined) {
    return {
      description:
        description === undefined
          ? FYI_FORWARD_DESCRIPTION.trimStart()
          : `${description}${FYI_FORWARD_DESCRIPTION}`,
      inputSchema,
    };
  }
  return { description, inputSchema: stripFyiFromModeSchema(inputSchema) };
});

/** Returns true when a thread can accept an external FYI instead of failing on dispatch. */
export function canForwardFyiToThread(
  thread: Pick<OrchestrationV2AppThread, "archivedAt" | "handoff" | "lineage" | "creationSource">,
): boolean {
  return (
    thread.archivedAt === null &&
    thread.handoff?.state !== "departing" &&
    thread.handoff?.state !== "departed" &&
    !isProviderNativeSubagentThread(thread)
  );
}

/** Validates thread-send option combinations and rewrites `mode: "fyi"` to `"auto"` for linked peers. */
export function normalizeForwardedThreadSendArgs(
  toolName: string,
  args: Record<string, unknown>,
): string | undefined {
  if (toolName !== "t3_thread_send") return undefined;
  const problem = validateThreadSendOptions({
    ...(typeof args.mode === "string"
      ? { mode: args.mode as OrchestratorMcpThreadSendInput["mode"] }
      : {}),
    ...(args.idleOnly === true ? { idleOnly: true } : {}),
    ...(args.freshContext === true ? { freshContext: true } : {}),
    ...(args.outputSchema !== undefined
      ? { outputSchema: args.outputSchema as OrchestratorMcpThreadSendInput["outputSchema"] }
      : {}),
  });
  if (problem !== undefined) return problem;
  if (args.mode === "fyi") {
    args.mode = "auto";
  }
  return undefined;
}

/**
 * Forwards a `mode: "fyi"` send to the configured external command over stdin JSON.
 * Returns a held result on exit 0, or `undefined` to fall back to `mode: "auto"`.
 */
export const forwardFyi = Effect.fn("fork.threadSend.forwardFyi")(function* (input: {
  readonly baseDir: string | undefined;
  readonly processRunner: ProcessRunner.ProcessRunner["Service"] | undefined;
  readonly threadId: ThreadId;
  readonly link: string;
  readonly targetTitle: string;
  readonly messageId: MessageId;
  readonly message: string;
  readonly sender?: FyiForwardPayload["sender"] | undefined;
  readonly clientRequestId?: string | undefined;
  readonly silent?: true | undefined;
  readonly hasFallbackReceipt: () => Effect.Effect<boolean>;
}): Effect.fn.Return<OrchestratorMcpThreadSendHeldResult | undefined> {
  const env = yield* HostProcess.Environment;
  const command = configuredFyiForwardCommand(env);
  if (command === undefined || (yield* input.hasFallbackReceipt())) return undefined;
  if (input.baseDir === undefined || input.processRunner === undefined) {
    yield* Effect.logWarning("fork.threadSend.fyiForwardFallback", {
      threadId: input.threadId,
      reason: "runtime_unavailable",
    });
    return undefined;
  }
  const payload: FyiForwardPayload = {
    version: 1,
    threadId: input.threadId,
    baseDir: input.baseDir,
    messageId: input.messageId,
    message: input.message,
    targetTitle: input.targetTitle,
    ...(input.sender === undefined ? {} : { sender: input.sender }),
    ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
    ...(input.silent === true ? { silent: true as const } : {}),
  };
  const stdin = yield* encodeFyiForwardPayloadJson(payload).pipe(
    Effect.catch((error) =>
      Effect.logWarning("fork.threadSend.fyiForwardFallback", {
        threadId: input.threadId,
        reason: error._tag,
      }).pipe(Effect.as(undefined)),
    ),
  );
  if (stdin === undefined) return undefined;
  const result = yield* input.processRunner
    .run({
      command,
      args: [],
      env,
      stdin,
      timeout: FYI_FORWARD_TIMEOUT,
      timeoutBehavior: "timedOutResult",
      maxOutputBytes: FYI_FORWARD_MAX_OUTPUT_BYTES,
      outputMode: "truncate",
    })
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("fork.threadSend.fyiForwardFallback", {
          threadId: input.threadId,
          reason: error._tag,
        }).pipe(Effect.as(undefined)),
      ),
    );
  if (result === undefined) return undefined;
  if (result.timedOut) {
    yield* Effect.logWarning("fork.threadSend.fyiForwardFallback", {
      threadId: input.threadId,
      reason: "timeout",
    });
    return undefined;
  }
  if (result.code !== 0) {
    yield* Effect.logWarning("fork.threadSend.fyiForwardFallback", {
      threadId: input.threadId,
      reason: `exit_${result.code ?? "null"}`,
    });
    return undefined;
  }
  return {
    threadId: input.threadId,
    link: input.link,
    messageId: input.messageId,
    delivery: "held",
  } satisfies OrchestratorMcpThreadSendHeldResult;
});
