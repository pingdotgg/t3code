import type { RunId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { secondTick } from "../clock.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

const SAMPLE_MS = 1_000;
const WINDOW_MS = 3_000;

function estimateTokens(text: string, start: number) {
  let bytes = 0;
  for (let i = start; i < text.length; i++) {
    const code = text.codePointAt(i)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (code >= 0x10000) i++;
  }
  return bytes / 4;
}

/** Measures newly observed, visible assistant text. Providers often only report usage at turn end. */
export function generationSpeedAtom(source: Atom.Atom<EnvironmentThreadState>, runId: RunId) {
  const streamingMessage = Atom.make((get) => {
    const state = get(source);
    if (state.status !== "live") return undefined;
    const projection = Option.getOrNull(state.data);
    const item = projection?.turnItems.findLast(
      (item) => item.type === "assistant_message" && item.runId === runId,
    );
    return item?.type === "assistant_message" && item.streaming ? item : undefined;
  }).pipe(Atom.setIdleTTL(0));

  return Atom.make((get): number | null => {
    let current = get.once(streamingMessage);
    let previousText = current?.text ?? "";
    let previousAt = performance.now();
    let lastGrowthAt = previousAt;
    let samples: { tokens: number; from: number }[] = [];
    let unsubscribeTick: (() => void) | undefined;

    function sample() {
      if (current === undefined) return;
      const now = performance.now();
      if (now - previousAt < SAMPLE_MS / 2) return;
      const text = current.text;
      if (text === previousText && samples.length === 0) {
        if (now - lastGrowthAt >= WINDOW_MS) stop();
        return;
      }
      if (now - previousAt >= WINDOW_MS || !text.startsWith(previousText)) {
        samples = [];
        lastGrowthAt = now;
      } else if (text.length > previousText.length) {
        samples.push({ tokens: estimateTokens(text, previousText.length), from: previousAt });
        lastGrowthAt = now;
      }
      previousText = text;
      previousAt = now;
      samples = samples.filter((point) => now - point.from <= WINDOW_MS + SAMPLE_MS / 2);
      const from = samples[0]?.from;
      const total = samples.reduce((sum, point) => sum + point.tokens, 0);
      get.setSelf(from === undefined ? null : Math.round((total * 10_000) / (now - from)) / 10);
      if (now - lastGrowthAt >= WINDOW_MS && samples.length === 0) stop();
    }

    function stop() {
      unsubscribeTick?.();
      unsubscribeTick = undefined;
    }

    get.subscribe(streamingMessage, (next) => {
      const reset =
        next?.id !== current?.id ||
        (next !== undefined && current !== undefined && !next.text.startsWith(current.text));
      if (reset) {
        stop();
        samples = [];
        previousText = next?.text ?? "";
        get.setSelf(null);
      }
      current = next;
      if (next === undefined) return;
      if (unsubscribeTick === undefined) {
        previousAt = lastGrowthAt = performance.now();
        unsubscribeTick = secondTick.subscribe(sample);
      } else if (samples.length === 0 && next.text.length > previousText.length) {
        // A short reply can finish before the next shared tick.
        sample();
      }
    });
    if (current !== undefined) unsubscribeTick = secondTick.subscribe(sample);
    get.addFinalizer(stop);
    return null;
  }).pipe(Atom.setIdleTTL(0));
}
