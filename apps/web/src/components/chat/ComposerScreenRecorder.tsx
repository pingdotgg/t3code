import type { DesktopRecordingSource } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  AppWindowIcon,
  ChevronDownIcon,
  FileTextIcon,
  MicIcon,
  MonitorIcon,
  SearchIcon,
  SquareIcon,
  VideoIcon,
  Volume2Icon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import {
  createRecordingDictation,
  observeDictationIdle,
  type RecordingDictation,
  recordingDictationAction,
} from "~/screenRecording/recordingDictation";
import {
  chooseRecordingSource,
  mergeRecordingSourceOrder,
  RECORDING_QUICK_PICKS,
} from "~/screenRecording/recordingSourceOrder";
import {
  type ActiveScreenRecording,
  type ScreenRecordingAutoStop,
  startScreenRecording,
} from "~/screenRecording/screenRecorder";
import {
  type SystemAudioDestination,
  systemAudioTranscriptFile,
  transcribeSystemAudio,
} from "~/screenRecording/systemAudioTranscript";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { composerFloatingLayerProps } from "./composerEventScope";
import { pendingDraftWork } from "./pendingDraftWork";

type SourceKind = DesktopRecordingSource["kind"];

// Kept for the page's lifetime so the picker reopens where it was left, in every chat.
const memory = {
  kind: "screen" as SourceKind,
  order: { screen: [] as string[], window: [] as string[] },
  microphone: true,
  systemAudio: false,
  transcribeSystemAudio: false,
};

type Phase = "idle" | "starting" | "recording" | "finishing";

// Only `stop`: the recorder never cancels a dictation, so spoken words are never dropped.
type BoundDictation = { readonly stop: () => Promise<void> };

/** One recording and the draft it belongs to. */
interface RecordingRun {
  readonly draftKey: string;
  active: ActiveScreenRecording | null;
  /** Present only when this recording started the dictation; `owner` says whether it still owns it. */
  dictation: {
    readonly bound: BoundDictation;
    readonly owner: RecordingDictation;
    readonly start: AbortController;
    /** Settles when the start call returns. */
    readonly started: Promise<void>;
  } | null;
  transcription: AbortController | null;
  /** The destination, consent grant and options at the start; buffered audio never follows a later choice. */
  readonly systemTranscript: {
    readonly destination: SystemAudioDestination;
    readonly options: Parameters<typeof transcribeSystemAudio>[0]["options"];
  } | null;
  discarded: boolean;
}

export interface ComposerScreenRecorderProps {
  readonly disabled: boolean;
  readonly maxBytes: number;
  /** The draft that receives the clip; switching drafts discards a recording in progress. */
  readonly draftKey: string;
  /** Keeps the composer footer mounted while a recording runs. */
  readonly onActiveChange: (active: boolean) => void;
  /** The composer's own dictation, so the spoken words land in the draft as usual. */
  readonly dictation: {
    readonly available: boolean;
    /** False while a dictation runs; a failed one counts as idle. The recorder leaves running dictation alone. */
    readonly idle: boolean;
    /** Aborting `signal` cancels only this start, so a dictation the user starts meanwhile is unaffected. */
    readonly start: (options: { readonly signal: AbortSignal }) => Promise<void>;
    /** Keeps control of this draft's recording even if the editor moves to another draft. */
    readonly bindRecording: () => BoundDictation;
  };
  readonly onAttach: (files: File[]) => Promise<unknown>;
}

function formatElapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function SourceIcon({
  source,
  className,
}: {
  source: DesktopRecordingSource | undefined;
  className?: string;
}) {
  if (source?.appIconDataUrl) {
    return <img alt="" src={source.appIconDataUrl} className={cn("size-4 shrink-0", className)} />;
  }
  const Icon = source?.kind === "window" ? AppWindowIcon : MonitorIcon;
  return <Icon className={cn("size-4 shrink-0 text-muted-foreground", className)} />;
}

function AudioRow({
  icon,
  label,
  detail,
  checked,
  dimmed = false,
  disabled = false,
  onToggle,
}: {
  icon: ReactNode;
  label: ReactNode;
  detail?: ReactNode;
  checked: boolean;
  dimmed?: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <label
      className={cn(
        "flex min-h-8 cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-1 text-sm hover:bg-accent/60 has-disabled:cursor-not-allowed",
        dimmed && "text-muted-foreground",
      )}
    >
      <span className="text-muted-foreground [&_svg]:size-4">{icon}</span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate font-medium">{label}</span>
        {detail ? (
          <span className="truncate font-normal text-muted-foreground text-xs">{detail}</span>
        ) : null}
      </span>
      <span className="ms-auto flex">
        <Switch size="sm" checked={checked} disabled={disabled} onCheckedChange={onToggle} />
      </span>
    </label>
  );
}

export function ComposerScreenRecorder(props: ComposerScreenRecorderProps) {
  const gt = useGT();
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.screenRecording;
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState(memory.kind);
  const [order, setOrder] = useState(memory.order);
  const [sources, setSources] = useState<ReadonlyMap<string, DesktopRecordingSource> | null>(null);
  const [thumbnails, setThumbnails] = useState<ReadonlyMap<string, string>>(new Map());
  const [listOpen, setListOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [microphone, setMicrophone] = useState(memory.microphone);
  const [systemAudio, setSystemAudio] = useState(memory.systemAudio);
  const [transcribePreference, setTranscribePreference] = useState(memory.transcribeSystemAudio);
  const [phase, setPhase] = useState<Phase>("idle");
  const [startedAt, setStartedAt] = useState(0);
  const [now, setNow] = useState(0);
  const runRef = useRef<RecordingRun | null>(null);
  const finishRef = useRef<(() => void) | null>(null);
  const listRequestRef = useRef(0);
  const voiceDestination = useVoiceTranscriptionDestination();
  const clientSettings = useClientSettings();
  const transcriptionDestination =
    voiceDestination.prepared && voiceDestination.grantId
      ? {
          prepared: voiceDestination.prepared,
          grantId: voiceDestination.grantId,
          cloudProvider: voiceDestination.cloudProvider,
          cloudModel: voiceDestination.cloudModel,
        }
      : null;

  // Chromium captures system output as loopback on Windows only.
  const systemAudioSupported = window.desktopBridge?.getClientPlatform() === "win32";
  const canTranscribe = transcriptionDestination !== null;
  const transcribe = systemAudioSupported && systemAudio && transcribePreference && canTranscribe;
  const ids = order[kind];
  const current = sources?.get(ids[0] ?? "");

  const dictationIdleRef = useRef(props.dictation.idle);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- capture finishes asynchronously and must see whether dictation is idle now; the recording also stops owning its dictation once that goes idle
  useEffect(() => {
    dictationIdleRef.current = props.dictation.idle;
    const run = runRef.current;
    // Switching drafts reports idle for the new draft; only the run's own draft can end its dictation.
    if (run?.dictation && run.draftKey === props.draftKey) {
      observeDictationIdle(run.dictation.owner, props.dictation.idle);
    }
  }, [props.dictation.idle, props.draftKey]);

  const changePhase = (next: Phase) => {
    setPhase(next);
    props.onActiveChange(next !== "idle");
  };

  // The signal stops a start still waiting on a status refresh. Microphone preparation does not
  // read it, so a dictation that starts anyway is stopped once its start returns.
  const cancelPendingStart = (dictation: NonNullable<RecordingRun["dictation"]>) => {
    dictation.start.abort();
    void dictation.started.then(() => dictation.bound.stop()).catch(() => undefined);
  };

  // Ends a run without attaching its clip or system transcript. Its dictation is stopped, never cancelled, so spoken words stay in their draft.
  const abandon = (run: RecordingRun) => {
    run.discarded = true;
    run.transcription?.abort();
    run.active?.cancel();
    run.active = null;
    const dictation = run.dictation;
    run.dictation = null;
    if (dictation) {
      const action = recordingDictationAction(dictation.owner);
      // A start still preparing would open the microphone later, so it is cancelled.
      if (action === "cancel-start") cancelPendingStart(dictation);
      else if (action === "end-session") void dictation.bound.stop().catch(() => undefined);
    }
    if (runRef.current === run) runRef.current = null;
    finishRef.current = null;
  };

  const discardedNotice = () =>
    toastManager.add({
      type: "info",
      title: gt`The recording was discarded because the chat changed.`,
    });

  const abandonOnUnmount = useEffectEvent(() => {
    const run = runRef.current;
    if (run) {
      abandon(run);
      // Opening another chat remounts the composer; say why the recording is gone.
      discardedNotice();
    }
    props.onActiveChange(false);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a recording cannot outlive the composer that will receive it
  useEffect(() => () => abandonOnUnmount(), []);

  const abandonForOtherDraft = useEffectEvent((draftKey: string) => {
    const run = runRef.current;
    if (!run || run.draftKey === draftKey) return;
    abandon(run);
    changePhase("idle");
    discardedNotice();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a recording belongs to the draft that started it; another draft must never receive it
  useEffect(() => abandonForOtherDraft(props.draftKey), [props.draftKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks the elapsed time shown while recording
  useEffect(() => {
    if (phase !== "recording") return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [phase]);

  const remember = (next: Partial<typeof memory>) => Object.assign(memory, next);

  const requestThumbnails = (
    visible: ReadonlyArray<string>,
    known: ReadonlyMap<string, string>,
  ) => {
    if (!bridge) return;
    const missing = visible.filter((id) => !known.has(id)).slice(0, 12);
    if (missing.length === 0) return;
    const request = listRequestRef.current;
    void bridge
      .listSources({ thumbnailIds: missing })
      .then((list) => {
        if (listRequestRef.current !== request) return;
        setThumbnails((previous) => {
          const next = new Map(previous);
          for (const source of list) {
            if (source.thumbnailDataUrl) next.set(source.id, source.thumbnailDataUrl);
          }
          return next;
        });
      })
      .catch(() => undefined);
  };

  const loadSources = () => {
    if (!bridge) return Promise.resolve(null);
    const request = ++listRequestRef.current;
    return bridge.listSources({ thumbnailIds: [] }).then((list) => {
      if (listRequestRef.current !== request) return null;
      const byId = new Map(list.map((source) => [source.id, source]));
      const nextOrder = {
        screen: mergeRecordingSourceOrder(
          memory.order.screen,
          list.filter((source) => source.kind === "screen").map((source) => source.id),
        ),
        window: mergeRecordingSourceOrder(
          memory.order.window,
          list.filter((source) => source.kind === "window").map((source) => source.id),
        ),
      };
      const nextKind = nextOrder[memory.kind].length > 0 ? memory.kind : "screen";
      // Where the OS asks the user to pick (the Wayland portal), the list already carries the preview.
      const listed = new Map(
        list.flatMap((source) =>
          source.thumbnailDataUrl ? [[source.id, source.thumbnailDataUrl] as const] : [],
        ),
      );
      remember({ order: nextOrder, kind: nextKind });
      setSources(byId);
      setOrder(nextOrder);
      setKind(nextKind);
      if (listed.size > 0) setThumbnails(listed);
      return { byId, order: nextOrder, kind: nextKind, listed };
    });
  };

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    setListOpen(false);
    setQuery("");
    if (!next) {
      // Previews show other apps' content; drop them as soon as the picker closes.
      listRequestRef.current += 1;
      setThumbnails(new Map());
      return;
    }
    void loadSources()
      .then((loaded) => {
        if (loaded)
          requestThumbnails(
            loaded.order[loaded.kind].slice(0, RECORDING_QUICK_PICKS + 1),
            loaded.listed,
          );
      })
      .catch(() => setSources(new Map()));
  };

  const selectKind = (next: SourceKind) => {
    if (next === kind || order[next].length === 0) return;
    setKind(next);
    setListOpen(false);
    remember({ kind: next });
    requestThumbnails(order[next].slice(0, RECORDING_QUICK_PICKS + 1), thumbnails);
  };

  const selectSource = (id: string) => {
    const available = [...(sources?.values() ?? [])]
      .filter((source) => source.kind === kind)
      .map((source) => source.id);
    const nextOrder = { ...order, [kind]: chooseRecordingSource(order[kind], id, available) };
    setOrder(nextOrder);
    remember({ order: nextOrder });
    setQuery("");
    requestThumbnails(nextOrder[kind].slice(0, RECORDING_QUICK_PICKS + 1), thumbnails);
  };

  const toggleSystemAudio = () => {
    setSystemAudio(!systemAudio);
    remember({ systemAudio: !systemAudio });
  };
  const toggleTranscription = () => {
    // The visible switch is off while system audio is off; turning it on enables both.
    const enable = !transcribe;
    setTranscribePreference(enable);
    remember({ transcribeSystemAudio: enable });
    if (enable && !systemAudio) {
      setSystemAudio(true);
      remember({ systemAudio: true });
    }
  };
  const toggleMicrophone = () => {
    setMicrophone(!microphone);
    remember({ microphone: !microphone });
  };

  const showError = (title: string, error: unknown) =>
    toastManager.add({
      type: "error",
      title,
      description: error instanceof Error ? error.message : undefined,
    });

  const finish = () => {
    const run = runRef.current;
    const active = run?.active;
    if (!run || !active) return;
    run.active = null;
    finishRef.current = null;
    changePhase("finishing");
    const systemTranscript = run.systemTranscript;
    // Claim the draft first: a Send queued behind the dictation waits until the clip is attached.
    pendingDraftWork.begin(run.draftKey);
    const dictation = run.dictation;
    run.dictation = null;
    // A dictation that has not started recording holds no words, so its start is cancelled instead.
    const action = dictation ? recordingDictationAction(dictation.owner) : "none";
    if (action === "cancel-start" && dictation) cancelPendingStart(dictation);
    const dictationStopped = action === "end-session" && dictation ? dictation.bound.stop() : null;
    const abort = new AbortController();
    run.transcription = abort;
    void active
      .stop()
      .then(async ({ video, systemPcm }) => {
        const files = [video];
        if (systemTranscript && systemPcm) {
          const text = await transcribeSystemAudio({
            destination: systemTranscript.destination,
            pcm: systemPcm,
            options: systemTranscript.options,
            signal: abort.signal,
          }).catch((error: unknown) => {
            if (!abort.signal.aborted) {
              showError(gt`Couldn't transcribe the system audio. The video is attached.`, error);
            }
            return "";
          });
          if (text) files.push(systemAudioTranscriptFile({ clipName: video.name, text }));
        }
        await dictationStopped?.catch(() => undefined);
        if (!run.discarded) await props.onAttach(files);
      })
      .catch((error: unknown) => {
        if (!run.discarded) showError(gt`Couldn't attach the recording`, error);
      })
      .finally(() => {
        pendingDraftWork.end(run.draftKey);
        if (runRef.current !== run) return;
        runRef.current = null;
        changePhase("idle");
      });
  };

  const onAutoStop = (reason: ScreenRecordingAutoStop) => {
    const messages: Record<ScreenRecordingAutoStop, string> = {
      size: gt`The recording reached the attachment size limit.`,
      duration: gt`The recording reached the five-minute limit.`,
      "source-ended": gt`The recorded screen or window closed.`,
      failed: gt`The recording stopped unexpectedly.`,
    };
    toastManager.add({ type: reason === "failed" ? "warning" : "info", title: messages[reason] });
    finishRef.current?.();
  };

  const start = () => {
    if (!bridge || phase !== "idle") return;
    setOpen(false);
    setThumbnails(new Map());
    const run: RecordingRun = {
      draftKey: props.draftKey,
      active: null,
      dictation: null,
      transcription: null,
      systemTranscript:
        transcribe && transcriptionDestination
          ? {
              destination: transcriptionDestination,
              options: {
                speechLanguage: clientSettings.speechLanguage,
                speechTranslateToEnglish: clientSettings.speechTranslateToEnglish,
                speechCustomWords: clientSettings.speechCustomWords,
              },
            }
          : null,
      discarded: false,
    };
    runRef.current = run;
    changePhase("starting");
    const knownSource = ids[0] && sources?.has(ids[0]) ? ids[0] : null;
    void (
      knownSource
        ? Promise.resolve(knownSource)
        : loadSources().then((loaded) => loaded?.order[loaded.kind][0] ?? null)
    )
      .then(async (sourceId) => {
        if (!sourceId) throw new Error(gt`Nothing to record was found.`);
        const recording = await startScreenRecording({
          sourceId,
          microphone,
          systemAudio: systemAudioSupported && systemAudio,
          captureSystemPcm: transcribe,
          maxBytes: props.maxBytes,
          onAutoStop,
        });
        // The composer unmounted or moved to another draft while capture started.
        if (run.discarded) {
          recording.cancel();
          return;
        }
        run.active = recording;
        finishRef.current = finish;
        // Read at this moment: the user may have started dictation while capture was starting.
        if (microphone && props.dictation.available && dictationIdleRef.current) {
          const owner = createRecordingDictation();
          const start = new AbortController();
          const started = props.dictation
            .start({ signal: start.signal })
            .catch(() => undefined)
            .then(() => {
              owner.settled = true;
            });
          run.dictation = { bound: props.dictation.bindRecording(), owner, start, started };
        }
        setStartedAt(recording.startedAt);
        setNow(Date.now());
        changePhase("recording");
      })
      .catch((error: unknown) => {
        if (run.discarded) return;
        if (runRef.current === run) runRef.current = null;
        changePhase("idle");
        showError(gt`Couldn't start the recording`, error);
      });
  };

  const discard = () => {
    const run = runRef.current;
    if (run) abandon(run);
    changePhase("idle");
  };

  if (!bridge) return null;

  if (phase === "recording" || phase === "finishing") {
    return (
      <div className="flex items-center gap-0.5" {...composerFloatingLayerProps}>
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={phase === "finishing"}
              onPointerDown={(event) => event.preventDefault()}
              onClick={finish}
              aria-label={gt`Stop and attach the recording`}
            />
          }
          label={<T>Stop and attach the recording</T>}
        >
          <span className="flex items-center gap-1.5 tabular-nums">
            <span className="size-2 animate-pulse rounded-full bg-destructive" />
            {formatElapsed(now - startedAt)}
            <SquareIcon className="size-3 fill-current" />
          </span>
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={phase === "finishing"}
              onPointerDown={(event) => event.preventDefault()}
              onClick={discard}
              aria-label={gt`Discard the recording`}
            />
          }
          label={<T>Discard the recording</T>}
        >
          <XIcon />
        </SharedTooltipTrigger>
      </div>
    );
  }

  const quick = ids.slice(1, RECORDING_QUICK_PICKS + 1).filter((id) => sources?.has(id));
  const rest = ids.slice(RECORDING_QUICK_PICKS + 1).filter((id) => {
    const source = sources?.get(id);
    return source !== undefined && source.name.toLowerCase().includes(query.trim().toLowerCase());
  });
  const hasMore = ids.length > RECORDING_QUICK_PICKS + 1;
  const busy = props.disabled || phase !== "idle";

  return (
    <div className="flex items-center">
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={busy}
            onPointerDown={(event) => event.preventDefault()}
            onClick={start}
            aria-label={gt`Record your screen`}
          />
        }
        label={<T>Record your screen</T>}
      >
        <VideoIcon />
      </SharedTooltipTrigger>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger
          disabled={busy}
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Recording options`}
            />
          }
        >
          <ChevronDownIcon className="size-3.5" />
        </PopoverTrigger>
        <PopoverPopup
          side="top"
          align="start"
          padding="none"
          // The popup keeps the size it measured on opening, so the open list sets the width itself.
          className={listOpen ? "w-145 max-sm:w-auto" : undefined}
          aria-label={gt`Recording options`}
          {...composerFloatingLayerProps}
        >
          <div className="relative flex max-h-[min(30rem,var(--available-height))]">
            <div className="flex w-80 shrink-0 flex-col gap-2.5 overflow-y-auto p-3">
              <div className="flex gap-0.5 rounded-lg bg-muted/60 p-0.5">
                {(["screen", "window"] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={kind === option}
                    disabled={sources === null || order[option].length === 0}
                    onClick={() => selectKind(option)}
                    className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md text-muted-foreground text-sm font-medium aria-pressed:bg-popover aria-pressed:text-foreground aria-pressed:shadow-xs disabled:opacity-64 [&_svg]:size-4"
                  >
                    {option === "screen" ? <MonitorIcon /> : <AppWindowIcon />}
                    {option === "screen" ? <T>Monitors</T> : <T>Apps</T>}
                  </button>
                ))}
              </div>
              <div className="relative grid aspect-video place-items-center overflow-hidden rounded-lg bg-muted text-muted-foreground text-xs">
                {current && thumbnails.get(current.id) ? (
                  <img
                    alt=""
                    src={thumbnails.get(current.id)}
                    className="absolute inset-0 size-full object-contain"
                  />
                ) : sources === null ? (
                  <T>Loading…</T>
                ) : (
                  <SourceIcon source={current} className="size-8" />
                )}
              </div>
              <div className="-mt-1 flex h-5 min-w-0 items-center gap-2 text-sm" aria-live="polite">
                <SourceIcon source={current} />
                <span className="truncate font-medium">{current?.name ?? ""}</span>
                {current?.primary ? (
                  <span className="ms-auto shrink-0 text-muted-foreground text-xs">
                    <T>Primary</T>
                  </span>
                ) : null}
              </div>
              {quick.length > 0 || hasMore ? (
                <div className="flex h-9 items-center gap-2">
                  {quick.map((id) => {
                    const source = sources?.get(id);
                    const thumbnail = thumbnails.get(id);
                    return (
                      <SharedTooltipTrigger
                        key={id}
                        label={source?.name}
                        render={
                          <button
                            type="button"
                            aria-label={source?.name}
                            onClick={() => selectSource(id)}
                            className="relative h-8 max-w-16 flex-1 rounded-md outline-none after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-inset hover:after:ring-2 hover:after:ring-ring focus-visible:after:ring-2 focus-visible:after:ring-ring"
                          />
                        }
                      >
                        <span className="grid size-full place-items-center overflow-hidden rounded-[inherit] bg-muted">
                          {thumbnail ? (
                            <img alt="" src={thumbnail} className="size-full object-cover" />
                          ) : (
                            <SourceIcon source={source} />
                          )}
                        </span>
                        {thumbnail ? (
                          <span className="absolute -start-1 -bottom-1 rounded-sm border-2 border-popover bg-popover">
                            <SourceIcon source={source} className="size-3" />
                          </span>
                        ) : null}
                      </SharedTooltipTrigger>
                    );
                  })}
                  {hasMore ? (
                    <button
                      type="button"
                      aria-expanded={listOpen}
                      aria-label={kind === "window" ? gt`Other windows` : gt`Other monitors`}
                      onClick={() => {
                        setListOpen(!listOpen);
                        setQuery("");
                      }}
                      className="ms-auto grid h-8 w-7 shrink-0 place-items-center rounded-md border border-border/70 bg-muted/40 hover:bg-accent [&_svg]:size-4 aria-expanded:[&_svg]:-rotate-90"
                    >
                      <ChevronDownIcon />
                    </button>
                  ) : null}
                </div>
              ) : null}
              <div className="-mb-1 flex flex-col border-t border-border/70 pt-1.5">
                <AudioRow
                  icon={<MicIcon />}
                  label={<T>Microphone and dictation</T>}
                  checked={microphone}
                  onToggle={toggleMicrophone}
                />
                {systemAudioSupported ? (
                  <>
                    <AudioRow
                      icon={<Volume2Icon />}
                      label={<T>System audio</T>}
                      checked={systemAudio}
                      onToggle={toggleSystemAudio}
                    />
                    <AudioRow
                      icon={<FileTextIcon />}
                      label={<T>Transcribe system audio</T>}
                      detail={canTranscribe ? undefined : <T>Set up voice input first</T>}
                      checked={transcribe}
                      dimmed={!systemAudio}
                      disabled={!canTranscribe}
                      onToggle={toggleTranscription}
                    />
                  </>
                ) : null}
              </div>
            </div>
            {listOpen ? (
              <div className="flex w-64 shrink-0 flex-col border-border/70 border-s bg-muted/30 max-sm:absolute max-sm:inset-y-0 max-sm:end-0 max-sm:z-10 max-sm:w-[min(16rem,95%)] max-sm:bg-popover">
                <div className="flex h-11 shrink-0 items-center gap-2 border-border/70 border-b px-3 text-muted-foreground">
                  <SearchIcon className="size-4 shrink-0" />
                  <input
                    autoFocus
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && rest[0]) selectSource(rest[0]);
                      if (event.key === "Escape") {
                        event.stopPropagation();
                        setListOpen(false);
                      }
                    }}
                    placeholder={gt`Search…`}
                    aria-label={gt`Search`}
                    spellCheck={false}
                    className="min-w-0 flex-1 bg-transparent text-popover-foreground text-sm outline-none placeholder:text-muted-foreground"
                  />
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-1 scrollbar-gutter-stable [&::-webkit-scrollbar-track]:my-2">
                  {rest.length === 0 ? (
                    <div className="py-2 text-center text-muted-foreground text-xs">
                      <T>No matches</T>
                    </div>
                  ) : (
                    rest.map((id) => {
                      const source = sources?.get(id);
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => selectSource(id)}
                          className="flex h-9 w-full items-center gap-2.5 rounded-md px-2 text-left text-sm hover:bg-accent hover:text-accent-foreground"
                        >
                          <SourceIcon source={source} />
                          <span className="truncate">{source?.name}</span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </PopoverPopup>
      </Popover>
    </div>
  );
}
