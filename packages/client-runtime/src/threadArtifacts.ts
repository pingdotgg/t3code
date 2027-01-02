import type { ThreadArtifact } from "@t3tools/contracts/threadArtifact";
import type { ThreadOutline } from "./state/models.ts";

export function selectThreadArtifacts(projection: ThreadOutline | null) {
  return projection?.thread.artifacts;
}

export function hasThreadArtifacts(projection: ThreadOutline | null) {
  return (selectThreadArtifacts(projection)?.length ?? 0) > 0;
}

/** Latest update first. */
export function sortThreadArtifacts(
  artifacts: ReadonlyArray<ThreadArtifact>,
): ReadonlyArray<ThreadArtifact> {
  return [...artifacts].sort(
    (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
  );
}

/** The link to open for an artifact's stored URL, or null when it is not an `https:` one. */
export function threadArtifactHref(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}
