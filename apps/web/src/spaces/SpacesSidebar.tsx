import { T, useGT } from "gt-react";
import { lazy, Suspense, useState } from "react";
import { useAtomMount } from "@effect/atom-react";
import { Link, useParams, useSearch } from "@tanstack/react-router";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceId, type SpaceCursor, type SpaceSummary } from "@t2code/contracts/spaces";
import { useEnvironmentQuery } from "../state/query";
import { spacesEnvironment, useSpacesEnvironments } from "../state/spaces";
import { usePrimaryEnvironmentId } from "../state/environments";
import { LibraryIcon, ServerIcon, FilesIcon, ImageIcon, SearchIcon } from "lucide-react";
import { useEnvironment } from "../state/environments";
import { dispatchCommandPalette } from "../commandPaletteStore";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../components/ui/sidebar";
import { SidebarChromeFooter, SidebarChromeHeader } from "../components/sidebar/SidebarChrome";
import { Button } from "../components/ui/button";
import { SpacePageTree } from "./SpacePageTree";
import { isElectron } from "../env";
import { SpaceListSkeleton } from "./SpaceSkeletons";
import { FavoritesAndRecents } from "./SpacesSidebarGroups";

const CreateControls = lazy(() =>
  import("./SpaceCreateControls").then((module) => ({
    default: module.SidebarCreateControls,
  })),
);
const NewSpaceButton = lazy(() =>
  import("./SpaceCreateControls").then((module) => ({ default: module.NewSpaceButton })),
);
const SpaceLibraryControls = lazy(() => import("./SpaceLibraryControls"));

export function SpacesSidebar() {
  const gt = useGT();

  const params = useParams({ strict: false });
  const environments = useSpacesEnvironments();
  const search = useSearch({ strict: false });
  const primaryId = usePrimaryEnvironmentId();
  const selectedId = params.environmentId ?? search.environmentId;
  const environment = selectedId
    ? environments.find((entry) => entry.environmentId === selectedId)
    : (environments.find((entry) => entry.environmentId === primaryId) ?? environments[0]);
  const environmentId = environment?.environmentId ?? null;
  const spaces = useSpaceList(environmentId);
  const { isMobile, setOpenMobile } = useSidebar();
  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };
  const openSpaceId = environment && params.spaceId ? SpaceId.make(params.spaceId) : undefined;
  const top = (
    <div className="pt-2">
      {environment ? (
        <LibraryNavigation
          key={environment.environmentId}
          environmentId={environment.environmentId}
        />
      ) : null}
      <div className="flex items-center justify-between pb-1 pl-2">
        <h2 className="text-xs font-medium text-sidebar-muted-foreground">
          <T>Spaces</T>
        </h2>
        {environment ? (
          <Suspense fallback={null}>
            <NewSpaceButton
              key={environment.environmentId}
              environmentId={environment.environmentId}
              onNavigate={closeMobile}
            />
          </Suspense>
        ) : null}
      </div>
      {environments.length > 1 ? (
        <SidebarMenu className="mb-2">
          {environments.map((entry) => (
            <SidebarMenuItem key={entry.environmentId}>
              <SidebarMenuButton
                isActive={entry.environmentId === environment?.environmentId}
                render={<Link to="/spaces" search={{ environmentId: entry.environmentId }} />}
              >
                <ServerIcon />
                <span>{entry.label}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      ) : null}
      {environment ? (
        <SpaceListPart
          key={environment.environmentId}
          environmentId={environment.environmentId}
          list={spaces}
          openSpaceId={openSpaceId}
          part="head"
        />
      ) : (
        <p className="px-2 text-sm text-muted-foreground">
          <T>No available environments.</T>
        </p>
      )}
    </div>
  );
  return (
    <>
      <SidebarChromeHeader isElectron={isElectron} title={gt`Spaces`} />
      {environment ? (
        <div className="space-y-2 px-2 pt-2">
          <Suspense fallback={null}>
            <CreateControls
              key={environment.environmentId}
              environmentId={environment.environmentId}
              spaceId={openSpaceId}
              onNavigate={closeMobile}
            />
          </Suspense>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {environment && openSpaceId ? (
          <div className="flex min-h-0 flex-1 flex-col px-2">
            <SpacePageTree
              key={JSON.stringify([environment.environmentId, openSpaceId])}
              environmentId={environment.environmentId}
              spaceId={openSpaceId}
              header={top}
              footer={
                <SpaceListPart
                  environmentId={environment.environmentId}
                  list={spaces}
                  openSpaceId={openSpaceId}
                  part="tail"
                />
              }
            />
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">{top}</div>
        )}
      </div>
      <SidebarChromeFooter isElectron={isElectron} />
    </>
  );
}

function useSpaceList(environmentId: EnvironmentId | null) {
  const [position, setPosition] = useState<{ environmentId: EnvironmentId; cursor: SpaceCursor }>();
  const cursor = position?.environmentId === environmentId ? position.cursor : undefined;
  const limit =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces?.limits
      .maxListRows ?? 50;
  const query = useEnvironmentQuery(
    environmentId
      ? spacesEnvironment.list({
          environmentId,
          input: { environmentId, limit, ...(cursor ? { cursor } : {}) },
        })
      : null,
  );
  return {
    query,
    cursor,
    setCursor: (next: SpaceCursor | undefined) =>
      setPosition(next && environmentId ? { environmentId, cursor: next } : undefined),
  };
}

type SpaceList = ReturnType<typeof useSpaceList>;

/** With a space open its tree renders under that space's row: `head` ends at the row, `tail` follows the tree. */
function splitSpaces(items: readonly SpaceSummary[], openSpaceId: SpaceId | undefined) {
  const at = items.findIndex((space) => space.id === openSpaceId);
  return at < 0
    ? { head: items, tail: [] }
    : { head: items.slice(0, at + 1), tail: items.slice(at + 1) };
}

function SpaceListPart({
  environmentId,
  list,
  openSpaceId,
  part,
}: {
  environmentId: EnvironmentId;
  list: SpaceList;
  openSpaceId: SpaceId | undefined;
  part: "head" | "tail";
}) {
  const gt = useGT();

  const { isMobile, setOpenMobile } = useSidebar();
  const { query, cursor, setCursor } = list;
  const treeOpen = openSpaceId !== undefined;
  const { head, tail } = splitSpaces(query.data?.items ?? [], openSpaceId);
  const items = part === "head" ? head : tail;
  const last = part === "tail" || !treeOpen;
  return (
    <div className="space-y-1">
      {part === "head" && query.error ? (
        <div className="px-2">
          <p role="alert" className="text-sm">
            {query.error}
          </p>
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
        </div>
      ) : part === "head" && !query.data ? (
        <div className="px-2">
          <SpaceListSkeleton label={gt`Loading spaces`} />
        </div>
      ) : items.length > 0 ? (
        <SidebarMenu>
          {items.map((space) => (
            <SidebarMenuItem key={space.id}>
              <div className="flex min-w-0 items-center gap-0.5">
                <SidebarMenuButton
                  isActive={space.id === openSpaceId}
                  render={
                    <Link
                      to="/spaces/$environmentId/$spaceId"
                      params={{ environmentId, spaceId: space.id }}
                      search={{}}
                      onClick={() => {
                        if (isMobile) setOpenMobile(false);
                      }}
                    />
                  }
                >
                  <LibraryIcon />
                  <span>{space.title}</span>
                </SidebarMenuButton>
                {space.id === openSpaceId ? (
                  <Suspense fallback={null}>
                    <SpaceLibraryControls
                      key={environmentId}
                      environmentId={environmentId}
                      spaceId={space.id}
                    />
                  </Suspense>
                ) : null}
              </div>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      ) : null}
      {last && (cursor || (query.data?.nextCursor && !query.error)) ? (
        <div className="flex gap-1 px-1">
          {cursor ? (
            <Button variant="ghost" size="sm" onClick={() => setCursor(undefined)}>
              <T>First spaces</T>
            </Button>
          ) : null}
          {query.data?.nextCursor && !query.error ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={query.isPending}
              onClick={() => {
                const next = query.data?.nextCursor;
                if (next) setCursor(next);
              }}
            >
              <T>Next spaces</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function LibraryNavigation({ environmentId }: { environmentId: EnvironmentId }) {
  // Keeps the page change stream open while Spaces is; its tree changes refresh the lists below.
  useAtomMount(spacesEnvironment.treeLive(environmentId));
  const capability = useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces;
  const search = useSearch({ strict: false });
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <>
      <SidebarMenu className="mb-2">
        <SidebarMenuItem>
          <SidebarMenuButton onClick={() => dispatchCommandPalette({ _tag: "OpenSpacePages" })}>
            <SearchIcon />
            <span>
              <T>Search</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
        {capability?.features?.allPages ? (
          <SidebarMenuItem>
            <SidebarMenuButton
              isActive={search.view === "all"}
              render={
                <Link
                  to="/spaces"
                  search={{ environmentId, view: "all" }}
                  onClick={() => {
                    if (isMobile) setOpenMobile(false);
                  }}
                />
              }
            >
              <FilesIcon />
              <span>
                <T>All pages</T>
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
        {capability?.features?.assetList ? (
          <SidebarMenuItem>
            <SidebarMenuButton
              isActive={search.view === "media"}
              render={
                <Link
                  to="/spaces"
                  search={{ environmentId, view: "media" }}
                  onClick={() => {
                    if (isMobile) setOpenMobile(false);
                  }}
                />
              }
            >
              <ImageIcon />
              <span>
                <T>Media</T>
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
      </SidebarMenu>
      <FavoritesAndRecents
        environmentId={environmentId}
        pins={!!capability?.features?.pins}
        recents={!!capability?.features?.recents}
      />
    </>
  );
}
