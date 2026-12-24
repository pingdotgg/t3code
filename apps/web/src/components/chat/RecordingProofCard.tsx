import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  formatRecordingProofDuration,
  recordingProofFileName,
  summarizeRecordingProofCheckpoints,
  type RecordingProofCheckpoint,
  type RecordingProofReference,
} from "@t3tools/shared/recordingProof";
import { useGT } from "gt-react";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ClapperboardIcon,
  DownloadIcon,
  Maximize2Icon,
  MonitorIcon,
  PauseIcon,
  PlayIcon,
  SkipBackIcon,
  SkipForwardIcon,
  SmartphoneIcon,
  TriangleAlertIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { prepareVideoFirstFrame } from "~/lib/videoFirstFrame";
import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

const PLAYBACK_RATES = [1, 1.5, 2] as const;

interface ChapterSegment {
  readonly checkpoint: RecordingProofCheckpoint;
  readonly index: number;
  readonly startSec: number;
  readonly endSec: number;
  readonly weight: number;
}

function buildSegments(
  checkpoints: ReadonlyArray<RecordingProofCheckpoint>,
  totalDurationSec: number,
): ReadonlyArray<ChapterSegment> {
  if (checkpoints.length === 0) return [];
  const lastOffsetSec = (checkpoints[checkpoints.length - 1]?.offsetMs ?? 0) / 1000;
  const effectiveDuration = Math.max(totalDurationSec, lastOffsetSec + 1, 1);
  // Each checkpoint's chapter is the stretch leading up to it; the last one runs to the end.
  return checkpoints.map((checkpoint, index) => {
    const startSec =
      index === 0
        ? 0
        : Math.min(effectiveDuration, Math.max(0, checkpoints[index - 1]!.offsetMs / 1000));
    const nextStartSec =
      index + 1 < checkpoints.length
        ? Math.min(effectiveDuration, Math.max(startSec, checkpoint.offsetMs / 1000))
        : effectiveDuration;
    const span = Math.max(0.25, nextStartSec - startSec);
    return {
      checkpoint,
      index,
      startSec,
      endSec: nextStartSec,
      weight: span,
    };
  });
}

function activeSegmentIndexAt(
  segments: ReadonlyArray<ChapterSegment>,
  currentTimeSec: number,
): number {
  if (segments.length === 0) return -1;
  let active = 0;
  for (let i = 0; i < segments.length; i += 1) {
    if (currentTimeSec + 0.08 >= segments[i]!.startSec) {
      active = i;
    } else {
      break;
    }
  }
  return active;
}

function RecordingProofScrubber(props: {
  readonly segments: ReadonlyArray<ChapterSegment>;
  readonly currentTimeSec: number;
  readonly durationSec: number;
  readonly onSeek: (timeSec: number, autoPlay?: boolean) => void;
}) {
  const gt = useGT();
  const { segments, currentTimeSec, durationSec, onSeek } = props;
  const safeDuration = Math.max(durationSec, 0.1);

  if (segments.length === 0) {
    const ratio = Math.min(1, Math.max(0, currentTimeSec / safeDuration));
    return (
      <div
        role="slider"
        tabIndex={0}
        aria-label={gt`Seek recording`}
        aria-valuemin={0}
        aria-valuemax={Math.round(safeDuration)}
        aria-valuenow={Math.round(currentTimeSec)}
        className="group/scrubber relative flex h-4 cursor-pointer items-center rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const nextRatio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
          onSeek(nextRatio * safeDuration);
        }}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 5 : 2;
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            onSeek(Math.max(0, currentTimeSec - step));
          } else if (event.key === "ArrowRight") {
            event.preventDefault();
            onSeek(Math.min(safeDuration, currentTimeSec + step));
          } else if (event.key === "Home") {
            event.preventDefault();
            onSeek(0);
          } else if (event.key === "End") {
            event.preventDefault();
            onSeek(safeDuration);
          }
        }}
      >
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted-foreground/20 transition-[height] group-hover/scrubber:h-2">
          <div
            className="h-full w-full origin-left rounded-full bg-foreground/80"
            style={{ transform: `scaleX(${ratio})` }}
          />
        </div>
      </div>
    );
  }

  const dense = segments.length > 12;

  return (
    <div className={cn("flex h-4 w-full items-center", dense ? "gap-0.5" : "gap-1")}>
      {segments.map((segment) => {
        const span = Math.max(0.05, segment.endSec - segment.startSec);
        const progress = Math.min(1, Math.max(0, (currentTimeSec - segment.startSec) / span));
        const failed = segment.checkpoint.status === "failed";
        const rangeLabel = `${segment.checkpoint.title} · ${formatRecordingProofDuration(segment.startSec)}–${formatRecordingProofDuration(segment.endSec)}`;
        return (
          <SharedTooltipTrigger
            key={`${segment.checkpoint.offsetMs}:${segment.checkpoint.title}`}
            label={rangeLabel}
            render={
              <button
                type="button"
                aria-label={rangeLabel}
                style={{ flexGrow: segment.weight, flexBasis: 0 }}
                className={cn(
                  "group/seg flex h-4 cursor-pointer items-center rounded-sm bg-transparent p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  dense ? "min-w-1" : "min-w-2",
                )}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  const ratio =
                    rect.width > 0
                      ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
                      : 0;
                  onSeek(segment.startSec + ratio * span, true);
                }}
              />
            }
          >
            <span
              className={cn(
                "block h-1.5 w-full overflow-hidden rounded-full transition-[height] group-hover/seg:h-2",
                failed ? "bg-destructive/30" : "bg-muted-foreground/20",
              )}
            >
              <span
                className={cn(
                  "block h-full w-full origin-left rounded-full",
                  failed ? "bg-destructive" : "bg-foreground/80",
                )}
                style={{ transform: `scaleX(${progress})` }}
              />
            </span>
          </SharedTooltipTrigger>
        );
      })}
    </div>
  );
}

function RecordingProofCheckpointList(props: {
  readonly segments: ReadonlyArray<ChapterSegment>;
  readonly activeIndex: number;
  readonly onSelect: (segment: ChapterSegment) => void;
  readonly className?: string;
}) {
  const gt = useGT();
  if (props.segments.length === 0) return null;
  return (
    <div className={cn("flex flex-col gap-0.5", props.className)}>
      {props.segments.map((segment) => {
        const active = segment.index === props.activeIndex;
        const isNext = props.activeIndex >= 0 && segment.index === props.activeIndex + 1;
        const failed = segment.checkpoint.status === "failed";
        const showDetail = Boolean(segment.checkpoint.detail) && (failed || active);
        return (
          <button
            key={`${segment.checkpoint.offsetMs}:${segment.checkpoint.title}`}
            type="button"
            onClick={() => props.onSelect(segment)}
            className={cn(
              "flex w-full cursor-pointer flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              active
                ? "bg-accent/75 text-foreground"
                : "text-muted-foreground hover:bg-accent/40 hover:text-foreground",
            )}
          >
            <span className="flex min-w-0 items-center justify-between gap-2 text-xs">
              <span className="flex min-w-0 items-center gap-1.5">
                {failed ? (
                  <XCircleIcon className="size-3.5 shrink-0 text-destructive" />
                ) : (
                  <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />
                )}
                <span className={cn("truncate", active && "font-medium text-foreground")}>
                  {segment.checkpoint.title}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                {isNext ? (
                  <span className="rounded bg-muted px-1 py-0.5 text-3xs font-medium text-muted-foreground">
                    {gt`Next`}
                  </span>
                ) : null}
                <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                  {formatRecordingProofDuration(segment.checkpoint.offsetMs / 1000)}
                </span>
              </span>
            </span>
            {showDetail ? (
              <span
                className={cn(
                  "pl-5 text-2xs leading-snug",
                  failed ? "text-destructive/90" : "truncate text-muted-foreground",
                )}
              >
                {segment.checkpoint.detail}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

function RecordingProofPlayerSurface(props: {
  readonly src: string | null;
  readonly failed: boolean;
  readonly title: string;
  readonly recordingProof: RecordingProofReference;
  readonly layout: "inline" | "modal";
  readonly initialTimeSec: number;
  readonly autoPlay?: boolean;
  readonly onTimeChange?: (timeSec: number) => void;
  readonly onPlayingChange?: (playing: boolean) => void;
  readonly onMediaError: () => void;
  readonly onDownload: () => void;
  readonly downloading: boolean;
  readonly onOpenModal?: () => void;
}) {
  const gt = useGT();
  const { recordingProof, src, failed, layout, title } = props;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingSeekRef = useRef<number | null>(
    props.initialTimeSec > 0 ? props.initialTimeSec : null,
  );
  const [playing, setPlaying] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(props.initialTimeSec);
  const [durationSec, setDurationSec] = useState(
    recordingProof.durationMs ? recordingProof.durationMs / 1000 : 0,
  );
  const [rateIndex, setRateIndex] = useState(0);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(() =>
    recordingProof.width && recordingProof.height
      ? { width: recordingProof.width, height: recordingProof.height }
      : null,
  );

  const segments = buildSegments(recordingProof.checkpoints, durationSec);
  const activeIndex = activeSegmentIndexAt(segments, currentTimeSec);
  const activeSegment = activeIndex >= 0 ? segments[activeIndex] : undefined;
  const nextSegment =
    activeIndex >= 0 && activeIndex + 1 < segments.length ? segments[activeIndex + 1] : undefined;
  const playbackRate = PLAYBACK_RATES[rateIndex]!;
  const { passedCount, failedCount } = summarizeRecordingProofCheckpoints(
    recordingProof.checkpoints,
  );

  const attachVideo = (video: HTMLVideoElement) => {
    videoRef.current = video;
    const pauseWhenHidden = () => {
      if (document.hidden) video.pause();
    };
    document.addEventListener("visibilitychange", pauseWhenHidden);
    return () => {
      document.removeEventListener("visibilitychange", pauseWhenHidden);
      video.pause();
      if (videoRef.current === video) videoRef.current = null;
      setPlaying(false);
    };
  };

  const seekTo = (timeSec: number, shouldPlay = false) => {
    const video = videoRef.current;
    const clamped = Math.max(0, durationSec > 0 ? Math.min(durationSec, timeSec) : timeSec);
    setCurrentTimeSec(clamped);
    props.onTimeChange?.(clamped);
    if (video && video.readyState >= 1) {
      pendingSeekRef.current = null;
      video.currentTime = clamped;
      if (shouldPlay) void video.play().catch(() => {});
    } else {
      pendingSeekRef.current = clamped;
    }
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused || video.ended) {
      if (video.ended) video.currentTime = 0;
      void video.play().catch(() => {});
    } else {
      video.pause();
    }
  };

  const cycleRate = () => {
    const nextIndex = (rateIndex + 1) % PLAYBACK_RATES.length;
    const nextRate = PLAYBACK_RATES[nextIndex]!;
    setRateIndex(nextIndex);
    if (videoRef.current) videoRef.current.playbackRate = nextRate;
  };

  const jumpChapter = (delta: -1 | 1) => {
    if (segments.length === 0) return;
    const next = Math.min(segments.length - 1, Math.max(0, activeIndex + delta));
    seekTo(segments[next]!.startSec, playing);
  };

  const aspectRatio =
    naturalSize && naturalSize.width > 0 && naturalSize.height > 0
      ? `${naturalSize.width} / ${naturalSize.height}`
      : undefined;

  const mediaColumn = (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <div
        className={cn(
          "relative mx-auto flex w-fit max-w-full items-center justify-center overflow-hidden rounded-lg border border-border/50 bg-muted/25",
          layout === "modal" ? "max-h-[72vh]" : "max-h-[420px]",
        )}
      >
        {failed ? (
          <div className="flex h-44 w-full items-center justify-center gap-1.5 text-xs text-muted-foreground">
            <TriangleAlertIcon className="size-3.5 shrink-0" />
            <span>{gt`Recording unavailable`}</span>
          </div>
        ) : src === null ? (
          <div
            className="h-44 w-full bg-muted/40"
            style={aspectRatio ? { aspectRatio } : undefined}
          />
        ) : (
          <video
            ref={attachVideo}
            src={src}
            aria-label={title}
            playsInline
            preload="metadata"
            style={aspectRatio ? { aspectRatio } : undefined}
            className={cn(
              "block h-auto max-w-full cursor-pointer object-contain",
              layout === "modal" ? "max-h-[72vh]" : "max-h-[420px]",
            )}
            onClick={togglePlay}
            onLoadedMetadata={(event) => {
              const video = event.currentTarget;
              if (Number.isFinite(video.duration) && video.duration > 0) {
                setDurationSec(video.duration);
              }
              if (video.videoWidth > 0 && video.videoHeight > 0) {
                setNaturalSize({ width: video.videoWidth, height: video.videoHeight });
              }
              video.playbackRate = playbackRate;
              if (pendingSeekRef.current !== null) {
                const target = pendingSeekRef.current;
                pendingSeekRef.current = null;
                video.currentTime = target;
              } else {
                prepareVideoFirstFrame(video);
              }
              if (props.autoPlay) {
                void video.play().catch(() => {});
              }
            }}
            onTimeUpdate={(event) => {
              const nextTime = event.currentTarget.currentTime;
              setCurrentTimeSec(nextTime);
              props.onTimeChange?.(nextTime);
            }}
            onSeeked={(event) => {
              const nextTime = event.currentTarget.currentTime;
              setCurrentTimeSec(nextTime);
              props.onTimeChange?.(nextTime);
            }}
            onPlay={() => {
              setPlaying(true);
              props.onPlayingChange?.(true);
            }}
            onPause={() => {
              setPlaying(false);
              props.onPlayingChange?.(false);
            }}
            onEnded={() => {
              setPlaying(false);
              props.onPlayingChange?.(false);
            }}
            onError={props.onMediaError}
          />
        )}
      </div>

      <div className="flex flex-col gap-1">
        <RecordingProofScrubber
          segments={segments}
          currentTimeSec={currentTimeSec}
          durationSec={durationSec}
          onSeek={seekTo}
        />

        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1">
            {segments.length > 1 ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Previous checkpoint`}
                disabled={activeIndex <= 0}
                onClick={() => jumpChapter(-1)}
              >
                <SkipBackIcon className="size-3" />
              </Button>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={playing ? gt`Pause` : gt`Play`}
              disabled={src === null || failed}
              onClick={togglePlay}
            >
              {playing ? <PauseIcon className="size-3.5" /> : <PlayIcon className="size-3.5" />}
            </Button>
            {segments.length > 1 ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Next checkpoint`}
                disabled={activeIndex >= segments.length - 1}
                onClick={() => jumpChapter(1)}
              >
                <SkipForwardIcon className="size-3" />
              </Button>
            ) : null}
            <span className="shrink-0 pl-1 font-mono text-2xs tabular-nums text-muted-foreground">
              {formatRecordingProofDuration(currentTimeSec)} /{" "}
              {formatRecordingProofDuration(durationSec)}
            </span>
            {activeSegment ? (
              <span className="min-w-0 truncate pl-1.5 text-xs font-medium text-foreground">
                {activeSegment.checkpoint.title}
              </span>
            ) : null}
            {nextSegment ? (
              <button
                type="button"
                onClick={() => seekTo(nextSegment.startSec, true)}
                className="hidden min-w-0 shrink cursor-pointer items-center gap-1 truncate rounded bg-transparent px-1 py-0.5 text-2xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:inline-flex"
              >
                <span aria-hidden>→</span>
                <span className="truncate">{nextSegment.checkpoint.title}</span>
              </button>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={gt`Playback speed`}
              onClick={cycleRate}
            >
              {playbackRate}x
            </Button>
            <SharedTooltipTrigger
              label={gt`Download clip`}
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Download clip`}
                  disabled={failed || props.downloading}
                  onClick={props.onDownload}
                />
              }
            >
              <DownloadIcon className="size-3" />
            </SharedTooltipTrigger>
            {layout === "inline" && props.onOpenModal ? (
              <SharedTooltipTrigger
                label={gt`Expand proof playback`}
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Expand proof playback`}
                    onClick={props.onOpenModal}
                  />
                }
              >
                <Maximize2Icon className="size-3" />
              </SharedTooltipTrigger>
            ) : null}
          </div>
        </div>
      </div>

      {layout === "inline" ? (
        <RecordingProofCheckpointList
          segments={segments}
          activeIndex={activeIndex}
          onSelect={(segment) => seekTo(segment.startSec, true)}
        />
      ) : null}
    </div>
  );

  if (layout === "inline") return mediaColumn;

  return (
    <div className="flex max-h-[min(86vh,calc(100vh-140px))] flex-col overflow-hidden rounded-xl bg-background shadow-2xl ring-1 ring-border/70 md:flex-row">
      <div className="min-w-0 flex-1 overflow-y-auto p-4">{mediaColumn}</div>
      {segments.length > 0 ? (
        <div className="flex w-full shrink-0 flex-col border-t border-border/60 bg-muted/20 md:w-76 md:border-t-0 md:border-l">
          <div className="flex flex-col gap-0.5 border-b border-border/60 px-3.5 py-3">
            <span className="truncate text-xs font-medium text-foreground">{title}</span>
            <span className="font-mono text-2xs tabular-nums text-muted-foreground">
              {failedCount > 0 ? gt`${{ failedCount }} failed` : gt`${{ passedCount }} passed`}
              {durationSec > 0 ? ` · ${formatRecordingProofDuration(durationSec)}` : ""}
            </span>
          </div>
          <div className="overflow-y-auto p-2">
            <RecordingProofCheckpointList
              segments={segments}
              activeIndex={activeIndex}
              onSelect={(segment) => seekTo(segment.startSec, true)}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function RecordingProofExpandedBody(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly recordingProof: RecordingProofReference;
  readonly modalOpen: boolean;
  readonly onOpenModal: () => void;
  readonly onCloseModal: () => void;
}) {
  const gt = useGT();
  const { recordingProof, title } = props;
  const firstFailedIndex = recordingProof.checkpoints.findIndex((cp) => cp.status === "failed");
  const defaultTimeSec =
    firstFailedIndex > 0 ? recordingProof.checkpoints[firstFailedIndex - 1]!.offsetMs / 1000 : 0;
  const latestTimeRef = useRef(defaultTimeSec);
  const wasPlayingRef = useRef(false);
  const [handoff, setHandoff] = useState({ timeSec: defaultTimeSec, autoPlay: false });
  const [downloading, setDownloading] = useState(false);

  const fileName = recordingProofFileName(recordingProof.title, recordingProof.mimeType);
  const resource = {
    _tag: "attachment" as const,
    attachmentId: recordingProof.attachmentId,
    fileName,
    mimeType: recordingProof.mimeType,
    disposition: "inline" as const,
  };
  const downloadResource = {
    ...resource,
    disposition: "attachment" as const,
  };
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [mediaFailed, setMediaFailed] = useState(false);
  const retriedRef = useRef(false);
  const assetUrl = useLongLivedAssetUrl(loadedSrc === null ? props.environmentId : null, resource);
  const refreshInline = useAssetUrlRefresh(props.environmentId, resource);
  const prepareDownload = useAssetUrlRefresh(props.environmentId, downloadResource);

  if (loadedSrc === null && assetUrl._tag === "Success") {
    setLoadedSrc(assetUrl.url);
  }
  const src = loadedSrc;
  const failed = mediaFailed || (loadedSrc === null && assetUrl._tag === "Failure");

  const handleMediaError = () => {
    if (retriedRef.current) {
      setMediaFailed(true);
      return;
    }
    retriedRef.current = true;
    void refreshInline()
      .then((nextUrl) => {
        if (nextUrl) {
          setLoadedSrc(nextUrl);
        } else {
          setMediaFailed(true);
        }
      })
      .catch(() => setMediaFailed(true));
  };

  const handleDownload = () => {
    if (downloading) return;
    setDownloading(true);
    void prepareDownload()
      .then((url) => {
        if (!url) {
          toastManager.add({
            type: "error",
            title: gt`Could not download recording`,
          });
          return;
        }
        const link = document.createElement("a");
        link.href = url;
        link.rel = "noopener noreferrer";
        link.download = fileName;
        link.click();
      })
      .catch(() => {
        toastManager.add({
          type: "error",
          title: gt`Could not download recording`,
        });
      })
      .finally(() => setDownloading(false));
  };

  const openModal = () => {
    setHandoff({ timeSec: latestTimeRef.current, autoPlay: wasPlayingRef.current });
    props.onOpenModal();
  };

  const closeModal = () => {
    setHandoff({ timeSec: latestTimeRef.current, autoPlay: wasPlayingRef.current });
    props.onCloseModal();
  };

  return (
    <>
      {!props.modalOpen ? (
        <div className="border-t border-border/50 px-3 pt-2.5 pb-3">
          <RecordingProofPlayerSurface
            src={src}
            failed={failed}
            title={title}
            recordingProof={recordingProof}
            layout="inline"
            initialTimeSec={handoff.timeSec}
            autoPlay={handoff.autoPlay}
            onTimeChange={(timeSec) => {
              latestTimeRef.current = timeSec;
            }}
            onPlayingChange={(nextPlaying) => {
              wasPlayingRef.current = nextPlaying;
            }}
            onMediaError={handleMediaError}
            onDownload={handleDownload}
            downloading={downloading}
            onOpenModal={openModal}
          />
        </div>
      ) : null}

      {props.modalOpen ? (
        <Dialog open onOpenChange={(open) => !open && closeModal()}>
          <DialogPopup
            variant="media"
            showCloseButton={false}
            bottomStickOnMobile={false}
            className="row-start-1"
          >
            <DialogTitle className="sr-only">{title}</DialogTitle>
            <div className="relative w-[min(94vw,1160px)]">
              <Button
                aria-label={gt`Close`}
                size="icon-xs"
                variant="media-close"
                className="absolute right-0 -top-10 z-20"
                onClick={closeModal}
              >
                <XIcon />
              </Button>
              <RecordingProofPlayerSurface
                src={src}
                failed={failed}
                title={title}
                recordingProof={recordingProof}
                layout="modal"
                initialTimeSec={handoff.timeSec}
                autoPlay={handoff.autoPlay}
                onTimeChange={(timeSec) => {
                  latestTimeRef.current = timeSec;
                }}
                onPlayingChange={(nextPlaying) => {
                  wasPlayingRef.current = nextPlaying;
                }}
                onMediaError={handleMediaError}
                onDownload={handleDownload}
                downloading={downloading}
              />
            </div>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}

export function RecordingProofCard(props: {
  readonly environmentId: EnvironmentId;
  readonly recordingProof: RecordingProofReference;
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
}) {
  const gt = useGT();
  const { recordingProof, onFullscreenChange } = props;
  const [expanded, setExpanded] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);

  const title =
    recordingProof.title ??
    (recordingProof.surface === "computer"
      ? gt`Computer recording`
      : recordingProof.surface === "device"
        ? gt`Device recording`
        : gt`Browser recording`);
  const SurfaceIcon =
    recordingProof.surface === "computer"
      ? MonitorIcon
      : recordingProof.surface === "device"
        ? SmartphoneIcon
        : ClapperboardIcon;
  const { totalCount, passedCount, failedCount } = summarizeRecordingProofCheckpoints(
    recordingProof.checkpoints,
  );
  const durationLabel =
    recordingProof.durationMs !== undefined && recordingProof.durationMs > 0
      ? formatRecordingProofDuration(recordingProof.durationMs / 1000)
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the parent timeline follow pin while the proof lightbox is open and releases it on close or unmount
  useEffect(() => {
    if (!modalOpen) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [modalOpen, onFullscreenChange]);

  return (
    <div className="min-w-0 overflow-hidden rounded-xl border border-border/70 bg-card/70">
      <div className="flex min-w-0 items-center gap-1.5 px-3 py-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 rounded-md bg-transparent p-0 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-center gap-2">
            <SurfaceIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate text-xs font-medium text-foreground">{title}</span>
          </span>
          <span className="flex shrink-0 items-center gap-2 text-2xs tabular-nums">
            {failedCount > 0 ? (
              <span className="inline-flex items-center gap-1 font-medium text-destructive">
                <XCircleIcon className="size-3 shrink-0" />
                {passedCount > 0
                  ? gt`${{ passedCount }}/${{ totalCount }} · ${{ failedCount }} failed`
                  : gt`${{ failedCount }} failed`}
              </span>
            ) : passedCount > 0 ? (
              <span className="inline-flex items-center gap-1 text-success">
                <CheckCircle2Icon className="size-3 shrink-0" />
                {gt`${{ passedCount }} passed`}
              </span>
            ) : null}
            {durationLabel ? (
              <span className="font-mono text-muted-foreground">{durationLabel}</span>
            ) : null}
            <ChevronDownIcon
              className={cn(
                "size-3.5 text-muted-foreground transition-transform duration-150",
                expanded && "rotate-180",
              )}
            />
          </span>
        </button>

        <SharedTooltipTrigger
          label={gt`Expand proof playback`}
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Expand proof playback`}
              onClick={() => setModalOpen(true)}
            />
          }
        >
          <Maximize2Icon className="size-3" />
        </SharedTooltipTrigger>
      </div>

      {expanded || modalOpen ? (
        <RecordingProofExpandedBody
          environmentId={props.environmentId}
          title={title}
          recordingProof={recordingProof}
          modalOpen={modalOpen}
          onOpenModal={() => setModalOpen(true)}
          onCloseModal={() => setModalOpen(false)}
        />
      ) : null}
    </div>
  );
}
