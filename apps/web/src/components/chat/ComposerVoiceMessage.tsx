import { T, useGT } from "gt-react";
import { AudioLinesIcon, RotateCcwIcon, SquareIcon } from "lucide-react";
import { useRef, useState } from "react";

import { chooseRecordingMicrophone } from "~/speech/browserMicrophones";
import { useMicrophoneRecording } from "../media/useMicrophoneRecording";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const formats = [
  { mimeType: "audio/webm", extension: "webm" },
  { mimeType: "audio/ogg", extension: "ogg" },
  { mimeType: "audio/mp4", extension: "m4a" },
];

export function ComposerVoiceMessage({
  onAttach,
}: {
  onAttach: (files: File[]) => Promise<{ readonly staged: number }>;
}) {
  const gt = useGT();
  const format =
    typeof MediaRecorder !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    typeof AudioWorkletNode !== "undefined"
      ? formats.find(({ mimeType }) => MediaRecorder.isTypeSupported(mimeType))
      : undefined;
  const { phase, recording, start, stop, cancel, panel } = useMicrophoneRecording({
    getMicrophoneId: chooseRecordingMicrophone,
    maxSeconds: 20 * 60,
    ...(format && { mimeType: format.mimeType }),
  });
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!format) return null;
  const label = gt`Record voice message`;
  const close = () => {
    cancel();
    setOpen(false);
    setFailed(false);
  };
  const attach = async () => {
    if (!recording) return;
    const timestamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
    const file = new File([recording.blob], `voice-${timestamp}Z.${format.extension}`, {
      type: format.mimeType,
    });
    const result = await onAttach([file]);
    if (result.staged) close();
    else setFailed(true);
  };

  return (
    <>
      <SharedTooltipTrigger
        label={label}
        render={
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={label}
            aria-haspopup="dialog"
            onClick={() => {
              setOpen(true);
              void start();
            }}
          />
        }
      >
        <AudioLinesIcon />
      </SharedTooltipTrigger>
      <Dialog
        disablePointerDismissal
        open={open}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogPopup
          showCloseButton={false}
          data-keybinding-capture=""
          ref={popup}
          initialFocus={popup}
        >
          <DialogHeader>
            <DialogTitle>{label}</DialogTitle>
            <DialogDescription>
              <T>Attach the original audio to your draft. The model receives it when you send.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex min-h-10 items-center gap-3 rounded-lg bg-muted/40 px-3">
              {panel}
            </div>
            {failed && (
              <p role="alert" className="text-sm text-destructive">
                <T>Could not attach the recording.</T>
              </p>
            )}
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button type="button" variant="ghost" onClick={close}>{gt`Discard recording`}</Button>
            {phase === "recording" || phase === "starting" ? (
              <DialogAction type="button" disabled={phase === "starting"} onClick={stop}>
                <SquareIcon />
                {gt`Stop recording`}
              </DialogAction>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setFailed(false);
                    void start();
                  }}
                >
                  <RotateCcwIcon />
                  {gt`Record again`}
                </Button>
                {recording && (
                  <DialogAction type="button" onClick={() => void attach()}>
                    {gt`Attach recording`}
                  </DialogAction>
                )}
              </>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
