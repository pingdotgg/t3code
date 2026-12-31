import { parseUrl } from "@t3tools/shared/url";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { AudioLinesIcon, PlayIcon, RotateCwIcon, TriangleAlertIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useState, type CSSProperties } from "react";

import { observeIntersection } from "../../lib/observeIntersection";
import { cn } from "../../lib/utils";
import { prepareVideoFirstFrame } from "../../lib/videoFirstFrame";
import { focusFullscreenVideo } from "../../lib/videoFullscreenFocus";
import { Button } from "../ui/button";
import { OpenMediaLink } from "./OpenMediaLink";
import { MediaActions, type MediaActionSource } from "./MediaActions";

interface MediaVideoPlayerProps {
  readonly src: string | null;
  readonly label: string;
  readonly sourceFailed?: boolean | undefined;
  readonly unavailableDetail?: string | undefined;
  readonly originalUrl?: string | undefined;
  readonly revision?: string | null | undefined;
  readonly preload?: "visible" | "metadata" | undefined;
  readonly autoPlay?: boolean | undefined;
  readonly onOpen?: (() => void) | undefined;
  readonly className?: string | undefined;
  readonly videoClassName?: string | undefined;
  readonly stateClassName?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly copyMarkdown?: string | undefined;
  readonly onNaturalDimensions?:
    | ((dimensions: { readonly width: number; readonly height: number }) => void)
    | undefined;
  readonly onRetry?: (() => Promise<unknown>) | undefined;
  readonly actionsSource?: MediaActionSource | undefined;
}

export function MediaVideoPlayer({
  src: latestSrc,
  label,
  sourceFailed = false,
  unavailableDetail,
  originalUrl,
  revision = null,
  preload = "visible",
  autoPlay = false,
  onOpen,
  className,
  videoClassName,
  stateClassName,
  style,
  copyMarkdown,
  onNaturalDimensions,
  onRetry,
  actionsSource,
}: MediaVideoPlayerProps) {
  const gt = useGT();
  const [playbackSource, setPlaybackSource] = useState<{
    src: string;
    revision: string | null;
  } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [noCorsSrc, setNoCorsSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [audioOnlySrc, setAudioOnlySrc] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [preloadedSrc, setPreloadedSrc] = useState<string | null>(null);
  const src = playbackSource?.src ?? latestSrc;
  const sourceRevision = playbackSource === null ? revision : playbackSource.revision;
  const requestCors =
    src !== noCorsSrc &&
    src !== null &&
    /^https?:/i.test(src) &&
    parseUrl(src)?.origin !== window.location.origin;
  const failed = src !== null ? failedSrc === src : sourceFailed;
  const audioOnly = !onOpen && !failed && src !== null && audioOnlySrc === src;
  const preloaded = preloadedSrc === src || typeof IntersectionObserver === "undefined";

  // Re-signing must not reload a loaded source. Changed files load once playback pauses.
  if (
    playbackSource !== null &&
    playbackSource.revision !== revision &&
    (latestSrc !== null || sourceFailed) &&
    !playing
  ) {
    setPlaybackSource(
      revision !== null && latestSrc !== null ? { src: latestSrc, revision } : null,
    );
  }

  // Retry and failure remount the element, so its listeners live and die with it.
  const attachVideo = (video: HTMLVideoElement) => {
    // A thread pop-out has its own document.
    const document = video.ownerDocument;
    const pauseWhenHidden = () => {
      // Native fullscreen and picture-in-picture show this video while its page is hidden.
      const shownOutsidePage =
        document.pictureInPictureElement === video ||
        document.fullscreenElement?.contains(video) ||
        ("webkitDisplayingFullscreen" in video && video.webkitDisplayingFullscreen === true);
      if (document.hidden && !shownOutsidePage) video.pause();
    };
    const onFullscreenChange = () => {
      pauseWhenHidden();
      focusFullscreenVideo(video);
    };
    // Chromium's "Back to tab" leaves picture-in-picture just before the tab counts as visible.
    let leaveTimer: ReturnType<typeof setTimeout> | undefined;
    const pauseIfStillHidden = () => {
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(pauseWhenHidden, 500);
    };
    document.addEventListener("visibilitychange", pauseWhenHidden);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    video.addEventListener("webkitendfullscreen", pauseWhenHidden);
    video.addEventListener("leavepictureinpicture", pauseIfStillHidden);
    return () => {
      document.removeEventListener("visibilitychange", pauseWhenHidden);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      video.removeEventListener("webkitendfullscreen", pauseWhenHidden);
      video.removeEventListener("leavepictureinpicture", pauseIfStillHidden);
      clearTimeout(leaveTimer);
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
    if (src === null || failed || preload === "metadata" || preloaded) return;
    return observeIntersection(
      player,
      (entry) => {
        if (entry.isIntersecting) setPreloadedSrc(src);
      },
      { rootMargin: "200px" },
    );
  };

  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    const result = await settlePromise(async () => {
      await onRetry?.();
    });
    if (AsyncResult.isSuccess(result)) {
      setPlaybackSource(null);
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
      className={cn("relative inline-block align-middle", className, audioOnly && "flex-col gap-2")}
      style={style}
      data-markdown-copy={copyMarkdown}
    >
      {audioOnly ? (
        <span
          role="status"
          data-thread-find-ignore
          className="flex flex-wrap items-center justify-center gap-2 text-sm text-muted-foreground"
        >
          <span className="inline-flex items-center gap-1.5">
            <AudioLinesIcon aria-hidden className="size-4 shrink-0" />
            <T>Audio only in this player</T>
          </span>
          <OpenMediaLink originalUrl={originalUrl} src={latestSrc ?? src} fileName={label} />
        </span>
      ) : null}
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
            <OpenMediaLink originalUrl={originalUrl} src={latestSrc ?? src} fileName={label} />
          </span>
        </span>
      ) : src !== null && !failed ? (
        <video
          key={`${loadAttempt}:${requestCors}`}
          ref={attachVideo}
          crossOrigin={requestCors ? "anonymous" : undefined}
          src={src}
          aria-label={label || gt`Video preview`}
          aria-hidden={onOpen ? true : undefined}
          autoPlay={onOpen ? false : autoPlay}
          controls={!onOpen}
          muted={onOpen ? true : undefined}
          playsInline
          preload={preload === "metadata" || preloaded ? "metadata" : "none"}
          className={cn(
            "aspect-video max-h-full w-full bg-black object-contain",
            onOpen && "pointer-events-none",
            videoClassName,
            audioOnly && "aspect-auto h-16 w-full max-w-md bg-transparent",
          )}
          style={style}
          onLoadedMetadata={(event) => {
            const video = event.currentTarget;
            // Chromium can play just the audio of an unsupported video without firing an error.
            setAudioOnlySrc(video.videoWidth === 0 && video.videoHeight === 0 ? src : null);
            prepareVideoFirstFrame(video);
            if (video.videoWidth > 0 && video.videoHeight > 0) {
              onNaturalDimensions?.({ width: video.videoWidth, height: video.videoHeight });
            }
            if (sourceRevision !== null) setPlaybackSource({ src, revision: sourceRevision });
          }}
          onResize={(event) => {
            if (event.currentTarget.videoWidth > 0) setAudioOnlySrc(null);
          }}
          onPlay={() => {
            setPlaying(true);
            setPlaybackSource({ src, revision: sourceRevision });
          }}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onError={() => {
            setAudioOnlySrc(null);
            // External hosts can allow playback without allowing canvas access.
            if (requestCors && !actionsSource?.asset) {
              setNoCorsSrc(src);
              return;
            }
            setPlaying(false);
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
