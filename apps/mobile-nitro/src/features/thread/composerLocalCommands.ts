import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import {
  type CodexFeedbackSubmission,
  submitCodexFeedback,
} from "@t3tools/client-runtime/state/threads";
import {
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import {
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
import { msg } from "gt-i18n";

import { useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID, t3Platform } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { hasQueuedRunEdit } from "../../state/threadRun.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";

const NO_SHELL = Atom.make(null);
const SHELL_WAIT_MS = 2_000;

/**
 * The composer's own commands for a thread, as apps/mobile's composer state offers them: `/side`,
 * `/clear`, `/usage`, Codex's `/feedback` and whether `/compact` has anything to compact.
 */
export function useComposerLocalCommands(threadRef: ScopedThreadRef, hasThread: boolean) {
  const m = useMessages();
  const picks = useThreadPicks(threadRef);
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
    offersFreshSession:
      hasThread &&
      shell?.latestRun != null &&
      config?.environment.capabilities.freshContext === true,
    offersUsageLimits:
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

export function canOfferSideChat(threadRef: ScopedThreadRef): boolean {
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef));
  if (
    shell === null ||
    shell.lineage.sideChat === true ||
    shell.lineage.relationshipToParent === "subagent"
  ) {
    return false;
  }
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(threadRef.environmentId));
  if (config?.environment.capabilities.sideChats !== true) return false;
  const detail = appAtomRegistry.get(environmentThreadDetails.threadAtom(threadRef));
  if (
    orchestrationV2WorktreePending(
      detail?.projection.thread.worktreePath ?? shell.worktreePath ?? null,
      detail?.projection.runs ?? [],
    )
  ) {
    return false;
  }
  const requests = appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(threadRef));
  if ((requests?.approvals.length ?? 0) > 0 || (requests?.userInputs.length ?? 0) > 0) return false;
  return !hasQueuedRunEdit(threadRef);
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
  const reused = reuseUnconfirmed ? unconfirmedForks.readReusable(input.source, readShell) : null;
  const { targetThreadId, commandId } = reused ?? {
    targetThreadId: ThreadId.make(randomUUID()),
    commandId: CommandId.make(randomUUID()),
  };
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
  if (!outcomeUnknown) unconfirmedForks.write(input.source, null);
  if (fork._tag === "Failure") {
    return {
      _tag: "Failed",
      message: isAtomCommandInterrupted(fork) ? null : mNow(msg("Could not start a side chat.")),
    };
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
    discard();
    // The resent fork's side chat was deleted since; start a new one instead.
    if (reused !== null) return startSideChat(input, false);
    return {
      _tag: "Failed",
      message: mNow(msg("The side chat was created, but it did not reach this device.")),
    };
  }
  const sideChat = readShell(targetThreadId);
  if (sideChat === null) {
    discard();
    return { _tag: "Failed", message: mNow(msg("The side chat is no longer available.")) };
  }
  // A reused side chat not yet loaded at the retry may turn out to have its own run.
  if (reused !== null && sideChatHasStarted(sideChat)) {
    return startSideChat(input, false);
  }
  if (input.runtimeMode !== sideChat.runtimeMode) {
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
      discard();
      return {
        _tag: "Failed",
        message: mNow(msg("Could not set the side chat's permission mode.")),
      };
    }
  }
  const turn = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.startTurn,
    {
      environmentId,
      input: {
        threadId: targetThreadId,
        message: {
          messageId: MessageId.make(randomUUID()),
          role: "user",
          text: input.prompt,
          attachments: input.attachments,
          ...(input.context === undefined ? {} : { context: input.context }),
        },
        ...(input.modelSelection === null ? {} : { modelSelection: input.modelSelection }),
        titleSeed: deriveThreadTitleSeed(
          {
            text: stripAttachmentOnlyBootstrapPrompt(input.prompt),
            attachments: input.attachments.map((attachment) => ({
              type: attachment.type,
              name: attachment.name,
            })),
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
    discard();
    return { _tag: "Failed", message: mNow(msg("Could not send the side chat message.")) };
  }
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
  return submitCodexFeedback({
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
  });
}
