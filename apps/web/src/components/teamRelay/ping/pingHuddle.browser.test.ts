import {
  createHuddleCall,
  type HuddleTransport,
} from "@t3tools/client-runtime/state/ping-huddle-call";
import type { HuddleConnection, HuddleTrack } from "@t3tools/client-runtime/state/ping-huddle-mesh";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PingHuddleEvent, PingHuddleParticipant } from "@t3tools/contracts/pingHuddle";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const target = { environmentId: EnvironmentId.make("laptop"), groupId: "general", huddle: null };

/** What the servers and the relay do between two clients. */
function openRelay() {
  const sessions = new Map<
    string,
    { participant: PingHuddleParticipant; onEvent: (event: PingHuddleEvent) => void }
  >();
  const tell = () => {
    const participants = [...sessions.values()].map(({ participant }) => participant);
    for (const { onEvent } of sessions.values()) onEvent({ _tag: "participants", participants });
  };
  return (pubkey: string): HuddleTransport => ({
    join: ({ sessionId, input, onEvent }) => {
      const joinedAt = sessions.size + 1;
      sessions.set(sessionId, {
        participant: { pubkey, sessionId, joinedAt, media: input().media },
        onEvent,
      });
      const huddle = { huddleId: "huddle-1", startedAt: 1, startedBy: pubkey };
      onEvent({ _tag: "joined", huddle, joinedAt });
      tell();
      return () => void (sessions.delete(sessionId) && tell());
    },
    act: async (_environmentId, action) => {
      if (action._tag === "media") {
        const session = sessions.get(action.sessionId);
        if (session) session.participant = { ...session.participant, media: action.media };
        tell();
      } else if (action._tag === "signal")
        sessions.get(action.to.sessionId)?.onEvent({
          _tag: "signal",
          from: { pubkey, sessionId: action.sessionId },
          signal: action.signal,
        });
      return null;
    },
  });
}

/** A person whose microphone is a steady tone and whose screen is one colour. */
function makePerson(name: string, transport: HuddleTransport) {
  const connections: RTCPeerConnection[] = [];
  let ids = 0;
  const call = createHuddleCall({
    transport,
    capture: async (line) => {
      if (line !== "audio") {
        const canvas = document.createElement("canvas");
        canvas.getContext("2d")!.fillRect(0, 0, 1, 1);
        return canvas.captureStream().getTracks()[0] as HuddleTrack;
      }
      const context = new AudioContext();
      const tone = context.createOscillator();
      const microphone = context.createMediaStreamDestination();
      tone.connect(microphone);
      tone.start();
      return microphone.stream.getTracks()[0] as HuddleTrack;
    },
    createConnection: () => {
      const connection = new RTCPeerConnection();
      connections.push(connection);
      return connection as unknown as HuddleConnection;
    },
    createId: () => `${name}-session-${(ids += 1)}`,
    now: () => 1,
  });
  return {
    call,
    peer: () => call.getState().call?.peers[0],
    /** What this person sends, by line. */
    sent: () =>
      connections
        .at(-1)
        ?.getSenders()
        .map(({ track }) => track?.kind ?? null),
    bytesHeard: async () => {
      const reports = [...((await connections.at(-1)?.getStats())?.values() ?? [])];
      return reports.find(({ type, kind }) => type === "inbound-rtp" && kind === "audio")
        ?.bytesReceived;
    },
    [Symbol.dispose]: call.leave,
  };
}

it("connects two browsers, and sends nothing of what is off", async () => {
  // Chromium makes no sound, and so no packets, before the first click.
  await userEvent.click(document.body);
  const relay = openRelay();
  using ana = makePerson("ana", relay("a".repeat(64)));
  using bob = makePerson("bob", relay("b".repeat(64)));
  await ana.call.join(target);
  await bob.call.join(target);
  await expect
    .poll(() => [ana.peer()?.status, bob.peer()?.status])
    .toEqual(["connected", "connected"]);
  await expect.poll(async () => (await bob.bytesHeard()) ?? 0).toBeGreaterThan(0);
  expect(ana.sent()).toEqual(["audio", null, null]);

  ana.call.turnOff("audio");
  await ana.call.turnOn("screen");
  await expect.poll(ana.sent).toEqual([null, null, "video"]);
  // Without a new offer: the connection that was there carries it.
  expect(bob.peer()?.status).toBe("connected");
});
