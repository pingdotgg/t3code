import {
  CommandId,
  EventId,
  isRuntimeModeAbove,
  linkOriginIsFenced,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  threadMoveMessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpImportedMessage,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  type OrchestratorMcpThreadImportResult,
  type ProviderInteractionMode,
  ProjectId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { liveDispatchRunIn } from "../peer/handoff/checkoutInUse.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import { dispatchInitiativesRoot } from "../pluginCards/dispatch/liveRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as ImportedHistory from "./importedHistory.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const IMPORT_EVENT_PREFIX = "thread-import:v1";

/**
 * Opens a refusal raised while preparing the checkout of a thread that does not exist yet. A
 * sender that lost an earlier reply may release its copy only on this one: the thread-exists and
 * link refusals carry the same code and say nothing about what the destination holds.
 */
export const REFUSED_BEFORE_WRITE = "Nothing was created there. ";

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

const refusedBeforeWrite = <E>(error: E): E | OrchestratorMcpFailure =>
  isMcpFailure(error)
    ? new OrchestratorMcpFailure({
        code: error.code,
        message: `${REFUSED_BEFORE_WRITE}${error.message}`,
      })
    : error;

/** What a moved thread starts with when its move names nothing else and brings git work. */
export const DEFAULT_CONTINUATION =
  "This thread was just moved here from another machine, with its conversation and its uncommitted work. Continue where it left off.";

/** What a moved thread starts with when its move names nothing else and brings no git work. */
export const DEFAULT_CONVERSATION_CONTINUATION =
  "This thread was moved here with its conversation. Continue where it left off.";

// Room for the sender note the provider reads ahead of the text, and for citations that expand.
const RETURN_MESSAGE_MAX_CHARS = PROVIDER_SEND_TURN_MAX_INPUT_CHARS - 2_000;

/** The imported thread's events could not be written. */
export class ThreadImportWriteError extends Schema.TaggedError<ThreadImportWriteError>()(
  "ThreadImportWriteError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The thread could not be imported.";
  }
}

/** A retried import named another project than the one the thread landed in. */
export class ThreadImportProjectMismatchError extends Schema.TaggedError<ThreadImportProjectMismatchError>()(
  "ThreadImportProjectMismatchError",
  { threadId: ThreadId, existingProjectId: ProjectId },
) {
  override get message(): string {
    return `This handoff was already imported into another project (${this.existingProjectId}).`;
  }
}

/** A retried import came over another link than the one that moved the thread here. */
export class ThreadImportOtherLinkError extends Schema.TaggedError<ThreadImportOtherLinkError>()(
  "ThreadImportOtherLinkError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "This handoff was already imported over another link.";
  }
}

/** The checkout a returning thread left changed since, so the thread cannot take it back. */
export class ReturningCheckoutChangedError extends Schema.TaggedError<ReturningCheckoutChangedError>()(
  "ReturningCheckoutChangedError",
  { reason: Schema.String },
) {
  override get message(): string {
    return `The checkout changed since the thread left it: ${this.reason}.`;
  }
}

const isCheckoutChanged = Schema.is(ReturningCheckoutChangedError);

export type ThreadImportError =
  | ThreadImportWriteError
  | ThreadImportOtherLinkError
  | ThreadImportProjectMismatchError;

/** A checkout an import prepared for its thread. */
export interface ImportedWorkspace {
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly leftOut?: ReadonlyArray<string>;
  readonly undo: Effect.Effect<void>;
}

/** Where a returning thread's bundle lands: in place, or a fresh branch when the original checkout holds its branch. */
export const ReturningCheckout = Context.Reference<
  | { readonly _tag: "InPlace"; readonly worktreePath: string; readonly departureHandoffId: string }
  | { readonly _tag: "FreshBranch"; readonly branch: string; readonly reason: string }
  | null
>("t3/orchestration-v2/ThreadImportService/ReturningCheckout", { defaultValue: () => null });

const ReturnMarkerJson = Schema.fromJsonString(
  Schema.Struct({ threadId: ThreadId, linkSessionId: Schema.optional(Schema.String) }),
);
const decodeReturnMarker = Schema.decodeUnknownOption(ReturnMarkerJson);
const encodeReturnMarker = Schema.encodeSync(ReturnMarkerJson);

type ImportInput<E> = OrchestratorMcpThreadImportInput & {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
  /** Prepares the thread's checkout, only when this import creates or returns the thread. */
  readonly workspace?: Effect.Effect<ImportedWorkspace, E>;
};

/**
 * Creates a thread here from another environment's conversation, as run-less imported history,
 * with ids from the source and handoff so a retry returns the same thread. A thread coming back
 * from the thread it became continues as itself, in its own checkout when that is unchanged.
 */
export class ThreadImportService extends Context.Service<
  ThreadImportService,
  {
    readonly importThread: <E = never>(
      input: ImportInput<E>,
    ) => Effect.Effect<
      OrchestratorMcpThreadImportResult,
      ThreadImportError | E | OrchestratorMcpFailure
    >;
  }
>()("t3/orchestration-v2/ThreadImportService") {}

type ConversationMessage = Pick<
  Effect.Success<
    ReturnType<ThreadManagement.ThreadManagementService["Service"]["getThreadRecords"]>
  >["messages"][number],
  "id" | "role" | "text" | "createdAt" | "streaming" | "notification" | "delegatedCompletion"
>;

/** Whether the moving side counts a message as conversation; see ThreadHandoff's `conversation`. */
const carriedByMove = (message: ConversationMessage) =>
  (message.role === "user" || message.role === "assistant") &&
  !message.streaming &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.text.trim() !== "";

// The moving side cuts each message to the most an imported message may hold.
const IMPORTED_TEXT_MAX = 200_000;

/**
 * The messages written on the other side since `local` left: those after its newest message,
 * matched by role, text and time, else those written later. The move's own openings are left out.
 */
const writtenSinceDeparture = (
  local: ReadonlyArray<ConversationMessage>,
  incoming: ReadonlyArray<OrchestratorMcpImportedMessage>,
): ReadonlyArray<OrchestratorMcpImportedMessage> => {
  const newest = local.findLast(carriedByMove);
  let since = incoming;
  if (newest !== undefined) {
    const createdAt = DateTime.formatIso(newest.createdAt);
    const text = newest.text.slice(0, IMPORTED_TEXT_MAX);
    const at = incoming.findLastIndex(
      (message) =>
        message.role === newest.role && message.text === text && message.createdAt === createdAt,
    );
    since =
      at >= 0
        ? incoming.slice(at + 1)
        : incoming.filter((message) =>
            Option.exists(DateTime.make(message.createdAt), (written) =>
              DateTime.isGreaterThan(written, newest.createdAt),
            ),
          );
  }
  return since.filter(
    (message) =>
      message.text !== DEFAULT_CONTINUATION && message.text !== DEFAULT_CONVERSATION_CONTINUATION,
  );
};

/**
 * The one message a returning thread starts with: the other side's conversation since it left,
 * oldest first, then the prompt. Oldest entries give way first when it would not fit.
 */
const returnMessageText = (input: {
  readonly from: string;
  readonly messages: ReadonlyArray<OrchestratorMcpImportedMessage>;
  readonly continuationPrompt: string | undefined;
}): string => {
  const opening =
    input.messages.length === 0
      ? `This thread came back from ${input.from}. Nothing was written there since it left.`
      : `This thread came back from ${input.from}. This is what was written there since it left, oldest first:`;
  const tail = input.continuationPrompt === undefined ? [] : [input.continuationPrompt];
  const separator = "\n\n";
  // Reserved for the note that says how many were left out.
  const noteRoom = 80;
  let room =
    RETURN_MESSAGE_MAX_CHARS -
    opening.length -
    tail.reduce((total, part) => total + part.length + separator.length, 0) -
    noteRoom;
  const kept: Array<string> = [];
  for (const message of input.messages.toReversed()) {
    const heading = `**${message.role === "user" ? "User" : "Assistant"}** (${message.createdAt}):\n`;
    const entry = `${heading}${message.text}`;
    if (entry.length + separator.length <= room) {
      kept.unshift(entry);
      room -= entry.length + separator.length;
      continue;
    }
    // The newest message alone is too long: keep its end, where it left off.
    if (kept.length === 0 && room > heading.length + separator.length + 1) {
      const fits = room - heading.length - separator.length - 1;
      kept.unshift(`${heading}…${message.text.slice(-fits)}`);
    }
    break;
  }
  const omitted = input.messages.length - kept.length;
  const note =
    omitted === 0
      ? []
      : [`(${omitted} earlier message${omitted === 1 ? " was" : "s were"} left out to fit.)`];
  return [opening, ...note, ...kept, ...tail].join(separator);
};

type ReturnOutcome =
  | { readonly _tag: "NotReturning" }
  | {
      readonly _tag: "Returned";
      readonly created: boolean;
      readonly text: string;
      readonly modelSelection: OrchestrationV2ThreadShell["modelSelection"];
    }
  | { readonly _tag: "Fallback"; readonly branch: string; readonly reason: string };

const HOLDS_CHECKOUT = new Set(["running", "starting", "waiting", "queued", "preparing"]);

const make = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const crypto = yield* Digest.Digest;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const initiativesDir = yield* dispatchInitiativesRoot;
  const imports = yield* KeyedLock.make<ThreadId>();

  const sourceDigest = (source: OrchestratorMcpThreadImportInput["source"]) =>
    crypto
      .digest(
        Digest.sha256,
        new TextEncoder().encode(
          `${source.environmentId}\n${source.threadId}\n${source.handoffId}`,
        ),
      )
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  /** The thread an import of `source` creates here, the same on every retry. */
  const importedThreadId = (source: OrchestratorMcpThreadImportInput["source"]) =>
    sourceDigest(source).pipe(
      Effect.map((digest) => ThreadId.make(`thread:import:${digest.slice(0, 32)}`)),
    );

  /** Written once a return commits, so a retry finds the thread it returned to. */
  const returnMarkerPath = (source: OrchestratorMcpThreadImportInput["source"]) =>
    sourceDigest(source).pipe(
      Effect.map((digest) => path.join(config.stateDir, "handoff-returns", `${digest}.json`)),
    );

  const readReturnMarker = Effect.fn("ThreadImportService.readReturnMarker")(function* (
    file: string,
  ) {
    return yield* fileSystem.readFileString(file).pipe(
      Effect.map((text) => Option.getOrNull(decodeReturnMarker(text))),
      Effect.orElseSucceed(() => null),
    );
  });

  const writeReturnMarker = Effect.fn("ThreadImportService.writeReturnMarker")(function* (
    file: string,
    marker: { readonly threadId: ThreadId; readonly linkSessionId?: string },
  ) {
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    // Only one import of a source runs at a time, under its thread's lock.
    const temp = `${file}.tmp`;
    yield* fileSystem.writeFileString(temp, encodeReturnMarker(marker));
    yield* fileSystem.rename(temp, file);
  });

  const historyEvents = (
    threadId: ThreadId,
    messages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>,
  ): ReadonlyArray<OrchestrationV2DomainEvent> =>
    messages.flatMap((message, index) =>
      ImportedHistory.importedMessageEvents({
        prefix: IMPORT_EVENT_PREFIX,
        threadId,
        index,
        message,
      }),
    );

  /** The thread here that moved to the import's source, which this import would bring back. */
  const departedTo = Effect.fn("ThreadImportService.departedTo")(function* (
    input: OrchestratorMcpThreadImportInput,
    importedId: ThreadId,
  ) {
    const shells = yield* threads
      .getShellSnapshot({ projectId: input.projectId })
      .pipe(
        Effect.mapError((cause) => new ThreadImportWriteError({ threadId: importedId, cause })),
      );
    return shells.threads.find((shell) => isDepartedTo(shell, input.source))?.id;
  });

  const isDepartedTo = (
    shell: Pick<OrchestrationV2ThreadShell, "handoff">,
    source: OrchestratorMcpThreadImportInput["source"],
  ) =>
    shell.handoff?.state === "departed" &&
    shell.handoff.environmentId === source.environmentId &&
    shell.handoff.threadId === source.threadId;

  const returnMessageId = (threadId: ThreadId, handoffId: string) =>
    MessageId.make(`${threadId}:return:${handoffId}`);

  /** The conversation the thread held when it left: everything before its return message. */
  const conversationAtDeparture = Effect.fn("ThreadImportService.conversationAtDeparture")(
    function* (threadId: ThreadId, handoffId: string) {
      const records = yield* threads
        .getThreadRecords(threadId, ["messages"], {
          messageRoles: ["user", "assistant"],
          recentMessageLimit: 2_000,
        })
        .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
      const returned = records.messages.findIndex(
        (message) => message.id === returnMessageId(threadId, handoffId),
      );
      return returned < 0 ? records.messages : records.messages.slice(0, returned);
    },
  );

  /**
   * Why `checkout`, which `returning` left, is in use here: another thread's live run, or a
   * dispatch run. Failed reads count as free, as they do for a thread leaving.
   */
  const checkoutInUse = Effect.fn("ThreadImportService.checkoutInUse")(function* (
    returning: OrchestrationV2ThreadShell,
    checkout: string,
  ) {
    const canonical = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
    const here = yield* canonical(checkout);
    const shells = yield* threads.getShellSnapshot({ projectId: returning.projectId }).pipe(
      Effect.map((snapshot) => snapshot.threads),
      Effect.orElseSucceed(() => []),
    );
    for (const shell of shells) {
      if (shell.id === returning.id || shell.archivedAt !== null || shell.deletedAt !== null) {
        continue;
      }
      // A thread without a worktree works in the project root, as the returning one did if it had none.
      const its = shell.worktreePath ?? (returning.worktreePath === null ? checkout : null);
      if (its === null || (yield* canonical(its)) !== here) continue;
      const { runs } = yield* threads
        .getThreadRecords(shell.id, ["runs"], { messageRoles: [] })
        .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
      if (runs.some((run) => HOLDS_CHECKOUT.has(run.status))) {
        return `Another thread here, "${shell.title}", is running in the checkout at ${checkout}`;
      }
    }
    const dispatch = yield* liveDispatchRunIn({ checkout: here, initiativesDir }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    return dispatch === null ? undefined : `A dispatch run is live in the checkout at ${checkout}`;
  });

  /** The model it came back with, or the thread's own when this server lacks that provider instance. */
  const returnModel = Effect.fn("ThreadImportService.returnModel")(function* (
    returning: OrchestrationV2ThreadShell,
    incoming: OrchestrationV2ThreadShell["modelSelection"],
  ) {
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    if (Option.isNone(registry)) return incoming;
    const providers = yield* registry.value.getProviders;
    return providers.some((provider) => provider.instanceId === incoming.instanceId)
      ? incoming
      : returning.modelSelection;
  });

  const clearDeparted = Effect.fn("ThreadImportService.clearDeparted")(function* (
    threadId: ThreadId,
    handoffId: string,
  ) {
    yield* threads
      .dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make(`command:thread-import:${threadId}:return:${handoffId}:clear`),
        threadId,
        expected: "departed",
        handoff: null,
      })
      .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
  });

  /**
   * Brings `threadId` back when it departed to the import's source: its checkout updated in place,
   * its departed state cleared. A changed checkout yields the branch and reason for a new thread.
   */
  const returnThread = Effect.fn("ThreadImportService.returnThread")(function* <E>(
    threadId: ThreadId,
    importedId: ThreadId,
    markerPath: string,
    input: ImportInput<E>,
  ): Effect.fn.Return<ReturnOutcome, ThreadImportError | E | OrchestratorMcpFailure> {
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
    if (shell === null || shell.deletedAt !== null) return { _tag: "NotReturning" };
    const recorded = yield* readReturnMarker(markerPath);
    const from =
      shell.handoff?.state === "departed"
        ? shell.handoff.label
        : (input.linkOrigin?.label ?? input.source.environmentId);
    if (recorded !== null) {
      if (shell.projectId !== input.projectId) {
        return yield* new ThreadImportProjectMismatchError({
          threadId,
          existingProjectId: shell.projectId,
        });
      }
      if (recorded.linkSessionId !== input.linkOrigin?.sessionId) {
        return yield* new ThreadImportOtherLinkError({ threadId });
      }
      const messages = yield* conversationAtDeparture(threadId, input.source.handoffId);
      // Replayed by its receipt once it committed; done now if the first try stopped short.
      if (isDepartedTo(shell, input.source)) {
        yield* clearDeparted(threadId, input.source.handoffId);
      }
      return {
        _tag: "Returned",
        created: false,
        text: returnMessageText({
          from,
          messages: writtenSinceDeparture(messages, input.messages),
          continuationPrompt: input.continuationPrompt,
        }),
        modelSelection: yield* returnModel(shell, input.modelSelection),
      };
    }
    const handoff = shell.handoff;
    if (handoff?.state !== "departed" || !isDepartedTo(shell, input.source)) {
      return { _tag: "NotReturning" };
    }
    // A return that already fell back to a new thread keeps it.
    const landed = yield* threads
      .getThreadShell(importedId)
      .pipe(
        Effect.mapError((cause) => new ThreadImportWriteError({ threadId: importedId, cause })),
      );
    if (landed !== null) return { _tag: "NotReturning" };

    const freshBranch = `${input.bundle?.branch ?? "handoff"}-${input.source.handoffId.slice(0, 8)}`;
    const fallback = (why: string): ReturnOutcome => ({
      _tag: "Fallback",
      branch: freshBranch,
      reason: `${why}, so it continues ${input.bundle === undefined ? "here as a new thread" : `in a new worktree on ${freshBranch}`}.`,
    });
    const changed = (checkout: string | null, reason: string) =>
      fallback(
        `${checkout === null ? "The checkout this thread left" : `The checkout at ${checkout}`} changed after this thread left (${reason})`,
      );
    // The source ids say nothing about who calls, so below full access a link reopens only
    // threads it started, as everywhere else; what it brings back arrives fenced to it.
    const caller = input.linkOrigin;
    if (
      caller !== undefined &&
      linkOriginIsFenced(caller) &&
      shell.linkOrigin?.sessionId !== caller.sessionId
    ) {
      return fallback(
        `This came back over ${caller.label}, a link below full access, which cannot reopen the thread it left here`,
      );
    }
    let inPlace: { readonly checkout: string } | undefined;
    if (input.workspace !== undefined && input.bundle !== undefined) {
      const handoffImport = yield* Effect.serviceOption(HandoffImport.HandoffImport);
      if (Option.isNone(handoffImport)) {
        return changed(shell.worktreePath, "this environment cannot read its departure");
      }
      const departure = yield* handoffImport.value.departure({
        worktreePath: shell.worktreePath,
        projectId: shell.projectId,
        handoffId: handoff.handoffId,
      });
      if (departure._tag === "Missing") return changed(departure.checkout, departure.reason);
      const inUse = yield* checkoutInUse(shell, departure.checkout);
      if (inUse !== undefined) return fallback(inUse);
      inPlace = { checkout: departure.checkout };
    }
    const messages = yield* conversationAtDeparture(threadId, input.source.handoffId);
    const text = returnMessageText({
      from,
      messages: writtenSinceDeparture(messages, input.messages),
      continuationPrompt: input.continuationPrompt,
    });
    const modelSelection = yield* returnModel(shell, input.modelSelection);
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let workspace: ImportedWorkspace | undefined;
        if (inPlace !== undefined && input.workspace !== undefined) {
          const applied = yield* Effect.result(
            restore(
              input.workspace.pipe(
                Effect.provideService(ReturningCheckout, {
                  _tag: "InPlace",
                  worktreePath: inPlace.checkout,
                  departureHandoffId: handoff.handoffId,
                }),
              ),
            ),
          );
          if (applied._tag === "Failure") {
            if (isCheckoutChanged(applied.failure)) {
              return changed(inPlace.checkout, applied.failure.reason);
            }
            // The thread is still departed and a failed apply restores the checkout it began on.
            return yield* Effect.fail(refusedBeforeWrite(applied.failure));
          }
          workspace = applied.success;
        }
        yield* writeReturnMarker(markerPath, {
          threadId,
          ...(input.linkOrigin === undefined ? {} : { linkSessionId: input.linkOrigin.sessionId }),
        }).pipe(
          Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })),
          Effect.andThen(clearDeparted(threadId, input.source.handoffId)),
          // The checkout went back to the thread here, which is still departed: take it back out.
          Effect.tapError(() =>
            Effect.andThen(
              workspace?.undo ?? Effect.void,
              fileSystem.remove(markerPath, { force: true }).pipe(Effect.ignore),
            ),
          ),
        );
        return { _tag: "Returned", created: true, text, modelSelection } satisfies ReturnOutcome;
      }),
    );
  });

  const importThread: ThreadImportService["Service"]["importThread"] = Effect.fn(
    "ThreadImportService.importThread",
  )(function* (input) {
    const threadId = yield* importedThreadId(input.source);
    const markerPath = yield* returnMarkerPath(input.source);
    const returning =
      (yield* readReturnMarker(markerPath))?.threadId ?? (yield* departedTo(input, threadId));
    let fallback: { readonly branch: string; readonly reason: string } | undefined;
    if (returning !== undefined) {
      const outcome = yield* imports.withLock(
        returning,
        returnThread(returning, threadId, markerPath, input),
      );
      if (outcome._tag === "Returned") {
        yield* withinLink(returning, input);
        const runId = yield* startRun(
          returning,
          { ...input, modelSelection: outcome.modelSelection },
          {
            commandId: CommandId.make(
              `command:thread-import:${returning}:return:${input.source.handoffId}`,
            ),
            messageId: returnMessageId(returning, input.source.handoffId),
            text: outcome.text,
          },
        ).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("thread-import.return-message-failed", {
              threadId: returning,
              cause,
            }),
          ),
          // The thread here is live again, so the sender must not take its copy back; an unknown
          // outcome keeps it fenced and asking, and asking again sends this same message.
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "The thread came back, but the message carrying its work could not start.",
              }),
          ),
        );
        return {
          threadId: returning,
          projectId: input.projectId,
          created: outcome.created,
          runId,
        };
      }
      if (outcome._tag === "Fallback") fallback = outcome;
    }
    const created = yield* imports.withLock(
      threadId,
      Effect.gen(function* () {
        const existing = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        let landed = existing;
        if (existing === null) {
          const workspace =
            input.workspace === undefined
              ? undefined
              : yield* fallback === undefined
                  ? input.workspace.pipe(Effect.mapError(refusedBeforeWrite))
                  : input.workspace.pipe(
                      Effect.provideService(ReturningCheckout, {
                        _tag: "FreshBranch",
                        branch: fallback.branch,
                        reason: fallback.reason,
                      }),
                      Effect.mapError(refusedBeforeWrite),
                    );
          const leftOut = workspace?.leftOut;
          const now = yield* DateTime.now;
          const thread: OrchestrationV2AppThread = {
            createdBy: "agent",
            creationSource: "mcp",
            id: threadId,
            projectId: input.projectId,
            title: input.title,
            ...(input.group ? { group: input.group } : {}),
            providerInstanceId: input.modelSelection.instanceId,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            branch: workspace === undefined ? (input.branch ?? null) : workspace.branch,
            worktreePath:
              workspace === undefined ? (input.worktreePath ?? null) : workspace.worktreePath,
            linkedPullRequest: null,
            branchPullRequest: null,
            activeProviderThreadId: null,
            historyOrigin: "v1_import",
            ...(workspace && input.subagentBranches?.length
              ? { movedSubagentBranches: input.subagentBranches.map(({ branch }) => branch) }
              : {}),
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
            ...(leftOut === undefined || leftOut.length === 0
              ? {}
              : {
                  handoffLeftOut: { paths: leftOut.toSorted().slice(0, 20), total: leftOut.length },
                }),
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            unsettledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            activeOrderKey: null,
            lastVisitedAt: null,
            deletedAt: null,
          };
          // Last in the history, so it reads just before the move's divider.
          const history: ReadonlyArray<ImportedHistory.ImportedHistoryMessage> =
            fallback === undefined
              ? input.messages
              : [
                  ...input.messages,
                  { role: "assistant", text: fallback.reason, createdAt: DateTime.formatIso(now) },
                ];
          landed = yield* sink
            .write({
              events: [
                {
                  id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
                  type: "thread.created",
                  threadId,
                  providerInstanceId: input.modelSelection.instanceId,
                  occurredAt: now,
                  payload: thread,
                },
                ...historyEvents(threadId, history),
              ],
            })
            .pipe(
              Effect.as(null),
              // A concurrent retry may have written the same events first.
              Effect.catchCause((cause) =>
                threads.getThreadShell(threadId).pipe(
                  Effect.orElseSucceed(() => null),
                  Effect.filterOrElse(
                    (raced): raced is NonNullable<typeof raced> => raced !== null,
                    () => Effect.failCause(cause),
                  ),
                ),
              ),
              // The checkout was made for a thread that now does not exist.
              Effect.tapError(() => workspace?.undo ?? Effect.void),
              // An interrupt can land after the write committed; the thread then owns the checkout.
              Effect.onInterrupt(() =>
                threads.getThreadShell(threadId).pipe(
                  Effect.flatMap((written) =>
                    written === null ? (workspace?.undo ?? Effect.void) : Effect.void,
                  ),
                  // A lookup that fails says nothing about the write: keep the checkout.
                  Effect.ignore,
                ),
              ),
              Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })),
            );
        }
        // A retry, or the loser of a race, continues the thread only as the import that made it.
        if (landed !== null) {
          if (landed.projectId !== input.projectId) {
            return yield* new ThreadImportProjectMismatchError({
              threadId,
              existingProjectId: landed.projectId,
            });
          }
          if (landed.linkOrigin?.sessionId !== input.linkOrigin?.sessionId) {
            return yield* new ThreadImportOtherLinkError({ threadId });
          }
        }
        return landed === null;
      }),
    );
    const runId =
      input.continuationPrompt === undefined
        ? null
        : yield* startRun(threadId, input, {
            commandId: CommandId.make(`command:thread-import:${threadId}:continue`),
            messageId: threadMoveMessageId(threadId),
            text: input.continuationPrompt,
          }).pipe(
            // The thread already exists. Confirm the import even if its run could not start.
            Effect.catch((cause) =>
              Effect.logWarning("thread-import.continuation-failed", { threadId, cause }).pipe(
                Effect.as(null),
              ),
            ),
          );
    return { threadId, projectId: input.projectId, created, runId };
  });

  /** Lowers a returning thread's modes to the most the link allows, as a first arrival starts. */
  const withinLink = Effect.fn("ThreadImportService.withinLink")(
    function* <E>(threadId: ThreadId, input: ImportInput<E>) {
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null) return;
      const commandId = (mode: string) =>
        CommandId.make(
          `command:thread-import:${threadId}:return:${input.source.handoffId}:${mode}`,
        );
      if (isRuntimeModeAbove(shell.runtimeMode, input.runtimeMode)) {
        yield* threads.dispatch({
          type: "thread.runtime-mode.set",
          commandId: commandId("runtime-mode"),
          threadId,
          runtimeMode: input.runtimeMode,
        });
      }
      if (shell.interactionMode !== "plan" && input.interactionMode === "plan") {
        yield* threads.dispatch({
          type: "thread.interaction-mode.set",
          commandId: commandId("interaction-mode"),
          threadId,
          interactionMode: "plan",
        });
      }
    },
    (effect, threadId) =>
      Effect.mapError(effect, (cause) => new ThreadImportWriteError({ threadId, cause })),
  );

  /** Sends a moved thread's opening message once; a retry replays the same command. */
  const startRun = Effect.fn("ThreadImportService.startRun")(function* <E>(
    threadId: ThreadId,
    input: ImportInput<E>,
    message: {
      readonly commandId: CommandId;
      readonly messageId: MessageId;
      readonly text: string;
    },
  ) {
    return yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: message.commandId,
        threadId,
        messageId: message.messageId,
        // Names where the thread came from; clients draw a move's opening as its divider.
        linkedSender: {
          environmentId: input.source.environmentId,
          threadId: input.source.threadId,
          title: input.title,
        },
        text: message.text,
        attachments: [],
        modelSelection: input.modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(
        // The user there may have raised the thread's modes since it was imported.
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
        }),
        Effect.flatMap(() => threads.getThreadRecords(threadId, ["runs"])),
        Effect.map(
          (records) =>
            records.runs.find((run) => run.userMessageId === message.messageId)?.id ?? null,
        ),
      );
  });

  return ThreadImportService.of({ importThread });
});

export const layer = Layer.effect(ThreadImportService, make);
