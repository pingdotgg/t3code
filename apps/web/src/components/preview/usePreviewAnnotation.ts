import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type DesktopPreviewAnnotateRequestEvent,
  type DesktopPreviewAnnotationVoiceConfig,
  type PreviewAnnotationPayload,
  type PreviewAnnotationSubmissionResult,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { readComposerImageBytes } from "~/components/chat/composerAttachmentFiles";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type ComposerImageAttachment, useComposerDraftStore } from "~/composerDraftStore";
import { effectiveShortcutsForCommand } from "~/keybindings";
import { capturePreviewAnnotationScreenshot } from "~/lib/previewAnnotation";
import { randomUUID } from "~/lib/utils";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";

import { previewBridge } from "./previewBridge";

type PreviewAnnotationState =
  | { readonly phase: "idle" }
  | {
      readonly phase: "picking";
      readonly attemptId: number;
      readonly tabId: string;
      readonly voice: DesktopPreviewAnnotationVoiceConfig;
      readonly previouslyFocused: HTMLElement | null;
    }
  | {
      readonly phase: "submitting";
      readonly attemptId: number;
      readonly previouslyFocused: HTMLElement | null;
    };

type PreviewAnnotationEvent =
  | {
      readonly type: "start";
      readonly attemptId: number;
      readonly tabId: string;
      readonly voice: DesktopPreviewAnnotationVoiceConfig;
      readonly selectContextTarget: boolean;
      readonly previouslyFocused: HTMLElement | null;
    }
  | { readonly type: "cancel" }
  | { readonly type: "reset" }
  | { readonly type: "pickDismissed"; readonly attemptId: number }
  | { readonly type: "pickFailed"; readonly attemptId: number }
  | {
      readonly type: "pickAccepted";
      readonly attemptId: number;
      readonly result: PreviewAnnotationSubmissionResult;
    }
  | { readonly type: "submitSettled"; readonly attemptId: number };

type PreviewAnnotationEffect =
  | { readonly type: "cancelBridgePick"; readonly tabId: string }
  | {
      readonly type: "runPick";
      readonly attemptId: number;
      readonly tabId: string;
      readonly voice: DesktopPreviewAnnotationVoiceConfig;
      readonly selectContextTarget: boolean;
      readonly cancelPreviousTabId: string | null;
    }
  | {
      readonly type: "commitAnnotation";
      readonly attemptId: number;
      readonly result: PreviewAnnotationSubmissionResult;
    }
  | { readonly type: "restoreFocus"; readonly target: HTMLElement | null };

const IDLE_ANNOTATION_STATE: PreviewAnnotationState = { phase: "idle" };

const isPickActive = (state: PreviewAnnotationState): boolean => state.phase === "picking";

const selectAnnotationVoice = (
  state: PreviewAnnotationState,
): DesktopPreviewAnnotationVoiceConfig | null => (state.phase === "picking" ? state.voice : null);

function transitionPreviewAnnotation(
  state: PreviewAnnotationState,
  event: PreviewAnnotationEvent,
): {
  readonly state: PreviewAnnotationState;
  readonly effects: ReadonlyArray<PreviewAnnotationEffect>;
} {
  switch (event.type) {
    case "start": {
      const cancelPreviousTabId = state.phase === "picking" ? state.tabId : null;
      const previouslyFocused =
        state.phase === "picking"
          ? (state.previouslyFocused ?? event.previouslyFocused)
          : event.previouslyFocused;
      return {
        state: {
          phase: "picking",
          attemptId: event.attemptId,
          tabId: event.tabId,
          voice: event.voice,
          previouslyFocused,
        },
        effects: [
          {
            type: "runPick",
            attemptId: event.attemptId,
            tabId: event.tabId,
            voice: event.voice,
            selectContextTarget: event.selectContextTarget,
            cancelPreviousTabId,
          },
        ],
      };
    }
    case "cancel": {
      if (state.phase !== "picking") return { state, effects: [] };
      return {
        state: IDLE_ANNOTATION_STATE,
        effects: [
          { type: "cancelBridgePick", tabId: state.tabId },
          { type: "restoreFocus", target: state.previouslyFocused },
        ],
      };
    }
    case "reset": {
      if (state.phase !== "picking") return { state, effects: [] };
      return {
        state: IDLE_ANNOTATION_STATE,
        effects: [{ type: "cancelBridgePick", tabId: state.tabId }],
      };
    }
    case "pickDismissed":
    case "pickFailed": {
      if (state.phase !== "picking" || state.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      return {
        state: IDLE_ANNOTATION_STATE,
        effects: [{ type: "restoreFocus", target: state.previouslyFocused }],
      };
    }
    case "pickAccepted": {
      if (state.phase !== "picking" || state.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      // The accepted pick must survive further clicks, tab changes, and unmount; leave picking here.
      return {
        state: {
          phase: "submitting",
          attemptId: state.attemptId,
          previouslyFocused: state.previouslyFocused,
        },
        effects: [
          {
            type: "commitAnnotation",
            attemptId: state.attemptId,
            result: event.result,
          },
        ],
      };
    }
    case "submitSettled": {
      if (state.phase !== "submitting" || state.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      return {
        state: IDLE_ANNOTATION_STATE,
        effects: [{ type: "restoreFocus", target: state.previouslyFocused }],
      };
    }
  }
}

function readActiveElement(): HTMLElement | null {
  return typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
}

function restoreFocus(target: HTMLElement | null): void {
  if (!target || !target.isConnected || typeof target.focus !== "function") return;
  try {
    target.focus({ preventScroll: true });
  } catch {}
}

export function focusPreviewWebview(runtimeTabId: string) {
  document
    .querySelector<HTMLElement>(`[data-preview-viewport="${CSS.escape(runtimeTabId)}"] webview`)
    ?.focus();
}

export function usePreviewAnnotation(input: {
  readonly threadRef: ScopedThreadRef;
  readonly runtimeTabId: string | null;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly contextMenuEnabled: boolean;
  readonly onSendAnnotation?:
    | ((annotation: PreviewAnnotationPayload, image: ComposerImageAttachment | null) => void)
    | undefined;
}) {
  const { threadRef, runtimeTabId, keybindings, contextMenuEnabled, onSendAnnotation } = input;
  const gt = useGT();
  const [state, setState] = useState<PreviewAnnotationState>(IDLE_ANNOTATION_STATE);
  const stateRef = useRef<PreviewAnnotationState>(IDLE_ANNOTATION_STATE);
  const nextAttemptIdRef = useRef(0);
  const threadKey = scopedThreadKey(threadRef);
  const activeCommitScopeRef = useRef({ threadKey, active: true });
  const addPreviewAnnotation = useComposerDraftStore((store) => store.addPreviewAnnotation);
  const addImage = useComposerDraftStore((store) => store.addImage);
  const canSendAnnotation =
    useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope) &&
    Boolean(onSendAnnotation);

  const pickActive = isPickActive(state);
  const annotationVoice = selectAnnotationVoice(state);

  const dispatch = (event: PreviewAnnotationEvent): void => {
    const transition = transitionPreviewAnnotation(stateRef.current, event);
    if (transition.state !== stateRef.current) {
      stateRef.current = transition.state;
      setState(transition.state);
    }
    for (const effect of transition.effects) {
      switch (effect.type) {
        case "cancelBridgePick": {
          if (!previewBridge) break;
          void previewBridge.cancelPickElement(effect.tabId).catch(() => undefined);
          break;
        }
        case "restoreFocus": {
          restoreFocus(effect.target);
          break;
        }
        case "runPick": {
          const bridge = previewBridge;
          if (!bridge) break;
          const isCurrentAttempt = () =>
            stateRef.current.phase === "picking" && stateRef.current.attemptId === effect.attemptId;
          const cancelPreviousTabId = effect.cancelPreviousTabId;
          void settlePromise(async () => {
            if (cancelPreviousTabId !== null) {
              await settlePromise(() => bridge.cancelPickElement(cancelPreviousTabId));
              if (!isCurrentAttempt()) return;
            }
            const sendEnabled = await settlePromise(() =>
              bridge.setAnnotationSendEnabled(
                effect.tabId,
                Boolean(onSendAnnotation) &&
                  readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope),
              ),
            );
            if (sendEnabled._tag === "Failure") {
              dispatch({ type: "pickFailed", attemptId: effect.attemptId });
              return;
            }
            if (!isCurrentAttempt()) return;
            // Main's WebContents.focus() cannot move the embedder's DOM focus into a guest, so key
            // presses would stay in the app; only focusing the <webview> element hands them to the page.
            focusPreviewWebview(effect.tabId);
            const picked = await settlePromise(() =>
              effect.selectContextTarget
                ? bridge.pickElement(effect.tabId, effect.voice, { selectContextTarget: true })
                : bridge.pickElement(effect.tabId, effect.voice),
            );
            if (picked._tag === "Failure") {
              dispatch({ type: "pickFailed", attemptId: effect.attemptId });
              return;
            }
            if (!picked.value) {
              dispatch({ type: "pickDismissed", attemptId: effect.attemptId });
              return;
            }
            dispatch({ type: "pickAccepted", attemptId: effect.attemptId, result: picked.value });
          });
          break;
        }
        case "commitAnnotation": {
          const commitThreadRef = threadRef;
          const commitThreadKey = scopedThreadKey(commitThreadRef);
          const commitScope = activeCommitScopeRef.current;
          void settlePromise(async () => {
            const { annotation: picked, submission, screenshotFailed = false } = effect.result;
            // Send annotations even if the optional crop fails or stalls; drop failed screenshots so prompts cannot
            // claim an attachment.
            const capture = capturePreviewAnnotationScreenshot(picked);
            const cropDropped = screenshotFailed || capture.status === "failed";
            const annotation =
              capture.status === "failed" ? { ...picked, screenshot: null } : picked;
            if (capture.status === "captured") await readComposerImageBytes(capture.file);
            addPreviewAnnotation(commitThreadRef, annotation);
            if (cropDropped) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Could not capture the picked element`,
                  description: gt`The annotation was kept without the screenshot.`,
                }),
              );
            }
            const screenshotFile = capture.status === "captured" ? capture.file : null;
            const image =
              screenshotFile && annotation.screenshot
                ? ({
                    type: "image",
                    id: annotation.id,
                    name: screenshotFile.name,
                    mimeType: screenshotFile.type,
                    sizeBytes: screenshotFile.size,
                    previewUrl: annotation.screenshot.dataUrl,
                    file: screenshotFile,
                  } satisfies ComposerImageAttachment)
                : null;
            if (image) {
              addImage(commitThreadRef, image);
            }
            if (
              submission === "send" &&
              commitScope.active &&
              commitScope.threadKey === commitThreadKey &&
              readEnvironmentScope(commitThreadRef.environmentId, AuthOrchestrationOperateScope)
            ) {
              onSendAnnotation?.(annotation, image);
            }
          }).then(() => {
            dispatch({ type: "submitSettled", attemptId: effect.attemptId });
          });
          break;
        }
      }
    }
  };

  const startPickElement = (options?: { readonly selectContextTarget?: boolean }) => {
    if (!previewBridge || !runtimeTabId) return;
    // Capture app focus before main moves it into guest webContents.
    const previouslyFocused = readActiveElement();
    const attemptId = nextAttemptIdRef.current + 1;
    nextAttemptIdRef.current = attemptId;
    // The guest learns only the dictation chords, never the whole keybinding config.
    const voice: DesktopPreviewAnnotationVoiceConfig = {
      sessionId: randomUUID(),
      shortcuts: effectiveShortcutsForCommand(keybindings, "composer.dictation", {
        context: { previewFocus: true, previewOpen: true, editableFocus: true },
      }),
    };
    dispatch({
      type: "start",
      attemptId,
      tabId: runtimeTabId,
      voice,
      selectContextTarget: options?.selectContextTarget === true,
      previouslyFocused,
    });
  };

  const togglePickElement = () => {
    if (!previewBridge || !runtimeTabId) return;
    if (isPickActive(stateRef.current)) {
      dispatch({ type: "cancel" });
      return;
    }
    startPickElement();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the preview bridge whether an element pick may send annotations
  useEffect(() => {
    if (!pickActive || !previewBridge || !runtimeTabId) return;
    void previewBridge
      .setAnnotationSendEnabled(runtimeTabId, canSendAnnotation)
      .catch(() => undefined);
  }, [canSendAnnotation, pickActive, runtimeTabId]);

  const onResetPick = useEffectEvent(() => {
    dispatch({ type: "reset" });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks unmount and thread switches synchronously on commit so an in-flight annotation commit cannot send into another thread
  useLayoutEffect(() => {
    const scope =
      activeCommitScopeRef.current.active && activeCommitScopeRef.current.threadKey === threadKey
        ? activeCommitScopeRef.current
        : { threadKey, active: true };
    activeCommitScopeRef.current = scope;
    return () => {
      scope.active = false;
    };
  }, [threadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels an in-progress element pick on the preview bridge when the tab changes or on unmount
  useEffect(() => {
    if (!runtimeTabId) return;
    return () => {
      onResetPick();
    };
  }, [runtimeTabId]);

  const onAnnotateRequest = useEffectEvent((event: DesktopPreviewAnnotateRequestEvent) => {
    if (event.tabId !== runtimeTabId) return;
    startPickElement({ selectContextTarget: event.selectContextTarget });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop context-menu annotation requests while this preview surface is visible
  useEffect(() => {
    if (!contextMenuEnabled || !runtimeTabId || !previewBridge?.onAnnotateRequest) return;
    return previewBridge.onAnnotateRequest((event) => onAnnotateRequest(event));
  }, [contextMenuEnabled, runtimeTabId]);

  return {
    pickActive,
    annotationVoice,
    togglePickElement,
  };
}
