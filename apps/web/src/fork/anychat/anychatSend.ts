import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  type ApprovalResponder,
  declinePendingApprovals,
  sendApprovalFeedback,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAnychatThread,
  type EnvironmentId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-react";
import { useRef } from "react";

import {
  approvalRedirectNotice,
  composerDraftContentChanged,
} from "../../components/chat/composerSend.logic";
import type { ComposerSubmissionIntent } from "../../composer-logic";
import {
  beginBackgroundDraftSubmissionByRef,
  clearBackgroundDraftSubmissionByRef,
  type ComposerThreadTarget,
  type DraftId,
  type DraftSessionState,
  finalizePromotedDraftThreadByRef,
  markPromotedDraftThreadByRef,
  restoreFailedDraftThread,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { terminalContextReference } from "../../lib/composerContextRecords";
import {
  filterTerminalContextsWithText,
  type TerminalContextDraft,
} from "../../lib/terminalContext";
import { threadEnvironment } from "../../state/threads";
import { m } from "../../i18n/messages";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { postAnychatMessage } from "./anychatApi";
import { anychatProject, readAnychatStatus } from "./anychatConnection";
import { isClassicDraft } from "./classicDraft";

type SendContext = ReturnType<NonNullable<ComposerHandleRef["current"]>["getSendContext"]>;

const TEXT_ONLY =
  "Chat threads send text only. Remove attachments, context, or replies, then send again.";

/** Returns a refusal message when a Chat thread cannot send the composer content, or null when it can. */
export function anychatSendBlock(input: {
  readonly sendContext: SendContext;
  readonly hasReply: boolean;
  readonly hasAnnotation: boolean;
  readonly draft: boolean;
}): string | null {
  const ctx = input.sendContext;
  if (ctx.multipleModelSelections !== null) {
    return input.draft
      ? "Chat threads cannot send to multiple models at once. Select one model, or choose Classic thread in the project menu."
      : "Chat threads cannot send to multiple models at once. Select one model, then send again.";
  }
  const nonText =
    ctx.images.length +
    ctx.files.length +
    ctx.previewAnnotations.length +
    ctx.reviewComments.length +
    ctx.threadContexts.length +
    ctx.environmentContexts.length;
  return nonText > 0 || input.hasReply || input.hasAnnotation ? TEXT_ONLY : null;
}

const quote = (text: string) =>
  text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

/** Formats composer text for `anychat-web`. Terminal selections become code blocks, and cited quotes become `>` blockquotes. */
export function anychatMessageText(
  prompt: string,
  terminalContexts: ReadonlyArray<TerminalContextDraft>,
): string {
  const terminals = new Map(
    filterTerminalContextsWithText(terminalContexts).map((context) => [
      terminalContextReference(context).contextId,
      context,
    ]),
  );
  const text = replaceComposerContextReferences(prompt, (reference) => {
    const context = terminals.get(reference.contextId);
    return context === undefined ? "" : `\n\`\`\`\n${context.text}\n\`\`\`\n`;
  });
  let result = "";
  let cursor = 0;
  for (const { citation, start, end } of collectAssistantCitations(text)) {
    const comment = citation.comment === undefined ? "" : `${citation.comment}\n`;
    result += `${text.slice(cursor, start)}\n${quote(citation.text)}\n${comment}`;
    cursor = end;
  }
  return (result + text.slice(cursor)).replace(/\n{3,}/g, "\n\n").trim();
}

const warn = (title: string, description: string) =>
  toastManager.add(stackedThreadToast({ type: "warning", title, description }));

/**
 * Returns a send handler for Chat threads and drafts that start one. The handler resolves to true
 * when it handles the send and false when the caller should run a normal Classic send.
 */
export function useAnychatSend(input: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeThreadBranch: string | null;
  readonly activeProject: EnvironmentProject | null;
  readonly isLocalDraftThread: boolean;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly promptRef: { current: string };
  readonly composerRef: ComposerHandleRef;
  readonly runtimeMode: RuntimeMode;
  readonly persistThreadSettingsForNextTurn: (input: {
    threadId: ThreadId;
    createdAt: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }) => Promise<AtomCommandResult<void, unknown>>;
  readonly pendingApprovalsRef: { readonly current: ReadonlyArray<ThreadPendingApproval> };
  readonly respondingRequestIdsRef: { readonly current: ReadonlyArray<RuntimeRequestId> };
  readonly onRespondToApproval: ApprovalResponder;
}) {
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  const handleNewThread = useNewThreadHandler();
  // Set from a send's first wait until its text leaves the composer, so a second press waits.
  const sendingRef = useRef(false);
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    draftThread,
    activeProject,
    composerDraftTarget,
    promptRef,
    composerRef,
    pendingApprovalsRef,
    respondingRequestIdsRef,
    onRespondToApproval,
  } = input;
  const onRoute = () => currentRouteThreadKeyRef.current === routeThreadKey;

  /**
   * Keeps unsent text: it goes back into the target composer while that is empty, and the error
   * toast offers to copy it when the composer has other text or is off screen.
   */
  const reportNotSent = (target: ComposerThreadTarget, text: string, error: unknown) => {
    const store = useComposerDraftStore.getState();
    const shown = onRoute();
    const restored =
      (store.getComposerDraft(target)?.prompt ?? "") === "" &&
      (!shown || promptRef.current.trim() === "");
    if (restored) {
      store.setPrompt(target, text);
      if (shown) {
        promptRef.current = text;
        composerRef.current?.resetCursorState({ prompt: text, cursor: text.length });
      }
    }
    const id = toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Message not sent",
        description: error instanceof Error ? error.message : "The Chat server did not respond.",
        ...(restored && shown
          ? {}
          : {
              actionProps: {
                children: "Copy",
                onClick: () => {
                  toastManager.close(id);
                  void navigator.clipboard.writeText(text).catch(() => undefined);
                },
              },
            }),
      }),
    );
  };

  const sendToAnychat = async (send: {
    readonly sendContext: SendContext;
    readonly prompt: string;
    readonly hasAnnotation: boolean;
    readonly submissionIntent: ComposerSubmissionIntent;
  }): Promise<boolean> => {
    const chatThread = isAnychatThread(input.activeThread?.source);
    const chatDraft = input.isLocalDraftThread && draftId !== null && !isClassicDraft(draftId);
    if (input.activeThread === undefined || (!chatThread && !chatDraft)) return false;
    if (sendingRef.current) return true;
    sendingRef.current = true;
    return sendWith(send, input.activeThread, chatThread).finally(() => {
      sendingRef.current = false;
    });
  };

  const sendWith = async (
    send: Parameters<typeof sendToAnychat>[0],
    thread: EnvironmentThreadShell,
    chatThread: boolean,
  ): Promise<boolean> => {
    const readDraft = () => useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
    const sendBlock = () =>
      anychatSendBlock({
        sendContext: send.sendContext,
        hasReply: readDraft()?.replyTo != null,
        hasAnnotation: send.hasAnnotation,
        draft: !chatThread,
      });
    const text = anychatMessageText(send.prompt, send.sendContext.terminalContexts);
    const threadId = thread.id;
    const clearComposer = () => {
      useComposerDraftStore.getState().clearComposerContent(composerDraftTarget);
      if (!onRoute()) return;
      promptRef.current = "";
      composerRef.current?.resetCursorState();
    };
    // A message sent while approvals are pending redirects the agent, as in a Classic thread.
    const shownApprovalIds = send.sendContext.shownPendingApprovalIds;
    const approvalsToDecline =
      chatThread && onRoute()
        ? pendingApprovalsRef.current.filter((approval) =>
            shownApprovalIds.includes(approval.requestId),
          )
        : [];
    const approvalFeedbackTarget = approvalsToDecline.find(
      (approval) => approval.supportsFeedback && approval.requestId === shownApprovalIds[0],
    );
    // Feedback answers the approval itself, so it never reaches anychat.
    if (approvalFeedbackTarget !== undefined) {
      const block = sendBlock();
      if (block !== null) {
        warn("Message not sent", block);
        return true;
      }
      if (
        text === "" ||
        respondingRequestIdsRef.current.includes(approvalFeedbackTarget.requestId) ||
        !onRoute()
      ) {
        return true;
      }
      const draftBefore = readDraft();
      const sent = await sendApprovalFeedback(
        approvalFeedbackTarget,
        text,
        onRespondToApproval,
      ).catch(() => false);
      if (sent && onRoute() && !composerDraftContentChanged(draftBefore, readDraft())) {
        clearComposer();
      }
      return true;
    }

    const draftBefore = readDraft();
    const draftSession = () =>
      !chatThread && draftId !== null && draftThread !== null
        ? useComposerDraftStore.getState().getDraftSession(draftId)
        : null;
    const sessionBefore = draftSession();
    const project = anychatProject(await readAnychatStatus(environmentId));
    const sessionAfter = draftSession();
    if (
      composerDraftContentChanged(draftBefore, readDraft()) ||
      sessionAfter?.projectId !== sessionBefore?.projectId ||
      sessionAfter?.environmentId !== sessionBefore?.environmentId
    ) {
      warn(
        "Message not sent",
        "Draft changed while preparing this message. Review it and send again.",
      );
      return true;
    }
    if (project === null) {
      // With Chat threads off, a draft starts a Classic thread.
      if (!chatThread) return false;
      warn(
        "Chat threads are off",
        "Chat threads are not enabled on this server. Your message stays in the composer.",
      );
      return true;
    }
    const block = sendBlock();
    if (block !== null) {
      warn("Message not sent", block);
      return true;
    }
    if (text === "") return true;

    if (chatThread) {
      if (approvalsToDecline.length > 0) {
        const draftBeforeDecline = readDraft();
        const pendingIdsBeforeDecline = pendingApprovalsRef.current.map(
          (approval) => approval.requestId,
        );
        const approvalResponding = approvalsToDecline.some((approval) =>
          respondingRequestIdsRef.current.includes(approval.requestId),
        );
        const declined =
          !approvalResponding &&
          (await declinePendingApprovals(approvalsToDecline, onRespondToApproval).catch(
            () => false,
          ));
        const draftChanged = composerDraftContentChanged(draftBeforeDecline, readDraft());
        // An approval that arrived during the decline would block the redirect.
        const approvalArrived = pendingApprovalsRef.current.some(
          (approval) => !pendingIdsBeforeDecline.includes(approval.requestId),
        );
        if (!declined || draftChanged || approvalArrived || !onRoute()) {
          const notice = approvalRedirectNotice({
            draftChanged,
            declined,
            approvalResponding,
            approvalArrived,
          });
          if (notice !== null) {
            toastManager.add({
              type: "info",
              title: notice,
              description: m(msg("Send again when it's ready.")),
            });
          }
          return true;
        }
      }
      clearComposer();
      // The next turn runs with the composer's access mode, as a Classic send would set it.
      const settingsResult = await input.persistThreadSettingsForNextTurn({
        threadId,
        createdAt: new Date().toISOString(),
        runtimeMode: input.runtimeMode,
        interactionMode: "default",
      });
      if (settingsResult._tag === "Failure") {
        reportNotSent(composerDraftTarget, text, squashAtomCommandFailure(settingsResult));
        return true;
      }
      // The answer can take minutes; the composer is free for the next message meanwhile.
      void postAnychatMessage({
        environmentId,
        project,
        threadId,
        body: { text, session_id: threadId },
      }).catch((error: unknown) => reportNotSent(composerDraftTarget, text, error));
      return true;
    }

    if (activeProject === null || draftId === null || draftThread === null) return false;
    const threadRef = scopeThreadRef(environmentId, threadId);
    const title = deriveThreadTitleSeed({ text, attachments: [], fallbackLabels: [] });
    const background = send.submissionIntent === "background";
    markPromotedDraftThreadByRef(threadRef);
    if (background) beginBackgroundDraftSubmissionByRef(threadRef);
    clearComposer();
    const created = await createThread({
      environmentId,
      input: {
        threadId,
        projectId: activeProject.id,
        title,
        modelSelection: send.sendContext.selectedModelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: "default",
        // A Chat thread runs in anychat, so it never gets a new worktree of its own.
        branch: input.activeThreadBranch,
        worktreePath: thread.worktreePath,
        anychat: true,
      },
    });
    if (created._tag === "Failure") {
      restoreFailedDraftThread(draftId, draftThread, threadId);
      clearBackgroundDraftSubmissionByRef(threadRef);
      reportNotSent(composerDraftTarget, text, squashAtomCommandFailure(created));
      return true;
    }
    let backgroundDraftOpened = false;
    if (background) {
      backgroundDraftOpened =
        (await handleNewThread(scopeProjectRef(activeProject.environmentId, activeProject.id))) !==
        null;
    }
    // The thread exists now, so the draft hands over at once and its route opens the thread;
    // waiting for the message to reach T3 would leave it on the draft when the post fails.
    finalizePromotedDraftThreadByRef(threadRef);
    if (backgroundDraftOpened) {
      toastManager.add({ type: "success", title: "Started in background", timeout: 5_000 });
    }
    // The draft is gone, so unsent text goes back to the thread's own composer.
    void postAnychatMessage({
      environmentId,
      project,
      threadId,
      body: { text, session_id: threadId, title: `[${activeProject.title}] ${title}` },
    }).catch((error: unknown) => reportNotSent(threadRef, text, error));
    return true;
  };

  return sendToAnychat;
}
