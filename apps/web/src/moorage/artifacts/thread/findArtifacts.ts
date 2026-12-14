import type { ScopedThreadRef } from "@t3tools/contracts";

import { KINDS } from "../sample";
import { useThreadArtifacts, type ThreadArtifact } from "./threadArtifacts";

const IN_MENU = 6;

/** Those whose name holds the words, or whose number starts with them. */
export function findArtifacts(artifacts: ReadonlyArray<ThreadArtifact>, query: string) {
  const words = query.trim().toLowerCase();
  return artifacts.filter(
    (entry) =>
      entry.title.toLowerCase().includes(words) ||
      (entry.number > 0 && String(entry.number).startsWith(words)),
  );
}

/** What `@` offers of the thread's artifacts once something is typed after it. */
export function useArtifactMenuItems(threadRef: ScopedThreadRef | null, query: string | null) {
  const artifacts = useThreadArtifacts(threadRef);
  if (!query?.trim()) return [];
  return findArtifacts(artifacts, query)
    .slice(0, IN_MENU)
    .map((artifact) => ({
      id: `artifact:${artifact.key}`,
      type: "artifact" as const,
      artifact,
      label: artifact.title,
      description:
        artifact.number > 0
          ? `${KINDS[artifact.kind].label} ${artifact.number}`
          : KINDS[artifact.kind].label,
    }));
}
