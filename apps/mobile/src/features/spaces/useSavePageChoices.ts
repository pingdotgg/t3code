import { RegistryContext } from "@effect/atom-react";
import { runAtomCommand } from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageSummary, SpaceSearchResult } from "@t2code/contracts/spaces";
import { useContext, useEffect, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { useDebouncedValue } from "../../state/queries";
import { spacesEnvironment } from "../../state/spaces";
import { SAVE_PAGE_ROWS, savePageChoices } from "./saveToPage";

const SEARCH_DEBOUNCE_MS = 150;

/** Pages to save to: matches while typing, recent pages while the query is empty. */
export function useSavePageChoices(
  environmentId: EnvironmentId,
  query: string,
  features: { readonly search?: boolean | undefined; readonly recents?: boolean | undefined },
  enabled: boolean,
): readonly SpacePageSummary[] {
  const registry = useContext(RegistryContext);
  const trimmed = query.trim();
  const settled = useDebouncedValue(trimmed, SEARCH_DEBOUNCE_MS);
  const searchKey =
    enabled && trimmed !== "" && settled === trimmed && features.search === true
      ? `${environmentId}:${settled}`
      : null;
  const [found, setFound] = useState<{
    readonly key: string;
    readonly items: SpaceSearchResult["items"];
  } | null>(null);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Runs the debounced Spaces search for the open sheet and keeps only its latest answer.
  useEffect(() => {
    if (searchKey === null) return;
    let active = true;
    void runAtomCommand(
      registry,
      spacesEnvironment.search,
      { environmentId, input: { environmentId, query: settled, prefix: true, limit: 20 } },
      { reportFailure: false },
    ).then((result) => {
      if (active)
        setFound({ key: searchKey, items: result._tag === "Success" ? result.value.items : [] });
    });
    return () => {
      active = false;
    };
  }, [registry, environmentId, searchKey, settled]);
  const recents = useEnvironmentQuery(
    enabled && trimmed === "" && features.recents === true
      ? spacesEnvironment.recents({
          environmentId,
          input: { environmentId, limit: SAVE_PAGE_ROWS },
        })
      : null,
  );
  if (!enabled) return [];
  if (trimmed === "") return savePageChoices(recents.data?.items ?? []);
  return savePageChoices(found?.items ?? []);
}
