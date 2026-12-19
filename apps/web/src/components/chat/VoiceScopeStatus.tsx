import { formatVoiceElapsed, type VoiceInputPhase } from "@t3tools/client-runtime/voice-input";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import type { VoiceInputSession } from "~/speech/voiceInputSession";
import { Button } from "../ui/button";
import { VOICE_LEVEL_PILL_METER } from "./VoiceInputPill";
import { VoiceLevelLine } from "./VoiceLevelLine";

export function DiscardRecording({ onCancel }: { onCancel: () => void }) {
  const gt = useGT();
  return (
    <Button
      type="button"
      size="icon-sm-pill"
      variant="ghost"
      aria-label={gt`Discard recording`}
      onPointerDown={(event) => event.preventDefault()}
      onClick={onCancel}
    >
      <XIcon />
    </Button>
  );
}

export function VoiceScopeStatus({
  session,
  phase,
  status,
  compact = false,
  announceStatus = true,
}: {
  session: VoiceInputSession;
  phase: VoiceInputPhase;
  status: string | null;
  compact?: boolean;
  announceStatus?: boolean;
}) {
  const seconds = useSyncExternalStore(session.subscribeLevel, session.getElapsedSeconds);
  const recording = phase === "recording";
  const listening = recording || phase === "preparing";
  return (
    <>
      <span aria-hidden className="flex shrink-0 items-center gap-1">
        {listening ? (
          <span
            className={cn(
              "size-[5px] rounded-full",
              seconds === null ? "bg-muted-foreground" : "bg-voice-recording",
            )}
          />
        ) : null}
        <span dir="ltr" className="min-w-[5ch] font-mono text-xs font-medium tabular-nums">
          {formatVoiceElapsed(seconds ?? 0)}
        </span>
      </span>
      <VoiceLevelLine
        subscribe={session.subscribeLevel}
        history={session.getLevelHistory()}
        phase={phase}
        compact={compact}
        className={compact ? "h-3.5 w-14 shrink" : VOICE_LEVEL_PILL_METER}
      />
      {announceStatus ? (
        <span role="status" className={listening ? "sr-only" : "min-w-0 truncate text-xs"}>
          {status}
        </span>
      ) : listening ? null : (
        <span aria-hidden className="min-w-0 truncate text-xs">
          {status}
        </span>
      )}
    </>
  );
}
