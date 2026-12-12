import { SPEECH_WAV_HEADER_BYTES } from "@t3tools/shared/speech";
import { T, useGT } from "gt-react";
import { EllipsisIcon, PauseIcon, PlayIcon, TextIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { composerFloatingLayerProps } from "./composerEventScope";

const BAR_COUNT = 26;

async function recordingLevels(file: File) {
  const samples = new Int16Array(await file.slice(SPEECH_WAV_HEADER_BYTES).arrayBuffer());
  const width = samples.length / BAR_COUNT;
  const levels = Array.from({ length: BAR_COUNT }, (_, bar) => {
    const end = Math.floor((bar + 1) * width);
    let sum = 0;
    for (let i = Math.floor(bar * width); i < end; i++) {
      const sample = samples[i] ?? 0;
      sum += sample * sample;
    }
    return Math.sqrt(sum);
  });
  const peak = Math.max(1, ...levels);
  return levels.map((level, index) => ({
    start: index / BAR_COUNT,
    height: Math.max(2, Math.round((level / peak) * 16)),
  }));
}

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

export function ComposerAudioChip({
  file,
  disabled,
  onRemove,
  onTranscribe,
}: {
  file: File;
  disabled: boolean;
  onRemove: () => void;
  onTranscribe: () => void;
}) {
  const gt = useGT();
  const audio = useRef<HTMLAudioElement>(null);
  const [levels, setLevels] = useState<Awaited<ReturnType<typeof recordingLevels>>>([]);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const [duration, setDuration] = useState(0);
  const [position, setPosition] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the local player and waveform read the draft file until the chip is removed
  useEffect(() => {
    const player = audio.current;
    if (!player) return;
    let disposed = false;
    const url = URL.createObjectURL(file);
    player.src = url;
    void recordingLevels(file).then(
      (bars) => {
        if (!disposed) setLevels(bars);
      },
      () => {
        if (!disposed) setFailed(true);
      },
    );
    return () => {
      disposed = true;
      player.pause();
      URL.revokeObjectURL(url);
    };
  }, [file]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stop the player before the microphone captures another recording
  useEffect(() => {
    if (disabled) audio.current?.pause();
  }, [disabled]);

  const togglePlayback = () => {
    const player = audio.current;
    if (!player) return;
    if (!player.paused) {
      player.pause();
      return;
    }
    void player.play().catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === "AbortError")) setFailed(true);
    });
  };

  return (
    <span
      contentEditable={false}
      className="inline-flex max-w-full items-center gap-1 rounded-lg border border-border/70 bg-muted/30 ps-0.5"
    >
      <audio
        hidden
        ref={audio}
        preload="metadata"
        onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
        onEnded={() => setPosition(0)}
        onError={() => setFailed(true)}
      />
      {failed ? (
        <span role="alert" className="text-xs text-destructive">
          {gt`Audio unavailable`}
        </span>
      ) : (
        <>
          <Button
            type="button"
            size="icon-xs-pill"
            disabled={disabled}
            aria-label={playing ? gt`Pause recording` : gt`Play recording`}
            onClick={togglePlayback}
          >
            {playing ? (
              <PauseIcon className="size-3 fill-current" />
            ) : (
              <PlayIcon className="size-3 fill-current" />
            )}
          </Button>
          <span
            dir="ltr"
            className="relative flex h-5 w-20 min-w-0 items-center justify-between rounded-sm has-focus-visible:outline-2 has-focus-visible:outline-ring"
          >
            {levels.map(({ height, start }) => (
              <span
                key={start}
                className="w-0.5 rounded-full bg-current"
                style={{
                  height,
                  opacity: position > 0 && start * duration >= position ? 0.35 : 0.85,
                }}
              />
            ))}
            <input
              type="range"
              min={0}
              max={duration}
              step={0.1}
              value={Math.min(position, duration)}
              disabled={disabled || !duration}
              aria-label={gt`Recording playback position`}
              aria-valuetext={`${clock(position)} / ${clock(duration)}`}
              className="absolute inset-0 size-full cursor-pointer opacity-0"
              onChange={(event) => {
                const next = event.currentTarget.valueAsNumber;
                if (audio.current) audio.current.currentTime = next;
                setPosition(next);
              }}
            />
          </span>
          <span dir="ltr" className="text-xs tabular-nums">
            {clock(Math.ceil(Math.max(0, duration - position)))}
          </span>
        </>
      )}
      <span className="flex">
        <Menu>
          <MenuTrigger
            disabled={disabled}
            render={
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`More actions for ${{ name: file.name }}`}
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end" {...composerFloatingLayerProps}>
            <MenuItem
              disabled={disabled}
              onClick={() => {
                audio.current?.pause();
                onTranscribe();
              }}
            >
              <TextIcon />
              <T context="verb, convert a voice recording to text">Transcribe</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
        <Button
          type="button"
          variant="ghost-muted"
          size="icon-xs"
          disabled={disabled}
          onClick={onRemove}
          aria-label={gt`Discard recording`}
        >
          <XIcon />
        </Button>
      </span>
    </span>
  );
}
