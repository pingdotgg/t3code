// oxlint-disable effecttsgo/global-timers -- Plain callbacks: its owner is a window, not an Effect.
/**
 * The live session's microphone for an app that holds it and the cluster call: who hears it and what the
 * server is told. The Mac's copy is native/desktop-control/{Launcher,TandemCallPill}.swift. This PC hears
 * whenever the call doesn't, if it has the model; otherwise what is said waits for a call.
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
  type HeardAudio,
  UnheardAudio,
  HearingGate,
  isMeaningfulUtterance,
  loudness,
  monotonicMs,
  pcmMs,
  TalkOver,
} from "./tandemCallHearing.ts";
import { TandemLocalHearing } from "./tandemLocalHearing.ts";

export interface TandemMicrophoneFace {
  readonly listening: boolean;
  readonly sleeping: boolean;
  /** It is open, and what will hear it isn't there yet. */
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
  /** The microphone failed, or nobody could hear it, for which this PC may need the speech model. */
  readonly problem: (what: { readonly failed: string } | { readonly needsModel: boolean }) => void;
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
  private capturing = false;
  private call: TandemCallConnection | undefined;
  /** Heard since the key was pressed, which may yet be nothing. */
  private readonly pressed = new UnheardAudio();
  private readonly held = new UnheardAudio();
  /** What is said is kept until it is known who hears it. */
  private isHeld = true;
  private readonly local: TandemLocalHearing;
  /** The server has the model for that. */
  private hearsLocally = false;
  /** The call was offered the microphone in this pause. */
  private offered = false;
  private talkOver = new TalkOver();
  private gate = new HearingGate();
  private hearing = false;
  private face = "";
  /** While the screen is locked: what the microphone does after it. */
  private afterLock: TandemListeningState | undefined;

  constructor(ports: TandemMicrophonePorts) {
    this.ports = ports;
    this.local = new TandemLocalHearing({
      emit: ports.emit,
      say: ({ id, text, final, heardAt, otherAccount }) => {
        const finished = final && text !== "";
        if (finished) ports.hush();
        ports.emit({
          event: finished ? "utterance" : "transcript",
          id,
          text,
          quietMs: Math.round(monotonicMs() - heardAt),
          ...(otherAccount ? { otherAccount } : {}),
        });
      },
      heardOut: () => {
        if (this.closing !== undefined && this.call?.joined !== true) this.stop();
      },
    });
  }

  /** Not while it only waits for the last words. */
  get isOn() {
    return this.on && this.closing === undefined;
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
    if (this.closing !== undefined) this.reopen(false);
    else if (this.on && this.sleeping) this.sleep(false);
    else if (this.on) this.stop();
    else this.start();
  }

  listen(on: boolean, sleeping = false) {
    if (this.isLocked) {
      if (this.afterLock !== "off")
        this.afterLock = !on ? "off" : sleeping ? "sleeping" : "listening";
      return;
    }
    // A held key's microphone goes off then, and must not start again.
    if (on && sleeping && this.on) return this.sleep(true);
    if (on) this.sleep(sleeping);
    if (on === this.isOn) return;
    if (on && this.closing !== undefined) this.reopen(false);
    else if (on) this.start();
    else this.stop();
  }

  /** Asleep, it is open only for the call to hear the user come back. */
  sleep(sleeping: boolean) {
    if (sleeping === this.sleeping) return;
    this.sleeping = sleeping;
    if (!this.on) return;
    this.held.clear();
    this.local.drop();
    // A held key opened it, so it goes back to off and not to waiting for its name.
    if (sleeping && (this.talk === "holding" || this.closing !== undefined)) return this.stop();
    this.tune();
    this.report();
  }

  /** Whether the server can hear for this microphone. */
  localHearing(ready: boolean) {
    if (ready === this.hearsLocally) return;
    this.hearsLocally = ready;
    if (!ready) {
      this.local.fail();
      if (this.state === "listening" && this.call === undefined) return this.unheard(false);
      this.isHeld = true;
      if (this.state === "listening" && this.call?.isOpen && !this.call.joined) {
        this.askToJoin(this.call);
      }
    } else if (this.state === "listening" && !this.call?.isOpen) this.hearHere();
    this.show();
  }

  localWords(...heard: Parameters<TandemLocalHearing["words"]>) {
    this.local.words(...heard);
  }

  controlKey(action: TandemControlKey) {
    if (this.isLocked) return;
    switch (action) {
      case "pressed":
        if (this.isOn) return;
        this.ports.hush();
        this.talk = "armed";
        return this.open();
      case "abandoned":
      case "hold-ended":
        return this.letGo();
      case "double-press":
        this.letGo();
        return this.toggle();
      case "hold": {
        if (this.isOn) {
          if (this.sleeping) this.sleep(false);
          return;
        }
        // Not armed when the microphone failed; starting over shows why.
        const armed = this.talk === "armed";
        if (this.closing !== undefined) this.reopen(armed);
        else this.start(armed);
        this.talk = "holding";
      }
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
      this.tune();
      return;
    }
    if ("accountChanged" in line) {
      // This PC still hears what waited for a call.
      if (this.hearsLocally && this.state === "listening" && this.call?.joined !== true) {
        this.hearHere();
      }
      this.held.clear();
      this.pressed.clear();
      this.local.accountChanged();
      if (this.call === undefined) return;
      this.call.otherAccount = true;
      this.call.close("closed");
      return;
    }
    if ("refused" in line) {
      const waits = this.on && !this.sleeping && this.call === undefined;
      if (waits && !this.hearsLocally) this.unheard();
      return;
    }
    const { call } = this;
    if (call === undefined || line.callId !== call.callId) return;
    if ("hello" in line) this.join(call, line.hello);
    else if ("stay" in line) {
      if (!call.joined && this.state === "listening" && this.hearsLocally) this.hearHere();
    } else if ("frame" in line) call.pass(line.frame);
    else if ("close" in line) call.close("closed");
  }

  hears(turn: number, pcm: Uint8Array) {
    if (turn !== this.turn || !this.capturing) return;
    const piece = { pcm, heardAt: monotonicMs() };
    if (this.talk === "armed") return this.pressed.add(piece);
    const level = loudness(pcm);
    const ms = pcmMs(pcm.length);
    // Asleep, the talk in the room is not for Tandem.
    if (this.talkOver.hears(level, ms) && !this.sleeping) this.ports.hush();
    this.hearing = this.gate.hears(level, ms) && !this.sleeping;
    this.give(piece);
    this.show();
  }

  private give(piece: HeardAudio) {
    if (this.call?.joined) this.call.hears(piece);
    else if (this.sleeping) {
      // Only the call may hear the room while Tandem sleeps.
    } else if (this.isHeld) this.held.add(piece);
    else {
      this.local.hears(piece);
      this.joinInPause();
    }
  }

  captureFailed(turn: number, text: string) {
    if (turn !== this.turn || !this.capturing) return;
    if (this.on) {
      this.talk = "none";
      this.shut();
      this.report();
      this.ports.problem({ failed: text });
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
    this.letGo();
  }

  /** The live session or its server is gone. */
  end() {
    if (this.isLocked) this.afterLock = "off";
    const { call } = this;
    this.call = undefined;
    call?.close("closed");
    this.talk = "none";
    this.shut();
    this.local.drop();
    this.hearsLocally = false;
    this.show();
  }

  private start(armed = false) {
    this.ports.hush();
    this.on = true;
    this.held.clear();
    this.isHeld = true;
    for (const piece of this.pressed.take()) this.held.add(piece);
    this.began(armed);
    this.report();
  }

  /** Before the last words from before are in, which still come. */
  private reopen(armed: boolean) {
    this.ports.hush();
    clearTimeout(this.closing);
    this.closing = undefined;
    this.call?.reopens(armed);
    this.began(armed);
    if (this.sleeping) this.sleep(false);
    for (const piece of this.pressed.take()) this.give(piece);
    this.show();
  }

  private began(armed: boolean) {
    this.talk = "none";
    this.pushToTalk = armed;
    if (this.sleeping) this.tune();
    else if (!armed) this.open();
    this.ports.chime("start");
  }

  /** Asleep only the call hears, so without one the microphone closes until the next is live. */
  private tune() {
    if (this.talk === "armed") return;
    const opens = this.isOn && (!this.sleeping || this.call?.isLive === true);
    if (opens === this.capturing) return;
    if (opens) this.open();
    else this.close();
  }

  private stop() {
    this.shut();
    this.ports.chime("end");
    this.report();
  }

  private open() {
    this.pressed.clear();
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
    clearTimeout(this.closing);
    this.closing = undefined;
    // A key pressed meanwhile begins the next one.
    if (this.talk !== "armed") {
      this.talk = "none";
      this.close();
    }
    this.held.clear();
    // What was said before it went off still counts, as it does on the call.
    this.local.finish();
  }

  private letGo() {
    const { talk } = this;
    this.talk = "none";
    if (talk === "armed") {
      this.close();
      this.pressed.clear();
    }
    if (talk !== "holding") return;
    this.close();
    this.awaitLastWords();
    this.call?.letGo(this.pushToTalk);
    if (!this.isHeld && this.call?.joined !== true) this.finishHere();
    this.show();
  }

  private awaitLastWords() {
    clearTimeout(this.closing);
    this.closing = setTimeout(() => {
      if (this.call?.joined) this.call.close("slow");
      else this.unheard();
    }, LAST_WORDS_WITHIN_MS);
  }

  /** The key was let go, so what this PC has heard is all there is. */
  private finishHere() {
    this.local.finish();
    if (this.closing !== undefined && this.local.isHeardOut) this.stop();
  }

  /** This PC hears from here on, and first whatever was held. */
  private hearHere() {
    this.isHeld = false;
    for (const piece of this.held.take()) this.local.hears(piece);
    if (this.closing !== undefined) this.finishHere();
  }

  /** Asks once in every pause, as the server may still be deciding on what this PC heard. */
  private joinInPause() {
    if (!this.local.paused) this.offered = false;
    else if (!this.offered && this.call?.isOpen) this.askToJoin(this.call);
  }

  private get state(): TandemListeningState {
    return !this.on ? "off" : this.sleeping ? "sleeping" : "listening";
  }

  /** Tells the server and the call what the microphone does, whoever changed it. */
  private report() {
    const { state, call } = this;
    this.show();
    this.ports.emit({ event: "listening", state });
    if (call?.joined) call.listens(state, this.pushToTalk, this.held.take());
    else if (state === "off") return;
    else if (call?.isOpen) {
      this.isHeld = true;
      this.askToJoin(call);
    } else {
      if (this.hearsLocally && state === "listening") this.hearHere();
      if (call === undefined) this.ports.emit({ event: "call", state: "wanted" });
    }
  }

  /** The server may still be deciding on earlier words, so it says when. */
  private askToJoin({ callId }: TandemCallConnection) {
    this.offered = true;
    this.ports.emit({ event: "call", callId, state: "idle" });
  }

  private join(call: TandemCallConnection, hello: Parameters<TandemCallConnection["join"]>[0]) {
    if (!this.on || call.joined) return;
    if (!this.isHeld && !this.sleeping) {
      if (!this.local.paused) {
        this.offered = false;
        return;
      }
      for (const piece of this.local.takeLead()) this.held.add(piece);
    }
    call.join(hello, this.state, this.pushToTalk, this.held.take());
    this.tune();
    if (this.closing !== undefined) call.letGo(this.pushToTalk);
    this.show();
  }

  private callSays(call: TandemCallConnection, event: TandemCallEvent) {
    const { callId } = call;
    switch (event.kind) {
      case "opened":
        if (this.on && (this.isHeld || this.sleeping)) this.askToJoin(call);
        else if (this.on) this.joinInPause();
        return;
      case "live":
        this.tune();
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
        this.offered = false;
        this.tune();
        const heardHere = this.hearsLocally && this.state === "listening";
        const { unfinished } = call;
        const rest = heardHere && call.joined ? call.takeRest() : undefined;
        // Before the end, so that whoever decides next has every word.
        if (unfinished !== undefined && rest?.again === undefined) {
          this.say(call, unfinished.utterance, unfinished);
        }
        this.ports.emit({ event: "call", callId, state: "ended", reason: event.reason });
        if (heardHere) {
          if (rest !== undefined) this.local.resume(rest, call.otherAccount);
          if (this.closing !== undefined) this.awaitLastWords();
          this.hearHere();
        } else if (this.state === "listening") {
          if (event.reason !== "dropped") return this.unheard();
          // The server asks for another at once, which hears what this one didn't.
          this.isHeld = true;
          for (const piece of call.takeUnheard()) this.held.add(piece);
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

  private unheard(needsModel = !this.hearsLocally) {
    this.stop();
    this.ports.problem({ needsModel });
  }

  private show() {
    const waits = this.state === "listening" && this.isHeld && this.call?.joined !== true;
    if (!waits) {
      clearTimeout(this.waiting);
      this.waiting = undefined;
    } else {
      this.waiting ??= setTimeout(() => {
        if (!this.hearsLocally) return this.unheard();
        this.hearHere();
        this.show();
      }, JOINS_WITHIN_MS);
    }
    const face: TandemMicrophoneFace = {
      listening: this.isOn,
      sleeping: this.isOn && this.sleeping,
      connecting:
        this.isOn && this.state === "listening" && this.isHeld && this.call?.isLive !== true,
      hearing: this.hearing,
      onCall: this.isOn && this.call?.isLive === true,
    };
    const key = JSON.stringify(face);
    if (key === this.face) return;
    this.face = key;
    this.ports.changed(face);
  }
}
