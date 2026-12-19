import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createGptLiveFrontend,
  defaultPeerConnectionFactory,
  type VoiceLiveBridgeTransport,
  type VoiceLiveFrontend,
  type VoiceLiveFrontendEvent,
  type VoiceLiveFrontendState,
  type VoiceLiveMediaTrack,
} from "@t3tools/client-runtime/voice-live";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type VoiceBridgeSnapshot,
  type VoiceLiveSessionId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import {
  AudioLinesIcon,
  MicIcon,
  MicOffIcon,
  Minimize2Icon,
  PhoneOffIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useQuietThreadShellSelector } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { voiceLiveEnvironment, voiceLiveEnvironmentIdAtom } from "../../state/voiceLive";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

interface TranscriptEntry {
  readonly id: number;
  readonly speaker: "user" | "assistant" | "system";
  readonly text: string;
}

const MAX_TRANSCRIPT_ENTRIES = 24;

interface AcquiredMicrophone {
  readonly primaryTrack: VoiceLiveMediaTrack;
  readonly stopAll: () => void;
}

async function acquireMicrophone(): Promise<AcquiredMicrophone | null> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    return null;
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const tracks = stream.getTracks();
  const primary = stream.getAudioTracks()[0] as unknown as VoiceLiveMediaTrack | undefined;
  if (primary === undefined) {
    for (const track of tracks) track.stop();
    return null;
  }
  return {
    primaryTrack: primary,
    stopAll: () => {
      for (const track of tracks) track.stop();
    },
  };
}

function attachRemoteTrack(audio: HTMLAudioElement | null, track: VoiceLiveMediaTrack) {
  if (audio === null || typeof MediaStream === "undefined") return;
  audio.srcObject = new MediaStream([track as unknown as MediaStreamTrack]);
  void audio.play().catch(() => undefined);
}

/** Subscribes to server bridge hand-back events only while a live session is open. */
function VoiceLiveEventBridge({
  environmentId,
  sessionId,
  frontend,
}: {
  readonly environmentId: EnvironmentId;
  readonly sessionId: VoiceLiveSessionId;
  readonly frontend: VoiceLiveFrontend;
}) {
  const result = useAtomValue(voiceLiveEnvironment.events({ environmentId, input: { sessionId } }));
  const lastEventRef = useRef<unknown>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards streamed server bridge events to the imperative WebRTC frontend instance
  useEffect(() => {
    if (!AsyncResult.isSuccess(result)) return;
    if (result.value === lastEventRef.current) return;
    lastEventRef.current = result.value;
    frontend.handleBridgeEvent(result.value);
  }, [result, frontend]);

  return null;
}

export function VoiceLiveOverlay({
  hidden = false,
  focusedThreadRef = null,
}: {
  readonly hidden?: boolean;
  readonly focusedThreadRef?: ScopedThreadRef | null;
}) {
  const environmentId = useAtomValue(
    voiceLiveEnvironmentIdAtom(focusedThreadRef?.environmentId ?? null),
  );
  const focusedProjectId = useQuietThreadShellSelector(
    focusedThreadRef,
    (shell) => shell?.projectId ?? null,
  );
  if (environmentId === null) return null;
  const activeProjectId =
    focusedThreadRef !== null && focusedThreadRef.environmentId === environmentId
      ? focusedProjectId
      : null;
  return (
    <VoiceLiveOverlayGate
      environmentId={environmentId}
      activeProjectId={activeProjectId}
      hidden={hidden}
    />
  );
}

function VoiceLiveOverlayGate({
  environmentId,
  activeProjectId,
  hidden,
}: {
  readonly environmentId: EnvironmentId;
  readonly activeProjectId: ProjectId | null;
  readonly hidden: boolean;
}) {
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  if (!canOperate) return null;
  return (
    <VoiceLiveOverlayPanel
      environmentId={environmentId}
      activeProjectId={activeProjectId}
      hidden={hidden}
    />
  );
}

function VoiceLiveOverlayPanel({
  environmentId,
  activeProjectId,
  hidden,
}: {
  readonly environmentId: EnvironmentId;
  readonly activeProjectId: ProjectId | null;
  readonly hidden: boolean;
}) {
  const gt = useGT();
  const runStart = useAtomCommand(voiceLiveEnvironment.startSession, { reportFailure: false });
  const runTool = useAtomCommand(voiceLiveEnvironment.executeTool, { reportFailure: false });
  const runClose = useAtomCommand(voiceLiveEnvironment.closeSession, { reportFailure: false });

  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<VoiceLiveFrontendState>("idle");
  const [muted, setMuted] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<VoiceBridgeSnapshot | null>(null);
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [entries, setEntries] = useState<ReadonlyArray<TranscriptEntry>>([]);
  const [activeSession, setActiveSession] = useState<{
    readonly sessionId: VoiceLiveSessionId;
    readonly frontend: VoiceLiveFrontend;
  } | null>(null);

  const frontendRef = useRef<VoiceLiveFrontend | null>(null);
  const stopMicRef = useRef<(() => void) | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const entrySeqRef = useRef(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the live WebRTC peer connection and microphone tracks on unmount
  useEffect(() => {
    return () => {
      const active = frontendRef.current;
      frontendRef.current = null;
      const stopMic = stopMicRef.current;
      stopMicRef.current = null;
      if (active !== null) {
        void active.close("unmounted");
      }
      stopMic?.();
    };
  }, []);

  const appendEntry = (speaker: TranscriptEntry["speaker"], text: string, replaceLast: boolean) => {
    setEntries((prev) => {
      if (replaceLast && prev.length > 0 && prev[prev.length - 1]?.speaker === speaker) {
        const last = prev[prev.length - 1]!;
        return [...prev.slice(0, -1), { ...last, text }];
      }
      entrySeqRef.current += 1;
      const next = [...prev, { id: entrySeqRef.current, speaker, text }];
      return next.length > MAX_TRANSCRIPT_ENTRIES
        ? next.slice(next.length - MAX_TRANSCRIPT_ENTRIES)
        : next;
    });
  };

  const handleFrontendEvent = (event: VoiceLiveFrontendEvent) => {
    switch (event.type) {
      case "state":
        setState(event.state);
        if (event.state === "closed" || event.state === "idle") {
          setActiveTool(null);
          setActiveSession(null);
          stopMicRef.current?.();
          stopMicRef.current = null;
        }
        break;
      case "transcript":
        appendEntry(event.speaker, event.text, !event.isNew);
        break;
      case "tool_started":
        setActiveTool(event.name);
        break;
      case "tool_finished":
        setActiveTool(null);
        setSnapshot(event.snapshot);
        break;
      case "handback":
        setSnapshot(event.snapshot);
        appendEntry("system", event.update.spoken, false);
        break;
      case "snapshot":
        setSnapshot(event.snapshot);
        break;
      case "remote_track":
        attachRemoteTrack(audioRef.current, event.track);
        break;
      case "error":
        setErrorMessage(event.message);
        break;
    }
  };

  const startCall = async () => {
    if (frontendRef.current !== null && (state === "connecting" || state === "live")) return;
    setExpanded(true);
    setErrorMessage(null);
    setState("connecting");

    const mic = await acquireMicrophone().catch(() => null);
    if (mic === null) {
      setState("error");
      setErrorMessage(
        gt`Microphone access was denied. Allow microphone permission to start voice.`,
      );
      return;
    }
    stopMicRef.current = mic.stopAll;

    const transport: VoiceLiveBridgeTransport = {
      startSession: async (input) => {
        const result = await runStart({ environmentId, input });
        if (!AsyncResult.isSuccess(result)) {
          throw new Error(
            thrownErrorMessage(Cause.squash(result.cause)) ?? gt`Couldn’t start voice session.`,
          );
        }
        return result.value;
      },
      executeTool: async (input) => {
        const result = await runTool({ environmentId, input });
        if (!AsyncResult.isSuccess(result)) {
          throw new Error(
            thrownErrorMessage(Cause.squash(result.cause)) ?? gt`Couldn’t run voice tool.`,
          );
        }
        return result.value;
      },
      closeSession: async (input) => {
        const result = await runClose({ environmentId, input });
        if (!AsyncResult.isSuccess(result)) {
          return { closed: false };
        }
        return result.value;
      },
    };

    const frontend = createGptLiveFrontend({
      transport,
      createPeerConnection: defaultPeerConnectionFactory,
      audioTrack: mic.primaryTrack,
    });
    frontend.setMuted(muted);
    frontend.onEvent(handleFrontendEvent);
    frontendRef.current = frontend;

    const started = await frontend.start({ activeProjectId }).catch((error: unknown) => {
      if (frontendRef.current !== frontend) return null;
      const message = error instanceof Error ? error.message : gt`Couldn’t start voice session.`;
      setErrorMessage(message);
      setState("error");
      frontendRef.current = null;
      stopMicRef.current?.();
      stopMicRef.current = null;
      return null;
    });
    if (started === null) return;
    setSnapshot(started.snapshot);
    setActiveSession({ sessionId: started.sessionId, frontend });
  };

  const endCall = async () => {
    const active = frontendRef.current;
    frontendRef.current = null;
    setActiveSession(null);
    if (active !== null) {
      await active.close("user_ended");
    } else {
      setState("idle");
    }
    stopMicRef.current?.();
    stopMicRef.current = null;
  };

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    frontendRef.current?.setMuted(next);
  };

  const isLive = state === "live";
  const isConnecting = state === "connecting";
  const activeProject = snapshot?.projects.find((project) => project.active) ?? null;
  const pendingConfirmation = snapshot?.pendingConfirmations[0] ?? null;

  const statusLabel = isLive
    ? activeTool !== null
      ? gt`Running tool…`
      : muted
        ? gt`Muted`
        : gt`Listening`
    : isConnecting
      ? gt`Connecting…`
      : state === "error"
        ? gt`Error`
        : gt`Ready`;

  return (
    <>
      <audio ref={audioRef} autoPlay playsInline className="hidden" />
      {activeSession !== null ? (
        <VoiceLiveEventBridge
          environmentId={environmentId}
          sessionId={activeSession.sessionId}
          frontend={activeSession.frontend}
        />
      ) : null}
      {/* Keep mounted while visually hidden so opening Settings or another modal doesn't drop a live call. */}
      <div
        className={
          hidden
            ? "hidden"
            : "fixed right-4 bottom-4 z-50 flex flex-col items-end gap-2 [-webkit-app-region:no-drag]"
        }
      >
        {expanded ? (
          <section
            aria-label={gt`Voice agent`}
            className="flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-3 rounded-xl border bg-popover p-3 text-popover-foreground shadow-lg"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <AudioLinesIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate text-sm font-medium">
                  <T>Voice agent</T>
                </span>
                <Badge variant={isLive ? "default" : state === "error" ? "destructive" : "outline"}>
                  {statusLabel}
                </Badge>
              </div>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Minimize voice agent`}
                onClick={() => setExpanded(false)}
              >
                <Minimize2Icon className="size-3.5" />
              </Button>
            </div>

            {activeProject !== null ? (
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="truncate">
                  <T>
                    Project: <Var>{activeProject.title}</Var>
                  </T>
                </span>
                <span>
                  <T>
                    <Var>
                      {snapshot?.threads.filter((t) => t.activeRunStatus !== null).length ?? 0}
                    </Var>{" "}
                    running
                  </T>
                </span>
              </div>
            ) : null}

            {pendingConfirmation !== null ? (
              <div
                role="status"
                className="flex items-start gap-2 rounded-lg border border-border bg-muted/60 px-2.5 py-2 text-xs"
              >
                <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                <span>
                  <T>
                    Awaiting spoken confirmation to <Var>{pendingConfirmation.targetSummary}</Var>.
                  </T>
                </span>
              </div>
            ) : null}

            {errorMessage !== null ? (
              <div
                role="alert"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
              >
                <p>{errorMessage}</p>
                {errorMessage.includes("Settings → Voice") ? (
                  <p className="mt-1">
                    <Link to="/settings/voice" className="underline underline-offset-2">
                      <T>Open Voice settings</T>
                    </Link>
                  </p>
                ) : null}
              </div>
            ) : null}

            {entries.length > 0 ? (
              <div className="flex max-h-44 flex-col gap-1.5 overflow-y-auto rounded-lg border bg-background/60 p-2 text-xs">
                {entries.map((entry) => (
                  <div key={entry.id} className="leading-snug">
                    <span className="font-medium text-muted-foreground">
                      {entry.speaker === "user"
                        ? gt`You`
                        : entry.speaker === "assistant"
                          ? gt`Voice`
                          : gt`Update`}
                      {": "}
                    </span>
                    <span>{entry.text}</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                <T>
                  Ask for status, steer a thread, approve pending requests, or start new work
                  hands-free.
                </T>
              </p>
            )}

            <div className="flex items-center gap-2">
              {isLive || isConnecting ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={toggleMute}
                    disabled={!isLive}
                  >
                    {muted ? <MicOffIcon className="size-3.5" /> : <MicIcon className="size-3.5" />}
                    {muted ? gt`Unmute` : gt`Mute`}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    onClick={() => void endCall()}
                  >
                    <PhoneOffIcon className="size-3.5" />
                    <T>End</T>
                  </Button>
                </>
              ) : (
                <Button type="button" size="sm" onClick={() => void startCall()}>
                  <MicIcon className="size-3.5" />
                  <T>Start voice</T>
                </Button>
              )}
            </div>
          </section>
        ) : (
          <Button
            type="button"
            size="sm"
            variant={isLive ? "default" : "outline"}
            onClick={() => setExpanded(true)}
          >
            <AudioLinesIcon className="size-3.5" />
            {isLive ? statusLabel : gt`Voice`}
          </Button>
        )}
      </div>
    </>
  );
}
