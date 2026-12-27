import * as Effect from "effect/Effect";
import type { SpeechStreamText } from "@t3tools/contracts/speech";

// Words cleaned again on every update. Older sentences keep the text already shown for them.
const REVISED_WORDS = 70;
const KEPT_WORDS = 30;

const words = (text: string) => text.split(/\s+/).filter(Boolean);
const key = (word: string | undefined) => word?.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const join = (left: string, right: string) => (left && right ? `${left} ${right}` : left + right);
// The start of a spoken correction or edit command, which needs the sentences before it.
const revises = /^(?:no|sorry|wait|actually|i mean|make (?:it|that)|scratch|scrap|strike)\b/i;
// A cancel at the end of a chunk can be followed by another that acts on the sentence before.
const edits = /\b(?:(?:scratch|scrap|strike) that|actually[ ,]+no)[.!?]\s*$/i;
// A cancel left at the start had nothing recent to cancel, so it means a sentence settled earlier.
const unspent = /^(?:scratch|scrap|strike) that(?=$|[,;.!?—–](?:\s|$))/i;

/**
 * Cleans a dictation while it is spoken. Only the recent sentences are cleaned on each update,
 * so an update costs the same however long the recording is, and the final text reuses the
 * sentences already shown instead of changing them when recording stops.
 */
export function makeLivePreview(
  clean: (text: string) => Effect.Effect<{ readonly text: string; readonly complete: boolean }>,
) {
  let done = { raw: "", clean: "" };
  let solid: string[] = [];

  const settle = Effect.fnUntraced(function* (committed: string) {
    const rest = committed.slice(done.raw.length);
    if (words(rest).length <= REVISED_WORDS) return;
    let end = 0;
    for (const match of rest.matchAll(/[.!?]\s+/g)) {
      const at = match.index + match[0].length;
      const after = rest.slice(at);
      if (words(after).length < KEPT_WORDS) break;
      if (end > 0 && words(rest.slice(0, at)).length > REVISED_WORDS) break;
      // Two later sentences stay, so an edit at the very end still has something to act on.
      const next = after.split(/(?<=[.!?])\s+/).slice(0, 2);
      if (next.length < 2 || !/[.!?]$/.test(next[1]!)) break;
      if (!next.some((part) => revises.test(part)) && !edits.test(rest.slice(0, at))) end = at;
    }
    if (end === 0) return;
    const cleaned = yield* clean(rest.slice(0, end).trim());
    // A cleaner that missed its deadline gets these words again on the next update.
    if (!cleaned.complete) return;
    done = { raw: done.raw + rest.slice(0, end), clean: join(done.clean, cleaned.text) };
  });

  const cleanRest = Effect.fnUntraced(function* (raw: string) {
    const rest = revised(raw);
    if (!rest) return "";
    const { text } = yield* clean(rest);
    if (!done.raw || !unspent.test(text)) return text;
    done = { raw: "", clean: "" };
    return (yield* clean(raw.trim())).text;
  });

  const revised = (text: string) => {
    if (!text.startsWith(done.raw)) done = { raw: "", clean: "" };
    return text.slice(done.raw.length).trim();
  };

  return {
    // Per-chunk work, covered by the stream's own span.
    update: Effect.fnUntraced(function* ({ committed, tentative }: SpeechStreamText) {
      const raw = committed + tentative;
      revised(raw);
      yield* settle(committed);
      const rest = revised(raw);
      const cleaned = yield* cleanRest(raw);
      // The cleaner ends a sentence the speaker is still in the middle of.
      const text = /[.,!?]$/.test(rest) ? cleaned : cleaned.replace(/[.,!?]+$/, "");
      const all = words(join(done.clean, text));
      // A filler removed from the tentative words must not turn settled ones translucent again.
      let kept = 0;
      while (kept < solid.length && key(solid[kept]) === key(all[kept])) kept++;
      const stable = Math.max(kept, all.length - words(tentative).length);
      solid = all.slice(0, stable);
      const shown = solid.join(" ");
      const moving = all.slice(stable).join(" ");
      return { committed: shown && moving ? `${shown} ` : shown, tentative: moving };
    }),
    finish: Effect.fnUntraced(function* (raw: string) {
      const cleaned = yield* cleanRest(raw);
      return join(done.clean, cleaned);
    }),
  };
}
