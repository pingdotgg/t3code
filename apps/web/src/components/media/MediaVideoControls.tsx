import { useGT } from "gt-react";
import {
  MaximizeIcon,
  MinimizeIcon,
  PauseIcon,
  PictureInPicture2Icon,
  PlayIcon,
  RotateCcwIcon,
  Volume1Icon,
  Volume2Icon,
  VolumeXIcon,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { PortalContainerContext } from "../ui/portal-container";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
const SEEK_STEP_SECONDS = 5;
const VOLUME_STEP = 0.1;
const IDLE_HIDE_MS = 2500;
const HAVE_FUTURE_DATA = 3;

/** The overlay is laid over the video's own box, wherever its caller sizes and centers it. */
export const MEDIA_VIDEO_ANCHOR_CLASS_NAME = "[anchor-name:--media-video]";

export const supportsMediaVideoControls =
  typeof CSS !== "undefined" && CSS.supports("anchor-name: --media-video");

interface PlaybackState {
  readonly paused: boolean;
  readonly ended: boolean;
  readonly started: boolean;
  readonly waiting: boolean;
  readonly muted: boolean;
  readonly volume: number;
  readonly rate: number;
  readonly duration: number;
  readonly pictureInPicture: boolean;
  readonly fullscreen: boolean;
}

const PLAYBACK_EVENTS = [
  "play",
  "playing",
  "pause",
  "ended",
  "waiting",
  "canplay",
  "seeked",
  "volumechange",
  "ratechange",
  "durationchange",
  "loadedmetadata",
  "emptied",
  "enterpictureinpicture",
  "leavepictureinpicture",
] as const;

const PROGRESS_EVENTS = [
  "timeupdate",
  "seeking",
  "seeked",
  "progress",
  "durationchange",
  "loadedmetadata",
  "emptied",
] as const;

function readPlaybackState(video: HTMLVideoElement): PlaybackState {
  const doc = video.ownerDocument;
  return {
    paused: video.paused,
    ended: video.ended,
    started: !video.paused || video.played.length > 0,
    waiting: !video.paused && !video.ended && video.readyState < HAVE_FUTURE_DATA,
    muted: video.muted || video.volume === 0,
    volume: video.volume,
    rate: video.playbackRate,
    duration: Number.isFinite(video.duration) ? video.duration : 0,
    pictureInPicture: doc.pictureInPictureElement === video,
    fullscreen: doc.fullscreenElement !== null && doc.fullscreenElement === video.parentElement,
  };
}

function samePlaybackState(left: PlaybackState, right: PlaybackState): boolean {
  for (const key of Object.keys(left) as (keyof PlaybackState)[]) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

type PlaybackController = ReturnType<typeof createPlaybackController>;

const playbackControllers = new WeakMap<HTMLVideoElement, PlaybackController>();

/** One controller per element, so every render reads the same cached snapshot. */
function playbackControllerFor(video: HTMLVideoElement): PlaybackController {
  let controller = playbackControllers.get(video);
  if (!controller) {
    controller = createPlaybackController(video);
    playbackControllers.set(video, controller);
  }
  return controller;
}

/** Owns the element: components read its snapshot and ask it to act, and never write to a prop. */
function createPlaybackController(video: HTMLVideoElement) {
  const doc = video.ownerDocument;
  let snapshot = readPlaybackState(video);
  const ignoreRejection = (change: Promise<void | PictureInPictureWindow>) => {
    // A refused play, fullscreen or picture-in-picture request leaves the player as it was.
    void change.catch(() => undefined);
  };
  const duration = () => (Number.isFinite(video.duration) ? video.duration : 0);
  const setVolume = (volume: number) => {
    const next = clamp(volume, 0, 1);
    video.volume = next;
    video.muted = next === 0;
  };
  return {
    video,
    getSnapshot: () => {
      const next = readPlaybackState(video);
      if (!samePlaybackState(snapshot, next)) snapshot = next;
      return snapshot;
    },
    subscribe: (notify: () => void) => {
      for (const name of PLAYBACK_EVENTS) video.addEventListener(name, notify);
      doc.addEventListener("fullscreenchange", notify);
      return () => {
        for (const name of PLAYBACK_EVENTS) video.removeEventListener(name, notify);
        doc.removeEventListener("fullscreenchange", notify);
      };
    },
    togglePlayback: () => {
      if (video.paused || video.ended) ignoreRejection(video.play());
      else video.pause();
    },
    seekToRatio: (ratio: number) => {
      if (duration() > 0) video.currentTime = clamp(ratio, 0, 1) * duration();
    },
    seekBy: (seconds: number) => {
      if (duration() > 0) video.currentTime = clamp(video.currentTime + seconds, 0, duration());
    },
    setVolume,
    nudgeVolume: (delta: number) => setVolume((video.muted ? 0 : video.volume) + delta),
    toggleMuted: () => {
      const muted = video.muted || video.volume === 0;
      if (muted && video.volume === 0) video.volume = 0.5;
      video.muted = !muted;
    },
    setRate: (rate: number) => {
      video.playbackRate = rate;
    },
    toggleFullscreen: () => {
      const root = video.parentElement;
      if (!root) return;
      ignoreRejection(
        doc.fullscreenElement === root ? doc.exitFullscreen() : root.requestFullscreen(),
      );
    },
    togglePictureInPicture: () => {
      ignoreRejection(
        doc.pictureInPictureElement === video
          ? doc.exitPictureInPicture()
          : video.requestPictureInPicture(),
      );
    },
  };
}

function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

function formatPlaybackRate(rate: number): string {
  return `${rate}×`;
}

function restartIdleTimer(
  timer: { current: ReturnType<typeof setTimeout> | null },
  onIdle: () => void,
): void {
  if (timer.current !== null) clearTimeout(timer.current);
  timer.current = setTimeout(onIdle, IDLE_HIDE_MS);
}

function pointerRatio(event: PointerEvent<HTMLElement>): number {
  const rect = event.currentTarget.getBoundingClientRect();
  return rect.width > 0 ? clamp((event.clientX - rect.left) / rect.width, 0, 1) : 0;
}

function bufferedEnd(video: HTMLVideoElement): number {
  const ranges = video.buffered;
  for (let index = ranges.length - 1; index >= 0; index -= 1) {
    if (ranges.start(index) <= video.currentTime) return ranges.end(index);
  }
  return 0;
}

function ControlButton({
  label,
  children,
  ...props
}: Omit<ComponentProps<typeof Button>, "className"> & { readonly label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Button aria-label={label} size="icon-sm" variant="media-action" {...props} />}
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side="top" sideOffset={8}>
        {label}
      </TooltipPopup>
    </Tooltip>
  );
}

interface MediaVideoControlsProps {
  readonly video: HTMLVideoElement;
}

export function MediaVideoControls({ video }: MediaVideoControlsProps) {
  const gt = useGT();
  const player = playbackControllerFor(video);
  const state = useSyncExternalStore(player.subscribe, player.getSnapshot);
  const [idle, setIdle] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [settingVolume, setSettingVolume] = useState(false);
  const [rateMenuOpen, setRateMenuOpen] = useState(false);
  const groupRef = useRef<HTMLSpanElement>(null);
  const scrubberRef = useRef<HTMLSpanElement>(null);
  const currentTimeRef = useRef<HTMLSpanElement>(null);
  const hoverTimeRef = useRef<HTMLSpanElement>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const visible = state.paused || !idle || scrubbing || settingVolume || rateMenuOpen;
  const root = video.parentElement ?? undefined;
  const doc = video.ownerDocument;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- paints the video's position onto the scrubber and time label; a render per frame would re-run the whole bar
  useEffect(() => {
    const scrubber = scrubberRef.current;
    const currentTime = currentTimeRef.current;
    if (!scrubber || !currentTime) return;
    // The scrim must not square off a caller's rounded video, nor round a square one.
    if (groupRef.current)
      groupRef.current.style.borderRadius = getComputedStyle(video).borderRadius;
    let frame = 0;
    const paint = () => {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      const ratio = duration > 0 ? clamp(video.currentTime / duration, 0, 1) : 0;
      scrubber.style.setProperty("--media-progress", String(ratio));
      scrubber.style.setProperty(
        "--media-buffered",
        String(duration > 0 ? clamp(bufferedEnd(video) / duration, 0, 1) : 0),
      );
      const text = formatMediaTime(video.currentTime);
      // The duration can arrive while the position still reads the same, so compare both.
      const valueText = `${text} / ${formatMediaTime(duration)}`;
      if (scrubber.getAttribute("aria-valuetext") === valueText) return;
      currentTime.textContent = text;
      scrubber.setAttribute("aria-valuenow", String(Math.floor(video.currentTime)));
      scrubber.setAttribute("aria-valuetext", valueText);
    };
    const tick = () => {
      paint();
      frame = video.paused || video.ended || !visible ? 0 : requestAnimationFrame(tick);
    };
    const start = () => {
      if (frame === 0) frame = requestAnimationFrame(tick);
    };
    paint();
    if (!video.paused) start();
    video.addEventListener("playing", start);
    for (const name of PROGRESS_EVENTS) video.addEventListener(name, paint);
    return () => {
      cancelAnimationFrame(frame);
      video.removeEventListener("playing", start);
      for (const name of PROGRESS_EVENTS) video.removeEventListener(name, paint);
    };
  }, [video, visible]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- playback can start with no pointer or key event (autoplay, media keys), so the idle timer starts from the video's own event; it must also not outlive the controls
  useEffect(() => {
    const hideWhenIdle = () => restartIdleTimer(idleTimerRef, () => setIdle(true));
    // Resuming after the bar timed out shows it again for a moment, like resuming from the bar.
    const onPlay = () => {
      setIdle(false);
      hideWhenIdle();
    };
    if (!video.paused) hideWhenIdle();
    video.addEventListener("play", onPlay);
    return () => {
      video.removeEventListener("play", onPlay);
      if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
    };
  }, [video]);

  const wake = () => {
    setIdle(false);
    restartIdleTimer(idleTimerRef, () => setIdle(true));
  };

  const togglePlayback = () => {
    wake();
    player.togglePlayback();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // Left and Right inside the player stay in it, as they did on the stock player's own video:
    // the expanded dialog would otherwise turn the ones the bar skips into gallery navigation.
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") event.stopPropagation();
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || rateMenuOpen) {
      return;
    }
    const handled = (() => {
      switch (event.key) {
        case " ": {
          // A focused button already activates on Space. A popped-out thread lives in its own
          // window, whose elements are not instances of this window's constructors.
          const ButtonElement = doc.defaultView?.HTMLButtonElement ?? HTMLButtonElement;
          if (event.target instanceof ButtonElement) return false;
          togglePlayback();
          return true;
        }
        case "k":
        case "K":
          togglePlayback();
          return true;
        case "ArrowLeft":
          player.seekBy(-SEEK_STEP_SECONDS);
          return true;
        case "ArrowRight":
          player.seekBy(SEEK_STEP_SECONDS);
          return true;
        case "ArrowUp":
          player.nudgeVolume(VOLUME_STEP);
          return true;
        case "ArrowDown":
          player.nudgeVolume(-VOLUME_STEP);
          return true;
        case "m":
        case "M":
          player.toggleMuted();
          return true;
        case "f":
        case "F":
          player.toggleFullscreen();
          return true;
        default:
          return false;
      }
    })();
    if (!handled) return;
    event.preventDefault();
    wake();
  };

  const scrubTo = (event: PointerEvent<HTMLSpanElement>) => {
    player.seekToRatio(pointerRatio(event));
  };

  const showHoverTime = (event: PointerEvent<HTMLSpanElement>) => {
    const ratio = pointerRatio(event);
    event.currentTarget.style.setProperty("--media-hover", String(ratio));
    if (hoverTimeRef.current) {
      hoverTimeRef.current.textContent = formatMediaTime(ratio * state.duration);
    }
  };

  const playLabel = state.ended
    ? gt({ context: "verb, plays a video again from the start" })`Replay`
    : state.paused
      ? gt({ context: "verb, starts video playback" })`Play`
      : gt({ context: "verb, pauses video playback" })`Pause`;
  const VolumeIcon = state.muted ? VolumeXIcon : state.volume < 0.5 ? Volume1Icon : Volume2Icon;
  const shownVolume = state.muted ? 0 : state.volume;

  return (
    <PortalContainerContext value={root}>
      <span
        ref={groupRef}
        role="group"
        aria-label={gt`Video controls`}
        data-thread-find-ignore
        data-controls-visible={visible}
        className={cn(
          "@container group/player absolute top-[anchor(top)] right-[anchor(right)] bottom-[anchor(bottom)] left-[anchor(left)] overflow-hidden text-white select-none [position-anchor:--media-video] [:fullscreen>&]:rounded-none!",
          !visible && "cursor-none",
        )}
        onKeyDown={onKeyDown}
        onPointerMove={wake}
        onPointerLeave={() => {
          if (!state.paused) setIdle(true);
        }}
      >
        <button
          type="button"
          tabIndex={-1}
          aria-label={playLabel}
          className="absolute inset-0 flex items-center justify-center outline-none"
          onClick={(event) => {
            // Safari leaves a clicked button unfocused, which would strand the shortcuts.
            event.currentTarget.focus();
            togglePlayback();
          }}
          onDoubleClick={player.toggleFullscreen}
        >
          {state.waiting ? (
            <span className="flex size-10 items-center justify-center rounded-full bg-black/55">
              <Spinner size="lg" />
            </span>
          ) : state.started ? null : (
            <span className="flex size-14 items-center justify-center rounded-full bg-black/55 ring-1 ring-white/20 transition-transform duration-150 group-hover/player:scale-105 @max-3xs:size-10">
              <PlayIcon
                aria-hidden
                className="size-6 translate-x-px fill-current @max-3xs:size-4"
              />
            </span>
          )}
        </button>
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-linear-to-t from-black/80 via-black/35 to-transparent transition-opacity duration-200",
            visible ? "opacity-100" : "opacity-0 group-has-focus-visible/player:opacity-100",
          )}
        />
        <span
          className={cn(
            "absolute inset-x-0 bottom-0 flex flex-col px-2.5 pb-1.5 transition-opacity duration-200",
            visible
              ? "opacity-100"
              : "pointer-events-none opacity-0 has-focus-visible:pointer-events-auto has-focus-visible:opacity-100",
          )}
        >
          <span
            ref={scrubberRef}
            role="slider"
            tabIndex={0}
            aria-label={gt({ context: "noun, slider that sets the position in a video" })`Seek`}
            aria-orientation="horizontal"
            aria-valuemin={0}
            aria-valuemax={Math.floor(state.duration)}
            aria-valuenow={0}
            className="group/scrubber relative flex h-4 cursor-pointer touch-none items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-white/80 focus-visible:ring-inset"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              setScrubbing(true);
              scrubTo(event);
            }}
            onPointerMove={(event) => {
              showHoverTime(event);
              if (scrubbing) scrubTo(event);
            }}
            onPointerUp={() => setScrubbing(false)}
            onPointerCancel={() => setScrubbing(false)}
            onLostPointerCapture={() => setScrubbing(false)}
          >
            <span className="relative h-[3px] w-full overflow-hidden rounded-full bg-white/25 transition-[height] duration-150 group-hover/scrubber:h-[5px] group-focus-visible/scrubber:h-[5px]">
              <span className="absolute inset-0 origin-left scale-x-[var(--media-buffered,0)] bg-white/35" />
              <span className="absolute inset-0 origin-left scale-x-[var(--media-progress,0)] bg-white" />
            </span>
            <span
              className={cn(
                "pointer-events-none absolute top-1/2 left-[calc(var(--media-progress,0)*100%)] size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-sm shadow-black/40 transition-[opacity,scale] duration-150 group-hover/scrubber:scale-100 group-hover/scrubber:opacity-100 group-focus-visible/scrubber:scale-100 group-focus-visible/scrubber:opacity-100",
                scrubbing ? "scale-100 opacity-100" : "scale-50 opacity-0",
              )}
            />
            <span
              ref={hoverTimeRef}
              className={cn(
                "pointer-events-none absolute bottom-full left-[clamp(1.25rem,calc(var(--media-hover,0)*100%),calc(100%-1.25rem))] mb-1.5 -translate-x-1/2 rounded-sm bg-black/85 px-1.5 py-0.5 text-2xs leading-4 tabular-nums transition-opacity duration-100 group-hover/scrubber:opacity-100",
                scrubbing ? "opacity-100" : "opacity-0",
              )}
            />
          </span>
          <span className="flex items-center gap-0.5">
            <ControlButton label={playLabel} onClick={togglePlayback}>
              {state.ended ? (
                <RotateCcwIcon aria-hidden />
              ) : state.paused ? (
                <PlayIcon aria-hidden className="fill-current" />
              ) : (
                <PauseIcon aria-hidden className="fill-current" />
              )}
            </ControlButton>
            <span className="group/volume flex items-center">
              <ControlButton
                label={
                  state.muted
                    ? gt({ context: "verb, turns video sound back on" })`Unmute`
                    : gt({ context: "verb, turns video sound off" })`Mute`
                }
                onClick={player.toggleMuted}
              >
                <VolumeIcon aria-hidden />
              </ControlButton>
              <span
                role="slider"
                tabIndex={0}
                aria-label={gt({ context: "noun, slider that sets how loud a video is" })`Volume`}
                aria-orientation="horizontal"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(shownVolume * 100)}
                style={{ "--media-volume": shownVolume } as CSSProperties}
                className={cn(
                  "relative flex h-7 w-0 cursor-pointer touch-none items-center rounded-sm opacity-0 outline-none transition-[width,opacity,margin] duration-150 focus-visible:mx-1.5 focus-visible:w-14 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-white/80 focus-visible:ring-inset group-hover/volume:mx-1.5 group-hover/volume:w-14 group-hover/volume:opacity-100 @max-xs:hidden",
                  // A drag can leave the hover area; the slider and the bar stay until it ends.
                  settingVolume && "mx-1.5 w-14 opacity-100",
                )}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  setSettingVolume(true);
                  player.setVolume(pointerRatio(event));
                }}
                onPointerMove={(event) => {
                  if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                    player.setVolume(pointerRatio(event));
                  }
                }}
                onPointerUp={() => setSettingVolume(false)}
                onPointerCancel={() => setSettingVolume(false)}
                onLostPointerCapture={() => setSettingVolume(false)}
                onKeyDown={(event) => {
                  if (event.metaKey || event.ctrlKey || event.altKey) return;
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                  event.preventDefault();
                  player.nudgeVolume(event.key === "ArrowRight" ? VOLUME_STEP : -VOLUME_STEP);
                  wake();
                }}
              >
                <span className="relative h-[3px] w-full overflow-hidden rounded-full bg-white/25">
                  <span className="absolute inset-0 origin-left scale-x-[var(--media-volume,0)] bg-white" />
                </span>
              </span>
            </span>
            <span className="ms-1 text-xs tabular-nums text-white/90">
              <span ref={currentTimeRef} />
              <span className="text-white/55 @max-2xs:hidden">
                {" / "}
                {formatMediaTime(state.duration)}
              </span>
            </span>
            <span className="flex-1" />
            <Menu open={rateMenuOpen} onOpenChange={setRateMenuOpen}>
              <MenuTrigger
                render={
                  <Button aria-label={gt`Playback speed`} size="compact" variant="media-action" />
                }
              >
                <span className="tabular-nums">{formatPlaybackRate(state.rate)}</span>
              </MenuTrigger>
              <MenuPopup side="top" align="end" sideOffset={8} width="content">
                <MenuRadioGroup
                  value={String(state.rate)}
                  onValueChange={(value) => {
                    player.setRate(Number(value));
                  }}
                >
                  {PLAYBACK_RATES.map((rate) => (
                    <MenuRadioItem key={rate} value={String(rate)} closeOnClick>
                      {formatPlaybackRate(rate)}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
            {doc.pictureInPictureEnabled ? (
              <span className="flex @max-xs:hidden">
                <ControlButton
                  label={
                    state.pictureInPicture ? gt`Exit picture in picture` : gt`Picture in picture`
                  }
                  onClick={player.togglePictureInPicture}
                >
                  <PictureInPicture2Icon aria-hidden />
                </ControlButton>
              </span>
            ) : null}
            {doc.fullscreenEnabled ? (
              <ControlButton
                label={state.fullscreen ? gt`Exit full screen` : gt`Full screen`}
                onClick={player.toggleFullscreen}
              >
                {state.fullscreen ? <MinimizeIcon aria-hidden /> : <MaximizeIcon aria-hidden />}
              </ControlButton>
            ) : null}
          </span>
        </span>
      </span>
    </PortalContainerContext>
  );
}
