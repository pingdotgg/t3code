import { T, useGT } from "gt-react";
import { useState } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceCursor, SpacePageSummary } from "@t2code/contracts/spaces";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironment } from "../state/environments";
import { spacesEnvironment } from "../state/spaces";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { Button } from "../components/ui/button";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../components/ui/sidebar";
import { SpacePageGlyph } from "./SpacePageGlyph";

export const RECENTS_COLLAPSED_KEY = "t2:spaces:sidebar:recents-collapsed";

export function FavoritesAndRecents({
  environmentId,
  pins,
  recents,
}: {
  environmentId: EnvironmentId;
  pins: boolean;
  recents: boolean;
}) {
  const limit = Math.min(
    50,
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces?.limits
      .maxListRows ?? 50,
  );
  const favorites = useEnvironmentQuery(
    pins ? spacesEnvironment.pins({ environmentId, input: { environmentId, limit } }) : null,
  );
  const favoriteIds = new Set(favorites.data?.items.map(({ page }) => page.id));
  return (
    <>
      {pins ? <LibraryGroup environmentId={environmentId} kind="pins" query={favorites} /> : null}
      {recents ? (
        <LibraryGroup environmentId={environmentId} kind="recents" exclude={favoriteIds} />
      ) : null}
    </>
  );
}

type LibraryQuery = {
  readonly data: {
    readonly items: readonly { readonly page: SpacePageSummary }[];
    readonly nextCursor?: SpaceCursor | null;
  } | null;
  readonly error: string | null;
  readonly refresh: () => void;
};

function LibraryGroup({
  environmentId,
  kind,
  query: provided,
  exclude,
}: {
  environmentId: EnvironmentId;
  kind: "pins" | "recents";
  query?: LibraryQuery;
  exclude?: ReadonlySet<string>;
}) {
  const gt = useGT();

  const [cursor, setCursor] = useState<SpaceCursor>();
  const [expanded, setExpanded] = useState(false);
  const [collapsed, setCollapsed] = useLocalStorage(RECENTS_COLLAPSED_KEY, false, Schema.Boolean);
  const hidden = kind === "recents" && collapsed;
  const { isMobile, setOpenMobile } = useSidebar();
  const { pageId: activePageId } = useParams({ strict: false });
  const limit = Math.min(
    expanded ? 50 : 10,
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces?.limits
      .maxListRows ?? 50,
  );
  const own = useEnvironmentQuery(
    provided || hidden
      ? null
      : spacesEnvironment.recents({
          environmentId,
          input: { environmentId, limit, ...(cursor ? { cursor } : {}) },
        }),
  );
  const query: LibraryQuery = provided ?? own;
  if (
    cursor &&
    !provided &&
    typeof own.failure === "object" &&
    own.failure !== null &&
    "_tag" in own.failure &&
    own.failure._tag === "SpaceCursorStaleError"
  ) {
    setCursor(undefined);
    return null;
  }
  const filtered = query.data?.items.filter(({ page }) => !exclude?.has(page.id)) ?? [];
  const items = expanded ? filtered : filtered.slice(0, 5);
  const more = items.length < filtered.length || (!provided && !!query.data?.nextCursor);
  const loaded = !!query.data && !query.error;
  if (
    kind === "recents" &&
    !hidden &&
    !query.error &&
    (!query.data || (!items.length && !cursor && !more))
  )
    return null;
  const title = kind === "pins" ? gt`Favorites` : gt`Recents`;
  return (
    <div className="mb-2">
      {kind === "recents" ? (
        <button
          type="button"
          aria-expanded={!collapsed}
          className="flex w-full items-center gap-1 rounded-sm px-2 pb-1 text-left text-xs font-medium text-sidebar-muted-foreground hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => setCollapsed(!collapsed)}
        >
          <ChevronRightIcon className={collapsed ? "size-3" : "size-3 rotate-90"} aria-hidden />
          {title}
        </button>
      ) : (
        <h2 className="px-2 pb-1 text-xs font-medium text-sidebar-muted-foreground">{title}</h2>
      )}
      {hidden ? null : query.error ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            setCursor(undefined);
            query.refresh();
          }}
        >
          <T>Retry</T>
        </Button>
      ) : kind === "pins" && loaded && !items.length ? (
        <p className="px-2 pb-1 text-xs text-muted-foreground">
          <T>Star a page to add it here</T>
        </p>
      ) : (
        <SidebarMenu>
          {items.map(({ page }) => (
            <SidebarMenuItem key={page.id}>
              <SidebarMenuButton
                isActive={page.id === activePageId}
                render={
                  <Link
                    to="/spaces/$environmentId/$spaceId/$pageId"
                    params={{ environmentId, spaceId: page.spaceId, pageId: page.id }}
                    search={{}}
                    onClick={() => {
                      if (isMobile) setOpenMobile(false);
                    }}
                  />
                }
              >
                <SpacePageGlyph icon={page.icon} />
                <span>{page.title || gt`Untitled page`}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      )}
      {!hidden && cursor ? (
        <Button variant="ghost" size="sm" onClick={() => setCursor(undefined)}>
          <T>First</T>
        </Button>
      ) : null}
      {!hidden && more && !query.error ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            if (!expanded) setExpanded(true);
            else if (!provided && query.data?.nextCursor) setCursor(query.data.nextCursor);
          }}
        >
          {expanded ? gt`Next` : gt`Show more`}
        </Button>
      ) : null}
    </div>
  );
}
