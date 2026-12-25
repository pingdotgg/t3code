import { RegistryContext } from "@effect/atom-react";
import { useContext, useEffect, useState } from "react";
import { useGT, useMessages } from "gt-react";
import { spaceCommentThreadChoices } from "@t2code/client-runtime/spaces";
import { runAtomCommand } from "@t2code/client-runtime/state/runtime";
import type { ThreadId } from "@t2code/contracts/baseSchemas";
import type { SpaceBlockId, SpacePageSummary, SpaceSearchResult } from "@t2code/contracts/spaces";
import { useEnvironment } from "~/state/environments";
import { useVisibleThreadShells } from "~/state/entities";
import { useEnvironmentQueryData } from "~/state/query";
import { useDebouncedValue } from "~/state/queries";
import { spacesEnvironment } from "~/state/spaces";
import type { SpaceMentionController } from "./mentions";

const PAGE_ROWS = 6;
const BLOCK_ROWS = 4;
const RECENT_ROWS = 5;
const SEARCH_DEBOUNCE_MS = 150;

export interface SpaceMentionRow {
  readonly key: string;
  readonly kind: "page" | "block" | "thread";
  readonly title: string;
  readonly detail: string;
  readonly icon: string | undefined;
  readonly hit?: {
    readonly page: SpacePageSummary;
    readonly blockId?: SpaceBlockId | undefined;
    readonly snippet: string;
  };
  readonly thread?: { readonly threadId: ThreadId; readonly title: string };
}

/**
 * What the `@` picker offers for a query: pages and blocks from the environment's search (recent
 * pages while nothing is typed) and, where the server supports it, this environment's sessions.
 * `query` is null while no picker is open, which keeps every read idle.
 */
export function useSpaceMentionRows(
  mentions: SpaceMentionController | null | undefined,
  query: string | null,
): { readonly rows: readonly SpaceMentionRow[]; readonly pending: boolean } {
  const gt = useGT();
  const messages = useMessages();
  const registry = useContext(RegistryContext);
  const environmentId = mentions?.environmentId ?? null;
  const features =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces?.features;
  const open = environmentId !== null && query !== null;
  const trimmed = query?.trim() ?? "";
  const settled = useDebouncedValue(trimmed, SEARCH_DEBOUNCE_MS);
  const searchKey =
    open && trimmed !== "" && settled === trimmed && features?.search === true
      ? `${environmentId}:${settled}`
      : null;
  const [found, setFound] = useState<{
    readonly key: string;
    readonly query: string;
    readonly items: SpaceSearchResult["items"];
  } | null>(null);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Runs the debounced Spaces search for the open picker and keeps only its latest answer.
  useEffect(() => {
    if (searchKey === null || environmentId === null) return;
    let active = true;
    void runAtomCommand(
      registry,
      spacesEnvironment.search,
      {
        environmentId,
        input: { environmentId, query: settled, prefix: true, limit: 20 },
      },
      { reportFailure: false },
    ).then((result) => {
      if (active)
        setFound({
          key: searchKey,
          query: settled,
          items: result._tag === "Success" ? result.value.items : [],
        });
    });
    return () => {
      active = false;
    };
  }, [registry, environmentId, searchKey, settled]);
  const recents = useEnvironmentQueryData(
    open && trimmed === "" && features?.recents === true
      ? spacesEnvironment.recents({
          environmentId,
          input: { environmentId, limit: RECENT_ROWS },
        })
      : null,
  );
  const [now] = useState(() => Date.now());
  const shells = useVisibleThreadShells(
    open && trimmed !== "" && features?.threadMentions === true,
  );
  if (!open) return { rows: [], pending: false };
  const rows: SpaceMentionRow[] = [];
  const seen = new Set<string>();
  const pageRow = (page: SpacePageSummary): SpaceMentionRow => ({
    key: `page:${page.id}`,
    kind: "page",
    title: page.title || gt`Untitled page`,
    detail: gt`Page`,
    icon: page.icon,
    hit: { page, snippet: "" },
  });
  if (trimmed === "") {
    for (const { page } of recents?.items ?? []) {
      if (seen.has(page.id)) continue;
      seen.add(page.id);
      rows.push(pageRow(page));
      if (rows.length === RECENT_ROWS) break;
    }
    return { rows, pending: false };
  }
  const searching = features?.search === true;
  const answered = found?.key === searchKey;
  // The last answer stays up while the next one loads, when it was for a query this one extends or trims.
  const items =
    found && (answered || trimmed.startsWith(found.query) || found.query.startsWith(trimmed))
      ? found.items
      : [];
  for (const { page, blockId } of items) {
    if (blockId || seen.has(page.id)) continue;
    seen.add(page.id);
    rows.push(pageRow(page));
    if (rows.length === PAGE_ROWS) break;
  }
  let blocks = 0;
  for (const { page, blockId, snippet } of items) {
    if (!blockId || blocks === BLOCK_ROWS) continue;
    blocks++;
    const pageTitle = page.title || gt`Untitled page`;
    rows.push({
      key: `block:${blockId}`,
      kind: "block",
      title: snippet || pageTitle,
      detail: gt`Block in ${{ pageTitle }}`,
      icon: page.icon,
      hit: { page, blockId, snippet },
    });
  }
  if (features?.threadMentions === true && environmentId !== null)
    for (const choice of spaceCommentThreadChoices(
      { shells, environmentId, query: trimmed, now },
      messages,
    ))
      rows.push({
        key: `thread:${choice.thread.threadId}`,
        kind: "thread",
        title: choice.label,
        detail: gt`Session`,
        icon: undefined,
        thread: { threadId: choice.thread.threadId, title: choice.label },
      });
  return { rows, pending: searching && !answered };
}
