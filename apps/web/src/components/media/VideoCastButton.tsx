import {
  VideoCast,
  openCastSource,
  type CastDevice,
  type CastError,
  type CastMovie,
  type CastState,
} from "@t3tools/client-runtime/video-cast";
import type { DesktopVideoCast } from "@t3tools/contracts/ipc";
import { useGT } from "gt-react";
import {
  CastIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  SquareIcon,
  TvIcon,
  XIcon,
} from "lucide-react";
import { type CSSProperties, useEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { useMediaActions, type MediaActionSource } from "./MediaActions";
import { readMediaBlob } from "./mediaContent";

export function VideoCastButton({ source }: { source: MediaActionSource }) {
  const bridge = window.desktopBridge?.videoCast;
  return bridge ? <PlayerCast source={source} bridge={bridge} /> : null;
}

export interface CastPlayer {
  open(
    signal: AbortSignal,
    progress: (fraction: number, position: number) => void,
  ): Promise<CastMovie>;
  pauseLocal(stop: () => void): (position: number) => void;
}

export async function prepareCastMovie(
  movie: CastMovie,
  signal: AbortSignal,
  progress: (fraction: number, position: number) => void,
): Promise<CastMovie> {
  if (movie.mime !== "video/mp4" || movie.size > 512 * 1024 * 1024) return movie;
  try {
    const { fitPortraitForCast } = await import("./portraitCast");
    return await fitPortraitForCast(movie, signal, (fraction) =>
      progress(fraction, movie.time ?? 0),
    );
  } catch {
    // If this desktop cannot transcode, the receiver may still support the original.
    signal.throwIfAborted();
    return movie;
  }
}

function PlayerCast({ source, bridge }: { source: MediaActionSource; bridge: DesktopVideoCast }) {
  const { actionUrl, canReadMedia } = useMediaActions(source);
  const wrapper = useRef<HTMLSpanElement>(null);
  const localVideo = () => wrapper.current?.closest("[data-cast-player]")?.querySelector("video");
  const player: CastPlayer = {
    async open(signal, progress) {
      const video = localVideo();
      const time =
        video && !video.ended && Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const movie = await openCastSource(
        wrapper.current?.ownerDocument.defaultView ?? window,
        { name: source.name, url: actionUrl, blob: readMediaBlob },
        signal,
      );
      const selected = { ...movie, time };
      if (video && video.videoWidth > 0 && video.videoWidth >= video.videoHeight) return selected;
      return prepareCastMovie(selected, signal, progress);
    },
    pauseLocal(stop) {
      const video = localVideo();
      if (!video) return () => {};
      const original = video.currentSrc;
      video.pause();
      video.addEventListener("play", stop);
      return (position) => {
        video.removeEventListener("play", stop);
        if (video.isConnected && video.currentSrc === original && Number.isFinite(video.duration)) {
          video.currentTime = Math.min(position, video.duration);
        }
      };
    },
  };
  return (
    <span ref={wrapper} className="contents">
      <DesktopCast bridge={bridge} player={player} disabled={!canReadMedia} />
    </span>
  );
}

function CastProblem({ code }: { code: CastError }) {
  const gt = useGT();
  const messages = {
    discovery: gt`Check your Wi-Fi connection and try again.`,
    source: gt`Reopen the video and try again.`,
    connection: gt`Couldn’t connect to the TV. Check that it’s on and connected to the same Wi-Fi.`,
    network: gt`The TV couldn’t reach this PC. Check that Windows Firewall allows T3 Code on your home network.`,
    format: gt`The TV couldn’t play this video. Try an MP4 with H.264 video and AAC audio.`,
    busy: gt`Stop casting the other video first.`,
  };
  return (
    <p role="alert" className="text-muted-foreground text-sm">
      {messages[code] ?? messages.connection}
    </p>
  );
}

function displayTime(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function CastTimeline({
  time,
  duration,
  seek,
}: {
  time: number;
  duration: number;
  seek: (time: number) => void;
}) {
  const gt = useGT();
  const [preview, setPreview] = useState<number | null>(null);
  const position = Math.min(duration, preview ?? time);
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
      <span>{displayTime(position)}</span>
      <input
        type="range"
        min={0}
        max={duration}
        step={1}
        aria-label={gt`Seek on TV`}
        aria-valuetext={displayTime(position)}
        value={position}
        className="min-w-0 flex-1 cursor-pointer accent-primary"
        onChange={(event) => setPreview(event.currentTarget.valueAsNumber)}
        onPointerUp={(event) => {
          seek(event.currentTarget.valueAsNumber);
          setPreview(null);
        }}
        onPointerCancel={() => setPreview(null)}
        onKeyUp={(event) => {
          if (preview !== null) seek(event.currentTarget.valueAsNumber);
          setPreview(null);
        }}
        onBlur={() => setPreview(null)}
      />
      <span>{displayTime(duration)}</span>
    </div>
  );
}

export function DesktopCast({
  player,
  bridge,
  disabled,
  position,
}: {
  player: CastPlayer;
  bridge: DesktopVideoCast;
  disabled?: boolean;
  position?: (active: boolean) => CSSProperties;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<CastState>({ phase: "ended" });
  const wrapper = useRef<HTMLSpanElement>(null);
  const connection = useRef<VideoCast | null>(null);
  const restore = useRef<(() => void) | null>(null);
  const active = "device" in state;
  const receiver = active ? state.device.name : null;
  const triggerLabel = receiver ? gt`Casting to ${{ name: receiver }}` : gt`Cast to TV`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Close the Cast connection when the owning video leaves the preview.
  useEffect(
    () => () => {
      connection.current?.close();
      restore.current?.();
    },
    [],
  );

  const stop = () => {
    connection.current?.close();
    connection.current = null;
    restore.current?.();
    setOpen(false);
    setState({ phase: "ended" });
  };

  const search = () => {
    connection.current?.close();
    const host = wrapper.current?.ownerDocument.defaultView ?? window;
    let lastTime = 0;
    const cast = new VideoCast(host, bridge, (next) => {
      if (next.phase === "ended") {
        restore.current?.();
        setOpen(false);
      } else if (next.phase === "error") {
        restore.current?.();
        setOpen(true);
      } else if (next.phase === "preparing" || "time" in next) {
        lastTime = next.phase === "preparing" ? next.position : next.time;
        if (!restore.current) {
          const resume = player.pauseLocal(stop);
          restore.current = () => {
            restore.current = null;
            resume(lastTime);
          };
        }
      }
      setState(next);
    });
    connection.current = cast;
    void cast.search();
  };

  const start = (device: CastDevice) => {
    void connection.current?.start(device, player.open);
  };

  return (
    <span
      ref={wrapper}
      data-thread-find-ignore
      className="absolute end-2 top-2 z-10 inline-flex pointer-events-auto"
      style={position?.(active)}
    >
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next && !active) search();
          if (!next && !active) connection.current?.close();
          setOpen(next);
        }}
      >
        <PopoverTrigger
          render={
            <Button variant={active ? "default" : "media-close"} size={active ? "sm" : "icon"} />
          }
          title={triggerLabel}
          aria-label={triggerLabel}
          disabled={!active && disabled}
        >
          <CastIcon aria-hidden />
          {active ? gt`Casting` : null}
        </PopoverTrigger>
        <PopoverPopup
          width="md"
          align="end"
          padding="compact"
          onKeyDown={(event) => event.stopPropagation()}
        >
          <div className="flex flex-col gap-3 pb-1 text-start">
            <div className="flex items-center gap-2">
              <CastIcon className="size-4 shrink-0" aria-hidden />
              <PopoverTitle className="grow">{gt`Cast to TV`}</PopoverTitle>
              <PopoverClose
                render={<Button variant="ghost" size="icon-xs" />}
                aria-label={gt`Close`}
              >
                <XIcon aria-hidden />
              </PopoverClose>
            </div>
            {state.phase === "search" ? (
              <>
                {state.devices.map((device) => (
                  <Button key={device.id} variant="outline" onClick={() => start(device)}>
                    <TvIcon aria-hidden />
                    <span className="min-w-0 flex-1 truncate text-start">{device.name}</span>
                  </Button>
                ))}
                {!state.done ? (
                  <div
                    role="status"
                    className="flex items-center gap-2 text-muted-foreground text-sm"
                  >
                    <Spinner />
                    {gt`Looking for TVs…`}
                  </div>
                ) : state.devices.length === 0 ? (
                  <p role="status" className="text-muted-foreground text-sm">
                    {gt`No TVs found. Check that Google Cast is enabled and your TV is on the same Wi-Fi.`}
                  </p>
                ) : null}
              </>
            ) : null}
            {state.phase === "error" ? <CastProblem code={state.code} /> : null}
            {state.phase === "error" || (state.phase === "search" && state.done) ? (
              <Button variant="secondary" size="sm" onClick={search}>
                <RefreshCwIcon aria-hidden />
                {gt`Try again`}
              </Button>
            ) : null}
            {active ? (
              <>
                <div className="flex items-center gap-2 text-sm">
                  {state.phase === "connecting" ||
                  state.phase === "buffering" ||
                  state.phase === "preparing" ? (
                    <Spinner />
                  ) : (
                    <TvIcon aria-hidden className="size-4 shrink-0" />
                  )}
                  <span className="truncate font-medium" role="status">
                    {state.phase === "connecting"
                      ? gt`Connecting to ${{ name: state.device.name }}…`
                      : state.device.name}
                  </span>
                </div>
                {state.phase === "preparing" ? (
                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                    <span>{gt`Preparing…`}</span>
                    <progress
                      className="h-1.5 min-w-0 flex-1"
                      aria-label={gt`Preparing…`}
                      max={100}
                      value={state.percent}
                    />
                    <span className="tabular-nums">{state.percent}%</span>
                  </div>
                ) : null}
                {"time" in state && state.duration > 0 ? (
                  <CastTimeline
                    time={state.time}
                    duration={state.duration}
                    seek={(time) => connection.current?.control("seek", time)}
                  />
                ) : null}
                <div className="flex items-center justify-between gap-2">
                  {state.phase === "paused" || state.phase === "playing" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        connection.current?.control(state.phase === "paused" ? "play" : "pause")
                      }
                    >
                      {state.phase === "paused" ? (
                        <PlayIcon aria-hidden />
                      ) : (
                        <PauseIcon aria-hidden />
                      )}
                      {state.phase === "paused" ? gt`Play` : gt`Pause`}
                    </Button>
                  ) : null}
                  <Button size="sm" variant="secondary" onClick={stop}>
                    <SquareIcon aria-hidden />
                    {gt`Stop casting`}
                  </Button>
                </div>
              </>
            ) : null}
          </div>
        </PopoverPopup>
      </Popover>
    </span>
  );
}
