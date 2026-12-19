import { useNavigation, usePreventRemove } from "@react-navigation/native";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Keyboard, View, type ViewInstance } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import * as Dialog from "../../../components/ui/Dialog";
import { EmptyState } from "../../../components/ui/EmptyState";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { removePersistedComposerAttachmentFile } from "../../../lib/composerImages";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { uuidv4 } from "../../../lib/uuid";
import { HtmlRenderWebView } from "../../threads/HtmlRenderWebView";
import { useScrawlDictation } from "../../voice-input/useScrawlDictation";
import { WorkspaceFileWebPreview } from "../WorkspaceFileWebPreview";
import { DictationMarkupMosaic } from "./DictationMarkupMosaic";
import type { ScrawlCanvasProps } from "./ScrawlCanvas";
import { ScrawlControls } from "./ScrawlControls";
import {
  createDictationMarkupStore,
  useDictationMarkupState,
  useScrawlMasking,
} from "./dictationMarkupStore";
import { composeDictationMarkup } from "./finalizeDictationMarkup";
import { useScrawlDelivery, type ScrawlPayload } from "./useScrawlDelivery";

function releasePayloadAttachment(payload: ScrawlPayload | null) {
  if (payload?.attachment?.fileUri) {
    void removePersistedComposerAttachmentFile(payload.attachment.fileUri);
  }
}

export function ScrawlDocument(props: {
  readonly thread: ScopedThreadRef;
  readonly name: string;
  readonly uri: string;
  readonly htmlRender: boolean;
  readonly header: ReactNode;
  readonly onBack: () => void;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  // A new signature for the same resource must not reload the page mid-stroke.
  const [uri] = useState(props.uri);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [retryPayload, setRetryPayload] = useState<ScrawlPayload | null>(null);
  const retryPayloadRef = useRef<ScrawlPayload | null>(null);
  const deliveryAbortRef = useRef<AbortController | null>(null);
  const [store] = useState(createDictationMarkupStore);
  const markup = useDictationMarkupState(store);
  const frameRef = useRef<ViewInstance>(null);
  const delivery = useScrawlDelivery(props.thread);

  const clearRetryPayload = () => {
    releasePayloadAttachment(retryPayloadRef.current);
    retryPayloadRef.current = null;
    setRetryPayload(null);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clean up retained retry mosaic and abort in-flight delivery when leaving the screen
  useLayoutEffect(
    () => () => {
      deliveryAbortRef.current?.abort();
      deliveryAbortRef.current = null;
      releasePayloadAttachment(retryPayloadRef.current);
      retryPayloadRef.current = null;
    },
    [],
  );

  const deliverPayload = async (payload: ScrawlPayload, signal?: AbortSignal) => {
    if (signal?.aborted) {
      releasePayloadAttachment(payload);
      return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    deliveryAbortRef.current = controller;
    setSending(true);
    const result = await delivery.send(payload, controller.signal).finally(() => {
      signal?.removeEventListener("abort", abort);
      if (deliveryAbortRef.current === controller) deliveryAbortRef.current = null;
      setSending(false);
    });
    if (controller.signal.aborted) {
      releasePayloadAttachment(payload);
      return;
    }
    switch (result) {
      case "sent":
      case "cancelled":
        releasePayloadAttachment(payload);
        retryPayloadRef.current = null;
        setRetryPayload(null);
        setNotice(null);
        break;
      case "unconfirmed":
        releasePayloadAttachment(payload);
        retryPayloadRef.current = null;
        setRetryPayload(null);
        setNotice(gt`Delivery is unconfirmed. Check this thread before retrying.`);
        break;
      case "queue-held":
        retryPayloadRef.current = payload;
        setRetryPayload(payload);
        setNotice(gt`Resume the paused queue in this thread before sending.`);
        break;
      case "audience-changed":
        retryPayloadRef.current = payload;
        setRetryPayload(payload);
        setNotice(gt`The thread changed. Check who can see your markup before sending again.`);
        break;
      case "unavailable":
        retryPayloadRef.current = payload;
        setRetryPayload(payload);
        setNotice(gt`Reconnect to a writable thread to send your markup.`);
        break;
      default:
        retryPayloadRef.current = payload;
        setRetryPayload(payload);
        setNotice(gt`Could not send your markup. Try again.`);
    }
  };

  const voice = useScrawlDictation({
    environmentId: props.thread.environmentId,
    ownerKey: scopedThreadKey(props.thread.environmentId, props.thread.threadId),
    label: props.name,
    finalizeTranscript: async (input) => {
      const { signal } = input;
      const { ownerKey } = store.getSnapshot();
      if (!ownerKey || signal.aborted) return null;
      const message = await composeDictationMarkup({
        ...input,
        ownerKey,
        store,
        htmlName: props.name,
      }).catch((error: unknown) => {
        if (signal.aborted) throw error;
        throw new VoiceTranscriptionError({
          code: "transcription-failed",
          message: gt`Could not send your markup. Try again.`,
          cause: error,
        });
      });
      if (!message.text) return null;
      await deliverPayload({ id: uuidv4(), ...message }, signal);
      return message.text;
    },
  });
  const active = voice.isBusy || sending;
  const masking = useScrawlMasking(store, markup, voice.state.phase);
  const drawing = voice.state.phase === "recording" && markup.activeTool === "pen";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release native screenshots on cancellation, voice errors, or leaving the document
  useLayoutEffect(() => {
    if (!voice.isBusy) return;
    return () => store.clearSession();
  }, [store, voice.isBusy]);

  function start() {
    if (!ready || active) return;
    if (!delivery.canSend) {
      setNotice(gt`Reconnect to a writable thread to send your markup.`);
      return;
    }
    Keyboard.dismiss();
    clearRetryPayload();
    setNotice(null);
    if (!voice.start()) {
      setNotice(gt`Voice input is unavailable.`);
      return;
    }
    store.setCanCapture(true);
    store.beginSession(voice.ownerKey, props.thread);
  }

  usePreventRemove(active, ({ data }) => {
    if (sending) return;
    void Dialog.confirm({
      title: gt`Discard markup?`,
      confirmText: gt`Discard`,
      destructive: true,
      onConfirm: () => {
        if (deliveryAbortRef.current) return;
        voice.cancel();
        navigation.dispatch(data.action);
      },
    });
  });

  const scrawl: ScrawlCanvasProps = {
    frameRef,
    active,
    onCaptureError: () => {
      store.closeOverlay();
      setNotice(gt`Couldn’t capture the page. Tap the pen to try again.`);
    },
    onReady: (loaded) => {
      setReady(loaded);
      if (!loaded && voice.isBusy && !sending) {
        voice.cancel();
        setNotice(gt`The page changed. Your markup was discarded.`);
      }
    },
    store,
    masking,
    drawing,
    canvasBottom: markup.canvasBottom,
  };

  return (
    <View className="flex-1 bg-sheet">
      {active ? <AppBar title={props.name} guardBack onBack={props.onBack} /> : props.header}
      <ScreenContent>
        <View className="flex-1">
          {failed ? (
            <EmptyState
              title={gt`Page unavailable`}
              detail={props.name}
              actionLabel={gt`Try again`}
              onAction={props.onRetry}
            />
          ) : props.htmlRender ? (
            <HtmlRenderWebView
              uri={uri}
              title={props.name}
              nested={false}
              scrawl={scrawl}
              onLoadError={() => setFailed(true)}
            />
          ) : (
            <WorkspaceFileWebPreview uri={uri} scrawl={scrawl} />
          )}
          {(ready && delivery.canSend) || active || notice || voice.state.error ? (
            <ScrawlControls
              voice={voice}
              frameRef={frameRef}
              sending={sending}
              drawing={drawing}
              notice={notice}
              onStart={start}
              onRetry={
                retryPayload && !active
                  ? () => {
                      const payload = retryPayload;
                      setNotice(null);
                      void deliverPayload(payload);
                    }
                  : undefined
              }
              onDismiss={() => {
                clearRetryPayload();
                setNotice(null);
              }}
              onTogglePen={(bottom) => {
                setNotice(null);
                store.toggleTool(voice.ownerKey, "pen", bottom);
              }}
            />
          ) : null}
          {markup.mosaicJob ? (
            <DictationMarkupMosaic key={markup.mosaicJob.id} job={markup.mosaicJob} />
          ) : null}
        </View>
      </ScreenContent>
    </View>
  );
}
