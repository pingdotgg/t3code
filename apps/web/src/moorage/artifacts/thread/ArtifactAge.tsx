import { useNowMinute } from "~/hooks/useNowMinute";
import { formatRelativeTime } from "~/timestampFormat";
import type { ThreadArtifact } from "./threadArtifacts";

/** How old an artifact is, kept right while it stays on screen. */
export function ArtifactAge({ artifact }: { readonly artifact: ThreadArtifact }) {
  useNowMinute();
  return artifact.createdAt === undefined
    ? artifact.age
    : (formatRelativeTime(artifact.createdAt)?.value ?? artifact.age);
}
