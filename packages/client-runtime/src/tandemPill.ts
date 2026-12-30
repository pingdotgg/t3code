/**
 * What the live session's pill shows and where it sits, for a client that draws it. The Mac's helper
 * has its own copy in Swift (native/desktop-control/SessionPill.swift); keep the two in step.
 */
import { type Msg, msg } from "gt-i18n";

import { insideRect, type Rect, type Spot } from "./tandemCardPlacement.ts";

export const TANDEM_PILL_SIZE = { width: 184, height: 36 } as const;

export interface TandemPillState {
  readonly listening: boolean;
  /** The microphone is open, but only to hear the user call Tandem back. */
  readonly sleeping: boolean;
  /** The microphone is open, and what will hear it isn't there yet. */
  readonly connecting: boolean;
  /** The user is being heard right now. */
  readonly hearing: boolean;
  /** Our cluster hears and decides, not the user's own subscription. */
  readonly onCall: boolean;
  readonly working: boolean;
  /** An approval is waiting for the user's yes. */
  readonly asking: boolean;
  /** One or two words about the work. */
  readonly status: string;
}

export interface TandemPillFace {
  readonly mark: "logo" | "faded-logo" | "moon" | "stop";
  readonly mic: "open" | "waiting" | "crossed";
  readonly words: string | Msg;
  readonly dimmed: boolean;
  readonly asking: boolean;
  readonly hearing: boolean;
  readonly onCall: boolean;
}

/** The pill is one size in every state, so each part has a fixed place. */
export function tandemPillFace(state: TandemPillState): TandemPillFace {
  const { listening, asking } = state;
  const sleeping = listening && state.sleeping;
  const busy = state.working || asking;
  return {
    mark: busy ? "stop" : sleeping ? "moon" : listening ? "logo" : "faded-logo",
    mic: sleeping ? "waiting" : listening ? "open" : "crossed",
    words:
      busy && state.status !== ""
        ? state.status
        : sleeping
          ? msg("Sleeping")
          : listening
            ? state.connecting
              ? msg("Connecting")
              : msg("Listening")
            : msg({ context: "the microphone is off" })`Off`,
    dimmed: !busy && !listening,
    asking,
    hearing: listening && !sleeping && state.hearing,
    onCall: listening && state.onCall,
  };
}

const RAIL_TOP = 12;
const RAIL_SIDE = 20;
const RAIL_REACH = 72;
const EDGE = 4;

/** Where the user put the pill, as its top centre's share of a display's free area. */
export type TandemPillPlace = Spot;

/** `null` is the pill's own place: top centre. */
export function tandemPillFrame(place: TandemPillPlace | null, room: Rect): Rect {
  const { width, height } = TANDEM_PILL_SIZE;
  const top =
    place === null
      ? { x: room.x + room.width / 2, y: room.y + RAIL_TOP }
      : { x: room.x + place.x * room.width, y: room.y + place.y * room.height };
  return insideRect({ x: top.x - width / 2, y: top.y, width, height }, room, EDGE);
}

/** Where a dragged pill stays: at the left, middle or right of the top edge when it is let go near it. */
export function droppedTandemPill(frame: Rect, room: Rect): TandemPillPlace {
  let x = frame.x + frame.width / 2;
  let y = frame.y;
  if (Math.abs(y - (room.y + RAIL_TOP)) < RAIL_REACH) {
    const left = room.x + RAIL_SIDE + frame.width / 2;
    const right = room.x + room.width - RAIL_SIDE - frame.width / 2;
    const middle = room.x + room.width / 2;
    const from = x;
    x = [left, middle, right].reduce((best, next) =>
      Math.abs(next - from) < Math.abs(best - from) ? next : best,
    );
    y = room.y + RAIL_TOP;
  }
  return { x: (x - room.x) / room.width, y: (y - room.y) / room.height };
}
