import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

export type PartBucket = "merged" | "review" | "progress" | "waiting" | "notStarted";

export const PART_BUCKET_ORDER: ReadonlyArray<PartBucket> = [
  "merged",
  "review",
  "progress",
  "waiting",
  "notStarted",
];

export function partBucket(status: string, waitingOnYou: boolean): PartBucket {
  if (waitingOnYou) return "waiting";
  switch (status) {
    case "merged":
      return "merged";
    case "mr-open":
    case "gate-pass":
      return "review";
    case "running":
    case "gating":
    case "gate-fail":
      return "progress";
    default:
      return "notStarted";
  }
}

export function partBucketLabel(
  bucket: PartBucket,
  count: number,
  resolve: MessageResolver = m,
): string {
  switch (bucket) {
    case "merged":
      return resolve(msg("{count} merged", { count }));
    case "review":
      return resolve(msg("{count} in review", { count }));
    case "progress":
      return resolve(msg("{count} in progress", { count }));
    case "waiting":
      return resolve(msg("{count} waiting on you", { count }));
    case "notStarted":
      return resolve(msg("{count} not started", { count }));
  }
}
