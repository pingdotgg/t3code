type HeardWord = { readonly text: string; readonly t0Ms: number; readonly t1Ms: number };

// Hears the current phrase again on every update, so later words correct a misheard earlier one
// and nothing waits for a stream's look-ahead. A pause confirmed by later speech settles words,
// which bounds each pass. Self-contained because the native worker embeds this factory.
export function createLiveTranscript(decode: (pcm: Float32Array) => Promise<readonly HeardWord[]>) {
  type Word = { readonly text: string; readonly mid: number; readonly end: number };
  const rate = 16_000;
  const frame = 512;
  // Decode at most every 200 ms of new audio. After a slow pass, leave the GPU idle for half as
  // long again, at most `rest`, so one stalled pass does not hold the text back twice.
  const interval = 0.2 * rate;
  const rest = 0.5 * rate;
  // Settled audio kept as context, silence kept after speech, and speech needed to guess a word.
  const context = 6 * rate;
  const tail = 0.45 * rate;
  const trail = 1.65 * rate;
  const onset = 0.4 * rate;
  // Settle at a pause of `gap` with `confirm` of later speech once a phrase reaches `phrase`.
  // Without one, `cap` settles at the widest gap, so a pass never covers much more than that.
  const phrase = 5 * rate;
  const cap = 9 * rate;
  const longest = 13 * rate;
  const gap = Math.round((0.3 * rate) / frame);
  const confirm = 1.5 * rate;
  const recent = 0.7 * rate;

  let pcm = new Float32Array(32 * rate);
  let dropped = 0;
  let length = 0;
  const probs: number[] = [];
  let start = 0;
  let settledTo = 0;
  let heardTo = -1;
  let heardAt = 0;
  let spentMs = 0;
  let settledText = "";
  let settledWords: Word[] = [];
  let words: Word[] = [];
  let shown: string[] = [];

  const key = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const join = (left: string, right: string) => (left && right ? `${left} ${right}` : left + right);
  const speaking = (i: number) => (probs[i] ?? 0) > 0.3;
  // A soft last word can stay under the speech threshold. Reach for it only when something is
  // there, so stopping after real silence needs no further pass.
  const reach = (last: number) =>
    probs.slice((last + tail) / frame, (last + trail) / frame).some((p) => p > 0.1) ? trail : tail;
  // A phrase that follows a full stop opens a sentence even when its own pass cannot tell.
  const opened = (text: string) =>
    /(?<!\b[ap]\.m)[.!?]$/i.test(settledText) && /^[\p{Ll}'’]+(?![\p{L}\p{N}])/u.test(text)
      ? text[0]!.toUpperCase() + text.slice(1)
      : text;

  // The speech not settled yet, at most `longest` of it.
  const speech = () => {
    const limit = Math.min(probs.length, Math.floor((start + longest) / frame));
    let first = -1;
    let last = -1;
    for (let i = Math.floor(start / frame); i < limit; i++) {
      if (!speaking(i) || !(speaking(i - 1) || speaking(i + 1))) continue;
      if (first < 0) first = i;
      last = i;
    }
    const complete = limit === probs.length;
    return first < 0
      ? { found: false as const, limit: limit * frame, complete }
      : { found: true as const, first: first * frame, last: (last + 1) * frame, complete };
  };

  const settlePoint = (last: number) => {
    if (last - start < phrase) return undefined;
    const forced = last - start >= cap;
    const limit = last - confirm;
    let best: { readonly at: number; readonly run: number } | undefined;
    let run = 0;
    for (let i = Math.ceil(start / frame); (i + 1) * frame <= limit; i++) {
      if (!speaking(i)) {
        run++;
        continue;
      }
      const at = Math.floor((i - run / 2) * frame);
      if (run >= (forced ? 1 : gap) && at - start > 2 * rate && (!forced || run > (best?.run ?? 0)))
        best = { at, run };
      run = 0;
    }
    return best?.at ?? (forced ? limit : undefined);
  };

  // Passes disagree by a few frames on when a word was said. Continue after the last settled
  // words by their text, and by time only when they were heard differently.
  const firstNew = (heard: readonly Word[]) => {
    const last = settledWords.at(-1);
    const before = settledWords.at(-2);
    let found = -1;
    let best = Number.NEGATIVE_INFINITY;
    if (last && key(last.text))
      for (const [i, word] of heard.entries()) {
        const distance = Math.abs(word.mid - last.mid) / rate;
        if (distance > 0.8 || key(word.text) !== key(last.text)) continue;
        const pair = before && i > 0 && key(heard[i - 1]!.text) === key(before.text) ? 2 : 0;
        if (pair - distance <= best) continue;
        best = pair - distance;
        found = i;
      }
    if (found >= 0) return found + 1;
    const at = heard.findIndex((word) => word.mid >= settledTo);
    return at < 0 ? heard.length : at;
  };

  const settle = (at: number) => {
    let count = 0;
    while (count < words.length && words[count]!.mid < at) count++;
    const done = words.slice(0, count);
    settledText = join(settledText, opened(done.map((word) => word.text).join(" ")));
    settledWords = [...settledWords, ...done].slice(-2);
    words = words.slice(count);
    shown = shown.slice(count);
    start = settledTo = at;
    const unused = Math.max(0, start - context) - dropped;
    if (unused > 8 * rate) {
      pcm.copyWithin(0, unused, length - dropped);
      dropped += unused;
    }
  };

  const hear = async (last: number, after = tail) => {
    const from = Math.max(dropped, start - (settledText ? context : 0));
    const to = Math.min(length, last + after);
    const began = performance.now();
    const heard = await decode(pcm.slice(from - dropped, to - dropped));
    spentMs = performance.now() - began;
    const located = heard.flatMap(({ text, t0Ms, t1Ms }): Word[] => {
      const word = text.trim();
      return word ? [{ text: word, mid: from + (t0Ms + t1Ms) * 8, end: from + t1Ms * 16 }] : [];
    });
    words = located.slice(firstNew(located));
    heardTo = to;
  };

  // The newest word is often a fragment of the one being said, and its full stop only means the
  // audio ended there. Keep a longer guess on screen instead of taking letters back.
  const steady = (next: string[]) => {
    const last = next.length - 1;
    if (last < 0) return next;
    next[last] = next[last]!.replace(/[.,!?…]+$/u, "");
    const same = next.slice(0, last).every((text, i) => key(text) === key(shown[i] ?? ""));
    return same && shown.length > last && key(shown[last]!).startsWith(key(next[last]!))
      ? [...next.slice(0, last), ...shown.slice(last)]
      : next;
  };

  return {
    append(chunk: Float32Array) {
      const used = length - dropped;
      if (used + chunk.length > pcm.length) {
        const grown = new Float32Array(Math.max(pcm.length * 2, used + chunk.length));
        grown.set(pcm.subarray(0, used));
        pcm = grown;
      }
      pcm.set(chunk, used);
      length += chunk.length;
    },
    /** Speech probabilities per 512 samples, in order. */
    score(scores: readonly number[]) {
      for (const probability of scores) probs.push(probability);
    },
    /** The text to show, or null when nothing changed. `committed` words are unlikely to move. */
    async preview(): Promise<{ committed: string; tentative: string } | null> {
      const busy = spentMs * 16;
      if (length - heardAt < Math.max(interval, busy + Math.min(busy / 2, rest))) return null;
      const now = speech();
      if (!now.found) {
        // Silence on its own makes the decoder invent a word, so it is never decoded.
        start = Math.max(start, now.limit - tail);
        return null;
      }
      if (Math.min(length, now.last + tail) <= heardTo) {
        // A long pause ends even a short phrase; speech after it is out of reach until then.
        if (!now.complete) settle(now.last + tail);
        return null;
      }
      if (now.complete && !settledText && now.last - now.first < onset) return null;
      heardAt = length;
      await hear(now.last);
      const paused = length - now.last >= tail;
      const raw = words.map((word) => word.text);
      const next = paused ? raw : steady(raw);
      let stable = 0;
      while (
        stable < words.length &&
        key(next[stable]!) === key(shown[stable] ?? "") &&
        (paused || words[stable]!.end < now.last - recent)
      )
        stable++;
      shown = next;
      const text = opened(next.join(" "));
      const split = next.slice(0, stable).join(" ").length;
      const committed = join(settledText, text.slice(0, split));
      const tentative = text.slice(split).trimStart();
      const at = settlePoint(now.last);
      if (at !== undefined) settle(at);
      return { committed: committed && tentative ? `${committed} ` : committed, tentative };
    },
    async finish(): Promise<string> {
      for (;;) {
        const now = speech();
        if (!now.found) {
          words = [];
          if (now.complete) return settledText;
          start = now.limit;
          continue;
        }
        const after = now.complete ? reach(now.last) : tail;
        if (Math.min(length, now.last + after) > heardTo) await hear(now.last, after);
        if (now.complete) return join(settledText, opened(words.map((w) => w.text).join(" ")));
        // Audio that arrived faster than it was decoded still settles one phrase at a time.
        settle(settlePoint(now.last) ?? now.last + tail);
        heardTo = -1;
      }
    },
  };
}
