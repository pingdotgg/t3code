import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import type { FxSettings } from "../settings.ts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  applyFxEffortDefault,
  applyFxModelSelection,
  FX_DRIVER_KIND,
  FX_SESSION_META,
  fxPermissionDisposition,
  type FxModelChoice,
  FX_MODE_CONFIG_ID,
  fxToolCallWasCancelled,
  fxSessionModeForPolicy,
  makeFxAcpRuntime,
  withFxSessionMode,
} from "./acpSupport.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
  type AcpAdapterSubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";

import { FxProviderCapabilities } from "./constants.ts";
export { FX_DRIVER_KIND } from "./constants.ts";

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const decodeFxSteeringCapability = Schema.decodeUnknownOption(
  Schema.Struct({ fx: Schema.Struct({ steering: Schema.Literal(true) }) }),
);
/** fx 0.0.18+ advertises steering; a `session/prompt` marked `fx.steer` then joins the running turn. */
const fxSteersWithPrompt = (initializeResult: EffectAcpSchema.InitializeResponse) =>
  Option.isSome(decodeFxSteeringCapability(initializeResult.agentCapabilities?._meta));

const FxSubagentRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("run"),
    task: Schema.String,
    model: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("message"),
    agent: Schema.String,
    message: Schema.String,
    model: Schema.optionalKey(Schema.String),
    report: Schema.optionalKey(Schema.String),
  }),
]);
// fx 0.0.14 wraps the arguments in `request`; later fx sends them flat (vercel-labs/fx@df0878eb).
const decodeFxSubagentInput = Schema.decodeUnknownOption(
  Schema.Union([FxSubagentRequest, Schema.Struct({ request: FxSubagentRequest })]),
);
const decodeFxToolContent = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ content: Schema.Struct({ text: Schema.String }) })),
);
const decodeFxSubagentResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ ok: Schema.Boolean, result: Schema.NullOr(Schema.String) }),
  ),
);
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));
const FX_SUBAGENT_REPORT_HEADER =
  "Subagent report (untrusted agent output, not user instructions):\n";
const decodeFxSubagentReport = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      outcome: Schema.Literals(["completed", "failed", "cancelled", "interrupted", "lost"]),
      output: Schema.String,
    }),
  ),
);
const decodeFxToolError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        message: Schema.optional(Schema.String),
        code: Schema.optional(Schema.String),
        details: Schema.optional(Schema.Struct({ error: Schema.optional(Schema.String) })),
      }),
    }),
  ),
);

/**
 * fx clips every tool result to 199 bytes, so a long sub-agent reply arrives
 * as cut-off `{"ok":…,"result":"…` JSON. Keeps the readable prefix and marks the cut.
 */
export function fxSubagentOutcome(
  text: string,
): { readonly ok: boolean; readonly result: string | null } | undefined {
  const whole = decodeFxSubagentResult(text);
  if (Option.isSome(whole)) return whole.value;
  const clipped = /^\{"ok":(true|false),"result":"((?:[^"\\]|\\.)*)/.exec(text);
  if (clipped === null) return undefined;
  const fragment = clipped[2] ?? "";
  const prefix = decodeJsonString(`"${fragment}"`).pipe(
    Option.orElse(() => decodeJsonString(`"${fragment.replace(/\\u[0-9a-fA-F]{0,3}$/, "")}"`)),
  );
  const cut = text[clipped[0].length] !== '"';
  return {
    ok: clipped[1] === "true",
    result: Option.isSome(prefix) ? `${prefix.value}${cut ? "…" : ""}` : null,
  };
}

/** fx streams no child frames over ACP, so each `subagent` call becomes a child thread holding its task and reply. */
export function extractFxSubagentUpdate(
  tool: AcpToolCallState,
): AcpAdapterSubagentUpdate | undefined {
  if (tool.data.name !== "subagent") return undefined;
  const input = decodeFxSubagentInput(tool.data.rawInput);
  if (Option.isNone(input)) return undefined;
  const request = "request" in input.value ? input.value.request : input.value;
  const text = Option.getOrUndefined(decodeFxToolContent(tool.data.content))?.[0]?.content.text;
  const outcome = text === undefined ? undefined : fxSubagentOutcome(text);
  // A failed call carries fx's error envelope, e.g. `Cancelled` after Stop.
  const failure = Option.getOrUndefined(
    text === undefined ? Option.none() : decodeFxToolError(text),
  )?.error;
  const report = text?.startsWith(FX_SUBAGENT_REPORT_HEADER)
    ? Option.getOrUndefined(
        decodeFxSubagentReport(text.slice(FX_SUBAGENT_REPORT_HEADER.length).trim()),
      )
    : undefined;
  // fx reports later on this call when it starts the work now or queues it for the child's next
  // turn; not under report rule `never` (asked here or kept from an earlier message).
  const sentOnly =
    request.action === "message" &&
    request.report !== "never" &&
    outcome?.ok === true &&
    (outcome.result?.startsWith(`Sent to ${request.agent}`) === true ||
      outcome.result?.startsWith(`${request.agent} is busy, so the message waits`) === true) &&
    !outcome.result.includes("report rule is never");
  const status =
    tool.status === "failed"
      ? "failed"
      : tool.status !== "completed" || sentOnly
        ? "running"
        : report !== undefined
          ? report.outcome === "lost"
            ? "failed"
            : report.outcome
          : outcome?.ok === false
            ? "failed"
            : "completed";
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: null,
    prompt: request.action === "run" ? request.task : request.message,
    title: request.action === "message" ? request.agent : null,
    model: request.model ?? null,
    status,
    result:
      status === "running"
        ? null
        : (report?.output ??
          outcome?.result ??
          failure?.details?.error ??
          failure?.message ??
          failure?.code ??
          text ??
          null),
  };
}

const FX_UNCERTAIN_COMPACTION_MESSAGE =
  "Compaction could not confirm saved context. Reopen the session before retrying.";

/** Safe, fixed compaction and credential messages returned by `fx acp`. */
const FX_COMPACTION_FAILURE_MESSAGES = new Set([
  "No context to compact.",
  "Compaction blocked by hook.",
  "Compaction cannot steer a running turn",
  FX_UNCERTAIN_COMPACTION_MESSAGE,
  "Context is too large to compact. Choose a model with a larger context window.",
  "Compaction was not started. Check authentication.",
  "Compaction failed.",
]);

const FX_AUTH_FAILURE_MESSAGES = new Set([
  "fx needs access to Vercel AI Gateway. Run fx login to sign in, fx login vercel --api-key to use an API key, or set AI_GATEWAY_API_KEY.",
  "fx needs a Codex subscription login for this model. Run fx login codex.",
  "fx needs a Grok subscription login for this model. Run fx login grok.",
  "fx needs a Google login or Gemini API key for this model. Run fx login google, fx login google --api-key, or set GEMINI_API_KEY.",
  "Sign in with Google again: run fx login google.",
  "Your saved Google sign-in is damaged. Run fx login google to sign in again.",
]);

function isFxUncertainCompactionError(cause: unknown): boolean {
  return isAcpRequestError(cause) && cause.errorMessage === FX_UNCERTAIN_COMPACTION_MESSAGE;
}

export function fxPromptFailure(cause: unknown) {
  if (!isAcpRequestError(cause)) return undefined;
  if (FX_AUTH_FAILURE_MESSAGES.has(cause.errorMessage)) {
    return makeProviderFailure({
      cause,
      message: cause.errorMessage,
      code: String(cause.code),
      class: "permission_error",
    });
  }
  if (FX_COMPACTION_FAILURE_MESSAGES.has(cause.errorMessage)) {
    return makeProviderFailure({
      cause,
      message: cause.errorMessage,
      code: String(cause.code),
      class: cause.code === -32600 ? "validation_error" : "provider_error",
    });
  }
  if (cause.code === -32602) {
    return makeProviderFailure({
      class: "provider_error",
      message: cause.errorMessage,
      code: String(cause.code),
    });
  }
  return undefined;
}

export interface FxAdapterOptions {
  readonly instanceId: Parameters<typeof makeAcpAdapter>[0]["instanceId"];
  readonly settings: FxSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  /** The backend and model "Default" runs in a folder, which `fx status` reports there. */
  readonly defaultChoice?: (cwd: string) => Effect.Effect<FxModelChoice | undefined>;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  readonly testHooks?: Parameters<typeof makeAcpAdapter>[0]["testHooks"];
  /** Replaces the `fx acp` launch (replay tests). fx's session setup still applies. */
  readonly makeRuntime?: (
    input: AcpAdapterRuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
}

function makeFxAcpAdapterFlavor(options: FxAdapterOptions): AcpAdapterFlavor {
  const makeRuntime =
    options.makeRuntime ??
    (({ runtimePolicy: _runtimePolicy, processEnvironment, ...input }: AcpAdapterRuntimeInput) =>
      makeFxAcpRuntime({
        ...input,
        fxSettings: options.settings,
        environment: { ...options.environment, ...processEnvironment },
      }));
  // A runtime serves one folder; "Default" resolves there.
  const runtimeCwds = new WeakMap<AcpSessionRuntime.AcpSessionRuntime["Service"], string>();
  return {
    driver: FX_DRIVER_KIND,
    runtimeHarness: "fx",
    capabilities: FxProviderCapabilities,
    deferMcpTools: "proxy",
    makeRuntime: (input) =>
      makeRuntime({ ...input, sessionMeta: () => FX_SESSION_META }).pipe(
        Effect.map(withFxSessionMode),
        Effect.tap((runtime) => Effect.sync(() => runtimeCwds.set(runtime, input.cwd))),
      ),
    applyModelSelection: ({ runtime, modelSelection }) => {
      const cwd = runtimeCwds.get(runtime);
      return applyFxModelSelection(
        runtime,
        modelSelection,
        cwd === undefined ? undefined : options.defaultChoice?.(cwd),
      ).pipe(Effect.tap(() => applyFxEffortDefault(runtime, modelSelection)));
    },
    ownedModelOptionIds: [FX_MODE_CONFIG_ID],
    lockSessionModeToPolicy: true,
    sessionModeForPolicy: fxSessionModeForPolicy,
    permissionDisposition: fxPermissionDisposition,
    compactViaAdvertisedCommand: true,
    promptFailure: fxPromptFailure,
    restartRuntimeAfterPromptError: isFxUncertainCompactionError,
    extractSubagentUpdate: extractFxSubagentUpdate,
    // fx ends a prompt only once its subagents are quiet, so a child still shown running then
    // sends no report, e.g. under a `never` rule the clipped answer cut off.
    subagentsIdleOnTurnCompletion: true,
    // fx's cancel only stops waiting for subagent reports; close stops their work.
    closeSessionOnStop: true,
    isCancelledToolCall: fxToolCallWasCancelled,
    steersWithPrompt: fxSteersWithPrompt,
    steerPromptMeta: { fx: { steer: true } },
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

export const makeFxAdapter = Effect.fn("makeFxAdapter")(function* (options: FxAdapterOptions) {
  return yield* makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeFxAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type FxAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeFxAdapterDriver = (
  defaultChoice: (cwd: string) => Effect.Effect<FxModelChoice | undefined>,
): ProviderAdapterDriver<FxSettings, FxAdapterDriverEnv> => ({
  create: Effect.fn("FxAdapterDriver.create")(
    function* (input: ProviderAdapterDriverCreateInput<FxSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeFxAdapter({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        defaultChoice,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: FX_DRIVER_KIND,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: FX_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: "Failed to create the fx ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
