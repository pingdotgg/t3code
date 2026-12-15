import type { ManagedRelaySession } from "@t3tools/client-runtime/relay";
import {
  canCancelFeedback,
  createFeedbackInbox,
  feedbackFixLabel,
} from "@t3tools/client-runtime/feedback-fix";
import { T, useGT, useMessages } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useRef, useState, useSyncExternalStore, useEffect } from "react";
import { randomUUID } from "../../lib/utils";
import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  SpeechTextField,
  type TextFieldSpeech,
} from "../../speech/useTextFieldSpeech";
import { useEnvironments } from "../../state/environments";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
} from "../ui/dialog";
import { showFeedback } from "../feedbackDialogStore";
import { Textarea } from "../ui/textarea";

export function FeedbackDialog({ session }: { session: ManagedRelaySession }) {
  const { environments } = useEnvironments();
  const environmentId = environments.find(
    (env) => env.connection.phase === "connected",
  )?.environmentId;
  const gt = useGT();
  const m = useMessages();
  const [inbox] = useState(() =>
    createFeedbackInbox(window.desktopBridge ? "desktop" : "web", randomUUID, session),
  );
  const { text, busy, error, items } = useSyncExternalStore(inbox.subscribe, inbox.snapshot);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load this account's receipts when the dialog opens
  useEffect(() => {
    void inbox.refresh();
  }, [inbox]);
  const content = (speech?: TextFieldSpeech) => (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) {
          speech?.cancel();
          showFeedback(null);
        }
      }}
    >
      <DialogPopup className="max-w-md" initialFocus={textareaRef}>
        <DialogHeader>
          <DialogTitle>
            <T>Feedback</T>
          </DialogTitle>
          <DialogDescription>{gt`A private sandbox prepares a fix. A maintainer reviews it before it goes live.`}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            <TextFieldDictationCover speech={speech}>
              <Textarea
                ref={textareaRef}
                aria-label={gt`Feedback`}
                rows={4}
                placeholder={gt`What should S3 Code do differently?`}
                value={text}
                maxLength={2000}
                readOnly={busy || speech?.freezesEditor}
                onChange={(event) => inbox.change(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    (event.metaKey || event.ctrlKey) &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    if (!speech?.blocksSubmission) void inbox.submit();
                  }
                }}
              />
            </TextFieldDictationCover>
            <div className="flex items-center gap-2">
              {speech ? <TextFieldSpeechControls speech={speech} disabled={busy} /> : null}
              <div className="ml-auto">
                <Button
                  disabled={busy || !text.trim() || text.length > 2000 || speech?.blocksSubmission}
                  onClick={() => void inbox.submit()}
                >
                  <T>Start fix</T>
                </Button>
              </div>
            </div>
            {error !== null ? (
              <p role="alert" className="text-sm text-destructive">
                {m(error)}
              </p>
            ) : null}
            {items.length > 0 ? (
              <div className="grid gap-2 border-t pt-2">
                <div className="flex items-center justify-between text-sm font-medium">
                  <T>Recent feedback</T>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={gt`Refresh`}
                    disabled={busy}
                    onClick={() => void inbox.refresh()}
                  >
                    <RefreshCwIcon />
                  </Button>
                </div>
                {items.map((item) => (
                  <div key={item.id} className="flex items-center gap-2 text-sm">
                    <div className="min-w-0 flex-1">
                      <p className="line-clamp-2 wrap-anywhere">{item.text}</p>
                      <p className="text-xs text-muted-foreground">{feedbackFixLabel(item, m)}</p>
                    </div>
                    {canCancelFeedback(item) ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => void inbox.cancel(item.id)}
                      >
                        <T>Cancel</T>
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
  return environmentId ? (
    <SpeechTextField
      environmentId={environmentId}
      ownerKey="feedback"
      label={gt`Feedback`}
      text={text}
      textareaRef={textareaRef}
      onTextChange={inbox.change}
      disabled={busy}
    >
      {content}
    </SpeechTextField>
  ) : (
    content()
  );
}
