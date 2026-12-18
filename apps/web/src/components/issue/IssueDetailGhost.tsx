import type { IssueListEntry } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { GhostBar } from "../pullRequest/PullRequestGhosts";
import { IssueDetailHeader, IssueDetailMetaRows, IssueDetailTitle } from "./IssueDetailLayout";

/** The issue panel while its detail loads, showing what the list row already knows. */
export function IssueDetailGhost({ seed }: { seed?: IssueListEntry | null }) {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-label={gt`Loading issue`}
      className="flex h-full min-h-0 flex-col overflow-hidden"
    >
      {seed ? (
        <>
          <IssueDetailHeader issue={seed} title={<IssueDetailTitle title={seed.title} />} />
          <div className="motion-safe:animate-skeleton px-4 pt-4 pb-3">
            <IssueDetailDescriptionGhost />
          </div>
          <IssueDetailMetaRows issue={seed} />
          <div className="motion-safe:animate-skeleton px-4 pt-1 pb-4">
            <IssueDetailActivityGhost />
          </div>
        </>
      ) : (
        <div className="motion-safe:animate-skeleton flex flex-col gap-4 px-4 pt-3 pb-4">
          <div className="flex h-7 items-center gap-2">
            <GhostBar className="size-4 rounded-full" />
            <GhostBar className="w-12" />
            <GhostBar className="w-32" />
          </div>
          <GhostBar className="h-5 w-3/4" />
          <GhostBar className="w-48" />
          <GhostBar className="w-32" />
          <IssueDetailDescriptionGhost />
          <IssueDetailActivityGhost />
        </div>
      )}
    </div>
  );
}

function IssueDetailDescriptionGhost() {
  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-border/60 p-3">
      <GhostBar className="w-20" />
      <GhostBar className="h-3.5 w-full" />
      <GhostBar className="h-3.5 w-5/6" />
      <GhostBar className="h-3.5 w-2/3" />
      <GhostBar className="h-3.5 w-3/4" />
    </div>
  );
}

function IssueDetailActivityGhost() {
  return (
    <div className="flex flex-col gap-4">
      <GhostBar className="w-16" />
      {[0, 1].map((row) => (
        <div key={row} className="flex items-start gap-2">
          <GhostBar className="size-5 shrink-0 rounded-full" />
          <div className="flex-1 space-y-1.5">
            <GhostBar className="w-1/3" />
            <GhostBar className="w-full" />
            <GhostBar className="w-3/4" />
          </div>
        </div>
      ))}
    </div>
  );
}
