import { spaceAgentChanges, withSeenRevision } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceActor, SpaceBlockId, SpacePageId } from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import { useEffect, useState } from "react";

import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { useEnvironmentQueryData } from "~/state/query";
import { spacesEnvironment } from "~/state/spaces";
import { useSpacesFeatures } from "../pageActions";

const SEEN_REVISIONS_KEY = "t2:spaces:seen-revisions";
const SeenRevisions = Schema.Record(Schema.String, Schema.Number);
const NO_SEEN: Record<string, number> = {};
const NO_BLOCKS: ReadonlySet<SpaceBlockId> = new Set();
const NO_AGENTS: readonly SpaceActor[] = [];

const seenKey = (environmentId: EnvironmentId, pageId: SpacePageId) => `${environmentId}:${pageId}`;

export function readSeenRevision(key: string): number | null {
  return readLocalStorageValue(SEEN_REVISIONS_KEY, NO_SEEN, SeenRevisions)[key] ?? null;
}

export function writeSeenRevision(key: string, revision: number): void {
  writeLocalStorageValue(
    SEEN_REVISIONS_KEY,
    (seen) => withSeenRevision(seen, key, revision),
    NO_SEEN,
    SeenRevisions,
  );
}

/**
 * Which blocks agents changed since this device last looked at the page. The first visit never
 * lights up; `dismiss` counts the page as seen up to its current revision. Run it once per page
 * and pass `changed` down to the editor.
 */
export function useSpacePageActivity(
  target: { readonly environmentId: EnvironmentId; readonly pageId: SpacePageId },
  revision: number | null,
) {
  const { environmentId, pageId } = target;
  const key = seenKey(environmentId, pageId);
  const enabled = useSpacesFeatures(environmentId).revisionActors === true;
  const result = useEnvironmentQueryData(
    enabled
      ? spacesEnvironment.pageRevisions({ environmentId, input: { environmentId, pageId } })
      : null,
  );
  const current = revision ?? result?.revision ?? null;
  const [seen, setSeen] = useState(() => ({ key, base: readSeenRevision(key) }));
  let base = seen.base;
  if (seen.key !== key) {
    base = readSeenRevision(key);
    setSeen({ key, base });
  } else if (base === null && current !== null) {
    base = current;
    setSeen({ key, base });
  }
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Persist the revision this device has seen to localStorage, which React does not own.
  useEffect(() => {
    if (enabled && current !== null) writeSeenRevision(key, current);
  }, [enabled, key, current]);
  const changes = result === null || base === null ? null : spaceAgentChanges(result.entries, base);
  return {
    changed: changes?.blockIds ?? NO_BLOCKS,
    many: changes?.many ?? false,
    agents: changes?.agents ?? NO_AGENTS,
    dismiss: () => {
      if (current === null) return;
      setSeen({ key, base: current });
      if (enabled) writeSeenRevision(key, current);
    },
  };
}
