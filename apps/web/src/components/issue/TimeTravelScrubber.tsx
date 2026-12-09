import { useGT } from "gt-react";
import { HistoryIcon, PauseIcon, PlayIcon, Undo2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { useStableCallback } from "~/hooks/useStableCallback";

/** How long play shows each day; slower when the viewer asks for less motion. */
const PLAY_STEP_MS = 700;
const REDUCED_PLAY_STEP_MS = 2_000;

const reducedMotion = () =>
  typeof window !== "undefined" &&
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

export const formatScrubDay = (day: number) =>
  new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" }).format(
    day,
  );

/**
 * The time-travel control under the board: a toggle, then a slider of the sprint's days with
 * Play and Today. `day` is the index into `days` being shown, null for the live board.
 */
export function TimeTravelScrubber(props: {
  readonly days: ReadonlyArray<number>;
  readonly open: boolean;
  readonly onOpen: (open: boolean) => void;
  readonly day: number | null;
  readonly onDay: (day: number | null) => void;
  /** The last day is today, so picking it shows the live board; an ended sprint's is not. */
  readonly lastIsToday: boolean;
  /** Under the Open filter finished cards were never read, so a replay cannot show them. */
  readonly finishedUnread: boolean;
}) {
  const gt = useGT();
  const [playing, setPlaying] = useState(false);
  const last = props.days.length - 1;
  const shown = props.day ?? last;
  const isPlaying = playing && props.open;
  // Reaching the end of an ongoing sprint is today, which is the live board.
  const pick = (index: number) => props.onDay(index >= last && props.lastIsToday ? null : index);
  const advance = useStableCallback(() => {
    if (shown >= last) {
      setPlaying(false);
      if (props.lastIsToday) props.onDay(null);
    } else {
      pick(shown + 1);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer that advances the replayed day while Play is on
  useEffect(() => {
    if (!isPlaying) return;
    const timer = window.setInterval(
      advance,
      reducedMotion() ? REDUCED_PLAY_STEP_MS : PLAY_STEP_MS,
    );
    return () => window.clearInterval(timer);
  }, [isPlaying, advance]);

  const play = () => {
    if (isPlaying) {
      setPlaying(false);
      return;
    }
    // From the start when at today, so Play always shows the sprint unfold.
    if (props.day === null || props.day >= last) pick(0);
    setPlaying(true);
  };
  const dayLabel =
    props.day === null && !props.lastIsToday ? gt`Today` : formatScrubDay(props.days[shown] ?? 0);

  // One toggle in both states, so focus stays on it as the controls open and close.
  const toggle = (
    <Button
      size="xs"
      variant="outline"
      aria-pressed={props.open}
      onClick={() => {
        setPlaying(false);
        if (props.open) props.onDay(null);
        props.onOpen(!props.open);
      }}
    >
      <HistoryIcon aria-hidden className="size-3.5" />
      {gt`Time travel`}
    </Button>
  );
  if (!props.open) return <div className="flex items-center px-1">{toggle}</div>;

  return (
    <div
      role="group"
      aria-label={gt`Time travel`}
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border px-3 py-2 text-xs"
    >
      {toggle}
      <Button
        size="xs"
        variant="outline"
        aria-label={isPlaying ? gt`Pause` : gt`Play the sprint day by day`}
        onClick={play}
        disabled={last < 1}
      >
        {isPlaying ? (
          <PauseIcon aria-hidden className="size-3.5" />
        ) : (
          <PlayIcon aria-hidden className="size-3.5" />
        )}
        {isPlaying ? gt`Pause` : gt`Play`}
      </Button>
      <label className="flex min-w-48 flex-1 items-center gap-2">
        <span className="shrink-0 text-muted-foreground">{gt`Day`}</span>
        <input
          type="range"
          min={0}
          max={Math.max(0, last)}
          step={1}
          value={shown}
          aria-valuetext={
            props.day === null && props.lastIsToday ? gt`Today, ${{ day: dayLabel }}` : dayLabel
          }
          aria-label={gt`Day of the sprint to show`}
          onChange={(event) => {
            setPlaying(false);
            pick(Number(event.currentTarget.value));
          }}
          className="min-w-0 flex-1 accent-primary"
        />
        <span className="w-28 shrink-0 tabular-nums">{dayLabel}</span>
      </label>
      <Button
        size="xs"
        variant="outline"
        // Not disabled: pressing it would drop focus the moment it applies.
        aria-disabled={props.day === null}
        onClick={() => {
          setPlaying(false);
          props.onDay(null);
        }}
      >
        <Undo2Icon aria-hidden className="size-3.5" />
        {gt`Today`}
      </Button>
      {props.finishedUnread ? (
        <p className="basis-full text-muted-foreground">
          {gt`Finished items aren't loaded under the Open filter, so the replay leaves them out.`}
        </p>
      ) : null}
    </div>
  );
}
