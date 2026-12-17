import { useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { Button } from "../ui/button";
import type { ProjectLink } from "./projectLink";
import { busyJob } from "./roomRender";

type Picker = Window & {
  showSaveFilePicker?(options: {
    suggestedName: string;
    types: { description: string; accept: Record<string, string[]> }[];
  }): Promise<FileSystemFileHandle>;
};
export function RenderBadge({ link }: { link: ProjectLink }) {
  const gt = useGT();
  const { incoming, outgoing, agent } = useSyncExternalStore(
    link.render.subscribe,
    link.render.snapshot,
  );
  if (!busyJob(incoming)) {
    if (agent) return <span>{gt`Agent edit`}</span>;
    if (outgoing && busyJob(outgoing))
      return (
        <span>{outgoing.phase === "rendering" ? `${outgoing.percent}%` : gt`Remote render`}</span>
      );
    return null;
  }
  return <span>{incoming?.phase === "review" ? gt`Render request` : `${incoming?.percent}%`}</span>;
}
export function RenderJobs({ link }: { link: ProjectLink }) {
  const gt = useGT();
  const render = link.render;
  const state = useSyncExternalStore(render.subscribe, render.snapshot);
  return (
    <>
      {state.agent && (
        <div className="flex items-center justify-between gap-2 text-xs">
          <span>
            {state.agent === "waiting" ? gt`Waiting for agent edit` : gt`Please try again.`}
          </span>
          <Button
            size="compact"
            variant="outline"
            onClick={() => render.stopAgent()}
          >{gt`Cancel`}</Button>
        </div>
      )}
      {(["incoming", "outgoing"] as const).map((side) => {
        const job = state[side];
        if (!job) return null;
        const { clip, phase } = job;
        const incoming = side === "incoming";
        return (
          <div key={side} className="space-y-1 border-t pt-2 text-xs">
            <strong>{incoming ? gt`Render request` : gt`Remote render`}</strong>
            <p className="break-all">
              <bdi>{job.name}</bdi> · {clip.start}–{clip.end} s · {clip.format} · {"WebM"}{" "}
              {clip.mute && gt`Muted`}
            </p>
            <div role="status">
              {phase === "review" && !incoming && gt`Waiting for approval`}
              {phase === "done" && gt`Saved on the host computer`}
              {phase === "failed" && gt`Render failed. Check the source, codec and destination.`}
              {phase === "declined" && gt`Canceled`}
              {phase === "rendering" && (
                <progress className="w-full" max={100} value={job.percent} />
              )}
            </div>
            {busyJob(job) && (
              <div className="flex gap-2">
                {incoming && phase === "review" && (
                  <Button
                    size="compact"
                    onClick={() =>
                      void render.approve(
                        (suggestedName) =>
                          (window as Picker).showSaveFilePicker?.({
                            suggestedName,
                            types: [{ description: "WebM", accept: { "video/webm": [".webm"] } }],
                          }) ?? Promise.reject(new Error("Unavailable")),
                      )
                    }
                  >{gt`Render and save as…`}</Button>
                )}
                <Button
                  size="compact"
                  variant="outline"
                  onClick={() => (incoming ? render.decline() : render.cancel())}
                >{gt`Cancel`}</Button>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
