import { useAtomValue } from "@effect/atom-react";
import { FORK_UNAVAILABLE } from "@t3tools/client-runtime/state/composer-dispatch";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import {
  type CodexFeedbackSubmission,
  resolveLatestForkTarget,
  submitCodexFeedback,
} from "@t3tools/client-runtime/state/threads";
import {
  confirmThreadRemovedViaFamily,
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
  sideChatTurnKey,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import {
  AuthOrchestrationOperateScope,
  type ChatAttachment,
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationMessageContext,
  type RuntimeMode,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { stripAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { hasProviderUsageLimits } from "@t3tools/shared/usageLimits";
import { Atom } from "effect/reactivity";
import { useNavigation } from "nitro-ui-navigation";
import { msg } from "gt-i18n";

import { showAlert } from "../../ui/uikit.ts";
import { useForkFromRun } from "./ForkButton.tsx";
import { useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID, t3Platform } from "../../platform/native.ts";
import { environmentShell } from "../../state/environments.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { isCurrentQueuedRunEdit, useQueuedRunEdit } from "../../state/threadRun.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";

const NO_SHELL = Atom.make(null);
const SHELL_WAIT_MS = 2_000;

/**
 * The composer's own commands for a thread, as apps/mobile's composer state offers them: `/side`,
 * `/fork`, `/clear`, `/usage`, Codex's `/feedback` and whether `/compact` has anything to compact.
 */
export function useComposerLocalCommands(
  threadRef: ScopedThreadRef,
  hasThread: boolean,
  picks: ReturnType<typeof useThreadPicks>,
) {
  const m = useMessages();
  const shell = useAtomValue(
    hasThread ? environmentThreadShells.threadShellAtom(threadRef) : NO_SHELL,
  );
  const worktreePending = useAtomValue(
    hasThread ? environmentThreadDetails.threadAtom(threadRef) : NO_SHELL,
    (thread) =>
      thread
        ? orchestrationV2WorktreePending(
            thread.projection.thread.worktreePath ?? null,
            thread.projection.runs,
          )
        : false,
  );
  // Saving a queued message's edit keeps `/clear` and `/usage-limits` as its text.
  const editingQueuedMessage = useQueuedRunEdit(hasThread ? threadRef : null) !== null;
  const pendingAtom = hasThread
    ? environmentThreadDetails.pendingRequestsAtom(threadRef)
    : NO_SHELL;
  const pending = useAtomValue(pendingAtom);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const handlesFork =
    canOperate &&
    !editingQueuedMessage &&
    !pending?.approvals.length &&
    !pending?.userInputs.length;
  const forkTargetAtom = environmentThreadDetails.latestForkTargetAtom(
    hasThread && handlesFork ? threadRef : null,
  );
  const forkTarget = useAtomValue(forkTargetAtom);
  const navigation = useNavigation();
  const { fork, busy } = useForkFromRun(threadRef);
  const forkLatest = async (consumeCommand: () => boolean) => {
    const target = await resolveLatestForkTarget(
      appAtomRegistry,
      forkTargetAtom,
      threadEnvironment.loadEarlierHistory,
    );
    if (!navigation.isFocused() || !isCurrentQueuedRunEdit(threadRef, null)) return;
    const current = appAtomRegistry.get(pendingAtom);
    if (current?.approvals.length || current?.userInputs.length) return;
    if (!target) void showAlert(m(FORK_UNAVAILABLE), "");
    else if (consumeCommand()) await fork(target);
  };
  const config = picks.config;
  const provider =
    config?.providers.find((candidate) => candidate.instanceId === picks.selection?.instanceId) ??
    null;
  // Side chats do not nest or start from subagents, and need a server that forks them.
  const sideChatUnavailableReason = !hasThread
    ? m(msg("Side chats start after the first message."))
    : shell?.lineage.sideChat === true
      ? m(msg("Side chats cannot start side chats."))
      : shell?.lineage.relationshipToParent === "subagent"
        ? m(msg("Subagent threads cannot start side chats."))
        : shell === null || config === null
          ? m(msg("Side chats are not ready yet. Try again in a moment."))
          : config.environment.capabilities.sideChats !== true
            ? m(msg`Update this environment's ${{ product: "T3 Code" }} server to use side chats.`)
            : worktreePending
              ? m(msg("Available once the thread's worktree is set up."))
              : null;
  return {
    provider,
    modelSelection: picks.selection,
    runtimeMode: picks.runtimeMode,
    sideChatUnavailableReason,
    handlesFork,
    forkLatest: forkTarget && !busy ? forkLatest : undefined,
    offersFreshSession:
      hasThread &&
      !editingQueuedMessage &&
      shell?.latestRun != null &&
      config?.environment.capabilities.freshContext === true,
    offersUsageLimits:
      !editingQueuedMessage &&
      provider !== null &&
      hasProviderUsageLimits(
        provider.driver,
        config?.providers ?? [],
        config?.usageLimitSources ?? [],
      ),
    hasCompactableConversation: hasThread && shell?.latestUserMessageAt != null,
    codexFeedback: hasThread && provider?.driver === "codex",
    activeProviderThreadId: shell?.activeProviderThreadId ?? null,
  };
}

function waitForThreadShell(ref: ScopedThreadRef): Promise<boolean> {
  const atom = environmentThreadShells.threadShellAtom(ref);
  if (appAtomRegistry.get(atom) !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(ready);
    };
    const timer = setTimeout(() => finish(false), SHELL_WAIT_MS);
    const unsubscribe = appAtomRegistry.subscribe(atom, (shell) => {
      if (shell !== null) finish(true);
    });
  });
}

const unconfirmedForks = makeUnconfirmedSideChatForks(() => ({
  getItem: (key) => t3Platform().getSecureItem(key) ?? null,
  setItem: (key, value) => t3Platform().setSecureItem(key, value),
  removeItem: (key) => t3Platform().removeSecureItem(key),
}));

// An interrupted command squashes to Effect's own wording, so it keeps the fallback.
function failureMessage(
  failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
  fallback: string,
): string {
  if (isAtomCommandInterrupted(failure)) return fallback;
  return errorDisplayMessage(squashAtomCommandFailure(failure), mNow) ?? fallback;
}

/**
 * apps/mobile's useStartSideChat: forks `source` into a side chat and sends `prompt` there with the
 * composer's model and permissions. Resolves the new thread, or why it did not start.
 */
export async function startSideChat(
  input: {
    readonly source: ScopedThreadRef;
    readonly prompt: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly context: OrchestrationMessageContext | undefined;
    readonly modelSelection: ModelSelection | null;
    readonly runtimeMode: RuntimeMode;
  },
  reuseUnconfirmed = true,
): Promise<
  | { readonly _tag: "Started"; readonly ref: ScopedThreadRef }
  | { readonly _tag: "Failed"; readonly message: string | null }
> {
  const { environmentId } = input.source;
  const readShell = (threadId: ThreadId) =>
    appAtomRegistry.get(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
  const isRemoved = (threadId: ThreadId) => {
    const shell = appAtomRegistry.get(environmentShell.stateValueAtom(environmentId));
    return shell.status === "live" && shell.removedAt.has(threadId);
  };
  const isGoneOnServer = (targetThreadId: ThreadId) =>
    confirmThreadRemovedViaFamily({
      registry: appAtomRegistry,
      familyAtom: orchestrationEnvironment.threadFamily({
        environmentId,
        input: { threadId: targetThreadId },
      }),
      targetThreadId,
    });
  const payloadKey = sideChatTurnKey({
    text: input.prompt,
    attachments: input.attachments,
    context: input.context,
  });
  const reused = reuseUnconfirmed
    ? unconfirmedForks.readReusable(input.source, readShell, { payloadKey, isRemoved })
    : null;
  const { targetThreadId, commandId } = reused ?? {
    targetThreadId: ThreadId.make(randomUUID()),
    commandId: CommandId.make(randomUUID()),
  };
  const pendingTurn = reused?.turn;
  if (pendingTurn === undefined) {
    // Stored before sending so an app restart while the fork is in flight still resends it.
    unconfirmedForks.write(input.source, { targetThreadId, commandId });
    const fork = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.forkSideChat,
      {
        environmentId,
        input: {
          commandId,
          sourceThreadId: input.source.threadId,
          targetThreadId,
          title: mNow(msg("Side chat")),
          creationSource: "mobile",
        },
      },
      { reportFailure: false },
    );
    const outcomeUnknown =
      fork._tag === "Failure" &&
      (isAtomCommandOutcomeUnknown(fork) || isAtomCommandInterrupted(fork));
    if (!outcomeUnknown) unconfirmedForks.clear(input.source, commandId);
    if (fork._tag === "Failure") {
      return {
        _tag: "Failed",
        message: isAtomCommandInterrupted(fork)
          ? null
          : failureMessage(fork, mNow(msg("Could not start a side chat."))),
      };
    }
  }
  const targetRef = { environmentId, threadId: targetThreadId };
  // Drops the empty side chat a failed start leaves behind; one that got its message stays.
  const discard = () =>
    void runAtomCommand(
      appAtomRegistry,
      threadEnvironment.delete,
      { environmentId, input: { threadId: targetThreadId, onlyIfUnused: true } },
      { reportFailure: false },
    );
  if (!(await waitForThreadShell(targetRef))) {
    // A side chat with an unconfirmed turn may already be running; retire it only once confirmed gone.
    if (pendingTurn === undefined) {
      discard();
      // The resent fork's side chat was deleted since; start a new one instead.
      if (reused !== null) return startSideChat(input, false);
    } else if (isRemoved(targetThreadId) || (await isGoneOnServer(targetThreadId))) {
      unconfirmedForks.clear(input.source, commandId);
      return startSideChat(input, false);
    }
    return {
      _tag: "Failed",
      message: mNow(msg("The side chat was created, but it did not reach this device.")),
    };
  }
  const sideChat = readShell(targetThreadId);
  if (sideChat === null || sideChat.archivedAt !== null) {
    if (pendingTurn === undefined) {
      discard();
    } else if (
      sideChat?.archivedAt != null ||
      isRemoved(targetThreadId) ||
      (await isGoneOnServer(targetThreadId))
    ) {
      unconfirmedForks.clear(input.source, commandId);
      return startSideChat(input, false);
    }
    return { _tag: "Failed", message: mNow(msg("The side chat is no longer available.")) };
  }
  // A reused fork-only side chat not yet loaded at the retry may turn out to have its own run.
  if (pendingTurn === undefined && reused !== null && sideChatHasStarted(sideChat)) {
    return startSideChat(input, false);
  }
  if (pendingTurn === undefined && input.runtimeMode !== sideChat.runtimeMode) {
    const mode = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.setRuntimeMode,
      {
        environmentId,
        input: {
          threadId: targetThreadId,
          runtimeMode: input.runtimeMode,
          createdAt: new Date().toISOString(),
        },
      },
      { reportFailure: false },
    );
    if (mode._tag === "Failure") {
      if (pendingTurn === undefined) discard();
      return {
        _tag: "Failed",
        message: failureMessage(mode, mNow(msg("Could not set the side chat's permission mode."))),
      };
    }
  }
  const turnIdentity = pendingTurn ?? {
    commandId: CommandId.make(randomUUID()),
    messageId: MessageId.make(randomUUID()),
    payloadKey,
  };
  // Stored before sending so a lost reply or restart replays this turn by receipt instead of forking again.
  unconfirmedForks.write(input.source, { targetThreadId, commandId, turn: turnIdentity });
  const turn = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.startTurn,
    {
      environmentId,
      input: {
        commandId: turnIdentity.commandId,
        threadId: targetThreadId,
        message: {
          messageId: turnIdentity.messageId,
          role: "user",
          text: input.prompt,
          attachments: input.attachments,
          ...(input.context === undefined ? {} : { context: input.context }),
        },
        ...(input.modelSelection === null ? {} : { modelSelection: input.modelSelection }),
        titleSeed: deriveThreadTitleSeed(
          {
            text: stripAttachmentOnlyBootstrapPrompt(input.prompt),
            attachments: input.attachments,
          },
          mNow,
        ),
        runtimeMode: input.runtimeMode,
        interactionMode: "default",
        createdAt: new Date().toISOString(),
        resendUntilAnswered: true,
      },
    },
    { reportFailure: false },
  );
  if (turn._tag === "Failure") {
    if (!isAtomCommandOutcomeUnknown(turn) && !isAtomCommandInterrupted(turn)) {
      unconfirmedForks.clear(input.source, commandId);
      discard();
    }
    return {
      _tag: "Failed",
      message: failureMessage(turn, mNow(msg("Could not send the side chat message."))),
    };
  }
  unconfirmedForks.clear(input.source, commandId);
  return { _tag: "Started", ref: targetRef };
}

const feedbackFamily = Atom.family((_key: string) =>
  Atom.make<ReadonlyArray<CodexFeedbackSubmission>>([]).pipe(Atom.keepAlive),
);

/** The thread's Codex `/feedback` uploads, each shown above its composer until dismissed. */
export function useCodexFeedbackSubmissions(key: string) {
  return {
    submissions: useAtomValue(feedbackFamily(key)),
    dismiss: (id: MessageId) =>
      appAtomRegistry.update(feedbackFamily(key), (current) =>
        current.filter((entry) => entry.id !== id),
      ),
  };
}

/** apps/mobile's Codex `/feedback`: uploads the session's logs to OpenAI with the reason. */
export function sendCodexFeedback(input: {
  readonly threadRef: ScopedThreadRef;
  readonly key: string;
  readonly command: string;
  readonly reason: { readonly reason?: string };
  readonly clearDraft: () => void;
}) {
  return submitCodexFeedback(
    {
      submission: {
        id: MessageId.make(randomUUID()),
        command: input.command,
        createdAt: new Date().toISOString(),
      },
      clearDraft: input.clearDraft,
      onUpdate: (submission) =>
        appAtomRegistry.update(feedbackFamily(input.key), (current) =>
          current.some((entry) => entry.id === submission.id)
            ? current.map((entry) => (entry.id === submission.id ? submission : entry))
            : [...current, submission],
        ),
      upload: () =>
        runAtomCommand(
          appAtomRegistry,
          threadEnvironment.uploadFeedback,
          {
            environmentId: input.threadRef.environmentId,
            input: { threadId: input.threadRef.threadId, ...input.reason },
          },
          { reportFailure: false },
        ),
    },
    mNow,
  );
}
