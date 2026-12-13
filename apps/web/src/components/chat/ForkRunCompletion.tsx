import { CircleCheckIcon } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import type { TimelineLatestRun } from "./MessagesTimeline.logic";

export function ForkRunCompletion({
  thread,
  run,
  duration,
}: {
  thread: string;
  run: TimelineLatestRun | null;
  duration: number;
}) {
  const badge = useRef<HTMLDivElement>(null);
  const id = run?.runId;
  const status = run?.status;
  const last = useRef({ thread, id, status });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Play the completion cue only for a live run, never when revisiting its transcript.
  useLayoutEffect(() => {
    const previous = last.current;
    last.current = { thread, id, status };
    if (
      !badge.current ||
      !duration ||
      status !== "completed" ||
      previous.thread !== thread ||
      previous.id !== id ||
      (previous.status !== "running" &&
        previous.status !== "waiting" &&
        previous.status !== "starting")
    )
      return;
    const animation = badge.current.animate(
      [
        { opacity: 0, transform: "translateY(6px) scale(.75)" },
        { opacity: 1, transform: "scale(1.1)", offset: 0.23 },
        { opacity: 1, transform: "scale(1)", offset: 0.4 },
        { opacity: 1, offset: 0.72 },
        { opacity: 0, transform: "translateY(-4px)" },
      ],
      { duration: duration * 2, easing: "ease-out" },
    );
    return () => animation.cancel();
  }, [duration, thread, id, status]);
  return (
    <div
      aria-hidden
      ref={badge}
      className="pointer-events-none absolute end-4 top-4 z-10 rounded-full bg-background p-1 text-success-foreground opacity-0"
    >
      <CircleCheckIcon className="size-5" />
    </div>
  );
}
