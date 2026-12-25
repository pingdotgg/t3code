import { useAtomValue } from "@effect/atom-react";
import { useGT, T, useMessages } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceAllPagesSort, SpacePageSummary } from "@t2code/contracts/spaces";
import { Button } from "../components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { spacesEnvironment, useSpacesAvailability } from "../state/spaces";
import { formatRelativeTimeLabel } from "@t2code/client-runtime/relative-time";
import { useSpacesFeatures } from "./pageActions";
import {
  SpaceLibraryRowHost,
  SpaceLibraryRowMenu,
  type SpaceLibraryRowAction,
} from "./SpaceLibraryRowMenu";
import { SpacePageGlyph } from "./SpacePageGlyph";
import { SpacePinButton } from "./SpacePinButton";
import type { SpaceLibraryRow } from "./useSpacePageLibrary";

interface SpaceLibrarySortControl {
  readonly value: SpaceAllPagesSort;
  readonly onChange: (by: SpaceAllPagesSort["by"]) => void;
}
interface SpaceLibraryMore {
  readonly loading: boolean;
  readonly failed: boolean;
  readonly onLoadMore: () => void;
}

function SortHead({
  by,
  sort,
  className,
  children,
}: {
  by: SpaceAllPagesSort["by"];
  sort: SpaceLibrarySortControl | undefined;
  className?: string;
  children: ReactNode;
}) {
  if (!sort) return <TableHead className={className}>{children}</TableHead>;
  const active = sort.value.by === by;
  return (
    <TableHead
      className={className}
      aria-sort={active ? (sort.value.direction === "asc" ? "ascending" : "descending") : "none"}
    >
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded-sm hover:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
        onClick={() => sort.onChange(by)}
      >
        {children}
        {active ? (
          sort.value.direction === "asc" ? (
            <ArrowUpIcon className="size-3" />
          ) : (
            <ArrowDownIcon className="size-3" />
          )
        ) : null}
      </button>
    </TableHead>
  );
}

function LoadMore({ loading, failed, onLoadMore }: SpaceLibraryMore) {
  const gt = useGT();
  const sentinel = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- observes the scroll sentinel, a browser API outside React
  useEffect(() => {
    const node = sentinel.current;
    if (!node || loading || failed) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onLoadMore();
      },
      { rootMargin: "240px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [loading, failed, onLoadMore]);
  return (
    <div ref={sentinel} className="flex min-h-8 items-center justify-center">
      {failed ? (
        <div className="flex items-center gap-2">
          <p role="alert" className="text-sm text-destructive-foreground">
            <T>Couldn't load more pages.</T>
          </p>
          <Button variant="outline" size="sm" onClick={onLoadMore}>
            <T>Retry</T>
          </Button>
        </div>
      ) : loading ? (
        <p role="status" className="text-sm text-muted-foreground">
          {gt`Loading more pages…`}
        </p>
      ) : null}
    </div>
  );
}

const locationOf = (row: SpaceLibraryRow) =>
  [row.spaceTitle, row.parentTitle].filter((part) => part).join(" / ");

/** Pages as a table: sortable columns when a sort control is given, and more rows as the end scrolls into view. */
export function SpaceLibraryTable({
  environmentId,
  rows,
  sort,
  more,
}: {
  environmentId: EnvironmentId;
  rows: ReadonlyArray<SpaceLibraryRow>;
  sort?: SpaceLibrarySortControl;
  more?: SpaceLibraryMore;
}) {
  const gt = useGT();
  const m = useMessages();
  const features = useSpacesFeatures(environmentId);
  const writable = useSpacesAvailability(environmentId) === "writable";
  const canDuplicate = useAtomValue(spacesEnvironment.duplicatePage.permissionAtom(environmentId));
  const canMove = useAtomValue(spacesEnvironment.movePage.permissionAtom(environmentId));
  const canTrash = useAtomValue(spacesEnvironment.trashPage.permissionAtom(environmentId));
  const actions = {
    duplicate: features.pageDuplicate === true && canDuplicate && writable,
    move: canMove && writable,
    trash: features.recovery === true && canTrash && writable,
  };
  const [action, setAction] = useState<SpaceLibraryRowAction | null>(null);
  const act = (kind: SpaceLibraryRowAction["kind"], page: SpacePageSummary) =>
    setAction((previous) => ({ kind, page, nonce: (previous?.nonce ?? 0) + 1 }));
  return (
    <div className="space-y-2">
      <Table>
        <TableHeader>
          <TableRow>
            <SortHead by="title" sort={sort}>
              <T>Name</T>
            </SortHead>
            <TableHead className="w-48 max-md:hidden">
              <T>Location</T>
            </TableHead>
            <SortHead by="edited" sort={sort} className="w-28">
              <T>Edited</T>
            </SortHead>
            <SortHead by="created" sort={sort} className="w-28 max-md:hidden">
              <T>Created</T>
            </SortHead>
            <TableHead className="w-10">
              <span className="sr-only">{gt`Actions`}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const { page } = row;
            const location = locationOf(row);
            return (
              <TableRow key={page.id} className="group/row">
                <TableCell className="w-full max-w-0">
                  <div className="flex min-w-0 items-center gap-1">
                    <Link
                      to="/spaces/$environmentId/$spaceId/$pageId"
                      params={{ environmentId, spaceId: page.spaceId, pageId: page.id }}
                      search={{}}
                      className="flex min-w-0 items-center gap-2 hover:underline"
                    >
                      <SpacePageGlyph
                        icon={page.icon}
                        className="size-4 text-center text-muted-foreground"
                      />
                      <span className="truncate">{page.title || gt`Untitled page`}</span>
                    </Link>
                    <span
                      className={
                        page.isPinned
                          ? "shrink-0"
                          : "shrink-0 opacity-0 pointer-coarse:opacity-100 group-hover/row:opacity-100 focus-within:opacity-100"
                      }
                    >
                      <SpacePinButton environmentId={environmentId} page={page} />
                    </span>
                  </div>
                  {row.snippet ? (
                    <p className="mt-0.5 line-clamp-2 text-wrap pl-6 text-xs text-muted-foreground">
                      {row.snippet}
                    </p>
                  ) : null}
                </TableCell>
                <TableCell className="max-w-48 max-md:hidden">
                  <span className="block truncate text-muted-foreground">{location}</span>
                </TableCell>
                <TableCell>
                  <span className="text-muted-foreground">
                    {formatRelativeTimeLabel(page.updatedAt, m)}
                  </span>
                </TableCell>
                <TableCell className="max-md:hidden">
                  <span className="text-muted-foreground">
                    {formatRelativeTimeLabel(page.createdAt, m)}
                  </span>
                </TableCell>
                <TableCell>
                  <SpaceLibraryRowMenu
                    environmentId={environmentId}
                    page={page}
                    actions={actions}
                    onAct={act}
                  />
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {more ? <LoadMore {...more} /> : null}
      {action ? (
        <SpaceLibraryRowHost
          environmentId={environmentId}
          action={action}
          onClose={() => setAction(null)}
        />
      ) : null}
    </div>
  );
}
