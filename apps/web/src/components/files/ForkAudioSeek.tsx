import { useGT } from "gt-react";
import type { CSSProperties } from "react";

export function ForkAudioSeek(props: {
  readonly name: string;
  readonly duration: number;
  readonly elapsed: number;
  readonly onSeek: (seconds: number) => void;
}) {
  const gt = useGT();
  if (props.duration <= 0) return null;
  const elapsed = Math.min(props.elapsed, props.duration);
  const progress = (elapsed / props.duration) * 100;
  return (
    <input
      type="range"
      aria-label={gt`Seek ${{ name: props.name }}`}
      min={0}
      max={props.duration}
      step={1}
      value={elapsed}
      style={
        {
          "--seek-track": `linear-gradient(to right, var(--context-chip-accent) ${progress}%, color-mix(in srgb, var(--context-chip-accent) 25%, transparent) ${progress}%)`,
        } as CSSProperties
      }
      onChange={(event) => props.onSeek(event.currentTarget.valueAsNumber)}
      className="mx-[0.3em] h-[1em] w-[14em] min-w-[4em] shrink cursor-pointer appearance-none self-center rounded-sm bg-transparent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current [&::-moz-range-thumb]:size-[0.7em] [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-(--context-chip-accent) [&::-moz-range-track]:h-[0.25em] [&::-moz-range-track]:rounded-full [&::-moz-range-track]:bg-(image:--seek-track) [&::-webkit-slider-runnable-track]:h-[0.25em] [&::-webkit-slider-runnable-track]:rounded-full [&::-webkit-slider-runnable-track]:bg-(image:--seek-track) [&::-webkit-slider-thumb]:-mt-[0.225em] [&::-webkit-slider-thumb]:size-[0.7em] [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-(--context-chip-accent)"
    />
  );
}
