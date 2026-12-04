// @effect-diagnostics-next-line nodeBuiltinImport:off -- Intent IDs need a synchronous digest.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  DISPATCH_PAIR_THREAD_ID_PREFIX,
  DispatchPairError,
  type DispatchPairErrorReason,
  DispatchPairLifecycle,
  DispatchPairNoteFrom,
  DispatchPairRole,
  DispatchPairSeatStatus,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { decodeVersionedDpJson, dpErrorCode, locateDp } from "../pluginCards/runs/dpCommand.ts";
import * as ProcessRunner from "../processRunner.ts";

/**
 * The native pair wire has no released minimum yet.
 * @public
 */
export const DISPATCH_PAIR_MIN_DP_VERSION: string = "0.0.0";
export const DISPATCH_PAIR_OPERATOR = "rucode";

export function dispatchPairClientRequestId(environmentId: string, intentId: string): string {
  const digest = NodeCrypto.createHash("sha256")
    .update(`${environmentId}\n${intentId}`)
    .digest("hex");
  return `dpi-${digest.slice(0, 40)}`;
}

export function dispatchPairIds(
  environmentId: string,
  intentId: string,
): {
  readonly clientRequestId: string;
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly threadId: ThreadId;
} {
  const clientRequestId = dispatchPairClientRequestId(environmentId, intentId);
  return {
    clientRequestId,
    commandId: CommandId.make(`command:dp-pair:${clientRequestId}`),
    messageId: MessageId.make(`message:dp-pair:${clientRequestId}`),
    threadId: ThreadId.make(`${DISPATCH_PAIR_THREAD_ID_PREFIX}${clientRequestId}`),
  };
}

const arrayOrEmpty = <S extends Schema.Constraint>(element: S) =>
  Schema.Array(element).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])));

const receiptStage = Schema.Literals(["queued", "steering", "accepted", "failed", "void"]);

export const DpPairReceipt = Schema.Struct({
  v: Schema.Literal(1),
  intent: Schema.String,
  environment_id: Schema.String,
  stage: receiptStage,
  thread_id: Schema.String,
  provider_session_id: Schema.String,
  message_id: Schema.String,
  delivery: Schema.String,
  reason: Schema.String,
  at: Schema.String,
  by: Schema.optionalKey(Schema.String),
});
export type DpPairReceipt = typeof DpPairReceipt.Type;

const intentFields = {
  v: Schema.Literal(1),
  type: Schema.Literal("pair-intent"),
  id: Schema.String,
  initiative: Schema.String,
  generation: NonNegativeInt,
  seq: PositiveInt,
  role: DispatchPairRole,
  at: Schema.String,
  receipt: Schema.optionalKey(Schema.NullOr(DpPairReceipt)),
};

export const DpPairIntent = Schema.Union([
  Schema.Struct({
    ...intentFields,
    kind: Schema.Literal("launch"),
    payload: Schema.Struct({
      parent_thread_id: Schema.String,
      cwd: Schema.String,
      title: Schema.String,
      provider: Schema.Literal("claudeAgent"),
      model: Schema.String,
      permission_mode: Schema.String,
      prompt: Schema.String,
      brief_path: Schema.String,
      incarnation: NonNegativeInt,
    }),
  }),
  Schema.Struct({
    ...intentFields,
    kind: Schema.Literal("deliver"),
    payload: Schema.Struct({
      from: Schema.optionalKey(DispatchPairNoteFrom),
      mode: Schema.optionalKey(Schema.Literals(["queue", "steer", "auto"])),
      text: Schema.optionalKey(Schema.String),
      body: Schema.optionalKey(Schema.String),
      message_seq: Schema.optionalKey(NonNegativeInt),
      envelope: Schema.optionalKey(Schema.String),
    }),
  }),
  Schema.Struct({
    ...intentFields,
    kind: Schema.Literal("wake"),
    role: Schema.Literal("supervisor"),
    payload: Schema.Struct({
      mode: Schema.Literal("queue"),
      reason: Schema.Literals(["flags", "person", "handover-due", "server-restarted", "run-done"]),
      flags: arrayOrEmpty(Schema.String),
      text: Schema.String,
    }),
  }),
  Schema.Struct({
    ...intentFields,
    kind: Schema.Literal("reset"),
    role: Schema.Literal("supervisor"),
    payload: Schema.Struct({
      fresh_context: Schema.Literal(true),
      reason: Schema.Literal("context-limit"),
      text: Schema.String,
    }),
  }),
  Schema.Struct({
    ...intentFields,
    kind: Schema.Literal("stop"),
    payload: Schema.Struct({
      interrupt: Schema.Literal(true),
      cancel_queued: Schema.Literal(true),
    }),
  }),
  Schema.Struct({
    ...intentFields,
    kind: Schema.Literal("settle"),
    payload: Schema.Struct({}),
  }),
]);
export type DpPairIntent = typeof DpPairIntent.Type;

export const DpPairIntentsDocument = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("pair-intents"),
  pairs: arrayOrEmpty(
    Schema.Struct({
      initiative: Schema.String,
      generation: NonNegativeInt,
      environment_id: Schema.String,
      parent_thread_id: Schema.String,
      state: Schema.String,
      stage: Schema.String,
      intents: arrayOrEmpty(DpPairIntent),
    }),
  ),
});
export type DpPairIntentsDocument = typeof DpPairIntentsDocument.Type;

export const DpPairStateEntry = Schema.Struct({
  initiative: Schema.String,
  title: Schema.String,
  host: Schema.Literal("rucode"),
  environment_id: Schema.String,
  parent_thread_id: Schema.String,
  dir: Schema.String,
  generation: NonNegativeInt,
  state: Schema.String,
  state_reason: Schema.String,
  lifecycle: DispatchPairLifecycle,
  started_at: Schema.String,
  closed_at: Schema.String,
  start: Schema.Struct({
    ceiling_usd: Schema.Number,
    driver_model: Schema.String,
    supervisor_model: Schema.String,
    permission_mode: Schema.String,
    dir: Schema.String,
    status: Schema.String,
    done: Schema.String,
    handoff: Schema.String,
  }),
  progress: Schema.Struct({
    wave: NonNegativeInt,
    waves_total: NonNegativeInt,
    parts_merged: NonNegativeInt,
    parts_total: NonNegativeInt,
    parts_running: NonNegativeInt,
  }),
  spend: Schema.Struct({
    total_usd: Schema.Number,
    ceiling_usd: Schema.Number,
    fraction: Schema.Number,
    near_ceiling: Schema.Boolean,
    at_ceiling: Schema.Boolean,
    cost_state: Schema.String,
    waves_usd: Schema.Number,
    by_seat: Schema.Struct({ driver: Schema.Number, supervisor: Schema.Number }),
  }),
  supervision: Schema.Struct({
    paused: Schema.Boolean,
    last_checkin_at: Schema.String,
    last_wake_at: Schema.String,
    next_digest_at: Schema.String,
    wake_pending: Schema.Boolean,
  }),
  restart: Schema.Struct({ seen_at: Schema.String, reconciled_at: Schema.String }),
  seats: arrayOrEmpty(
    Schema.Struct({
      role: DispatchPairRole,
      thread_id: Schema.String,
      model: Schema.String,
      status: DispatchPairSeatStatus,
      since: Schema.String,
      step: Schema.String,
      spend_usd: Schema.Number,
      session_ids: arrayOrEmpty(Schema.String),
    }),
  ),
  attention: arrayOrEmpty(
    Schema.Struct({
      kind: Schema.String,
      part: Schema.String,
      detail: Schema.String,
      since: Schema.String,
      waiting_on_person: Schema.Boolean,
    }),
  ),
  decisions: arrayOrEmpty(
    Schema.Struct({
      id: Schema.String,
      question: Schema.String,
      options: arrayOrEmpty(Schema.Struct({ key: Schema.String, label: Schema.String })),
      needs_person: Schema.Boolean,
      recommended: Schema.String,
      raised_at: Schema.String,
    }),
  ),
  pending_intents: NonNegativeInt,
  updated_at: Schema.String,
});
export type DpPairStateEntry = typeof DpPairStateEntry.Type;

export const DpPairStateDocument = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("pair-state"),
  pairs: arrayOrEmpty(DpPairStateEntry),
});
export type DpPairStateDocument = typeof DpPairStateDocument.Type;

export const DpPairReceiptResult = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("pair-receipt"),
  ok: Schema.Literal(true),
  intent: Schema.String,
  stage: receiptStage,
  duplicate: Schema.Boolean,
  state: Schema.String,
});

export const DpPairErrorEnvelope = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("pair-error"),
  ok: Schema.Literal(false),
  code: Schema.String,
  reason: Schema.String,
  msg: Schema.String,
});

export const DpPairPackResult = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("initiative-pack"),
  ok: Schema.Literal(true),
  slug: Schema.String,
  pack_id: Schema.String,
  path: Schema.String,
  bytes: NonNegativeInt,
});

export const DpPairUnpackResult = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("initiative-unpack"),
  ok: Schema.Literal(true),
  slug: Schema.String,
  pack_id: Schema.String,
});

export const DpPairReleaseResult = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("initiative-release"),
  ok: Schema.Literal(true),
  slug: Schema.String,
  moved_to: Schema.String,
});

export type DpPairRunResult<A> =
  | { readonly _tag: "ok"; readonly value: A }
  | { readonly _tag: "error"; readonly error: DispatchPairError };

export function operatorArgs(confirm: string): ReadonlyArray<string> {
  return [`--operator=${DISPATCH_PAIR_OPERATOR}`, `--confirm=${confirm}`];
}

const reasonsByExitCode: Readonly<Partial<Record<number, DispatchPairErrorReason>>> = {
  2: "not-found",
  4: "operator-unbound",
  5: "locked",
  24: "refused",
  25: "deferred",
  26: "degraded",
  27: "incomplete",
};

export function dispatchPairErrorFromExit(
  exitCode: number | null,
  stdout: string,
  stderr: string,
): DispatchPairError {
  const decoded = decodeVersionedDpJson(stdout, "pair-error", DpPairErrorEnvelope);
  const reason = (exitCode === null ? undefined : reasonsByExitCode[exitCode]) ?? "failed";
  if (decoded.kind === "ok") {
    return new DispatchPairError({
      reason,
      dpCode: decoded.value.code,
      dpReason: decoded.value.reason,
      message: decoded.value.msg,
    });
  }

  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("ERROR_CODE="));
  // dp prints `dp: warning:` lines before the failure's own `dp:` line.
  const detail = lines.findLast((line) => line.startsWith("dp:")) ?? lines[0];
  return new DispatchPairError({
    reason,
    dpCode: dpErrorCode(stderr) ?? "",
    dpReason: "",
    message:
      detail?.replace(/^dp:\s*/, "") ??
      (exitCode === null ? "dp did not exit." : `dp exited with code ${exitCode}.`),
  });
}

const runFailure = (reason: DispatchPairErrorReason, message: string): DpPairRunResult<never> => ({
  _tag: "error",
  error: new DispatchPairError({ reason, dpCode: "", dpReason: "", message }),
});

export const runDpPair = Effect.fn("DispatchPair.runDpPair")(function* <A>(input: {
  readonly args: ReadonlyArray<string>;
  readonly type: string;
  readonly schema: Schema.Decoder<A>;
  readonly stdin?: string;
  readonly timeout?: Duration.Input;
  readonly cwd?: string;
}): Effect.fn.Return<
  DpPairRunResult<A>,
  never,
  ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path
> {
  const dp = yield* locateDp;
  if (dp === null) return runFailure("dp-missing", "Could not find dp.");

  const runner = yield* ProcessRunner.ProcessRunner;
  const path = yield* Path.Path;
  const env = { ...(yield* HostProcess.Environment) };
  // dp requires an operator environment even when an agent launched RuCode.
  delete env.CLAUDECODE;
  delete env.FP_AGENT_ID;
  const output = yield* runner
    .run({
      command: path.resolve(dp),
      args: input.args,
      cwd: input.cwd ?? (yield* HostProcess.HomeDirectory),
      timeout: input.timeout ?? Duration.seconds(30),
      env,
      inheritEnv: false,
      stdin: input.stdin,
    })
    .pipe(Effect.result);
  if (Result.isFailure(output)) {
    const error = output.failure;
    return runFailure(error._tag === "ProcessSpawnError" ? "dp-missing" : "failed", error.message);
  }

  const { code, stdout, stderr } = output.success;
  if (code !== 0) return { _tag: "error", error: dispatchPairErrorFromExit(code, stdout, stderr) };

  const decoded = decodeVersionedDpJson(stdout, input.type, input.schema);
  return decoded.kind === "ok"
    ? { _tag: "ok", value: decoded.value }
    : runFailure("failed", decoded.kind === "missing" ? "Could not find dp." : decoded.detail);
});
