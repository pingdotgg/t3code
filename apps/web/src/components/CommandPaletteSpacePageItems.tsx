import { RegistryContext } from "@effect/atom-react";
import { runAtomCommand } from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageSummary } from "@t2code/contracts/spaces";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useContext, useEffect, useState } from "react";

import { SpacePageGlyph } from "../spaces/SpacePageGlyph";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentQueryData } from "../state/query";
import { useDebouncedValue } from "../state/queries";
import { spacesEnvironment, useSpacesEnvironments } from "../state/spaces";
import { ITEM_ICON_CLASS, type CommandPaletteGroup } from "./CommandPalette.logic";

const RECENT_PAGE_LIMIT = 5;
const PAGE_HIT_LIMIT = 8;
const PAGE_SEARCH_MIN_LENGTH = 2;
const PAGE_SEARCH_DEBOUNCE_MS = 150;
const NO_GROUPS: ReadonlyArray<CommandPaletteGroup> = [];

/** A page matches once per block hit; the palette lists it once, best hit first. */
function uniquePages(
  items: ReadonlyArray<{ readonly page: SpacePageSummary }>,
  limit: number,
): ReadonlyArray<SpacePageSummary> {
  const seen = new Set<string>();
  const pages: SpacePageSummary[] = [];
  for (const { page } of items) {
    if (seen.has(page.id)) continue;
    seen.add(page.id);
    pages.push(page);
    if (pages.length === limit) break;
  }
  return pages;
}

/**
 * Spaces pages as palette groups: recents while nothing is typed, then a title prefix and text
 * search of the environment the "Open Spaces" action opens. `root` lists them only for an empty or
 * searching palette; `pages` is the page-only view, which shows recents until two characters.
 */
export function useCommandPaletteSpacePageGroups(input: {
  readonly query: string;
  readonly scope: "root" | "pages" | "off";
}): { readonly groups: ReadonlyArray<CommandPaletteGroup>; readonly pending: boolean } {
  const gt = useGT();
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const environments = useSpacesEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environment =
    environments.find((entry) => entry.environmentId === primaryEnvironmentId) ?? environments[0];
  const environmentId = environment?.environmentId ?? null;
  const features = environment?.serverConfig?.environment.capabilities.spaces?.features;
  const trimmed = input.query.trim();
  const searching = trimmed.length >= PAGE_SEARCH_MIN_LENGTH;
  const listsRecents =
    input.scope === "pages" ? !searching : input.scope === "root" && trimmed.length === 0;
  const searchesPages = input.scope !== "off" && searching && features?.search === true;
  const recents = useEnvironmentQueryData(
    environmentId !== null && listsRecents && features?.recents === true
      ? spacesEnvironment.recents({
          environmentId,
          input: { environmentId, limit: RECENT_PAGE_LIMIT },
        })
      : null,
  );
  const settledQuery = useDebouncedValue(trimmed, PAGE_SEARCH_DEBOUNCE_MS);
  const searchKey =
    environmentId !== null && searchesPages && settledQuery === trimmed
      ? `${environmentId}:${settledQuery}`
      : null;
  const [found, setFound] = useState<{
    readonly key: string;
    readonly pages: ReadonlyArray<SpacePageSummary>;
  } | null>(null);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Runs the debounced page search against the environment and keeps only its latest answer.
  useEffect(() => {
    if (searchKey === null || environmentId === null) return;
    let active = true;
    void runAtomCommand(
      registry,
      spacesEnvironment.search,
      {
        environmentId,
        input: { environmentId, query: settledQuery, prefix: true, limit: 4 * PAGE_HIT_LIMIT },
      },
      { reportFailure: false },
    ).then((result) => {
      if (!active) return;
      setFound({
        key: searchKey,
        pages: result._tag === "Success" ? uniquePages(result.value.items, PAGE_HIT_LIMIT) : [],
      });
    });
    return () => {
      active = false;
    };
  }, [registry, environmentId, searchKey, settledQuery]);

  if (environmentId === null || input.scope === "off") return { groups: NO_GROUPS, pending: false };
  const openPage = (page: SpacePageSummary) => async () => {
    await navigate({
      to: "/spaces/$environmentId/$spaceId/$pageId",
      params: { environmentId, spaceId: page.spaceId, pageId: page.id },
      search: {},
    });
  };
  const group = (value: string, label: string, pages: ReadonlyArray<SpacePageSummary>) => ({
    value,
    label,
    items: pages.map((page) => pageItem(environmentId, page, openPage(page), gt`Untitled page`)),
  });
  if (listsRecents) {
    const pages = uniquePages(recents?.items ?? [], RECENT_PAGE_LIMIT);
    return {
      groups: pages.length > 0 ? [group("space-recent-pages", gt`Recent pages`, pages)] : NO_GROUPS,
      pending: false,
    };
  }
  if (!searchesPages) return { groups: NO_GROUPS, pending: false };
  const pages = found?.pages ?? [];
  return {
    groups: pages.length > 0 ? [group("space-pages-search", gt`Pages`, pages)] : NO_GROUPS,
    pending: found?.key !== searchKey,
  };
}

function pageItem(
  environmentId: EnvironmentId,
  page: SpacePageSummary,
  run: () => Promise<void>,
  untitled: string,
) {
  const title = page.title || untitled;
  return {
    kind: "action" as const,
    value: `space-page:${environmentId}:${page.id}`,
    searchTerms: [title],
    title,
    icon: <SpacePageGlyph icon={page.icon} className={ITEM_ICON_CLASS} />,
    run,
  };
}
