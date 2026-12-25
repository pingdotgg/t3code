import { useAtomValue } from "@effect/atom-react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import {
  makeVideoPlaybackStatusAtom,
  type VideoPlayback,
} from "@t3tools/client-runtime/state/video-playback";
import { VIDEO_SAVE_ORIGINAL_PARAM } from "@t3tools/shared/video";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { PlayIcon, RotateCwIcon, TriangleAlertIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useState, type CSSProperties } from "react";

import { observeIntersection } from "../../lib/observeIntersection";
import { cn } from "../../lib/utils";
import { prepareVideoFirstFrame } from "../../lib/videoFirstFrame";
import { Button } from "../ui/button";
import { OpenMediaLink } from "./OpenMediaLink";
import { MediaActions, type MediaActionSource } from "./MediaActions";

const videoPlaybackStatusAtom = makeVideoPlaybackStatusAtom((url, options) => fetch(url, options));

interface PlaybackSource {
  readonly src: string;
  readonly revision: string | null;
  /** Whether `src` is the smaller copy. */
  readonly copy: boolean;
  /** Set until `src` has loaded, when it takes over from another source of the same video. */
  readonly takeover?: {
    /** The box to hold: a video without metadata falls back to the browser's default size. */
    readonly size: ElementSize | null;
    readonly position: PlaybackPosition | null;
  };
}

interface ElementSize {
  readonly width: number;
  readonly height: number;
}

interface PlaybackPosition {
  readonly time: number;
  readonly rate: number;
  readonly play: boolean;
}

const elementSize = ({ offsetWidth, offsetHeight }: HTMLVideoElement): ElementSize => ({
  width: offsetWidth,
  height: offsetHeight,
});

const isBuffered = ({ buffered, currentTime }: HTMLVideoElement) =>
  Array.from({ length: buffered.length }, (_, index) => index).some(
    (index) => buffered.start(index) <= currentTime && buffered.end(index) > currentTime + 0.5,
  );

/** The same address as `src` in the smaller copy, media fragment included. */
const copySource = (playbackUrl: string, src: string | null) =>
  `${playbackUrl}?${VIDEO_SAVE_ORIGINAL_PARAM}${/#.*$/.exec(src ?? "")?.[0] ?? ""}`;

interface MediaVideoPlayerProps {
  readonly src: string | null;
  /** The asset's `playback`: a smaller copy to play in place of `src` once it is ready. */
  readonly playback?: VideoPlayback | undefined;
  readonly label: string;
  readonly sourceFailed?: boolean | undefined;
  readonly unavailableDetail?: string | undefined;
  readonly originalUrl?: string | undefined;
  /** Undefined while unknown, as when the connection drops: the loaded source then stays. */
  readonly revision?: string | null | undefined;
  readonly preload?: "visible" | "metadata" | undefined;
  readonly autoPlay?: boolean | undefined;
  readonly onOpen?: (() => void) | undefined;
  readonly className?: string | undefined;
  readonly videoClassName?: string | undefined;
  readonly stateClassName?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly copyMarkdown?: string | undefined;
  readonly onRetry?: (() => Promise<unknown>) | undefined;
  readonly actionsSource?: MediaActionSource | undefined;
}

export function MediaVideoPlayer({
  src: originalSrc,
  playback,
  label,
  sourceFailed = false,
  unavailableDetail,
  originalUrl,
  revision: latestRevision,
  preload = "visible",
  autoPlay = false,
  onOpen,
  className,
  videoClassName,
  stateClassName,
  style,
  copyMarkdown,
  onRetry,
  actionsSource,
}: MediaVideoPlayerProps) {
  const gt = useGT();
  const [playbackSource, setPlaybackSource] = useState<PlaybackSource | null>(null);
  const [playing, setPlaying] = useState(false);
  /** Whether the user has played or moved through the loaded source. */
  const [touched, setTouched] = useState(false);
  /** Set while playback waits for data. */
  const [stall, setStall] = useState<PlaybackPosition | null>(null);
  const [size, setSize] = useState<ElementSize | null>(null);
  const [failedCopy, setFailedCopy] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [preloadedSrc, setPreloadedSrc] = useState<string | null>(null);
  const preloaded =
    preload === "metadata" ||
    (preloadedSrc !== null && preloadedSrc === originalSrc) ||
    typeof IntersectionObserver === "undefined";
  const copyStatus = useAtomValue(
    videoPlaybackStatusAtom(preloaded && originalSrc !== null ? playback : null),
  );
  const copySrc = playback === undefined ? null : copySource(playback.url, originalSrc);
  const readyCopySrc = copyStatus === "ready" && copySrc !== failedCopy ? copySrc : null;
  const latestSrc = readyCopySrc ?? originalSrc;
  const checkingCopy = copyStatus === "checking" && playbackSource === null;
  const src = playbackSource?.src ?? latestSrc;
  const revision =
    latestRevision === undefined ? (playbackSource?.revision ?? null) : latestRevision;
  const sourceRevision = playbackSource === null ? revision : playbackSource.revision;
  const failed = src !== null ? failedSrc === src : sourceFailed;

  // Re-signing must not reload a loaded source. Changed files load once playback pauses.
  if (
    playbackSource !== null &&
    playbackSource.revision !== revision &&
    (latestSrc !== null || sourceFailed) &&
    !playing
  ) {
    setPlaybackSource(
      revision !== null && latestSrc !== null
        ? { src: latestSrc, revision, copy: latestSrc === readyCopySrc }
        : null,
    );
    setTouched(false);
  } else if (
    // Loading a source interrupts playback, so the copy takes over before the first play or once
    // playback has stopped to buffer anyway.
    playbackSource !== null &&
    playbackSource.revision === revision &&
    !playbackSource.copy &&
    readyCopySrc !== null &&
    (!touched || stall !== null)
  ) {
    setPlaybackSource({
      src: readyCopySrc,
      revision: playbackSource.revision,
      copy: true,
      takeover: { size, position: stall },
    });
    setStall(null);
  }

  // Retry and failure remount the element, so its listeners live and die with it.
  const attachVideo = (video: HTMLVideoElement) => {
    const pauseWhenHidden = () => {
      // Native fullscreen can hide the inline page while this video is still visible.
      const fullscreen =
        document.fullscreenElement?.contains(video) ||
        ("webkitDisplayingFullscreen" in video && video.webkitDisplayingFullscreen === true);
      if (document.hidden && !fullscreen) video.pause();
    };
    document.addEventListener("visibilitychange", pauseWhenHidden);
    document.addEventListener("fullscreenchange", pauseWhenHidden);
    video.addEventListener("webkitendfullscreen", pauseWhenHidden);
    return () => {
      document.removeEventListener("visibilitychange", pauseWhenHidden);
      document.removeEventListener("fullscreenchange", pauseWhenHidden);
      video.removeEventListener("webkitendfullscreen", pauseWhenHidden);
      video.pause();
      // Pausing leaves the download open. React can reattach the ref in the same commit.
      queueMicrotask(() => {
        if (video.isConnected) return;
        video.removeAttribute("src");
        video.load();
      });
      // A detached element's pause event never reaches onPause.
      setPlaying(false);
    };
  };

  // On the wrapper, not the video: re-running the video's ref callback would pause playback.
  const observePreload = (player: HTMLSpanElement) => {
    if (originalSrc === null || failed || preloaded) return;
    return observeIntersection(
      player,
      (entry) => {
        if (entry.isIntersecting) setPreloadedSrc(originalSrc);
      },
      { rootMargin: "200px" },
    );
  };

  const takeover = playbackSource?.takeover;
  const pinSource = (loaded: boolean) => {
    if (src === null) return;
    setPlaybackSource({
      src,
      revision: sourceRevision,
      // The loaded copy's URL differs from `copySrc` once it is re-signed.
      copy: playbackSource?.copy ?? src === copySrc,
      // Playing before `src` has loaded must not lose the place it takes over at.
      ...(takeover && !loaded ? { takeover } : {}),
    });
  };

  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    const result = await settlePromise(async () => {
      await onRetry?.();
    });
    if (AsyncResult.isSuccess(result)) {
      setPlaybackSource(null);
      setTouched(false);
      setFailedCopy(null);
      setFailedSrc(null);
      setLoadAttempt((current) => current + 1);
    } else {
      setFailedSrc(src);
    }
    setRetrying(false);
  };

  const player = (
    <span
      ref={observePreload}
      className={cn("relative inline-block align-middle", className)}
      style={style}
      data-markdown-copy={copyMarkdown}
    >
      {failed && !onOpen ? (
        <span
          role="alert"
          className={cn(
            "flex aspect-video max-h-full w-full flex-col items-center justify-center gap-3 rounded-lg border border-border/40 bg-muted/40 p-4 text-center text-sm text-muted-foreground",
            stateClassName,
          )}
        >
          <span data-thread-find-ignore className="inline-flex items-center gap-1.5">
            <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
            {[gt`Video unavailable`, label, unavailableDetail].filter(Boolean).join(" · ")}
          </span>
          <span className="flex flex-wrap items-center justify-center gap-2">
            {latestSrc !== null || onRetry ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={retrying}
                onClick={() => void retry()}
              >
                <RotateCwIcon />
                {retrying ? gt`Retrying…` : gt`Retry video`}
              </Button>
            ) : null}
            <OpenMediaLink originalUrl={originalUrl} src={originalSrc ?? src} fileName={label} />
          </span>
        </span>
      ) : src !== null && !failed ? (
        <video
          key={loadAttempt}
          ref={attachVideo}
          // Autoplay would start the original before the host says whether its copy is ready.
          src={checkingCopy && autoPlay ? undefined : src}
          aria-label={label || gt`Video preview`}
          aria-hidden={onOpen ? true : undefined}
          autoPlay={onOpen ? false : autoPlay}
          controls={!onOpen}
          muted={onOpen ? true : undefined}
          playsInline
          preload={preloaded && !checkingCopy ? "metadata" : "none"}
          className={cn(
            "aspect-video max-h-full w-full bg-black object-contain",
            onOpen && "pointer-events-none",
            videoClassName,
          )}
          style={{ ...style, ...takeover?.size }}
          onLoadedMetadata={(event) => {
            const video = event.currentTarget;
            const position = takeover?.position;
            if (position) {
              // Loading a source rewinds the element, pauses it and resets its speed.
              video.currentTime = position.time;
              video.playbackRate = position.rate;
              if (position.play && !document.hidden) void video.play().catch(() => undefined);
            } else {
              prepareVideoFirstFrame(video);
            }
            setSize(elementSize(video));
            if (sourceRevision !== null || takeover) pinSource(true);
          }}
          onPlay={() => {
            setPlaying(true);
            setTouched(true);
            pinSource(false);
          }}
          onSeeking={(event) => {
            const time = event.currentTarget.currentTime;
            setStall((current) => (current === null ? null : { ...current, time }));
            if (time === 0) return;
            setTouched(true);
            pinSource(false);
          }}
          onWaiting={(event) => {
            const video = event.currentTarget;
            // A seek within what is loaded also waits, but only for the decoder.
            if (video.paused || takeover || isBuffered(video)) return;
            setSize(elementSize(video));
            setStall({ time: video.currentTime, rate: video.playbackRate, play: true });
          }}
          onRateChange={(event) => {
            const rate = event.currentTarget.playbackRate;
            setStall((current) => (current === null ? null : { ...current, rate }));
          }}
          onPlaying={() => setStall(null)}
          onPause={() => {
            setPlaying(false);
            setStall(null);
          }}
          onEnded={() => setPlaying(false)}
          onError={(event) => {
            setPlaying(false);
            setStall(null);
            if (src === copySrc || playbackSource?.copy) {
              const { currentTime: time, playbackRate: rate } = event.currentTarget;
              // Until the copy has loaded, the element itself is back at the start.
              const position = takeover?.position ?? { time, rate, play: playing };
              setFailedCopy(src);
              setPlaybackSource(
                touched && originalSrc !== null
                  ? {
                      src: originalSrc,
                      revision: sourceRevision,
                      copy: false,
                      takeover: {
                        size: elementSize(event.currentTarget),
                        position,
                      },
                    }
                  : null,
              );
              return;
            }
            setPlaybackSource(null);
            if (latestSrc === null || src === latestSrc) setFailedSrc(src);
          }}
        />
      ) : (
        <span
          role="status"
          aria-label={failed ? gt`Video preview unavailable` : gt`Loading video`}
          className={cn("block aspect-video w-full rounded-lg bg-muted/60", stateClassName)}
          style={style}
        />
      )}
      {onOpen ? (
        <button
          type="button"
          aria-label={label ? gt`Play ${{ name: label }}` : gt`Play video`}
          onClick={onOpen}
          className="absolute inset-0 flex cursor-pointer items-center justify-center rounded-lg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          <span className="flex size-8 items-center justify-center rounded-full bg-black/50 text-white">
            <PlayIcon aria-hidden className="size-4 fill-current" />
          </span>
        </button>
      ) : null}
    </span>
  );
  return actionsSource ? <MediaActions source={actionsSource}>{player}</MediaActions> : player;
}
