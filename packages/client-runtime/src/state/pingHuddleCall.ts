// oxlint-disable effecttsgo/global-timers -- Plain callbacks: apps call this outside an Effect runtime.
/**
 * The huddle this client is in: one at a time, whatever screen is open. It joins through the
 * server, keeps a connection to everyone, and turns the microphone, camera and screen on and off.
 * Apps supply the server calls, the devices and WebRTC, and draw `getState()`.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PING_HUDDLE_HEARTBEAT_MS,
  PING_HUDDLE_MAX_SCREENS,
  type PingHuddleAction,
  type PingHuddleEvent,
  type PingHuddleJoinInput,
  type PingHuddleMedia,
  type PingHuddleParticipant,
  type PingHuddleRef,
} from "@t3tools/contracts/pingHuddle";

import {
  createHuddleMesh,
  NO_TRACKS,
  type HuddleConnection,
  type HuddleLine,
  type HuddleMesh,
  type HuddlePeerState,
  type HuddleTrack,
  type HuddleTracks,
} from "./pingHuddleMesh.ts";

export interface HuddleRefusal {
  readonly detail: string;
  /** It would be refused every time, whoever it is for. */
  readonly isTooLarge: boolean;
}

export interface HuddleTransport {
  /**
   * Keeps the client in the huddle until the returned function is called. It comes back by itself
   * after a lost connection. `input` is asked each time it connects, and only then. `onEnd` says
   * why the server ended it, or null when it just did.
   */
  readonly join: (options: {
    readonly environmentId: EnvironmentId;
    readonly sessionId: string;
    readonly input: () => PingHuddleJoinInput;
    readonly onEvent: (event: PingHuddleEvent) => void;
    readonly onEnd: (reason: string | null) => void;
  }) => () => void;
  /** Answers with what went wrong, or null. */
  readonly act: (
    environmentId: EnvironmentId,
    action: PingHuddleAction,
  ) => Promise<HuddleRefusal | null>;
}

/** `null` when the person closed the picker. Rejects when the device can't be used. */
export type HuddleCapture = (line: HuddleLine, onEnded: () => void) => Promise<HuddleTrack | null>;

export interface HuddleNotice {
  readonly kind: HuddleLine | "screens-full" | "too-large";
  /** What the device said. */
  readonly detail: string | null;
}

export interface HuddleCallState {
  readonly environmentId: EnvironmentId;
  readonly groupId: string;
  readonly sessionId: string;
  /** Null until the server let this client in. */
  readonly huddle: PingHuddleRef | null;
  readonly joinedAt: number | null;
  readonly participants: ReadonlyArray<PingHuddleParticipant>;
  readonly peers: ReadonlyArray<HuddlePeerState>;
  readonly media: PingHuddleMedia;
  /** What this client captures itself. */
  readonly local: HuddleTracks;
  readonly notice: HuddleNotice | null;
  /** Who was asked and said no. */
  readonly declined: ReadonlyArray<string>;
}

export interface HuddleState {
  readonly call: HuddleCallState | null;
  /** Why the last huddle couldn't be joined or ended by itself, until it is dismissed. */
  readonly ended: string | null;
}

/** Sessions sharing their screen that count: the first ones, when too many started at once. */
export const huddleScreens = (participants: ReadonlyArray<PingHuddleParticipant>) =>
  participants
    .filter(({ media }) => media.screenSince !== null)
    .sort(
      (a, b) => a.media.screenSince! - b.media.screenSince! || (a.sessionId < b.sessionId ? -1 : 1),
    )
    .slice(0, PING_HUDDLE_MAX_SCREENS)
    .map(({ sessionId }) => sessionId);

const detailOf = (error: unknown) => (error instanceof Error ? error.message : null);

/**
 * How long a client that is back keeps people its server hasn't heard yet: one heartbeat of
 * theirs, and some more. A server that just restarted knows of nobody.
 */
export const HUDDLE_BACK_WITHIN_MS = 1.5 * PING_HUDDLE_HEARTBEAT_MS;

interface Live {
  readonly mesh: HuddleMesh;
  readonly close: () => void;
  /** Set while the client keeps people it hears and its server doesn't know of. */
  back: {
    /** Sessions the server heard since. When one of them goes, it left. */
    readonly heard: Set<string>;
    /** Null until the server has the relay again, and the time starts. */
    present: ReadonlyArray<PingHuddleParticipant> | null;
    /** Who is in the conversation, once the server says so. */
    members: ReadonlyArray<string> | null;
    timer: ReturnType<typeof setTimeout> | undefined;
  } | null;
}

export type HuddleCall = ReturnType<typeof createHuddleCall>;

export function createHuddleCall(options: {
  readonly transport: HuddleTransport;
  readonly capture: HuddleCapture;
  readonly createConnection: () => HuddleConnection;
  readonly createId: () => string;
  readonly now: () => number;
}) {
  const { transport, capture, createConnection, createId, now } = options;
  const listeners = new Set<() => void>();
  let state: HuddleState = { call: null, ended: null };
  /** What belongs to the current call and isn't drawn. */
  let live: Live | null = null;

  const set = (next: HuddleState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const isCurrent = (sessionId: string) => state.call?.sessionId === sessionId;
  const update = (sessionId: string, change: Partial<HuddleCallState>) => {
    if (state.call?.sessionId === sessionId) set({ ...state, call: { ...state.call, ...change } });
  };

  const act = (action: PingHuddleAction) =>
    state.call ? transport.act(state.call.environmentId, action) : Promise.resolve(null);

  const stop = (reason: string | null) => {
    const { call } = state;
    if (!call) return;
    live?.close();
    live?.mesh.close();
    clearTimeout(live?.back?.timer);
    live = null;
    for (const track of Object.values(call.local)) track?.stop();
    set({ call: null, ended: reason });
  };

  const leave = () => {
    const { call } = state;
    if (!call) return;
    void transport.act(call.environmentId, { _tag: "leave", sessionId: call.sessionId });
    stop(null);
  };

  const setMedia = (sessionId: string, media: Partial<PingHuddleMedia>) => {
    if (!isCurrent(sessionId)) return;
    const next = { ...state.call!.media, ...media };
    update(sessionId, { media: next });
    // If this fails the server hears it when the client is back: `input` has it too.
    if (state.call!.huddle) void act({ _tag: "media", sessionId, media: next });
  };

  const setLocal = (sessionId: string, line: HuddleLine, track: HuddleTrack | null) => {
    if (!isCurrent(sessionId)) return;
    update(sessionId, { local: { ...state.call!.local, [line]: track } });
  };

  const mediaOf = (line: HuddleLine, isOn: boolean): Partial<PingHuddleMedia> => {
    switch (line) {
      case "audio":
        return { audio: isOn };
      case "camera":
        return { video: isOn };
      case "screen":
        return { screenSince: isOn ? now() : null };
    }
  };

  /** Off means nothing is sent. The microphone stays open, so unmuting takes no time. */
  const turnOff = (line: HuddleLine) => {
    const { call } = state;
    if (!call) return;
    const track = call.local[line];
    live?.mesh.setTrack(line, null);
    if (track) track.enabled = false;
    if (line !== "audio") {
      track?.stop();
      setLocal(call.sessionId, line, null);
    }
    setMedia(call.sessionId, mediaOf(line, false));
  };

  const open = async (sessionId: string, line: HuddleLine) => {
    try {
      const track = await capture(line, () => {
        if (!isCurrent(sessionId) || state.call?.local[line] !== track) return;
        turnOff(line);
        // It was unplugged, or stopped from the browser's own bar: next time opens another.
        setLocal(sessionId, line, null);
      });
      if (track && !isCurrent(sessionId)) track.stop();
      return isCurrent(sessionId) ? track : null;
    } catch (error) {
      update(sessionId, { notice: { kind: line, detail: detailOf(error) } });
      return null;
    }
  };

  /** Lines whose device is being opened: a second click must not open it twice. */
  const opening = new Set<string>();
  const turnOn = async (line: HuddleLine) => {
    const { call } = state;
    const key = `${call?.sessionId}/${line}`;
    if (!call || opening.has(key)) return;
    if (line === "screen" && huddleScreens(call.participants).length >= PING_HUDDLE_MAX_SCREENS) {
      update(call.sessionId, { notice: { kind: "screens-full", detail: null } });
      return;
    }
    update(call.sessionId, { notice: null });
    opening.add(key);
    const track = call.local[line] ?? (await open(call.sessionId, line));
    opening.delete(key);
    if (!track || !isCurrent(call.sessionId)) return;
    track.enabled = true;
    setLocal(call.sessionId, line, track);
    live?.mesh.setTrack(line, track);
    setMedia(call.sessionId, mediaOf(line, true));
  };

  /** Connects to everyone the server names, and to nobody else unless this client is just back. */
  const showPeople = (sessionId: string, present: ReadonlyArray<PingHuddleParticipant>) => {
    const { call } = state;
    if (call?.sessionId !== sessionId) return;
    const back = live?.back;
    const isKept = (one: PingHuddleParticipant) =>
      back?.heard.has(one.sessionId) === false &&
      back.members?.includes(one.pubkey) !== false &&
      call.peers.some((peer) => peer.sessionId === one.sessionId && peer.status === "connected");
    const participants = back ? [...present, ...call.participants.filter(isKept)] : present;
    update(sessionId, { participants });
    live?.mesh.setPeers(participants);
    const screens = huddleScreens(participants);
    const isSharing = participants.some(
      (one) => one.sessionId === sessionId && one.media.screenSince !== null,
    );
    if (!isSharing || screens.includes(sessionId) || state.call?.media.screenSince === null) return;
    turnOff("screen");
    update(sessionId, { notice: { kind: "screens-full", detail: null } });
  };

  const receive = (sessionId: string, event: PingHuddleEvent) => {
    if (!isCurrent(sessionId)) return;
    switch (event._tag) {
      case "joined":
        return update(sessionId, { huddle: event.huddle, joinedAt: event.joinedAt });
      case "participants": {
        const back = live?.back;
        if (back) {
          back.present = event.participants;
          for (const one of event.participants) back.heard.add(one.sessionId);
          back.timer ??= setTimeout(() => {
            if (live?.back !== back) return;
            live.back = null;
            showPeople(sessionId, back.present ?? []);
          }, HUDDLE_BACK_WITHIN_MS);
        }
        return showPeople(sessionId, event.participants);
      }
      case "members": {
        const back = live?.back;
        if (!back) return;
        back.members = event.members;
        return back.present ? showPeople(sessionId, back.present) : undefined;
      }
      case "signal":
        return live?.mesh.receive(event.from, event.signal);
      case "declined":
        return update(sessionId, { declined: [...state.call!.declined, event.pubkey] });
    }
  };

  /** Joins this conversation's huddle, or starts one. Leaves the one it was in. */
  const join = async (target: {
    readonly environmentId: EnvironmentId;
    readonly groupId: string;
    readonly huddle: PingHuddleRef | null;
  }) => {
    if (state.call?.groupId === target.groupId && state.call.environmentId === target.environmentId)
      return;
    leave();
    const { environmentId, groupId } = target;
    const sessionId = createId();
    set({
      ended: null,
      call: {
        environmentId,
        groupId,
        sessionId,
        huddle: null,
        joinedAt: null,
        participants: [],
        peers: [],
        media: { audio: false, video: false, screenSince: null },
        local: NO_TRACKS,
        notice: null,
        declined: [],
      },
    });
    // Without a microphone it joins muted: listening is still worth something.
    const microphone = await open(sessionId, "audio");
    if (!isCurrent(sessionId)) return;
    /** One queue for each person: an offer must not arrive after its candidates. */
    const queues = new Map<string, Promise<unknown>>();
    const mesh = createHuddleMesh({
      sessionId,
      createConnection,
      createId,
      send: (to, signal) => {
        const send = () =>
          transport.act(environmentId, { _tag: "signal", sessionId, to, signal }).then(
            (refusal) => {
              // Anything else mends itself with the next attempt, or shows as no connection.
              if (refusal?.isTooLarge)
                update(sessionId, { notice: { kind: "too-large", detail: null } });
            },
            () => undefined,
          );
        queues.set(to.sessionId, (queues.get(to.sessionId) ?? Promise.resolve()).then(send));
      },
      onChange: (peers) => update(sessionId, { peers }),
    });
    if (microphone) {
      setLocal(sessionId, "audio", microphone);
      mesh.setTrack("audio", microphone);
      setMedia(sessionId, { audio: true });
    }
    let hasEnded = false;
    let close: () => void = () => undefined;
    live = { mesh, close: () => close(), back: null };
    close = transport.join({
      environmentId,
      sessionId,
      input: () => {
        const joinedAt = state.call?.joinedAt ?? null;
        if (live?.mesh === mesh && joinedAt !== null) {
          clearTimeout(live.back?.timer);
          live.back = { heard: new Set(), present: null, members: null, timer: undefined };
        }
        return {
          groupId,
          sessionId,
          media: state.call?.media ?? { audio: false, video: false, screenSince: null },
          huddle: state.call?.huddle ?? target.huddle,
          joinedAt,
        };
      },
      onEvent: (event) => receive(sessionId, event),
      onEnd: (reason) => {
        hasEnded = true;
        if (isCurrent(sessionId)) stop(reason);
      },
    });
    if (hasEnded) close();
  };

  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    join,
    leave,
    turnOn,
    turnOff,
    /** Uses the microphone chosen now, muted or not as before. */
    switchMicrophone: async () => {
      const { call } = state;
      if (!call) return;
      const track = await open(call.sessionId, "audio");
      if (!track || !state.call) return;
      state.call.local.audio?.stop();
      track.enabled = state.call.media.audio;
      setLocal(call.sessionId, "audio", track);
      if (state.call.media.audio) live?.mesh.setTrack("audio", track);
    },
    /**
     * Rings one person at `people`. `isTheirs` knows all their computers: they may have declined on
     * another one. Answers with what went wrong, or null.
     */
    ring: async (people: ReadonlyArray<string>, isTheirs: (pubkey: string) => boolean) => {
      const { call } = state;
      if (!call) return null;
      update(call.sessionId, { declined: call.declined.filter((pubkey) => !isTheirs(pubkey)) });
      const refusal = await act({ _tag: "ring", sessionId: call.sessionId, people });
      return refusal?.detail ?? null;
    },
    retry: (sessionId: string) => live?.mesh.retry(sessionId),
    dismissNotice: () => state.call && update(state.call.sessionId, { notice: null }),
    dismissEnded: () => set({ ...state, ended: null }),
  };
}
