import { useAtomValue } from "@effect/atom-react";
import { captainMenuState, composerQuestions } from "@t3tools/client-runtime/state/captain";
import { FORK_UNAVAILABLE } from "@t3tools/client-runtime/state/composer-dispatch";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadTitleActions } from "@t3tools/client-runtime/state/thread-list";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import {
  type CodexFeedbackSubmission,
  resolveLatestForkTarget,
  submitCodexFeedback,
} from "@t3tools/client-runtime/state/threads";
import {
  FORGET_SIDE_CHAT_ATTEMPT,
  FORGET_SIDE_CHAT_WARNING,
  SIDE_CHAT_UNCONFIRMED,
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
  sideChatTurnKey,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { stripAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { hasProviderUsageLimits } from "@t3tools/shared/usageLimits";
import * as Atom from "effect/reactivity/Atom";
import { useNavigation } from "nitro-ui-navigation";
import { msg } from "gt-i18n";

import { confirm, showAlert } from "../../ui/uikit.ts";
import { settleThread } from "../home/threadListActions.ts";
import { useThreadListNow } from "../../state/threadList.ts";
import { useForkFromRun } from "./ForkButton.tsx";
import { setThreadCaptain } from "./threadCaptainActions.ts";
import { useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID, t3Platform } from "../../platform/native.ts";
import { newChatDraftAtom, updateNewChat } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  armLiveActivityForThread,
  isCurrentQueuedRunEdit,
  useQueuedRunEdit,
} from "../../state/threadRun.ts";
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
    hasThread ? environmentThreadDetails.threadOutlineAtom(threadRef) : NO_SHELL,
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
  // A question the captain does not wait for leaves its composer, and its commands, alone.
  const isBlocked = (requests: typeof pending) => {
    const questions = requests?.userInputs ?? [];
    return (
      Boolean(requests?.approvals.length) ||
      (shell?.captain ? composerQuestions(questions) : questions).length > 0
    );
  };
  const handlesFork = canOperate && !editingQueuedMessage && !isBlocked(pending);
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
    if (isBlocked(appAtomRegistry.get(pendingAtom))) return;
    if (!target) void showAlert(m(FORK_UNAVAILABLE), "");
    else if (consumeCommand()) await fork(target);
  };
  const config = picks.config;
  const now = useThreadListNow(shell ? [shell] : []);
  const canSettle =
    handlesFork &&
    config !== null &&
    shell !== null &&
    threadTitleActions(shell, now)?.primary === "settleThread";
  const settleFromComposer = async (consumeCommand: () => boolean) => {
    if (shell && consumeCommand()) await settleThread(shell);
  };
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
  const newChat = useAtomValue(newChatDraftAtom, (draft) =>
    !hasThread && draft?.threadId === threadRef.threadId ? draft : null,
  );
  const captainsEnabled = config?.settings.captainsEnabled === true;
  const startsAsCaptain = captainsEnabled && newChat?.captain === true;
  const offersCaptain = hasThread
    ? handlesFork && shell !== null && captainMenuState(shell, captainsEnabled) === false
    : captainsEnabled && newChat !== null && !startsAsCaptain;
  const becomeCaptain = async () => {
    if (hasThread) return setThreadCaptain(threadRef, true);
    updateNewChat({ captain: true });
    return true;
  };
  return {
    startsAsCaptain,
    /** What `/captain` does here; undefined where it is unavailable. False if it was refused. */
    becomeCaptain: offersCaptain ? becomeCaptain : undefined,
    provider,
    modelSelection: picks.selection,
    runtimeMode: picks.runtimeMode,
    sideChatUnavailableReason,
    handlesFork,
    forkLatest: forkTarget && !busy ? forkLatest : undefined,
    settleThread: canSettle ? settleFromComposer : undefined,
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
    readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;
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
  const turnKey = sideChatTurnKey({ ...input, text: input.prompt });
  const reused = reuseUnconfirmed
    ? unconfirmedForks.readReusable(input.source, readShell, turnKey)
    : null;
  const { targetThreadId, commandId } = reused ?? {
    targetThreadId: ThreadId.make(randomUUID()),
    commandId: CommandId.make(randomUUID()),
  };
  const targetRef = { environmentId, threadId: targetThreadId };
  if (reused?.messageId !== undefined) {
    const confirmed = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.confirmSideChatTurn,
      {
        environmentId,
        input: { threadId: targetThreadId, messageId: reused.messageId },
      },
      { reportFailure: false },
    );
    if (isAtomCommandInterrupted(confirmed)) return { _tag: "Failed", message: null };
    if (confirmed._tag === "Failure" || !confirmed.value) {
      const message = mNow(SIDE_CHAT_UNCONFIRMED);
      void confirm({
        title: mNow(FORGET_SIDE_CHAT_ATTEMPT),
        message: `${message}\n\n${mNow(FORGET_SIDE_CHAT_WARNING)}`,
        confirmText: mNow(msg("Confirm")),
        destructive: true,
      }).then((forget) => {
        if (forget) unconfirmedForks.clear(input.source, commandId, turnKey);
      });
      return {
        _tag: "Failed",
        message: confirmed._tag === "Failure" ? failureMessage(confirmed, message) : message,
      };
    }
    unconfirmedForks.clear(input.source, commandId, turnKey);
    if (threadRuntimeIsActive(readShell(targetThreadId)?.runtime))
      armLiveActivityForThread(targetRef);
    return { _tag: "Started", ref: targetRef };
  }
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
  if (fork._tag === "Failure") {
    if (!isAtomCommandOutcomeUnknown(fork)) unconfirmedForks.clear(input.source, commandId);
    return {
      _tag: "Failed",
      message: isAtomCommandInterrupted(fork)
        ? null
        : failureMessage(fork, mNow(msg("Could not start a side chat."))),
    };
  }
  if (!(await waitForThreadShell(targetRef))) {
    if (reused !== null) unconfirmedForks.clear(input.source, commandId);
    return {
      _tag: "Failed",
      message: mNow(msg("The side chat was created, but it did not reach this device.")),
    };
  }
  unconfirmedForks.clear(input.source, commandId);
  const sideChat = readShell(targetThreadId);
  if (sideChat === null || sideChat.archivedAt !== null) {
    return { _tag: "Failed", message: mNow(msg("The side chat is no longer available.")) };
  }
  // A reused fork-only side chat not yet loaded at the retry may turn out to have its own run.
  if (reused !== null && sideChatHasStarted(sideChat)) {
    return startSideChat(input, false);
  }
  // A recovered fork may belong to another client even if it still has no messages.
  const discard = () => {
    if (reused !== null || readShell(targetThreadId)?.archivedAt !== null) return;
    void runAtomCommand(
      appAtomRegistry,
      threadEnvironment.delete,
      { environmentId, input: { threadId: targetThreadId, onlyIfUnused: true } },
      { reportFailure: false },
    );
  };
  const { runtimeMode } = input;
  if (runtimeMode !== sideChat.runtimeMode) {
    const mode = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.setRuntimeMode,
      {
        environmentId,
        input: {
          threadId: targetThreadId,
          runtimeMode,
          createdAt: new Date().toISOString(),
        },
      },
      { reportFailure: false },
    );
    if (mode._tag === "Failure") {
      discard();
      return {
        _tag: "Failed",
        message: failureMessage(mode, mNow(msg("Could not set the side chat's permission mode."))),
      };
    }
  }
  const turnId = CommandId.make(randomUUID());
  const messageId = MessageId.make(randomUUID());

  unconfirmedForks.write(input.source, { targetThreadId, commandId: turnId, messageId }, turnKey);
  const turn = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.startTurn,
    {
      environmentId,
      input: {
        commandId: turnId,
        threadId: targetThreadId,
        message: {
          messageId,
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
        runtimeMode,
        interactionMode: "default",
        createdAt: new Date().toISOString(),
        resendAfterSocketLoss: false,
      },
    },
    { reportFailure: false },
  );
  if (turn._tag === "Failure") {
    if (!isAtomCommandOutcomeUnknown(turn)) {
      unconfirmedForks.clear(input.source, turnId, turnKey);
      discard();
    }
    return {
      _tag: "Failed",
      message: failureMessage(turn, mNow(msg("Could not send the side chat message."))),
    };
  }
  unconfirmedForks.clear(input.source, turnId, turnKey);
  armLiveActivityForThread(targetRef);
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
