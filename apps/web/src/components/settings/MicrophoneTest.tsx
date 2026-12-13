import { MicIcon, RotateCcwIcon, SquareIcon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { cn } from "../../lib/utils";
import { useMicrophoneRecording } from "../media/useMicrophoneRecording";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/**
 * Records a few seconds and plays them back in the browser. The audio never leaves this
 * device: no environment, transcriber, or provider is involved, so a silent result points
 * at the microphone rather than at transcription.
 */
export function MicrophoneTest({
  microphoneId,
  onMicrophoneAccess,
}: {
  microphoneId: string;
  /** Labels and device ids become readable once the browser grants access. */
  onMicrophoneAccess: () => void;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const { phase, error, start, stop, cancel, panel } = useMicrophoneRecording({
    getMicrophoneId: () => microphoneId,
    onMicrophoneAccess,
    maxSeconds: 10,
  });

  const control =
    phase === "recording" || phase === "starting" ? (
      <Button
        size="sm"
        variant="outline"
        aria-label={gt`Stop recording`}
        disabled={phase !== "recording"}
        onClick={stop}
      >
        <SquareIcon />
        <T>Stop</T>
      </Button>
    ) : (
      <Button size="sm" variant="outline" onClick={() => void start()}>
        {phase === "ready" ? <RotateCcwIcon /> : <MicIcon />}
        {phase === "ready" ? gt`Record again` : gt`Record`}
      </Button>
    );
  return (
    <SettingsRow
      {...searchableSetting("microphone-test")}
      title={gt`Test microphone`}
      description={gt`Record ten seconds and play it back. The audio stays on this device.`}
      control={control}
    >
      {panel ? (
        <div
          className={cn(
            "mt-3 mb-2 flex min-h-10 items-center gap-3 rounded-lg border border-border/60 bg-muted/30 py-1 pe-1",
            phase === "ready" && !error ? "ps-1" : "ps-3",
          )}
        >
          {panel}
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={phase === "ready" ? gt`Discard recording` : gt`Cancel microphone test`}
            onClick={cancel}
          >
            <XIcon />
          </Button>
        </div>
      ) : null}
    </SettingsRow>
  );
}
