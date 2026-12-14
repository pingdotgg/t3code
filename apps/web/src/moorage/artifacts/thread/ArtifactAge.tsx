import { useNowMinute } from "~/hooks/useNowMinute";
import { formatRelativeTime } from "~/timestampFormat";
import type { ThreadArtifact } from "./threadArtifacts";

/** How old an artifact is, kept right while it stays on screen. */
export function ArtifactAge({
  artifact,
  full = false,
}: {
  readonly artifact: ThreadArtifact;
  /** "5m ago" instead of "5m". */
  readonly full?: boolean;
}) {
  useNowMinute();
  const age = artifact.createdAt === undefined ? null : formatRelativeTime(artifact.createdAt);
  return (full ? age?.label : age?.value) ?? artifact.age;
}
