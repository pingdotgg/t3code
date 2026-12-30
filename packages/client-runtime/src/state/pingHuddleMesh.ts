// oxlint-disable effecttsgo/global-timers -- Plain callbacks: WebRTC calls this outside an Effect runtime.
/**
 * The connections of one huddle session to everyone else in it. Each app supplies WebRTC (browsers
 * have it, React Native adds it). A pair never repairs a connection: whatever goes wrong, one side
 * offers a new one under a new id, and what belongs to an older id is ignored.
 */
import type {
  PingHuddleCandidate,
  PingHuddlePeer,
  PingHuddleSignal,
} from "@t3tools/contracts/pingHuddle";

/** The parts of WebRTC used here, as browsers name them. */
export interface HuddleTrack {
  readonly kind: string;
  enabled: boolean;
  stop(): void;
}
interface EncodingParameters {
  encodings: Array<{ maxBitrate?: number }>;
}
export interface HuddleTransceiver {
  direction: string;
  readonly sender: {
    replaceTrack(track: HuddleTrack | null): Promise<void>;
    getParameters(): EncodingParameters;
    setParameters(parameters: EncodingParameters): Promise<void>;
  };
  readonly receiver: { readonly track: HuddleTrack };
}
interface Description {
  readonly type: "offer" | "answer";
  readonly sdp: string;
}
export interface HuddleConnection {
  readonly connectionState: string;
  onicecandidate: ((event: { readonly candidate: Candidate | null }) => void) | null;
  onconnectionstatechange: (() => void) | null;
  addTransceiver(kind: "audio" | "video", init: { direction: "sendrecv" }): HuddleTransceiver;
  getTransceivers(): HuddleTransceiver[];
  createOffer(): Promise<{ sdp?: string }>;
  createAnswer(): Promise<{ sdp?: string }>;
  setLocalDescription(description: Description): Promise<void>;
  setRemoteDescription(description: Description): Promise<void>;
  addIceCandidate(candidate: PingHuddleCandidate): Promise<void>;
  close(): void;
}
interface Candidate {
  readonly candidate: string;
  readonly sdpMid: string | null;
  readonly sdpMLineIndex: number | null;
}

/** One line each in every description, in this order, so a track starts without a new offer. */
const HUDDLE_LINES = ["audio", "camera", "screen"] as const;
export type HuddleLine = (typeof HUDDLE_LINES)[number];
export type HuddleTracks = Readonly<Record<HuddleLine, HuddleTrack | null>>;
export const NO_TRACKS: HuddleTracks = { audio: null, camera: null, screen: null };

export type HuddlePeerStatus = "connecting" | "connected" | "reconnecting" | "failed";
export interface HuddlePeerState extends PingHuddlePeer {
  /** `connected` only while media can flow. `failed` stays until someone tries again. */
  readonly status: HuddlePeerStatus;
  /** What they send, silent or black while they have it off. */
  readonly tracks: HuddleTracks;
}

/**
 * What to send one person at most, in bits per second. Video shares one upload budget, so each
 * person gets less as more join.
 */
export const huddleBitrate = (line: HuddleLine, peers: number) => {
  const others = Math.max(1, peers);
  switch (line) {
    case "audio":
      return 40_000;
    case "camera":
      return Math.round(Math.min(1_200_000, 2_000_000 / others));
    case "screen":
      return Math.round(Math.min(2_000_000, 2_500_000 / others));
  }
};

export const HUDDLE_CONNECT_WITHIN_MS = 15_000;
/** How long the side that doesn't call first waits before it does after all. */
export const HUDDLE_CALLEE_WAITS_MS = 5_000;
/** A short network change usually mends itself within this. */
export const HUDDLE_MENDS_WITHIN_MS = 5_000;
export const HUDDLE_ATTEMPTS = 3;
const GATHER_MS = 200;

type Timer = ReturnType<typeof setTimeout>;

interface Attempt {
  readonly id: string;
  readonly isOffer: boolean;
  readonly connection: HuddleConnection;
  transceivers: ReadonlyArray<HuddleTransceiver>;
  /** Their description is in, so their candidates can go in too. */
  isDescribed: boolean;
  readonly theirs: PingHuddleCandidate[];
  /** Our candidates, held a moment so that several fit in one signal. */
  mine: PingHuddleCandidate[];
  gather: Timer | undefined;
}

interface Peer {
  readonly peer: PingHuddlePeer;
  status: HuddlePeerStatus;
  attempt: Attempt | null;
  /** Attempts since it last worked. */
  failures: number;
  wasConnected: boolean;
  timer: Timer | undefined;
}

export type HuddleMesh = ReturnType<typeof createHuddleMesh>;

export function createHuddleMesh(options: {
  readonly sessionId: string;
  readonly createConnection: () => HuddleConnection;
  /** Signals to one person arrive in the order they are sent. */
  readonly send: (to: PingHuddlePeer, signal: PingHuddleSignal) => void;
  readonly onChange: (peers: ReadonlyArray<HuddlePeerState>) => void;
  /** 8 to 64 letters, digits, `-` or `_`, never the same twice. */
  readonly createId: () => string;
}) {
  const { sessionId, createConnection, send, createId } = options;
  const peers = new Map<string, Peer>();
  let local: HuddleTracks = NO_TRACKS;

  const publish = () =>
    options.onChange(
      [...peers.values()].map(({ peer, status, attempt }) => {
        const [audio, camera, screen] = attempt?.transceivers ?? [];
        return {
          ...peer,
          status,
          tracks:
            status === "connected"
              ? {
                  audio: audio?.receiver.track ?? null,
                  camera: camera?.receiver.track ?? null,
                  screen: screen?.receiver.track ?? null,
                }
              : NO_TRACKS,
        };
      }),
    );

  /** Between two sessions the lower id calls, and its offer always wins. */
  const isCaller = (peer: Peer) => sessionId < peer.peer.sessionId;

  const drop = (peer: Peer) => {
    clearTimeout(peer.timer);
    const { attempt } = peer;
    peer.attempt = null;
    if (!attempt) return;
    clearTimeout(attempt.gather);
    attempt.connection.onicecandidate = null;
    attempt.connection.onconnectionstatechange = null;
    attempt.connection.close();
  };

  const isLive = (peer: Peer, attempt: Attempt) =>
    peers.get(peer.peer.sessionId) === peer && peer.attempt === attempt;

  /** A camera or screen that can't be capped still works, so a refusal is fine. */
  const limit = async (attempt: Attempt) => {
    for (const [index, line] of HUDDLE_LINES.entries()) {
      const sender = attempt.transceivers[index]?.sender;
      const parameters = sender?.getParameters();
      if (!sender || !parameters?.encodings?.length) continue;
      const maxBitrate = huddleBitrate(line, peers.size);
      if (parameters.encodings.every((encoding) => encoding.maxBitrate === maxBitrate)) continue;
      for (const encoding of parameters.encodings) encoding.maxBitrate = maxBitrate;
      await sender.setParameters(parameters).catch(() => undefined);
    }
  };

  const attachLocal = (attempt: Attempt) =>
    Promise.all(
      HUDDLE_LINES.map((line, index) =>
        attempt.transceivers[index]?.sender.replaceTrack(local[line]),
      ),
    );

  const flush = (peer: Peer, attempt: Attempt) => {
    clearTimeout(attempt.gather);
    attempt.gather = undefined;
    const candidates = attempt.mine.splice(0);
    if (candidates.length > 0)
      send(peer.peer, { _tag: "candidates", connection: attempt.id, candidates });
  };

  /** This attempt is over. Tries again a few times, then waits for someone to ask. */
  const fail = (peer: Peer) => {
    drop(peer);
    peer.failures += 1;
    if (peer.failures >= HUDDLE_ATTEMPTS) {
      peer.status = "failed";
    } else {
      peer.status = peer.wasConnected ? "reconnecting" : "connecting";
      begin(peer);
    }
    publish();
  };

  const start = (peer: Peer, id: string, isOffer: boolean): Attempt => {
    drop(peer);
    const connection = createConnection();
    const attempt: Attempt = {
      id,
      isOffer,
      connection,
      transceivers: [],
      isDescribed: false,
      theirs: [],
      mine: [],
      gather: undefined,
    };
    peer.attempt = attempt;
    peer.status = peer.wasConnected ? "reconnecting" : "connecting";
    peer.timer = setTimeout(() => fail(peer), HUDDLE_CONNECT_WITHIN_MS);
    connection.onicecandidate = ({ candidate }) => {
      if (candidate === null || candidate.candidate === "") return flush(peer, attempt);
      const { sdpMid, sdpMLineIndex } = candidate;
      attempt.mine.push({ candidate: candidate.candidate, sdpMid, sdpMLineIndex });
      attempt.gather ??= setTimeout(() => flush(peer, attempt), GATHER_MS);
    };
    connection.onconnectionstatechange = () => {
      if (!isLive(peer, attempt)) return;
      switch (connection.connectionState) {
        case "connected":
          clearTimeout(peer.timer);
          peer.failures = 0;
          peer.wasConnected = true;
          peer.status = "connected";
          return publish();
        case "disconnected":
          clearTimeout(peer.timer);
          peer.timer = setTimeout(() => fail(peer), HUDDLE_MENDS_WITHIN_MS);
          peer.status = "reconnecting";
          return publish();
        case "failed":
          return fail(peer);
      }
    };
    return attempt;
  };

  /** Runs the steps of an attempt. One that was replaced meanwhile stops without a trace. */
  const run = (peer: Peer, attempt: Attempt, steps: () => Promise<void>) => {
    steps().catch(() => {
      if (isLive(peer, attempt)) fail(peer);
    });
  };

  const call = (peer: Peer) => {
    const attempt = start(peer, createId(), true);
    run(peer, attempt, async () => {
      const { connection } = attempt;
      attempt.transceivers = HUDDLE_LINES.map((line) =>
        connection.addTransceiver(line === "audio" ? "audio" : "video", { direction: "sendrecv" }),
      );
      await attachLocal(attempt);
      const { sdp = "" } = await connection.createOffer();
      if (!isLive(peer, attempt)) return;
      // Before the local description, which starts the candidates.
      send(peer.peer, { _tag: "offer", connection: attempt.id, sdp });
      await connection.setLocalDescription({ type: "offer", sdp });
      await limit(attempt);
    });
  };

  const begin = (peer: Peer) => {
    if (isCaller(peer)) return call(peer);
    peer.timer = setTimeout(() => {
      call(peer);
      publish();
    }, HUDDLE_CALLEE_WAITS_MS);
  };

  const describe = async (attempt: Attempt, description: Description) => {
    await attempt.connection.setRemoteDescription(description);
    attempt.isDescribed = true;
    for (const candidate of attempt.theirs.splice(0)) await addCandidate(attempt, candidate);
  };

  /** One that this device can't use says nothing about the others. */
  const addCandidate = (attempt: Attempt, candidate: PingHuddleCandidate) =>
    attempt.connection.addIceCandidate(candidate).catch(() => undefined);

  const answer = (peer: Peer, id: string, offer: string) => {
    const attempt = start(peer, id, false);
    run(peer, attempt, async () => {
      const { connection } = attempt;
      await describe(attempt, { type: "offer", sdp: offer });
      if (!isLive(peer, attempt)) return;
      attempt.transceivers = connection.getTransceivers();
      for (const transceiver of attempt.transceivers) transceiver.direction = "sendrecv";
      await attachLocal(attempt);
      const { sdp = "" } = await connection.createAnswer();
      if (!isLive(peer, attempt)) return;
      send(peer.peer, { _tag: "answer", connection: id, sdp });
      await connection.setLocalDescription({ type: "answer", sdp });
      await limit(attempt);
    });
    publish();
  };

  return {
    /** Everyone else who is in the huddle now. */
    setPeers(present: ReadonlyArray<PingHuddlePeer>) {
      const ids = new Set(present.map((peer) => peer.sessionId));
      const before = peers.size;
      for (const [id, peer] of peers) {
        if (ids.has(id)) continue;
        drop(peer);
        peers.delete(id);
      }
      const added = present
        .filter((peer) => peer.sessionId !== sessionId && !peers.has(peer.sessionId))
        .map((peer): Peer => ({
          peer: { pubkey: peer.pubkey, sessionId: peer.sessionId },
          status: "connecting",
          attempt: null,
          failures: 0,
          wasConnected: false,
          timer: undefined,
        }));
      if (added.length === 0 && peers.size === before) return;
      for (const peer of added) peers.set(peer.peer.sessionId, peer);
      for (const peer of added) begin(peer);
      for (const { attempt } of peers.values()) if (attempt) void limit(attempt);
      publish();
    },
    receive(from: PingHuddlePeer, signal: PingHuddleSignal) {
      const peer = peers.get(from.sessionId);
      if (peer?.peer.pubkey !== from.pubkey) return;
      const { attempt } = peer;
      switch (signal._tag) {
        case "offer": {
          const isOutstanding = attempt !== null && attempt.isOffer && !attempt.isDescribed;
          // They only call when they heard no offer. This one's is lost, or on its way and then
          // the next one replaces it.
          if (isOutstanding && isCaller(peer)) {
            call(peer);
            return publish();
          }
          return answer(peer, signal.connection, signal.sdp);
        }
        case "answer": {
          if (attempt?.id !== signal.connection || !attempt.isOffer || attempt.isDescribed) return;
          return run(peer, attempt, () => describe(attempt, { type: "answer", sdp: signal.sdp }));
        }
        case "candidates": {
          if (attempt?.id !== signal.connection) return;
          if (!attempt.isDescribed) attempt.theirs.push(...signal.candidates);
          else for (const candidate of signal.candidates) void addCandidate(attempt, candidate);
        }
      }
    },
    /** What this session sends to everyone; null sends nothing at all. */
    setTrack(line: HuddleLine, track: HuddleTrack | null) {
      local = { ...local, [line]: track };
      const index = HUDDLE_LINES.indexOf(line);
      for (const peer of peers.values()) {
        const { attempt } = peer;
        const sender = attempt?.transceivers[index]?.sender;
        if (attempt && sender) run(peer, attempt, () => sender.replaceTrack(track));
      }
    },
    /** Tries again with someone it gave up on. */
    retry(peerSessionId: string) {
      const peer = peers.get(peerSessionId);
      if (peer?.status !== "failed") return;
      peer.failures = 0;
      call(peer);
      publish();
    },
    close() {
      for (const peer of peers.values()) drop(peer);
      peers.clear();
    },
  };
}
