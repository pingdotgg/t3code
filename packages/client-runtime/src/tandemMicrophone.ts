// oxlint-disable effecttsgo/global-timers -- Plain callbacks: its owner is a window, not an Effect.
/**
 * The live session's microphone for an app that holds it and the cluster call: when it is open, who
 * hears it, and what the server is told. The Mac's helper has its own copy in Swift
 * (native/desktop-control/{Launcher,TandemCallPill}.swift). Here only the call hears, so until it has
 * joined what is said waits for it, and with no call to be had the microphone goes off.
 */
import type { TandemListeningState } from "@t3tools/contracts/tandemSession";
import type {
  TandemCallLine,
  TandemControlKey,
  TandemSurfaceEvent,
} from "@t3tools/contracts/tandemSurface";

import {
  type OpenTandemCallSocket,
  TandemCallConnection,
  type TandemCallEvent,
} from "./tandemCallConnection.ts";
import {
  type CallUtterance,
  UnheardAudio,
  HearingGate,
  isMeaningfulUtterance,
  loudness,
  monotonicMs,
  pcmMs,
  TalkOver,
} from "./tandemCallHearing.ts";

export interface TandemMicrophoneFace {
  readonly listening: boolean;
  readonly sleeping: boolean;
  /** It is open, and the call that will hear it isn't there yet. */
  readonly connecting: boolean;
  /** The user is being heard right now. */
  readonly hearing: boolean;
  readonly onCall: boolean;
}

export interface TandemMicrophonePorts {
  /** Captures for this turn, or stops capturing. Audio and failures name the turn they belong to. */
  readonly capture: (turn: number | null) => void;
  readonly openSocket: OpenTandemCallSocket;
  readonly emit: (event: TandemSurfaceEvent) => void;
  readonly chime: (which: "start" | "end") => void;
  /** Cuts off a reply being read aloud. */
  readonly hush: () => void;
  /** Undefined: nobody could hear the user. */
  readonly problem: (text: string | undefined) => void;
  readonly changed: (face: TandemMicrophoneFace) => void;
}

/** How long an open microphone waits for a call to hear it. */
const JOINS_WITHIN_MS = 30_000;
/** How long the last words may take after the key is let go. */
const LAST_WORDS_WITHIN_MS = 10_000;

export class TandemMicrophone {
  private readonly ports: TandemMicrophonePorts;
  private on = false;
  private sleeping = false;
  private talk: "none" | "armed" | "holding" = "none";
  private pushToTalk = false;
  /** Set while the microphone is closed and the last words are still on their way. */
  private closing: ReturnType<typeof setTimeout> | undefined;
  private waiting: ReturnType<typeof setTimeout> | undefined;
  private turn = 0;
  /** When the newest audio came. */
  private heardAt = 0;
  private capturing = false;
  private call: TandemCallConnection | undefined;
  private readonly held = new UnheardAudio();
  private talkOver = new TalkOver();
  private gate = new HearingGate();
  private hearing = false;
  private face = "";
  /** While the screen is locked: what the microphone does after it. */
  private afterLock: TandemListeningState | undefined;

  constructor(ports: TandemMicrophonePorts) {
    this.ports = ports;
  }

  get isOn() {
    return this.on;
  }

  /**
   * Locked, it is off as if the user switched it off, and afterwards it does what it did before. Work
   * goes on meanwhile.
   */
  screen(isLocked: boolean) {
    const after = this.afterLock;
    if (isLocked === (after !== undefined)) return;
    if (isLocked) {
      // A held key opened it only for as long as it is held.
      const held = this.talk !== "none" || this.closing !== undefined;
      if (this.talk === "armed") this.letGo();
      this.afterLock = held ? "off" : this.state;
      if (this.on) this.stop();
      return;
    }
    this.afterLock = undefined;
    if (after !== "off") this.listen(true, after === "sleeping");
  }

  get isLocked() {
    return this.afterLock !== undefined;
  }

  /** The microphone button. */
  toggle() {
    if (this.isLocked) return;
    if (this.on && this.sleeping) this.sleep(false);
    else if (this.on) this.stop();
    else this.start();
  }

  listen(on: boolean, sleeping = false) {
    if (this.isLocked) {
      if (this.afterLock !== "off")
        this.afterLock = !on ? "off" : sleeping ? "sleeping" : "listening";
      return;
    }
    if (on) this.sleep(sleeping);
    if (on === this.on) return;
    if (on) this.start();
    else this.stop();
  }

  /** Asleep, it stays open for the call to hear the user come back. */
  sleep(sleeping: boolean) {
    if (sleeping === this.sleeping) return;
    this.sleeping = sleeping;
    if (!this.on) return;
    this.held.clear();
    this.report();
  }

  controlKey(action: TandemControlKey) {
    if (this.isLocked) return;
    switch (action) {
      case "pressed":
        if (this.on) return;
        this.ports.hush();
        this.talk = "armed";
        return this.open();
      case "abandoned":
      case "hold-ended":
        return this.letGo();
      case "double-press":
        this.letGo();
        return this.toggle();
      case "hold":
        if (this.on) {
          if (this.sleeping) this.sleep(false);
          return;
        }
        // Not armed when the microphone failed; starting over shows why.
        this.start(this.talk === "armed");
        this.talk = "holding";
    }
  }

  line(line: TandemCallLine) {
    if ("microphone" in line) {
      const { microphone } = line;
      if (this.isLocked) return this.listen(microphone !== "off", microphone === "sleeping");
      if (!this.on) return;
      if (line.microphone === "off") this.stop();
      else this.sleep(line.microphone === "sleeping");
      return;
    }
    if ("connect" in line) {
      const { connect } = line;
      const before = this.call;
      this.call = undefined;
      before?.close("replaced");
      this.call = new TandemCallConnection(connect, this.ports.openSocket, (event) => {
        if (this.call?.callId === connect.callId) this.callSays(this.call, event);
      });
      return;
    }
    if ("accountChanged" in line) {
      this.held.clear();
      if (this.call === undefined) return;
      this.call.otherAccount = true;
      this.call.close("closed");
      return;
    }
    if ("refused" in line) {
      if (this.on && !this.sleeping && this.call === undefined) this.unheard();
      return;
    }
    const { call } = this;
    if (call === undefined || line.callId !== call.callId) return;
    if ("hello" in line) this.join(call, line.hello);
    else if ("frame" in line) call.pass(line.frame);
    else if ("close" in line) call.close("closed");
  }

  hears(turn: number, pcm: Uint8Array) {
    if (turn !== this.turn || !this.capturing) return;
    this.heardAt = monotonicMs();
    if (this.talk === "armed") return this.held.add(pcm);
    const level = loudness(pcm);
    const ms = pcmMs(pcm.length);
    // Asleep, the talk in the room is not for Tandem.
    if (this.talkOver.hears(level, ms) && !this.sleeping) this.ports.hush();
    this.hearing = this.gate.hears(level, ms) && !this.sleeping;
    if (this.call?.joined) this.call.hears(pcm, this.heardAt);
    else if (!this.sleeping) this.held.add(pcm);
    this.show();
  }

  captureFailed(turn: number, text: string) {
    if (turn !== this.turn || !this.capturing) return;
    if (this.on) {
      this.shut();
      this.report();
      this.ports.problem(text);
    } else {
      this.talk = "none";
      this.close();
    }
  }

  /** The server forgot the call, and no key says any more when it is let go. */
  helperGone() {
    const { call } = this;
    this.call = undefined;
    call?.close("closed");
    if (this.on) this.unheard();
    else this.letGo();
  }

  /** The live session or its server is gone. */
  end() {
    if (this.isLocked) this.afterLock = "off";
    const { call } = this;
    this.call = undefined;
    call?.close("closed");
    this.shut();
    this.show();
  }

  private start(armed = false) {
    this.ports.hush();
    this.talk = "none";
    this.pushToTalk = armed;
    this.on = true;
    if (!armed) this.open();
    this.ports.chime("start");
    this.report();
  }

  private stop() {
    this.shut();
    this.ports.chime("end");
    this.report();
  }

  private open() {
    this.held.clear();
    this.talkOver = new TalkOver();
    this.gate = new HearingGate();
    this.capturing = true;
    this.turn += 1;
    this.ports.capture(this.turn);
  }

  private close() {
    this.hearing = false;
    if (!this.capturing) return;
    this.capturing = false;
    this.ports.capture(null);
  }

  private shut() {
    this.on = false;
    this.sleeping = false;
    this.talk = "none";
    clearTimeout(this.closing);
    this.closing = undefined;
    this.close();
    this.held.clear();
  }

  private letGo() {
    const { talk } = this;
    this.talk = "none";
    if (talk === "armed") {
      this.close();
      this.held.clear();
    }
    // Told to sleep during the hold, it stays asleep.
    if (talk !== "holding" || this.sleeping) return;
    this.close();
    this.closing = setTimeout(() => {
      if (this.call?.joined) this.call.close("slow");
      else this.unheard();
    }, LAST_WORDS_WITHIN_MS);
    this.call?.letGo(this.pushToTalk);
    this.show();
  }

  private get state(): TandemListeningState {
    return !this.on ? "off" : this.sleeping ? "sleeping" : "listening";
  }

  /** Tells the server and the call what the microphone does, whoever changed it. */
  private report() {
    const { state, call } = this;
    this.show();
    this.ports.emit({ event: "listening", state });
    if (call?.joined) call.listens(state, this.pushToTalk, this.held.take(), this.heardAt);
    else if (state === "off") return;
    else if (call?.isOpen) this.askToJoin(call);
    else if (call === undefined) this.ports.emit({ event: "call", state: "wanted" });
  }

  /** The server may still be deciding on earlier words, so it says when. */
  private askToJoin({ callId }: TandemCallConnection) {
    this.ports.emit({ event: "call", callId, state: "idle" });
  }

  private join(call: TandemCallConnection, hello: Parameters<TandemCallConnection["join"]>[0]) {
    if (!this.on || call.joined) return;
    call.join(hello, this.state, this.pushToTalk, this.held.take(), this.heardAt);
    if (this.closing !== undefined) call.letGo(this.pushToTalk);
    this.show();
  }

  private callSays(call: TandemCallConnection, event: TandemCallEvent) {
    const { callId } = call;
    switch (event.kind) {
      case "opened":
        if (this.on) this.askToJoin(call);
        return;
      case "live":
        this.show();
        return this.ports.emit({ event: "call", callId, state: "live" });
      case "words":
        for (const utterance of event.utterances) this.say(call, utterance, event);
        return;
      case "heard-out":
        if (this.closing !== undefined) this.stop();
        return;
      case "frame":
        return this.ports.emit({ event: "call", callId, frame: event.frame });
      case "ended": {
        this.call = undefined;
        // Before the end, so that whoever decides next has every word.
        const { unfinished } = call;
        if (unfinished !== undefined) this.say(call, unfinished.utterance, unfinished);
        this.ports.emit({ event: "call", callId, state: "ended", reason: event.reason });
        if (this.state === "listening") {
          if (event.reason !== "dropped") return this.unheard();
          // The server asks for another at once, which hears what this one didn't.
          for (const pcm of call.unheard.take()) this.held.add(pcm);
        } else if (this.closing !== undefined) {
          return this.stop();
        }
        this.show();
      }
    }
  }

  private say(
    call: TandemCallConnection,
    utterance: CallUtterance,
    { rev, audioMs }: { readonly rev: number; readonly audioMs: number },
  ) {
    if (this.sleeping) return;
    const { id, text, settled, final } = utterance;
    const finished = final && isMeaningfulUtterance(text);
    if (finished) this.ports.hush();
    this.ports.emit({
      event: finished ? "utterance" : "transcript",
      id,
      text,
      quietMs: call.quietMs(utterance),
      ...(call.otherAccount ? { otherAccount: true } : {}),
      call: { callId: call.callId, rev, settled, audioMs },
    });
  }

  private unheard() {
    this.stop();
    this.ports.problem(undefined);
  }

  private show() {
    const waits = this.state === "listening" && this.call?.joined !== true;
    if (!waits) {
      clearTimeout(this.waiting);
      this.waiting = undefined;
    } else {
      this.waiting ??= setTimeout(() => this.unheard(), JOINS_WITHIN_MS);
    }
    const face: TandemMicrophoneFace = {
      listening: this.on,
      sleeping: this.on && this.sleeping,
      connecting: this.state === "listening" && this.call?.isLive !== true,
      hearing: this.hearing,
      onCall: this.on && this.call?.isLive === true,
    };
    const key = JSON.stringify(face);
    if (key === this.face) return;
    this.face = key;
    this.ports.changed(face);
  }
}
