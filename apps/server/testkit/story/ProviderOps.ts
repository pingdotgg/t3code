import type {
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

interface CallViewBase {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
}

interface OpenSessionCallView extends CallViewBase {
  readonly providerSessionId: ProviderSessionId;
  readonly model: string;
  readonly cwd: string | null;
}

interface EnsureThreadCallView extends CallViewBase {}

interface NativeTurnKeptCallView extends CallViewBase {
  readonly providerThreadId: ProviderThreadId;
  readonly nativeTurnId: string;
}

interface ResumeThreadCallView extends CallViewBase {
  readonly providerThreadId: ProviderThreadId;
  readonly nativeThreadId: string | undefined;
}

interface ResumeTurnCallView extends CallViewBase {
  readonly providerThreadId: ProviderThreadId;
}

export interface StartTurnCallView extends CallViewBase {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<string>;
  readonly model: string;
  readonly cwd: string | null;
  readonly providerThreadId: ProviderThreadId;
  readonly pendingBackgroundTaskIds: ReadonlyArray<string>;
  readonly raw: ProviderAdapter.ProviderAdapterTurnInput;
}

/** A native compaction request; `text` is the `/compact` message that asked for it. */
export interface CompactThreadCallView extends CallViewBase {
  readonly runId: RunId;
  readonly text: string;
  readonly providerThreadId: ProviderThreadId;
}

export interface SteerTurnCallView extends CallViewBase {
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly requeuedIfUnread: boolean;
  readonly delegatedCompletion: boolean;
  readonly raw: ProviderAdapter.ProviderAdapterSteerInput;
}

export interface InterruptTurnCallView extends CallViewBase {
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly requestRuntimeRestart: boolean | undefined;
  readonly raw: ProviderAdapter.ProviderAdapterInterruptInput;
}

export interface RespondToRuntimeRequestCallView extends CallViewBase {
  readonly requestId: RuntimeRequestId;
  readonly decision: ProviderApprovalDecision | undefined;
  readonly feedback: string | undefined;
  readonly answers: ProviderUserInputAnswers | undefined;
}

export interface RollbackThreadCallView extends CallViewBase {
  readonly providerThreadId: ProviderThreadId;
  readonly target: ProviderAdapter.ProviderAdapterRollbackTarget;
  readonly turnCount: number;
}

interface RestoreTaskListCallView extends CallViewBase {
  readonly providerThreadId: ProviderThreadId;
  /** The step texts, comma separated. */
  readonly tasks: string;
}

export interface ApplyModelSelectionCallView extends CallViewBase {
  readonly providerThreadId: ProviderThreadId;
  readonly modelSelection: ModelSelection;
  readonly model: string;
}

export interface ApplyThreadTitleCallView extends CallViewBase {
  readonly providerThreadId: ProviderThreadId;
  readonly title: string;
}

/** `threadId` is the fork's target thread. */
export interface ForkThreadCallView extends CallViewBase {
  readonly sourceProviderThreadId: ProviderThreadId;
  readonly sourceTurnOrdinal: number | undefined;
  readonly sourceTurnOrdinals: ReadonlyArray<number>;
}

export interface StopSubagentCallView extends CallViewBase {
  readonly providerThreadId: ProviderThreadId;
  readonly nativeTaskId: string;
}

export interface UnloadThreadCallView extends CallViewBase {
  readonly providerThreadId: ProviderThreadId;
  readonly archive: boolean | undefined;
}

/** Per operation: what the story sees of a call, and what it may answer it with (`never` = nothing). */
export interface ProviderOpSpec {
  readonly openSession: { readonly view: OpenSessionCallView; readonly reply: never };
  readonly ensureThread: { readonly view: EnsureThreadCallView; readonly reply: never };
  readonly resumeThread: { readonly view: ResumeThreadCallView; readonly reply: never };
  readonly nativeTurnKept: { readonly view: NativeTurnKeptCallView; readonly reply: boolean };
  readonly resumeTurn: { readonly view: ResumeTurnCallView; readonly reply: never };
  readonly startTurn: { readonly view: StartTurnCallView; readonly reply: never };
  readonly compactThread: { readonly view: CompactThreadCallView; readonly reply: never };
  readonly steerTurn: { readonly view: SteerTurnCallView; readonly reply: never };
  readonly interruptTurn: { readonly view: InterruptTurnCallView; readonly reply: never };
  readonly respondToRuntimeRequest: {
    readonly view: RespondToRuntimeRequestCallView;
    readonly reply: never;
  };
  readonly rollbackThread: {
    readonly view: RollbackThreadCallView;
    readonly reply: ProviderAdapter.ProviderAdapterThreadSnapshot;
  };
  readonly restoreTaskList: { readonly view: RestoreTaskListCallView; readonly reply: never };
  readonly applyModelSelection: {
    readonly view: ApplyModelSelectionCallView;
    readonly reply: never;
  };
  readonly applyThreadTitle: { readonly view: ApplyThreadTitleCallView; readonly reply: never };
  readonly forkThread: {
    readonly view: ForkThreadCallView;
    readonly reply: OrchestrationV2ProviderThread;
  };
  readonly stopSubagent: {
    readonly view: StopSubagentCallView;
    readonly reply: ProviderAdapter.ProviderAdapterSubagentOutcome;
  };
  readonly unloadThread: { readonly view: UnloadThreadCallView; readonly reply: never };
}

export type ProviderOpName = keyof ProviderOpSpec;
export type CallView<Name extends ProviderOpName> = ProviderOpSpec[Name]["view"];
export type CallReply<Name extends ProviderOpName> = ProviderOpSpec[Name]["reply"];

export interface ProviderOp<
  Name extends ProviderOpName = ProviderOpName,
  View = CallView<Name>,
  Success = CallReply<Name>,
  Error = ProviderAdapter.ProviderAdapterError,
> {
  readonly _tag: "ProviderOp";
  readonly op: Name;
  /** Unset matches a call on any provider instance. */
  readonly instanceId?: ProviderInstanceId;
  /** Names one call so it can be answered out of order; see `Story.tag`. */
  readonly tag?: string;
  readonly "~view"?: View;
  readonly "~success"?: Success;
  readonly "~error"?: Error;
}

export type ProviderOps = { readonly [Name in ProviderOpName]: ProviderOp<Name> };

export const makeProviderOps = (instanceId?: ProviderInstanceId): ProviderOps => {
  const op = <Name extends ProviderOpName>(name: Name): ProviderOp<Name> => ({
    _tag: "ProviderOp",
    op: name,
    ...(instanceId === undefined ? {} : { instanceId }),
  });
  return {
    openSession: op("openSession"),
    ensureThread: op("ensureThread"),
    resumeThread: op("resumeThread"),
    nativeTurnKept: op("nativeTurnKept"),
    resumeTurn: op("resumeTurn"),
    startTurn: op("startTurn"),
    compactThread: op("compactThread"),
    steerTurn: op("steerTurn"),
    interruptTurn: op("interruptTurn"),
    respondToRuntimeRequest: op("respondToRuntimeRequest"),
    rollbackThread: op("rollbackThread"),
    restoreTaskList: op("restoreTaskList"),
    applyModelSelection: op("applyModelSelection"),
    applyThreadTitle: op("applyThreadTitle"),
    forkThread: op("forkThread"),
    stopSubagent: op("stopSubagent"),
    unloadThread: op("unloadThread"),
  };
};

export const describeOp = (op: ProviderOp): string =>
  `${op.tag === undefined ? "" : `"${op.tag}" `}${op.instanceId ?? "Provider"}.${op.op}`;

export const steerError =
  (cause: string) =>
  (call: SteerTurnCallView): ProviderAdapter.ProviderAdapterSteerRunError =>
    new ProviderAdapter.ProviderAdapterSteerRunError({
      driver: call.driver,
      providerThreadId: call.providerThreadId,
      providerTurnId: call.providerTurnId,
      cause,
    });

export const rollbackError =
  (cause: string) =>
  (call: RollbackThreadCallView): ProviderAdapter.ProviderAdapterRollbackThreadError =>
    new ProviderAdapter.ProviderAdapterRollbackThreadError({
      driver: call.driver,
      providerThreadId: call.providerThreadId,
      cause,
    });

export const steerDeclined =
  () =>
  (call: SteerTurnCallView): ProviderAdapter.ProviderAdapterSteerDeclinedError =>
    new ProviderAdapter.ProviderAdapterSteerDeclinedError({
      driver: call.driver,
      providerThreadId: call.providerThreadId,
      providerTurnId: call.providerTurnId,
    });

/** `cause` may be the native error, such as a request the provider rejected. */
export const startError =
  (cause: unknown, options: { readonly refusedBeforePrompt?: boolean } = {}) =>
  (call: StartTurnCallView): ProviderAdapter.ProviderAdapterTurnStartError =>
    new ProviderAdapter.ProviderAdapterTurnStartError({
      driver: call.driver,
      threadId: call.threadId,
      providerThreadId: call.providerThreadId,
      runId: call.runId,
      cause,
      ...(options.refusedBeforePrompt === undefined
        ? {}
        : { refusedBeforePrompt: options.refusedBeforePrompt }),
    });

export const interruptError =
  (cause: string) =>
  (call: InterruptTurnCallView): ProviderAdapter.ProviderAdapterInterruptError =>
    new ProviderAdapter.ProviderAdapterInterruptError({
      driver: call.driver,
      providerThreadId: call.providerThreadId,
      providerTurnId: call.providerTurnId,
      cause,
    });

export const openSessionError =
  (cause: unknown) =>
  (call: OpenSessionCallView): ProviderAdapter.ProviderAdapterOpenSessionError =>
    new ProviderAdapter.ProviderAdapterOpenSessionError({
      driver: call.driver,
      providerSessionId: call.providerSessionId,
      cause,
    });

export const ensureThreadError =
  (cause: unknown) =>
  (call: EnsureThreadCallView): ProviderAdapter.ProviderAdapterEnsureThreadError =>
    new ProviderAdapter.ProviderAdapterEnsureThreadError({
      driver: call.driver,
      threadId: call.threadId,
      cause,
    });

export const forkError =
  (cause: string) =>
  (call: ForkThreadCallView): ProviderAdapter.ProviderAdapterForkThreadError =>
    new ProviderAdapter.ProviderAdapterForkThreadError({
      driver: call.driver,
      providerThreadId: call.sourceProviderThreadId,
      cause,
    });
