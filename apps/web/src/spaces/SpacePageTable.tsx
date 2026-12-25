import { T, useGT } from "gt-react";
import { lazy, Suspense, useState } from "react";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceId } from "@t2code/contracts/spaces";
import { canBrowseSpaces } from "@t2code/client-runtime/state/spaces";
import { useEnvironment } from "../state/environments";
import { useSpacesAvailability } from "../state/spaces";
import { Button } from "../components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { Skeleton } from "../components/ui/skeleton";
import { useSpacesFeatures } from "./pageActions";
import { SpaceLibraryTable } from "./SpaceLibraryTable";
import { SpaceSearchBox, useSpaceSearch } from "./SpaceSearch";
import { SpacesUnavailable } from "./SpacesUnavailable";
import {
  DEFAULT_LIBRARY_SORT,
  toggleLibrarySort,
  useSpacePageLibrary,
} from "./useSpacePageLibrary";

const CreatePageButton = lazy(() =>
  import("./SpaceCreateControls").then((module) => ({ default: module.CreatePageButton })),
);

const WINDOW_ROWS = 50;

/** Every page of one space, or of every space when no space is given, with search above it. */
export function SpacePageTable({
  environmentId,
  spaceId,
  spaceTitle,
}: {
  environmentId: EnvironmentId;
  spaceId?: SpaceId;
  spaceTitle?: string;
}) {
  const availability = useSpacesAvailability(environmentId);
  if (!canBrowseSpaces(availability)) return <SpacesUnavailable availability={availability} />;
  return (
    <Pages
      key={JSON.stringify([environmentId, spaceId ?? null])}
      environmentId={environmentId}
      {...(spaceId ? { spaceId } : {})}
      {...(spaceTitle ? { spaceTitle } : {})}
    />
  );
}

function Pages({
  environmentId,
  spaceId,
  spaceTitle,
}: {
  environmentId: EnvironmentId;
  spaceId?: SpaceId;
  spaceTitle?: string;
}) {
  const gt = useGT();
  const features = useSpacesFeatures(environmentId);
  const maxListRows =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces?.limits
      .maxListRows;
  const [text, setText] = useState("");
  const [sort, setSort] = useState(DEFAULT_LIBRARY_SORT);
  const library = useSpacePageLibrary({
    environmentId,
    ...(spaceId ? { spaceId } : {}),
    sort,
    limit: Math.min(WINDOW_ROWS, maxListRows ?? WINDOW_ROWS),
  });
  const search = useSpaceSearch({
    environmentId,
    query: features.search === true ? text : "",
    ...(spaceId ? { spaceId } : {}),
    ...(spaceTitle ? { spaceTitle } : {}),
  });
  const searching = search.status !== "idle";
  const note =
    search.status === "searching"
      ? gt`Searching…`
      : search.status === "invalid"
        ? gt`That search is too long.`
        : search.status === "building"
          ? gt`Search is still getting ready. Try again in a moment.`
          : search.status === "failed"
            ? gt`Search failed. Try again.`
            : null;
  const empty = spaceId ? (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyTitle>
          <T>No pages in this space</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>Create a page to start writing.</T>
        </EmptyDescription>
      </EmptyHeader>
      <Suspense fallback={null}>
        <CreatePageButton environmentId={environmentId} spaceId={spaceId} label={gt`New page`} />
      </Suspense>
    </Empty>
  ) : (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyTitle>
          <T>No pages yet</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>Create a page from the sidebar and it will show up here.</T>
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
  return (
    <div className="space-y-3">
      {features.search === true ? <SpaceSearchBox value={text} onChange={setText} /> : null}
      {searching ? (
        <>
          {note ? (
            <p
              role={search.status === "failed" ? "alert" : "status"}
              className="text-sm text-muted-foreground"
            >
              {note}
            </p>
          ) : null}
          {search.rows?.length ? (
            <SpaceLibraryTable environmentId={environmentId} rows={search.rows} />
          ) : search.status === "ready" ? (
            <p className="text-sm text-muted-foreground">
              <T>No results.</T>
            </p>
          ) : null}
        </>
      ) : library.error ? (
        <div className="flex items-center gap-2">
          <p role="alert" className="text-sm text-destructive-foreground">
            {library.error}
          </p>
          <Button variant="outline" size="sm" onClick={library.refresh}>
            <T>Retry</T>
          </Button>
        </div>
      ) : !library.ready ? (
        <div role="status" aria-label={gt`Loading pages`} className="space-y-2">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      ) : !library.rows.length ? (
        empty
      ) : (
        <SpaceLibraryTable
          environmentId={environmentId}
          rows={library.rows}
          {...(library.sorted
            ? {
                sort: {
                  value: sort,
                  onChange: (by) => setSort((current) => toggleLibrarySort(current, by)),
                },
              }
            : {})}
          {...(library.hasMore
            ? {
                more: {
                  loading: library.loadingMore,
                  failed: library.loadMoreFailed,
                  onLoadMore: () => void library.loadMore(),
                },
              }
            : {})}
        />
      )}
    </div>
  );
}
