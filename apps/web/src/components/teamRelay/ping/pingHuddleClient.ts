/** This app's huddle: the browser's devices and WebRTC around the shared call. */
import {
  createHuddleCall,
  type HuddleCapture,
} from "@t3tools/client-runtime/state/ping-huddle-call";
import type { HuddleConnection, HuddleTrack } from "@t3tools/client-runtime/state/ping-huddle-mesh";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import { HUDDLE_ICE_SERVERS } from "@t3tools/client-runtime/state/ping-huddle";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { isTeamRelayError, teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopHuddleScreens } from "@t3tools/contracts/ipc";
import type { TeamRelayChatChannel } from "@t3tools/contracts/teamRelayChat";
import { getMessages, msg } from "gt-react";
import { useSyncExternalStore } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "~/lib/storage";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { teamRelayEnvironment } from "~/state/teamRelay";

interface HuddleDevices {
  /** Empty for the system's own choice. */
  readonly microphone: string;
  readonly speaker: string;
  readonly noiseSuppression: boolean;
}

export const useHuddleDevices = create<HuddleDevices>()(
  persist((): HuddleDevices => ({ microphone: "", speaker: "", noiseSuppression: true }), {
    name: "trucode:huddle-devices:v1",
    version: 1,
    storage: createJSONStorage(() =>
      resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
    ),
  }),
);

/** The desktop app has no picker of its own for screens, so the app shows one while this is set. */
export const useHuddleScreenPicker = create<{
  readonly request: {
    readonly sessionId: string;
    readonly screens: DesktopHuddleScreens;
    readonly pick: (id: string | null) => void;
  } | null;
}>(() => ({ request: null }));

const isNamed = (error: unknown, name: string) =>
  error instanceof DOMException && error.name === name;

const isInCall = (sessionId: string) => huddleCall.getState().call?.sessionId === sessionId;

async function captureScreen(): Promise<MediaStream | null> {
  const desktop = window.desktopBridge;
  if (desktop?.listHuddleScreens && desktop.pickHuddleScreen) {
    const sessionId = huddleCall.getState().call?.sessionId;
    const screens = await desktop.listHuddleScreens();
    if (!sessionId || !isInCall(sessionId)) return null;
    const picked = await new Promise<string | null>((resolve) => {
      useHuddleScreenPicker.getState().request?.pick(null);
      useHuddleScreenPicker.setState({ request: { sessionId, screens, pick: resolve } });
    });
    useHuddleScreenPicker.setState({ request: null });
    if (picked === null) return null;
    await desktop.pickHuddleScreen(picked);
  }
  try {
    return await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 15 } },
      audio: false,
    });
  } catch (error) {
    // Closing the browser's picker, which it doesn't tell apart from refusing.
    if (isNamed(error, "NotAllowedError") && !desktop) return null;
    throw error;
  }
}

/** The desktop app asks the system first, which would otherwise hand over silence. */
async function allowDevice(device: "microphone" | "camera") {
  if ((await window.desktopBridge?.requestHuddleMediaAccess?.(device)) === false)
    throw new DOMException("", "NotAllowedError");
}

const capture: HuddleCapture = async (line, onEnded) => {
  let stream: MediaStream | null;
  switch (line) {
    case "audio": {
      await allowDevice("microphone");
      const { microphone, noiseSuppression } = useHuddleDevices.getState();
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          // Not `exact`: a microphone that was unplugged gives way to the system's.
          ...(microphone ? { deviceId: { ideal: microphone } } : {}),
          echoCancellation: true,
          autoGainControl: true,
          noiseSuppression,
        },
      });
      break;
    }
    case "camera":
      await allowDevice("camera");
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24 } },
      });
      break;
    case "screen":
      stream = await captureScreen();
      break;
  }
  const track = stream?.getTracks()[0] ?? null;
  track?.addEventListener("ended", onEnded);
  return track;
};

async function failureOf(error: unknown): Promise<string> {
  const m = await getMessages();
  return teamRelayFailure(error) ?? m(msg("The huddle's connection to the server failed."));
}

export const huddleCall = createHuddleCall({
  transport: {
    join: ({ environmentId, sessionId, input, onEvent, onEnd }) =>
      teamRelayEnvironment.joinHuddle(appAtomRegistry, environmentId, sessionId, {
        input,
        onEvent,
        onEnd: (error) => {
          if (error === null) onEnd(null);
          // Whatever happens to the words, the microphone has to go off.
          else void failureOf(error).then(onEnd, () => onEnd(null));
        },
      }),
    act: async (environmentId, input) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        teamRelayEnvironment.huddleAction,
        { environmentId, input },
        { reportFailure: false },
      );
      if (result._tag === "Success") return null;
      const error = squashAtomCommandFailure(result);
      return {
        detail: await failureOf(error),
        isTooLarge: isTeamRelayError(error) && error.reason === "too-large",
      };
    },
  },
  capture,
  // The shared code names only the parts it uses, with its own track type.
  createConnection: () =>
    new RTCPeerConnection({ iceServers: HUDDLE_ICE_SERVERS }) as unknown as HuddleConnection,
  createId: randomUUID,
  now: () => Date.now(),
});

/** The question which screen to share ends with the call it was asked in. */
huddleCall.subscribe(() => {
  const { request } = useHuddleScreenPicker.getState();
  if (request && !isInCall(request.sessionId)) request.pick(null);
});

/** Where the header's button and `/huddle` are offered, to whoever may use huddles at all. */
export const canHuddleIn = (
  config: Parameters<typeof isPingFeatureOn>[0],
  channel: TeamRelayChatChannel | undefined,
): channel is TeamRelayChatChannel =>
  channel?.member === true &&
  channel.archived !== true &&
  channel.kind !== "t3_thread" &&
  isPingFeatureOn(config, "huddles");

/** Joins the conversation's huddle, or starts one. */
export const joinHuddleIn = (environmentId: EnvironmentId, groupId: string) =>
  huddleCall.join({
    environmentId,
    groupId,
    huddle:
      appAtomRegistry.get(teamRelayEnvironment.huddleIn(environmentId, groupId))?.huddle ?? null,
  });

export const useHuddle = () => useSyncExternalStore(huddleCall.subscribe, huddleCall.getState);

/** Plays or shows one track. Calling it again with the same one changes nothing. */
export function showHuddleTrack(element: HTMLMediaElement | null, track: HuddleTrack | null) {
  if (!element) return;
  const current =
    element.srcObject instanceof MediaStream ? element.srcObject.getTracks()[0] : null;
  if (track === (current ?? null)) return;
  element.srcObject = track ? new MediaStream([track as MediaStreamTrack]) : null;
}

/** Where the browser can send sound to another speaker than the system's. */
export const canChooseSpeaker =
  typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;

export function playHuddleTrack(
  element: HTMLAudioElement | null,
  track: HuddleTrack | null,
  speaker: string,
) {
  showHuddleTrack(element, track);
  // One that was unplugged is refused, and then the sound stays where it is.
  if (element && canChooseSpeaker && element.sinkId !== speaker)
    void element.setSinkId(speaker).catch(() => undefined);
}
