import { errorDisplayMessage } from "@t3tools/client-runtime/errors";

import { MICROPHONE_PERMISSION_ERROR } from "@t3tools/client-runtime/voice-input";
import { MicIcon, PauseIcon, PlayIcon, RotateCcwIcon, SquareIcon, XIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { requestMicrophone } from "../../speech/requestMicrophone";
import workletUrl from "../../speech/pcmWorklet.ts?worker&url";
import { VoiceWaveform } from "../chat/VoiceInputPill";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const LOOPBACK_SECONDS = 10;
const formatTime = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

type Capture = {
  readonly opening: AbortController;
  stream?: MediaStream;
  recorder?: MediaRecorder;
  context?: AudioContext;
  worklet?: AudioWorkletNode;
  timer?: ReturnType<typeof setTimeout>;
  elapsedTimer?: ReturnType<typeof setInterval>;
  startedAt?: number;
  disconnected?: boolean;
};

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
  const messages = useMessages();
  const [phase, setPhase] = useState<"idle" | "starting" | "recording" | "ready">("idle");
  const [recording, setRecording] = useState<{ url: string; duration: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [level, setLevel] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const capture = useRef<Capture | null>(null);
  const recordingUrl = useRef<string | null>(null);

  const releaseCapture = useStableCallback(() => {
    const current = capture.current;
    if (!current) return;
    capture.current = null;
    current.opening.abort();
    clearTimeout(current.timer);
    clearInterval(current.elapsedTimer);
    current.worklet?.disconnect();
    current.worklet?.port.close();
    if (current.recorder && current.recorder.state !== "inactive") current.recorder.stop();
    current.stream?.getTracks().forEach((track) => track.stop());
    void current.context?.close().catch(() => undefined);
  });
  const discard = () => {
    if (recordingUrl.current) URL.revokeObjectURL(recordingUrl.current);
    recordingUrl.current = null;
    setRecording(null);
    setPhase("idle");
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the microphone and the recording's object URL on unmount
  useEffect(
    () => () => {
      releaseCapture();
      if (recordingUrl.current) URL.revokeObjectURL(recordingUrl.current);
    },
    [releaseCapture],
  );

  const start = async () => {
    releaseCapture();
    discard();
    setError(null);
    setLevel(0);
    setElapsed(0);
    setPhase("starting");
    if (
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined" ||
      typeof AudioWorkletNode === "undefined"
    ) {
      setError(
        gt`Microphone testing is unavailable in this browser. Use HTTPS or the desktop app.`,
      );
      setPhase("idle");
      return;
    }
    const current: Capture = { opening: new AbortController() };
    capture.current = current;
    try {
      const stream = await requestMicrophone(microphoneId, current.opening.signal);
      if (capture.current !== current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      current.stream = stream;
      onMicrophoneAccess();
      const recorder = new MediaRecorder(stream);
      current.recorder = recorder;
      const chunks: Blob[] = [];
      recorder.addEventListener("dataavailable", ({ data }) => {
        if (capture.current === current && data.size) chunks.push(data);
      });
      recorder.addEventListener("stop", () => {
        if (capture.current !== current) return;
        const blob = new Blob(chunks, { type: recorder.mimeType });
        const duration =
          current.startedAt === undefined ? 0 : (performance.now() - current.startedAt) / 1_000;
        releaseCapture();
        setLevel(0);
        if (!blob.size) {
          if (!current.disconnected) {
            setError(gt`No audio was recorded. Try again.`);
          }
          setPhase("idle");
          return;
        }
        recordingUrl.current = URL.createObjectURL(blob);
        setRecording({ url: recordingUrl.current, duration });
        setPhase("ready");
      });
      const onRecordingError = () => {
        if (capture.current !== current) return;
        releaseCapture();
        setLevel(0);
        setError(gt`Could not record microphone audio. Try again.`);
        setPhase("idle");
      };
      recorder.addEventListener("error", onRecordingError);
      for (const track of stream.getAudioTracks()) {
        track.addEventListener(
          "ended",
          () => {
            if (capture.current !== current) return;
            current.disconnected = true;
            setError(gt`The microphone disconnected.`);
            if (recorder.state !== "inactive") recorder.stop();
          },
          { once: true },
        );
      }
      const context = new AudioContext();
      current.context = context;
      await context.audioWorklet.addModule(workletUrl);
      if (capture.current !== current) return;
      const worklet = new AudioWorkletNode(context, "t3-pcm-capture", {
        channelCount: 1,
        processorOptions: { meterOnly: true },
      });
      current.worklet = worklet;
      worklet.port.onmessage = ({ data }: MessageEvent<number | "stopped">) => {
        if (capture.current === current && typeof data === "number") setLevel(data);
      };
      worklet.onprocessorerror = onRecordingError;
      context.createMediaStreamSource(stream).connect(worklet);
      worklet.connect(context.destination);
      await context.resume();
      if (capture.current !== current) return;
      const startedAt = performance.now();
      current.startedAt = startedAt;
      current.elapsedTimer = setInterval(() => {
        setElapsed(Math.min(LOOPBACK_SECONDS, Math.floor((performance.now() - startedAt) / 1_000)));
      }, 100);
      recorder.start();
      worklet.port.postMessage("start", []);
      setPhase("recording");
      current.timer = setTimeout(() => {
        if (recorder.state !== "inactive") recorder.stop();
      }, LOOPBACK_SECONDS * 1_000);
    } catch (cause) {
      if (capture.current !== current) return;
      releaseCapture();
      setPhase("idle");
      const name = typeof cause === "object" && cause !== null && "name" in cause && cause.name;
      setError(
        name === "NotAllowedError"
          ? messages(MICROPHONE_PERMISSION_ERROR)
          : name === "NotFoundError"
            ? gt`No microphone found.`
            : cause instanceof Error
              ? (errorDisplayMessage(cause, messages) ?? cause.message)
              : gt`Could not access the microphone.`,
      );
    }
  };
  const cancel = () => {
    releaseCapture();
    discard();
    setError(null);
  };

  const control =
    phase === "recording" || phase === "starting" ? (
      <Button
        size="sm"
        variant="outline"
        aria-label={gt`Stop recording`}
        disabled={phase !== "recording"}
        onClick={() => {
          const recorder = capture.current?.recorder;
          if (recorder && recorder.state !== "inactive") recorder.stop();
        }}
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
  const panel = error ? (
    <p role="alert" className="min-w-0 flex-1 text-xs text-destructive">
      {error}
    </p>
  ) : phase === "starting" ? (
    <span role="status" className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
      <T>Opening microphone…</T>
    </span>
  ) : phase === "recording" ? (
    <>
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
      <div className="flex w-24 min-w-0">
        <VoiceWaveform level={level} />
      </div>
      <span
        className="ms-auto shrink-0 text-xs tabular-nums text-muted-foreground"
        aria-label={gt`Recording time`}
      >
        {formatTime(elapsed)} / {formatTime(LOOPBACK_SECONDS)}
      </span>
      <meter
        aria-label={gt`Microphone input level`}
        min={0}
        max={1}
        value={level}
        className="sr-only"
      />
    </>
  ) : phase === "ready" && recording ? (
    <MicrophonePlayback key={recording.url} src={recording.url} duration={recording.duration} />
  ) : null;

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

function MicrophonePlayback({ src, duration }: { src: string; duration: number }) {
  const gt = useGT();
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [failed, setFailed] = useState(false);
  const progress = duration > 0 ? Math.min(position / duration, 1) * 100 : 0;

  const togglePlayback = async () => {
    const player = audio.current;
    if (!player) return;
    if (!player.paused) {
      player.pause();
      return;
    }
    setFailed(false);
    if (player.ended) player.currentTime = 0;
    try {
      await player.play();
    } catch {
      setFailed(true);
    }
  };

  return (
    <>
      <audio
        ref={audio}
        src={src}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={() => setPosition(audio.current?.currentTime ?? 0)}
        onError={() => setFailed(true)}
      />
      <Button
        size="icon-sm-pill"
        variant="outline"
        aria-label={playing ? gt`Pause recording` : gt`Play recording`}
        onClick={() => void togglePlayback()}
      >
        {playing ? <PauseIcon /> : <PlayIcon />}
      </Button>
      {failed ? (
        <p role="alert" className="min-w-0 flex-1 text-xs text-destructive">
          <T>Could not play this recording. Try recording again.</T>
        </p>
      ) : (
        <input
          type="range"
          aria-label={gt`Recording playback position`}
          min={0}
          max={duration}
          step={0.01}
          value={Math.min(position, duration)}
          style={{
            background: `linear-gradient(to right, var(--primary) ${progress}%, var(--muted) ${progress}%)`,
          }}
          disabled={duration <= 0}
          onChange={(event) => {
            const next = Number(event.target.value);
            if (audio.current) audio.current.currentTime = next;
            setPosition(next);
          }}
          className="h-1 min-w-0 flex-1 cursor-pointer appearance-none rounded-full bg-muted accent-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&::-webkit-slider-thumb]:size-2.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-primary [&::-moz-range-thumb]:size-2.5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-primary forced-colors:appearance-auto forced-colors:[&::-webkit-slider-thumb]:appearance-auto"
        />
      )}
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
        {formatTime(position)} / {formatTime(duration)}
      </span>
    </>
  );
}
