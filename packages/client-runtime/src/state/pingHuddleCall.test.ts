import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PingHuddleEvent,
  PingHuddleJoinInput,
  PingHuddleMedia,
  PingHuddlePeer,
  PingHuddleRef,
} from "@t3tools/contracts/pingHuddle";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createHuddleCall,
  HUDDLE_BACK_WITHIN_MS,
  type HuddleRefusal,
  type HuddleTransport,
} from "./pingHuddleCall.ts";
import {
  createHuddleMesh,
  HUDDLE_ATTEMPTS,
  HUDDLE_CALLEE_WAITS_MS,
  HUDDLE_CONNECT_WITHIN_MS,
  HUDDLE_MENDS_WITHIN_MS,
  huddleBitrate,
  type HuddleConnection,
  type HuddleMesh,
  type HuddlePeerState,
  type HuddleTrack,
  type HuddleTransceiver,
} from "./pingHuddleMesh.ts";

/** WebRTC without a network: two connections connect once both descriptions are exchanged. */
const makeNetwork = () => {
  const all: FakeConnection[] = [];
  const network = { all, isBlocked: false, open: () => all.filter((one) => !one.isClosed) };

  class FakeConnection implements HuddleConnection {
    connectionState = "new";
    onicecandidate: HuddleConnection["onicecandidate"] = null;
    onconnectionstatechange: HuddleConnection["onconnectionstatechange"] = null;
    readonly transceivers: Array<HuddleTransceiver & { sent: HuddleTrack | null }> = [];
    readonly candidates: string[] = [];
    readonly name = `sdp-${all.push(this)}`;
    remote: FakeConnection | undefined;
    isClosed = false;

    addTransceiver(kind: "audio" | "video") {
      let parameters = { encodings: [{}] };
      const transceiver = {
        direction: "sendrecv",
        sent: null as HuddleTrack | null,
        sender: {
          replaceTrack: async (track: HuddleTrack | null) => void (transceiver.sent = track),
          getParameters: () => parameters,
          setParameters: async (next: typeof parameters) => void (parameters = next),
        },
        receiver: { track: makeTrack(kind) },
      };
      this.transceivers.push(transceiver);
      return transceiver;
    }
    getTransceivers() {
      return this.transceivers;
    }
    async createOffer() {
      return { sdp: this.name };
    }
    async createAnswer() {
      return { sdp: this.name };
    }
    async setLocalDescription() {
      this.onicecandidate?.({
        candidate: { candidate: `from-${this.name}`, sdpMid: "0", sdpMLineIndex: 0 },
      });
      this.onicecandidate?.({ candidate: null });
    }
    async setRemoteDescription({ type, sdp }: { type: string; sdp: string }) {
      this.remote = all.find((one) => one.name === sdp)!;
      if (type === "offer")
        for (const kind of ["audio", "video", "video"] as const) this.addTransceiver(kind);
      else if (!network.isBlocked) for (const one of [this, this.remote]) one.become("connected");
    }
    async addIceCandidate({ candidate }: { candidate: string }) {
      if (!this.remote) throw new Error("no remote description");
      this.candidates.push(candidate);
    }
    become(connectionState: string) {
      this.connectionState = connectionState;
      this.onconnectionstatechange?.();
    }
    close() {
      this.isClosed = true;
    }
  }
  return {
    ...network,
    set: (isBlocked: boolean) => (network.isBlocked = isBlocked),
    create: () => new FakeConnection(),
  };
};

const makeTrack = (kind: string) => ({ kind, enabled: true, stop: vi.fn<() => void>() });
const KEY = { a: "a".repeat(64), b: "b".repeat(64), c: "c".repeat(64), d: "d".repeat(64) };
const SIGNAL_TAKES_MS = 100;
const settle = () => vi.advanceTimersByTimeAsync(1_000);

function setup() {
  vi.useFakeTimers();
  let ids = 0;
  return {
    network: makeNetwork(),
    createId: () => `id-${String(++ids).padStart(8, "0")}`,
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}

describe("a pair of sessions", () => {
  /** Session `a` calls first, because its id is lower. */
  const connect = ({ network, createId }: ReturnType<typeof setup>) => {
    const me = { a: { pubkey: KEY.a, sessionId: "a" }, b: { pubkey: KEY.b, sessionId: "b" } };
    const seen: Record<string, ReadonlyArray<HuddlePeerState>> = {};
    const offers: string[] = [];
    const line = { isCut: false };
    const meshes: Record<string, HuddleMesh> = {};
    for (const own of [me.a, me.b])
      meshes[own.sessionId] = createHuddleMesh({
        sessionId: own.sessionId,
        createConnection: network.create,
        createId,
        send: (to, signal) => {
          if (signal._tag === "offer") offers.push(own.sessionId);
          if (line.isCut) return;
          // oxlint-disable-next-line effecttsgo/global-timers -- The mesh runs on fake timers, not in an Effect.
          setTimeout(() => meshes[to.sessionId]!.receive(own, signal), SIGNAL_TAKES_MS);
        },
        onChange: (peers) => (seen[own.sessionId] = peers),
      });
    const { a, b } = meshes as { a: HuddleMesh; b: HuddleMesh };
    return {
      a,
      b,
      offers,
      line,
      me,
      status: () => [seen.a?.[0]?.status, seen.b?.[0]?.status],
    };
  };

  it("connects once when both call at the same time", async () => {
    using scene = setup();
    const { a, b, me, offers, status } = connect(scene);
    b.setPeers([me.a]);
    // `b` waited long enough, just while the offer of `a` is on its way.
    await vi.advanceTimersByTimeAsync(HUDDLE_CALLEE_WAITS_MS - SIGNAL_TAKES_MS / 2);
    a.setPeers([me.b]);
    await settle();
    expect(offers).toEqual(["a", "b", "a"]);
    expect(status()).toEqual(["connected", "connected"]);
    const [first, second, ...rest] = scene.network.open();
    expect(rest).toEqual([]);
    expect(first!.remote).toBe(second);
    // Candidates that came before the description weren't lost.
    expect(first!.candidates).toEqual([`from-${second!.name}`]);
    expect(second!.candidates).toEqual([`from-${first!.name}`]);
  });

  it("calls again as soon as the other side shows that it heard nothing", async () => {
    using scene = setup();
    const { a, b, me, line, status } = connect(scene);
    line.isCut = true;
    a.setPeers([me.b]);
    b.setPeers([me.a]);
    await settle();
    line.isCut = false;
    await vi.advanceTimersByTimeAsync(HUDDLE_CALLEE_WAITS_MS);
    expect(status()).toEqual(["connected", "connected"]);
    expect(scene.network.open()).toHaveLength(2);
  });

  it("gives up without a direct path, and can be asked again", async () => {
    using scene = setup();
    const { a, b, me, status } = connect(scene);
    scene.network.set(true);
    a.setPeers([me.b]);
    b.setPeers([me.a]);
    await settle();
    expect(status()).toEqual(["connecting", "connecting"]);
    await vi.advanceTimersByTimeAsync(
      2 * HUDDLE_ATTEMPTS * (HUDDLE_CONNECT_WITHIN_MS + HUDDLE_CALLEE_WAITS_MS),
    );
    expect(status()).toEqual(["failed", "failed"]);
    expect(scene.network.open()).toEqual([]);
    scene.network.set(false);
    b.retry("a");
    await settle();
    expect(status()).toEqual(["connected", "connected"]);
  });

  it("makes a new connection when the old one doesn't come back", async () => {
    using scene = setup();
    const { a, b, me, status } = connect(scene);
    a.setPeers([me.b]);
    b.setPeers([me.a]);
    await settle();
    const before = scene.network.open();
    for (const one of before) one.become("disconnected");
    expect(status()).toEqual(["reconnecting", "reconnecting"]);
    await vi.advanceTimersByTimeAsync(HUDDLE_MENDS_WITHIN_MS);
    await settle();
    expect(status()).toEqual(["connected", "connected"]);
    expect(before.every((one) => one.isClosed)).toBe(true);
    expect(scene.network.open()).toHaveLength(2);
  });
});

it("shares one upload between everyone", () => {
  const upload = (peers: number) =>
    peers *
    (huddleBitrate("audio", peers) +
      huddleBitrate("camera", peers) +
      huddleBitrate("screen", peers));
  for (const peers of [1, 2, 3, 4, 5]) expect(upload(peers)).toBeLessThanOrEqual(4_750_000);
});

describe("a huddle call", () => {
  const HUDDLE: PingHuddleRef = { huddleId: "huddle-1", startedAt: 1, startedBy: KEY.a };

  /** What the servers and the relay do, for everyone in one conversation. */
  const makeRoom = (scene: ReturnType<typeof setup>) => {
    const inside = new Map<
      string,
      {
        readonly pubkey: string;
        media: PingHuddleMedia;
        readonly input: () => PingHuddleJoinInput;
        readonly onEvent: (event: PingHuddleEvent) => void;
      }
    >();
    const room = {
      refuse: null as string | null,
      refuseSignal: null as HuddleRefusal | null,
    };
    let clock = 0;
    const tell = () => {
      const participants = [...inside].map(([sessionId, { pubkey, media }], index) => ({
        pubkey,
        sessionId,
        joinedAt: index,
        media,
      }));
      for (const { onEvent } of inside.values()) onEvent({ _tag: "participants", participants });
    };
    const open = (pubkey: string) => {
      const devices: Array<ReturnType<typeof makeTrack>> = [];
      const transport: HuddleTransport = {
        join: ({ sessionId, input, onEvent, onEnd }) => {
          if (room.refuse) {
            onEnd(room.refuse);
            return () => undefined;
          }
          inside.set(sessionId, { pubkey, media: input().media, input, onEvent });
          onEvent({ _tag: "joined", huddle: HUDDLE, joinedAt: 1 });
          tell();
          return () => {
            inside.delete(sessionId);
            tell();
          };
        },
        act: async (_environmentId, action) => {
          if (action._tag === "media") {
            const own = inside.get(action.sessionId);
            if (own) own.media = action.media;
            tell();
          }
          if (action._tag === "signal" && room.refuseSignal) return room.refuseSignal;
          if (action._tag === "signal") {
            const from: PingHuddlePeer = { pubkey, sessionId: action.sessionId };
            inside
              .get(action.to.sessionId)
              ?.onEvent({ _tag: "signal", from, signal: action.signal });
          }
          return null;
        },
      };
      const call = createHuddleCall({
        transport,
        capture: async (line) => {
          const track = makeTrack(line);
          devices.push(track);
          return track;
        },
        createConnection: scene.network.create,
        createId: scene.createId,
        now: () => ++clock,
      });
      return { call, devices };
    };
    return { room, inside, open };
  };
  const target = { environmentId: EnvironmentId.make("desk"), groupId: "general", huddle: null };

  it("connects everyone, sends nothing while muted, and cleans up on leaving", async () => {
    using scene = setup();
    const { open } = makeRoom(scene);
    const people = [KEY.a, KEY.b, KEY.c].map(open);
    for (const { call } of people) await call.join(target);
    await settle();
    const [alice, bob] = people as [(typeof people)[0], (typeof people)[0]];
    for (const { call } of people)
      expect(call.getState().call!.peers.map(({ status }) => status)).toEqual([
        "connected",
        "connected",
      ]);

    const sentBy = (track: unknown) =>
      scene.network.open().filter((one) => one.transceivers.some(({ sent }) => sent === track));
    expect(sentBy(alice.devices[0])).toHaveLength(2);
    alice.call.turnOff("audio");
    await settle();
    expect(sentBy(alice.devices[0])).toHaveLength(0);
    expect(alice.devices[0]!.enabled).toBe(false);
    expect(bob.call.getState().call!.participants[0]!.media.audio).toBe(false);
    await alice.call.turnOn("audio");
    await settle();
    expect(alice.devices).toHaveLength(1);
    expect(sentBy(alice.devices[0])).toHaveLength(2);

    alice.call.leave();
    await settle();
    expect(alice.call.getState()).toEqual({ call: null, ended: null });
    expect(alice.devices[0]!.stop).toHaveBeenCalled();
    expect(bob.call.getState().call!.peers).toHaveLength(1);
    expect(scene.network.open()).toHaveLength(2);
  });

  it("keeps who it hears after its server restarted, unless they were removed meanwhile", async () => {
    using scene = setup();
    const { inside, open } = makeRoom(scene);
    const { call } = open(KEY.a);
    await call.join(target);
    for (const pubkey of [KEY.b, KEY.c, KEY.d]) await open(pubkey).call.join(target);
    await settle();
    const [, client] = [...inside][0]!;
    const people = () => {
      const { participants, peers } = call.getState().call!;
      expect(participants.map(({ pubkey }) => pubkey).slice(1)).toEqual(
        peers.map(({ pubkey }) => pubkey),
      );
      return peers.map(({ pubkey, status }) => [pubkey, status]);
    };
    const [own, bob] = call.getState().call!.participants;
    const before = scene.network.open();

    expect(client.input()).not.toHaveProperty("participants");
    client.onEvent({ _tag: "joined", huddle: HUDDLE, joinedAt: 1 });
    client.onEvent({ _tag: "participants", participants: [own!] });
    expect(people()).toEqual([KEY.b, KEY.c, KEY.d].map((key) => [key, "connected"]));
    client.onEvent({ _tag: "members", members: [KEY.a, KEY.b, KEY.d] });
    expect(people()).toEqual([KEY.b, KEY.d].map((key) => [key, "connected"]));

    await vi.advanceTimersByTimeAsync(HUDDLE_BACK_WITHIN_MS - 1);
    client.onEvent({ _tag: "participants", participants: [own!, bob!] });
    expect(people()).toHaveLength(2);
    // Nobody heard from the fourth one in all that time.
    await vi.advanceTimersByTimeAsync(1);
    expect(people()).toEqual([[KEY.b, "connected"]]);
    // It never hung up on Bob.
    const between = scene.network.open().filter((one) => before.includes(one));
    expect(between.some((one) => one.remote && between.includes(one.remote))).toBe(true);

    // Back once more. Bob is heard and leaves, which is not the same as not being heard.
    client.input();
    client.onEvent({ _tag: "joined", huddle: HUDDLE, joinedAt: 1 });
    client.onEvent({ _tag: "participants", participants: [own!, bob!] });
    client.onEvent({ _tag: "participants", participants: [own!] });
    expect(people()).toEqual([]);
  });

  it("lets two people share their screen", async () => {
    using scene = setup();
    const { open } = makeRoom(scene);
    const people = [KEY.a, KEY.b, KEY.c].map(open);
    for (const { call } of people) await call.join(target);
    // All at once, before anyone hears of the others.
    await Promise.all(people.map(({ call }) => call.turnOn("screen")));
    await settle();
    const sharing = people.filter(({ call }) => call.getState().call!.local.screen !== null);
    expect(sharing).toHaveLength(2);
    const late = people.find((one) => !sharing.includes(one))!;
    expect(late.call.getState().call!.notice).toEqual({ kind: "screens-full", detail: null });
    await late.call.turnOn("screen");
    expect(late.call.getState().call!.local.screen).toBeNull();
  });

  it("says so when this device's call setup doesn't fit through the relay", async () => {
    using scene = setup();
    const { room, open } = makeRoom(scene);
    const alice = open(KEY.a);
    room.refuseSignal = { detail: "They left the huddle.", isTooLarge: false };
    await alice.call.join(target);
    await open(KEY.b).call.join(target);
    await settle();
    expect(alice.call.getState().call!.notice).toBeNull();
    room.refuseSignal = { detail: "Too big.", isTooLarge: true };
    await vi.advanceTimersByTimeAsync(HUDDLE_CONNECT_WITHIN_MS);
    expect(alice.call.getState().call!.notice).toEqual({ kind: "too-large", detail: null });
  });

  it("releases the microphone when it isn't let in, and says why", async () => {
    using scene = setup();
    const { room, open } = makeRoom(scene);
    room.refuse = "This huddle is full.";
    const { call, devices } = open(KEY.d);
    await call.join(target);
    expect(call.getState()).toEqual({ call: null, ended: "This huddle is full." });
    expect(devices[0]!.stop).toHaveBeenCalled();
    expect(scene.network.all).toEqual([]);
  });
});
