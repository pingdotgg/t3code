import { useGT, plural, part } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useId, useState } from "react";
import type { SpacePageNavigationTarget } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SPACE_BACKLINKS_COUNT_MAX,
  type SpaceId,
  type SpacePageBacklink,
  type SpacePageId,
} from "@t2code/contracts/spaces";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { useEnvironmentQueryData } from "~/state/query";
import { spacesEnvironment } from "~/state/spaces";
import { useSpacesFeatures } from "./pageActions";
import { SpacePageGlyph } from "./SpacePageGlyph";

function SpaceName({
  environmentId,
  spaceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly spaceId: SpaceId;
}) {
  const list = useEnvironmentQueryData(
    spacesEnvironment.list({ environmentId, input: { environmentId } }),
  );
  const title = list?.items.find((space) => space.id === spaceId)?.title;
  return title ? <span className="shrink-0 text-xs text-muted-foreground">{title}</span> : null;
}

function BacklinkRow({
  environmentId,
  spaceId,
  item,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly spaceId: SpaceId;
  readonly item: SpacePageBacklink;
  readonly onOpen: (target: SpacePageNavigationTarget) => void;
}) {
  const gt = useGT();
  const { page } = item;
  return (
    <li>
      <Button
        variant="ghost"
        size="sm"
        className="w-full justify-start"
        onClick={() => onOpen({ environmentId, spaceId: page.spaceId, pageId: page.id })}
      >
        <SpacePageGlyph icon={page.icon} />
        <span className="truncate">{page.title || gt`Untitled page`}</span>
        {page.spaceId === spaceId ? null : (
          <SpaceName environmentId={environmentId} spaceId={page.spaceId} />
        )}
      </Button>
    </li>
  );
}

/** "Linked from N pages" under a page: the other pages that mention it, most recently edited first. */
export function SpacePageBacklinks({
  environmentId,
  pageId,
  spaceId,
  onOpenPage,
}: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly spaceId: SpaceId;
  readonly onOpenPage: (target: SpacePageNavigationTarget) => void;
}) {
  const gt = useGT();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const enabled = useSpacesFeatures(environmentId).backlinks === true;
  const result = useEnvironmentQueryData(
    enabled
      ? spacesEnvironment.pageBacklinks({ environmentId, input: { environmentId, pageId } })
      : null,
  );
  if (result === null || result.total === 0) return null;
  const count = result.total;
  const label =
    count >= SPACE_BACKLINKS_COUNT_MAX
      ? gt`Linked from ${{ count: `${count.toLocaleString()}+` }} pages`
      : gt`${plural(
          { count },
          {
            one: part`Linked from ${{ count }} page`,
            other: part`Linked from ${{ count }} pages`,
          },
        )}`;
  return (
    <section aria-label={gt`Backlinks`} className="mt-8">
      <Button
        variant="ghost"
        size="xs"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen(!open)}
      >
        <ChevronRightIcon className={cn("transition-transform", open && "rotate-90")} />
        {label}
      </Button>
      {open ? (
        <ul id={listId} className="mt-1 flex flex-col">
          {result.items.map((item) => (
            <BacklinkRow
              key={item.page.id}
              environmentId={environmentId}
              spaceId={spaceId}
              item={item}
              onOpen={onOpenPage}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
