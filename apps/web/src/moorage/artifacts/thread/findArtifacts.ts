import type { ScopedThreadRef } from "@t3tools/contracts";

import { labelOf } from "../sample";
import { useArtifacts } from "../store";
import { fromLibrary, useThreadArtifacts, type ThreadArtifact } from "./threadArtifacts";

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

/** What `@` offers once something is typed after it: the thread's own first, then all others. */
export function useArtifactMenuItems(threadRef: ScopedThreadRef | null, query: string | null) {
  const own = useThreadArtifacts(threadRef);
  const all = useArtifacts();
  if (!query?.trim()) return [];
  const others = all.map(fromLibrary).filter(({ key }) => !own.some((entry) => entry.key === key));
  return findArtifacts([...own, ...others], query)
    .slice(0, IN_MENU)
    .map((artifact) => ({
      id: `artifact:${artifact.key}`,
      type: "artifact" as const,
      artifact,
      label: artifact.title,
      description:
        artifact.number > 0 ? `${labelOf(artifact)} ${artifact.number}` : labelOf(artifact),
    }));
}
