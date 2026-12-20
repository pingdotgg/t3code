import { useGT } from "gt-react";
import {
  resolveViewedImageAsset,
  workEntriesViewedImagePaths,
} from "@t3tools/client-runtime/work-log/presentation";
import { createContext, use, useState, type ReactNode } from "react";
import { useAssetUrls } from "~/assets/assetUrls";
import { workGroupImageGallery } from "./markdownImageGallery";
import { assetMediaActionsSource, ChatMarkdownAssetImage } from "./ChatMarkdownMedia";
import { TimelineRowCtx, type TimelineRow } from "./timelineRowContext";
import { ToolActivityIconView } from "./TimelineToolActivityIcon";
import { ChevronRightIcon } from "lucide-react";
import { Spinner } from "../ui/spinner";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { TimelineRowTimestamp } from "./UserMessagePresentation";
import { cn } from "~/lib/utils";

export const MESSAGE_HEADING_LEVEL = 3;

/** How headings name the thread owner's messages. Unset, the reader is the owner: "You". */
export const OwnerMessageAuthorContext = createContext<string | undefined>(undefined);

export function MessageAuthorHeading({ children }: { children: string }) {
  return <h3 className="sr-only select-none">{children}</h3>;
}

export { TimelineRowTimestamp } from "./UserMessagePresentation";

export function ActivityShimmerOverlay({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className="live-activity-focus pointer-events-none absolute inset-y-0 select-none"
    >
      <span className="live-activity-focus-counter block">
        <span className={cn("live-activity-focus-aligned block text-foreground", className)}>
          {children}
        </span>
      </span>
    </span>
  );
}

export function ViewedImageTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "viewed-image" }>;
}) {
  const { threadRef, workspaceRoot, timestampFormat } = use(TimelineRowCtx);
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const image = threadRef
    ? resolveViewedImageAsset(row.imagePath, { threadId: threadRef.threadId, workspaceRoot })
    : null;
  const displayPath = formatWorkspaceRelativePath(row.imagePath, workspaceRoot);
  return (
    <div className="group/timeline-row rounded-md px-0.5 py-0.5">
      <button
        type="button"
        disabled={!image}
        aria-expanded={image ? expanded : undefined}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full min-w-0 cursor-pointer select-none items-center gap-1.5 rounded-md text-start transition-colors hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 disabled:cursor-default disabled:hover:bg-transparent"
      >
        <span className="flex size-6 shrink-0 items-center justify-center text-icon-muted">
          {row.active ? (
            <Spinner size="xs" />
          ) : (
            <ToolActivityIconView
              icon={undefined}
              fallbackName="eye"
              muted={false}
              className="size-4 stroke-2"
            />
          )}
        </span>
        <span className="shrink-0 text-sm text-secondary-label">
          {row.active ? gt`Viewing image` : gt`Viewed image`}
        </span>
        <span className="min-w-0 flex-1 break-words text-sm text-secondary-label">
          {displayPath}
        </span>
        <TimelineRowTimestamp createdAt={row.createdAt} timestampFormat={timestampFormat} />
        {image ? (
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-icon-muted transition-transform",
              expanded && "rotate-90",
            )}
          />
        ) : null}
      </button>
      {expanded && image && threadRef ? (
        <div className="mt-1 ms-7">
          <ViewedImagePreview row={row} />
        </div>
      ) : null}
    </div>
  );
}

function ViewedImagePreview({ row }: { row: Extract<TimelineRow, { kind: "viewed-image" }> }) {
  const { timelineEntries, threadRef, workspaceRoot, activeThreadEnvironmentId, onImageExpand } =
    use(TimelineRowCtx);
  const gt = useGT();
  const fallbackName = gt({ context: "fallback name of an image without alt text" })`image`;
  const paths = workEntriesViewedImagePaths(
    timelineEntries.flatMap((entry) =>
      entry.kind === "work" && entry.entry.runId === row.entry.runId ? [entry.entry] : [],
    ),
  );
  const viewed = threadRef
    ? paths.flatMap((path) => {
        const asset = resolveViewedImageAsset(path, {
          threadId: threadRef.threadId,
          workspaceRoot,
        });
        return asset ? [{ path, asset }] : [];
      })
    : [];
  const environmentId = threadRef?.environmentId ?? activeThreadEnvironmentId;
  const urls = useAssetUrls(
    environmentId,
    viewed.map(({ asset }) => asset.resource),
  );
  const images = viewed.map(({ path, asset }, index) => {
    const url = urls[index];
    if (!url) return { path, item: null };
    const src = url + asset.srcFragment;
    return {
      path,
      item: {
        src,
        name: asset.alt.trim() || fallbackName,
        actionsSource: assetMediaActionsSource({
          environmentId,
          resource: asset.resource,
          kind: "image",
          name: asset.alt || fallbackName,
          src,
          workspaceRoot,
        }),
      },
    };
  });
  const image = threadRef
    ? resolveViewedImageAsset(row.imagePath, { threadId: threadRef.threadId, workspaceRoot })
    : null;
  if (!image || !threadRef) return null;
  return (
    <ChatMarkdownAssetImage
      environmentId={threadRef.environmentId}
      resource={image.resource}
      alt={image.alt}
      srcFragment={image.srcFragment}
      workspaceRoot={workspaceRoot}
      maxHeightRem={16}
      onImageExpand={(preview) =>
        onImageExpand(workGroupImageGallery(images, row.imagePath, preview))
      }
    />
  );
}
