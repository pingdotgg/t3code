import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { makeVoiceSessionOpener } from "./session.ts";

import {
  appendVoiceCaption,
  finishVoiceCaption,
  VoiceModeController,
  type VoiceMediaStream,
  type VoiceModePlatform,
  type VoicePeerConnection,
  type VoiceSessionHandlers,
} from "./controller.ts";

const target = { environmentId: "env-1", threadId: "thread-1" };

function makeFakePlatform(options: { readonly denyMicrophone?: boolean } = {}) {
  const track = { enabled: true, stopped: false, stop: () => void (track.stopped = true) };
  const microphone: VoiceMediaStream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const listeners = new Map<string, (event: never) => void>();
  const peer = {
    connectionState: "new",
    iceGatheringState: "complete",
    localDescription: { sdp: "v=offer\r\n" },
    closed: false,
    remoteSdp: null as string | null,
    dataChannels: [] as string[],
    addTrack: () => undefined,
    createDataChannel: (label: string) => void peer.dataChannels.push(label),
    createOffer: async () => ({ sdp: "v=offer\r\n" }),
    setLocalDescription: async () => undefined,
    setRemoteDescription: async (description: { sdp: string }) => {
      peer.remoteSdp = description.sdp;
    },
    getStats: async () => ({ forEach: () => undefined }),
    addEventListener: (type: string, listener: (event: never) => void) =>
      void listeners.set(type, listener),
    close: () => void (peer.closed = true),
    connect: () => {
      peer.connectionState = "connected";
      listeners.get("connectionstatechange")?.({} as never);
    },
  };
  const sessions: Array<{
    readonly offerSdp: string;
    readonly handlers: VoiceSessionHandlers;
    cancelled: boolean;
  }> = [];
  const platform: VoiceModePlatform = {
    createPeerConnection: () => peer as unknown as VoicePeerConnection,
    getMicrophone: async () => {
      if (options.denyMicrophone) {
        throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
      }
      return microphone;
    },
    playRemoteAudio: () => () => undefined,
    openSession: (input, handlers) => {
      const session = { offerSdp: input.offerSdp, handlers, cancelled: false };
      sessions.push(session);
      return () => void (session.cancelled = true);
    },
  };
  const receiveTrack = () => listeners.get("track")?.({ track, streams: [] } as never);
  return { platform, peer, track, sessions, receiveTrack };
}

async function startConversation() {
  const fake = makeFakePlatform();
  const controller = new VoiceModeController(fake.platform);
  await controller.start(target);
  const session = fake.sessions[0]!;
  return { ...fake, controller, session };
}

describe("VoiceModeController", () => {
  it.effect("releases the microphone when the connection interrupts the voice stream", () =>
    Effect.gen(function* () {
      const fake = makeFakePlatform();
      const fiber = yield* Effect.forkChild(Effect.never);
      const controller = new VoiceModeController({
        ...fake.platform,
        openSession: makeVoiceSessionOpener(() => fiber),
      });
      yield* Effect.promise(() => controller.start(target));
      yield* Fiber.interrupt(fiber);
      expect(fake.track.stopped).toBe(true);
      expect(fake.peer.closed).toBe(true);
      expect(controller.getState().phase).toBe("idle");
    }),
  );
  it("sends the locally gathered ICE candidates with the offer", async () => {
    const fake = makeFakePlatform();
    const ready = Promise.withResolvers<void>();
    fake.peer.iceGatheringState = "gathering";
    fake.peer.setLocalDescription = async () => {
      ready.resolve();
    };
    const controller = new VoiceModeController(fake.platform);
    const starting = controller.start(target);
    await ready.promise;
    expect(fake.sessions).toHaveLength(0);
    fake.peer.localDescription = { sdp: "v=offer\r\na=candidate:gathered\r\n" };
    fake.peer.iceGatheringState = "complete";
    await starting;
    expect(fake.sessions[0]?.offerSdp).toContain("a=candidate:gathered");
    controller.stop();
  });

  it("checks the provider session before requesting microphone access", async () => {
    const fake = makeFakePlatform();
    let microphoneRequested = false;
    const controller = new VoiceModeController({
      ...fake.platform,
      validateTarget: () => Promise.reject(new Error("Send a message first.")),
      getMicrophone: async (signal) => {
        microphoneRequested = true;
        return fake.platform.getMicrophone(signal);
      },
    });
    await controller.start(target);
    expect(microphoneRequested).toBe(false);
    expect(fake.sessions).toHaveLength(0);
    expect(controller.getState().error).toContain("Send a message first.");
  });

  it("negotiates WebRTC through the voice session and activates once both sides are up", async () => {
    const { controller, peer, session } = await startConversation();
    expect(peer.dataChannels).toEqual(["oai-events"]);
    expect(session.offerSdp).toBe("v=offer\r\n");
    expect(controller.getState().phase).toBe("connecting");

    session.handlers.onEvent({ type: "answer", sdp: "v=answer\r\n" });
    await Promise.resolve();
    expect(peer.remoteSdp).toBe("v=answer\r\n");

    session.handlers.onEvent({ type: "started" });
    expect(controller.getState().phase).toBe("connecting");
    peer.connect();
    expect(controller.getState().phase).toBe("active");
    controller.stop();
  });

  it("plays a streamless remote track and releases the mic if playback is blocked", async () => {
    const fake = makeFakePlatform();
    const failures: Array<(message: string) => void> = [];
    const controller = new VoiceModeController({
      ...fake.platform,
      playRemoteAudio: (_event, onError) => {
        failures.push(onError);
        return () => undefined;
      },
    });
    await controller.start(target);
    fake.receiveTrack();
    expect(failures).toHaveLength(1);
    failures[0]!("Playback blocked");
    expect(controller.getState()).toMatchObject({ phase: "idle", error: "Playback blocked" });
    expect(fake.sessions[0]?.cancelled).toBe(true);
    expect(fake.track.stopped).toBe(true);
    expect(fake.peer.closed).toBe(true);
  });

  it("keeps ephemeral captions and reports why Codex ended the conversation", async () => {
    const { controller, peer, session, track } = await startConversation();
    session.handlers.onEvent({ type: "transcript.delta", role: "user", delta: "run the" });
    session.handlers.onEvent({ type: "transcript.delta", role: "user", delta: " tests" });
    expect(controller.getState().captions).toEqual([
      { role: "user", text: "run the tests", final: false },
    ]);

    session.handlers.onEvent({ type: "closed", reason: "transport_closed" });
    const state = controller.getState();
    expect(state.phase).toBe("idle");
    expect(state.captions).toEqual([]);
    expect(state.endedReason).toBe("transport_closed");
    expect(state.target).toEqual(target);
    expect(peer.closed).toBe(true);
    expect(track.stopped).toBe(true);
  });

  it("ends the server session and releases the microphone when the user stops", async () => {
    const { controller, peer, session, track } = await startConversation();
    controller.toggle(target);
    expect(session.cancelled).toBe(true);
    expect(peer.closed).toBe(true);
    expect(track.stopped).toBe(true);
    expect(controller.getState()).toMatchObject({ phase: "idle", endedReason: null, error: null });
  });

  it("mutes by disabling the microphone track", async () => {
    const { controller, track } = await startConversation();
    controller.toggleMuted();
    expect(track.enabled).toBe(false);
    expect(controller.getState().muted).toBe(true);
    controller.toggleMuted();
    expect(track.enabled).toBe(true);
    controller.stop();
  });

  it("explains a denied microphone without opening a session", async () => {
    const fake = makeFakePlatform({ denyMicrophone: true });
    const controller = new VoiceModeController(fake.platform);
    await controller.start(target);
    expect(fake.sessions).toHaveLength(0);
    expect(controller.getState()).toMatchObject({
      phase: "idle",
      error: "Microphone access was denied.",
    });
  });
});

describe("voice captions", () => {
  it("bounds the first streaming caption as well as later deltas", () => {
    const text = "a".repeat(1500) + "end";
    expect(appendVoiceCaption([], "user", text)).toEqual([
      { role: "user", text: text.slice(-1024), final: false },
    ]);
  });
  it("interleaves speakers and settles each with its final text", () => {
    let captions = appendVoiceCaption([], "user", "hello");
    captions = appendVoiceCaption(captions, "assistant", "Hi");
    captions = appendVoiceCaption(captions, "user", " there");
    captions = finishVoiceCaption(captions, "user", "Hello there.");
    expect(captions).toEqual([
      { role: "user", text: "Hello there.", final: true },
      { role: "assistant", text: "Hi", final: false },
    ]);
  });

  it("keeps only the most recent captions", () => {
    let captions = finishVoiceCaption([], "user", "one");
    for (const text of ["two", "three", "four", "five"]) {
      captions = finishVoiceCaption(captions, "assistant", text);
    }
    expect(captions.map((caption) => caption.text)).toEqual(["two", "three", "four", "five"]);
  });
});
