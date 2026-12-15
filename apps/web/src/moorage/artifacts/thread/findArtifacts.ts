import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { useDebouncedValue } from "~/state/queries";
import { useArtifactList, useKeepsArtifacts } from "../data";
import { isSendable, labelOf } from "../kinds";

const IN_MENU = 6;
const SEARCH_DELAY = 200;

/** What `@` offers once something is typed after it: the thread's own first, then all others. */
export function useArtifactMenuItems(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  query: string,
) {
  const words = useDebouncedValue(query.trim().slice(0, 200), SEARCH_DELAY);
  const keeps = useKeepsArtifacts(environmentId);
  const asked = keeps && query.trim() !== "" && words !== "" ? environmentId : null;
  const filter = { words, limit: IN_MENU, newest: true };
  const own = useArtifactList(
    threadId === null ? null : asked,
    threadId === null ? filter : { ...filter, threadId },
  );
  const all = useArtifactList(asked, filter);
  if (asked === null) return [];
  const found = new Map(
    [...own.artifacts, ...all.artifacts].map((artifact) => [artifact.number, artifact]),
  );
  return [...found.values()]
    .filter(isSendable)
    .slice(0, IN_MENU)
    .map((artifact) => ({
      id: `artifact:${artifact.number}`,
      type: "artifact" as const,
      environmentId,
      artifact,
      label: artifact.title,
      description: `${labelOf(artifact)} ${artifact.number}`,
    }));
}
