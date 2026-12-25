import { useGT, T, useMessages } from "gt-react";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { FileIcon, ImageIcon, VideoIcon } from "lucide-react";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceCursor } from "@t2code/contracts/spaces";
import { useEnvironment } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { spacesEnvironment } from "../state/spaces";
import { formatRelativeTimeLabel } from "@t2code/client-runtime/relative-time";
import { Button } from "../components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { SpaceListSkeleton } from "./SpaceSkeletons";
import { SpacePageTable } from "./SpacePageTable";

const mediaFilters = [
  [undefined, "All"],
  ["image", "Images"],
  ["pdf", "PDFs"],
  ["video", "Videos"],
] as const;

export function SpacesOverview({
  environmentId,
  view,
}: {
  environmentId: EnvironmentId;
  view: "all" | "media";
}) {
  const gt = useGT();
  if (view === "all")
    return (
      <section
        aria-label={gt`All pages`}
        className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto max-w-5xl space-y-6 px-6 py-8">
          <h1 className="text-3xl font-semibold">{gt`All pages`}</h1>
          <SpacePageTable environmentId={environmentId} />
        </div>
      </section>
    );
  return <MediaOverview environmentId={environmentId} />;
}

function MediaOverview({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();

  const [cursor, setCursor] = useState<SpaceCursor>();
  const limit = Math.min(
    50,
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces?.limits
      .maxListRows ?? 50,
  );
  const [mediaType, setMediaType] = useState<"image" | "pdf" | "video" | undefined>();
  const query = useEnvironmentQuery(
    spacesEnvironment.assets({
      environmentId,
      input: {
        environmentId,
        limit,
        ...(mediaType ? { mediaType } : {}),
        ...(cursor ? { cursor } : {}),
      },
    }),
  );
  return (
    <section
      aria-label={gt`Media`}
      className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto"
    >
      <div className="mx-auto max-w-5xl space-y-6 px-6 py-8">
        <h1 className="text-3xl font-semibold">{gt`Media`}</h1>
        <ToggleGroup
          aria-label={gt`Media type`}
          value={[mediaType ?? "all"]}
          onValueChange={(next) => {
            const value = next[0];
            if (!value) return;
            setMediaType(value === "all" ? undefined : (value as "image" | "pdf" | "video"));
            setCursor(undefined);
          }}
        >
          {mediaFilters.map(([type, label]) => (
            <Toggle key={type ?? "all"} value={type ?? "all"}>
              {label}
            </Toggle>
          ))}
        </ToggleGroup>
        {query.error ? (
          <div role="alert">
            {query.error}{" "}
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setCursor(undefined);
                query.refresh();
              }}
            >
              <T>Retry</T>
            </Button>
          </div>
        ) : null}
        {!query.data && !query.error ? <SpaceListSkeleton label={gt`Loading spaces`} /> : null}
        {query.data?.items.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>
                  <T>Name</T>
                </TableHead>
                <TableHead>
                  <T>Type</T>
                </TableHead>
                <TableHead>
                  <T>Added</T>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {query.data.items.map((asset) => {
                const Icon = asset.mimeType.startsWith("image/")
                  ? ImageIcon
                  : asset.mimeType.startsWith("video/")
                    ? VideoIcon
                    : FileIcon;
                return (
                  <TableRow key={`${asset.assetId}:${asset.pageId}`}>
                    <TableCell>
                      <Link
                        className="flex items-center gap-2 hover:underline"
                        to="/spaces/$environmentId/$spaceId/$pageId"
                        params={{ environmentId, spaceId: asset.spaceId, pageId: asset.pageId }}
                        search={{}}
                      >
                        <Icon className="size-4" />
                        {asset.name}
                      </Link>
                    </TableCell>
                    <TableCell>{asset.mimeType}</TableCell>
                    <TableCell>{formatRelativeTimeLabel(asset.createdAt, m)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        ) : null}
        {query.data && !query.data.items.length && !cursor ? (
          <Empty size="compact">
            <EmptyHeader>
              <EmptyTitle>{mediaType ? gt`No media of this type` : gt`No media yet`}</EmptyTitle>
              <EmptyDescription>
                {gt`Add an image, PDF or video to a page to see it here.`}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}
        {cursor || query.data?.nextCursor ? (
          <div className="flex gap-2">
            {cursor ? (
              <Button variant="ghost" size="sm" onClick={() => setCursor(undefined)}>
                <T>First</T>
              </Button>
            ) : null}
            {query.data?.nextCursor ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  const next = query.data?.nextCursor;
                  if (next) setCursor(next);
                }}
              >
                <T>Next</T>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
