import type { TandemReplyOver } from "@t3tools/contracts/tandemSession";

/** `next`: another reply came, which the server hears of as the user's doing. */
type Cut = TandemReplyOver["cut"] | "next";

/** Without a turn: the user talked while there was no reply. */
type Over = (turn: number | undefined, cut?: TandemReplyOver["cut"]) => void;

/**
 * Tells the server when a reply it numbered is over, so that it can say the next one
 * (native/desktop-control/SpokenTurn.swift on the Mac).
 */
export class SpokenTurn {
  private turn: number | undefined;
  private ended = false;
  /** Those still to play. */
  private pieces = new Set<object>();
  private readonly over: Over;

  constructor(over: Over) {
    this.over = over;
  }

  begin(turn: number | undefined) {
    this.cut("next");
    this.turn = turn;
    this.ended = false;
    this.pieces = new Set();
  }

  /** One more piece of audio was queued. What it returns is for when that piece has played. */
  queued() {
    const piece = {};
    this.pieces.add(piece);
    return () => {
      if (this.pieces.delete(piece)) this.check();
    };
  }

  /** Nothing more of this reply comes. */
  end(turn: number) {
    // It never began here, or was over before its end was known.
    if (turn !== this.turn) return this.over(turn);
    this.ended = true;
    this.check();
  }

  is(turn: number) {
    return turn === this.turn;
  }

  cut(by: Cut) {
    if (this.turn !== undefined) this.finish(by === "next" ? "user" : by);
    // The next reply can be on its way here.
    else if (by === "user") this.over(undefined, by);
  }

  /** The speaker is gone, so nothing says when the rest has played. */
  lost() {
    this.pieces.clear();
    this.check();
  }

  private check() {
    if (this.ended && this.pieces.size === 0) this.finish();
  }

  private finish(cut?: TandemReplyOver["cut"]) {
    const { turn } = this;
    this.turn = undefined;
    if (turn !== undefined) this.over(turn, cut);
  }
}
