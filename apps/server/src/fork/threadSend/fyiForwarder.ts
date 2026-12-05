import {
  isProviderNativeSubagentThread,
  OrchestratorMcpFailure,
  silentTriggerMessageId,
  type MessageId,
  type OrchestrationV2AppThread,
  type OrchestratorMcpThreadSendHeldResult,
  type OrchestratorMcpThreadSendInput,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

import * as ServerConfig from "../../config.ts";
import type { ThreadManagementSendMode } from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { getPrunedWorkerRecordForService } from "../workerThreadPrune/sealedWorkerThreads.ts";
import { validateThreadSendOptions } from "./threadSend.ts";

const encodeFyiForwardPayloadJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const FYI_FORWARD_COMMAND_ENV = "T3CODE_FYI_FORWARD_COMMAND";
const FYI_FORWARD_DESCRIPTION = " `fyi`: non-urgent note; starts no turn.";
const FYI_FORWARD_TIMEOUT = "5 seconds";
const FYI_FORWARD_MAX_OUTPUT_BYTES = 4096;

/** Captured at server boot from `T3CODE_FYI_FORWARD_COMMAND` before stripping `process.env`. */
export const FyiForwardCommand = Context.Reference<string | undefined>(
  "t3/fork/threadSend/FyiForwardCommand",
  { defaultValue: () => undefined },
);

/** Captures the trimmed forwarder command and strips every case-variant key from `env`. */
export function captureAndStripFyiForwardCommandFromEnv(
  env: NodeJS.ProcessEnv,
): string | undefined {
  let exact: string | undefined;
  let fallback: string | undefined;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() !== FYI_FORWARD_COMMAND_ENV) continue;
    const trimmed = env[key]?.trim();
    if (trimmed) {
      if (key === FYI_FORWARD_COMMAND_ENV) {
        exact = trimmed;
      } else if (fallback === undefined) {
        fallback = trimmed;
      }
    }
    delete env[key];
  }
  return exact ?? fallback;
}

export const captureAndStripFyiForwardCommand = Effect.map(
  HostProcess.Environment,
  captureAndStripFyiForwardCommandFromEnv,
);

export interface FyiForwardPayload {
  readonly version: 1;
  readonly threadId: ThreadId;
  readonly baseDir: string;
  readonly driverKind?: ProviderDriverKind;
  readonly messageId: MessageId;
  readonly message: string;
  readonly sender?: {
    readonly threadId: ThreadId;
    readonly title: string;
  };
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
  if ((yield* FyiForwardCommand) !== undefined) {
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

/** Rewrites advertised `t3_thread_send` tool metadata in `McpHttpServer.withAdvertisedSchemas`. */
export const customizeAdvertisedTool = <Options extends { readonly tool: McpSchema.Tool }>(
  options: Options,
  inputSchema: ConstructorParameters<typeof McpSchema.Tool>[0]["inputSchema"],
): Effect.Effect<Options> =>
  customizeThreadSendToolMetadata(options.tool.name, options.tool.description, inputSchema).pipe(
    Effect.map((customized) => ({
      ...options,
      tool: new McpSchema.Tool({
        ...options.tool,
        ...(customized.description === undefined ? {} : { description: customized.description }),
        inputSchema: customized.inputSchema,
      }),
    })),
  );

/** Returns true when a thread can accept an external FYI instead of failing on dispatch. */
function canForwardFyiToThread(
  thread: Pick<OrchestrationV2AppThread, "archivedAt" | "handoff" | "lineage" | "creationSource">,
  isPrunedWorker = false,
): boolean {
  return (
    !isPrunedWorker &&
    thread.archivedAt === null &&
    thread.handoff?.state !== "departing" &&
    thread.handoff?.state !== "departed" &&
    !isProviderNativeSubagentThread(thread)
  );
}

/** Validates thread-send option combinations and rewrites `mode: "fyi"` to `"auto"` for linked peers. */
export const normalizeForwardedThreadSendArgsOrFail = (
  toolName: string,
  args: Record<string, unknown>,
): Effect.Effect<void, OrchestratorMcpFailure> => {
  if (toolName !== "t3_thread_send") return Effect.void;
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
  if (problem !== undefined) {
    return Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message: problem }));
  }
  if (args.mode === "fyi") {
    args.mode = "auto";
  }
  return Effect.void;
};

/**
 * Forwards a `mode: "fyi"` send to the configured external command over stdin JSON.
 * Returns a held result on exit 0, or `undefined` to fall back to `mode: "auto"`.
 */
export const forwardFyi = Effect.fn("fork.threadSend.forwardFyi")(function* (input: {
  readonly baseDir: string;
  readonly processRunner: ProcessRunner.ProcessRunner["Service"];
  readonly threadId: ThreadId;
  readonly link: string;
  readonly driverKind?: ProviderDriverKind | undefined;
  readonly messageId: MessageId;
  readonly message: string;
  readonly sender?: FyiForwardPayload["sender"] | undefined;
  readonly hasFallbackReceipt: () => Effect.Effect<boolean>;
}): Effect.fn.Return<OrchestratorMcpThreadSendHeldResult | undefined> {
  const command = yield* FyiForwardCommand;
  if (command === undefined || (yield* input.hasFallbackReceipt())) return undefined;
  const env = yield* HostProcess.Environment;
  const payload: FyiForwardPayload = {
    version: 1,
    threadId: input.threadId,
    baseDir: input.baseDir,
    ...(input.driverKind === undefined ? {} : { driverKind: input.driverKind }),
    messageId: input.messageId,
    message: input.message,
    ...(input.sender === undefined ? {} : { sender: input.sender }),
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

/** Captures optional runtime services once during `OrchestratorMcpService` construction. */
export const makeFyiForwarder = Effect.gen(function* () {
  const serverConfig = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerConfig.ServerConfig),
  );
  const processRunner = Option.getOrUndefined(
    yield* Effect.serviceOption(ProcessRunner.ProcessRunner),
  );
  const providerRegistry = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const threadManagement = Option.getOrUndefined(
    yield* Effect.serviceOption(ThreadManagement.ThreadManagementService),
  );

  const resolveDriverKind = (instanceId: ProviderInstanceId) =>
    providerRegistry === undefined
      ? Effect.undefined
      : providerRegistry.getProviders.pipe(
          Effect.map(
            (providers) => providers.find((provider) => provider.instanceId === instanceId)?.driver,
          ),
        );

  const prepareOrForward = Effect.fn("fork.threadSend.prepareOrForward")(function* (args: {
    readonly input: OrchestratorMcpThreadSendInput;
    readonly target: Pick<
      OrchestrationV2AppThread,
      "id" | "archivedAt" | "handoff" | "lineage" | "creationSource" | "providerInstanceId"
    >;
    readonly parent: Pick<OrchestrationV2AppThread, "id" | "title"> | undefined;
    readonly messageId: MessageId;
    readonly link: string;
    readonly hasFallbackReceipt: () => Effect.Effect<boolean>;
  }): Effect.fn.Return<
    | { readonly held: OrchestratorMcpThreadSendHeldResult }
    | { readonly messageId: MessageId; readonly mode: ThreadManagementSendMode },
    OrchestratorMcpFailure
  > {
    const requestedMode = args.input.mode ?? "auto";
    const optionError = validateThreadSendOptions(args.input);
    if (optionError !== undefined) {
      return yield* new OrchestratorMcpFailure({ code: "invalid_request", message: optionError });
    }
    const messageId =
      args.input.silent === true ? silentTriggerMessageId(args.messageId) : args.messageId;
    const isPrunedWorker =
      requestedMode === "fyi"
        ? (yield* getPrunedWorkerRecordForService(threadManagement, args.target.id)) !== null
        : false;
    if (
      requestedMode === "fyi" &&
      canForwardFyiToThread(args.target, isPrunedWorker) &&
      serverConfig !== undefined &&
      processRunner !== undefined &&
      (yield* FyiForwardCommand) !== undefined
    ) {
      const driverKind = yield* resolveDriverKind(args.target.providerInstanceId);
      const held = yield* forwardFyi({
        baseDir: serverConfig.baseDir,
        processRunner,
        threadId: args.target.id,
        link: args.link,
        ...(driverKind === undefined ? {} : { driverKind }),
        messageId,
        message: args.input.message,
        ...(args.parent === undefined
          ? {}
          : { sender: { threadId: args.parent.id, title: args.parent.title } }),
        hasFallbackReceipt: () =>
          args.input.clientRequestId === undefined
            ? Effect.succeed(false)
            : args.hasFallbackReceipt(),
      });
      if (held !== undefined) return { held };
    }
    return {
      messageId,
      mode: requestedMode === "fyi" ? "auto" : requestedMode,
    };
  });

  return { prepareOrForward };
});
