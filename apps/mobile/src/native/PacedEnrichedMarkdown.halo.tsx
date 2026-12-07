import { useEffect, useState, type ComponentProps } from "react";
import { EnrichedMarkdownText } from "react-native-enriched-markdown";

import {
  advanceRevealState,
  createRevealState,
  haloRevealProgressCache,
  resolveHaloMarkdownStreamingConfig,
  REVEAL_TICK_MS,
  syncRevealTarget,
} from "./streamingReveal.halo";

type PacedEnrichedMarkdownProps = Omit<
  ComponentProps<typeof EnrichedMarkdownText>,
  "markdown" | "streamingConfig"
> & {
  readonly markdown: string;
  /** Keeps a live reveal's place when its list row remounts. */
  readonly revealKey?: string | undefined;
  /** The text arrived while the thread was open, so it rolls in from the start. */
  readonly animateInitialReveal?: boolean | undefined;
  readonly reduceMotion: boolean;
};

function initialRevealState(input: {
  readonly revealKey: string | undefined;
  readonly target: string;
  readonly streaming: boolean;
  readonly animateInitial: boolean;
  readonly reduceMotion: boolean;
}) {
  const saved = input.revealKey ? haloRevealProgressCache.get(input.revealKey) : undefined;
  return createRevealState({
    target: input.target,
    streaming: input.streaming,
    animateInitial: input.animateInitial,
    reduceMotion: input.reduceMotion,
    resumeOffset: saved?.completed ? input.target.length : saved?.revealedOffset,
  });
}

/** Reveals streamed markdown word by word; only this leaf re-renders on a reveal tick. */
export function PacedEnrichedMarkdown(props: PacedEnrichedMarkdownProps) {
  const {
    revealKey,
    animateInitialReveal,
    reduceMotion,
    markdown,
    streaming,
    onRenderedTextChange,
    ...nativeProps
  } = props;
  const streamingNow = streaming === true;
  const [stored, setStored] = useState(() => ({
    key: revealKey,
    state: initialRevealState({
      revealKey,
      target: markdown,
      streaming: streamingNow,
      animateInitial: animateInitialReveal === true,
      reduceMotion,
    }),
  }));
  const reveal =
    stored.key !== revealKey
      ? initialRevealState({
          revealKey,
          target: markdown,
          streaming: streamingNow,
          animateInitial: animateInitialReveal === true,
          reduceMotion,
        })
      : syncRevealTarget(stored.state, {
          target: markdown,
          streaming: streamingNow,
          reduceMotion,
        });
  if (stored.key !== revealKey || reveal !== stored.state) {
    setStored({ key: revealKey, state: reveal });
  }
  const revealing = !reduceMotion && reveal.revealedOffset < reveal.target.length;
  const revealedOffset = reveal.revealedOffset;
  const complete = revealedOffset >= markdown.length;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the reveal from display frames and stops once caught up, so an idle reply does no work
  useEffect(() => {
    if (!revealing) return;
    const clock = { frame: 0, last: -1, pending: 0 };
    const tick = (now: number) => {
      clock.frame = requestAnimationFrame(tick);
      // The first frame shows a word at once; later ones step about 30 times a second.
      const first = clock.last < 0;
      if (!first) clock.pending += now - clock.last;
      clock.last = now;
      if (!first && clock.pending < REVEAL_TICK_MS) return;
      const dt = first ? REVEAL_TICK_MS : clock.pending;
      clock.pending = 0;
      setStored((current) => {
        const next = advanceRevealState(current.state, dt);
        return next === current.state ? current : { ...current, state: next };
      });
    };
    clock.frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(clock.frame);
  }, [revealing]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records a live reveal's place outside React so a recycled row resumes it
  useEffect(() => {
    if (!revealKey || reduceMotion) return;
    if (complete && !haloRevealProgressCache.has(revealKey)) return;
    haloRevealProgressCache.set(revealKey, {
      revealedOffset,
      completed: complete && !streamingNow,
    });
  }, [revealKey, reduceMotion, revealedOffset, complete, streamingNow]);

  return (
    <EnrichedMarkdownText
      {...nativeProps}
      markdown={complete ? markdown : markdown.slice(0, revealedOffset)}
      streaming={streamingNow || revealing}
      streamingConfig={resolveHaloMarkdownStreamingConfig(reduceMotion)}
      // Read aloud maps the whole reply; it hears the text once the reveal catches up.
      onRenderedTextChange={revealing ? undefined : onRenderedTextChange}
    />
  );
}
