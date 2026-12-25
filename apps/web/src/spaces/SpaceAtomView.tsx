import { useGT } from "gt-react";
import { createContext, useContext, type ReactNode } from "react";
import { NodeViewWrapper, NodeViewContent, type NodeViewProps } from "@tiptap/react";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceBlock, SpacePageId } from "@t2code/contracts/spaces";
import { isKnownSpaceBlock, type SpacePageNavigationTarget } from "@t2code/client-runtime/spaces";
import { SpacePageGlyph } from "./SpacePageGlyph";
import { Button } from "../components/ui/button";
import { useEnvironmentQuery } from "../state/query";
import { spacesEnvironment } from "../state/spaces";
import { Skeleton } from "../components/ui/skeleton";

export const SpaceAtomContext = createContext<
  ((block: SpaceBlock, captionInEditor?: boolean) => ReactNode) | undefined
>(undefined);
export function SpaceAtomView({ node }: NodeViewProps) {
  const gt = useGT();

  const renderChild = useContext(SpaceAtomContext);
  const block = node.attrs.block as SpaceBlock;
  return (
    <NodeViewWrapper contentEditable={false} data-space-block={block.id}>
      {isKnownSpaceBlock(block) &&
      ["child_page", "image", "pdf", "video"].includes(block.type) &&
      renderChild ? (
        renderChild(block)
      ) : isKnownSpaceBlock(block) && block.type === "divider" ? (
        <hr />
      ) : (
        gt`${{ type: String(block.type) }} (read only)`
      )}
    </NodeViewWrapper>
  );
}

export function SpaceChildPageRow({
  environmentId,
  pageId,
  current,
  onOpen,
}: {
  environmentId: EnvironmentId;
  pageId: SpacePageId;
  current: () => boolean;
  onOpen: (target: SpacePageNavigationTarget) => void;
}) {
  const gt = useGT();

  const query = useEnvironmentQuery(
    spacesEnvironment.page({ environmentId, input: { environmentId, pageId } }),
  );
  const page = query.data?.page;
  return (
    <div className="my-0.5">
      <Button
        variant="ghost"
        className="w-full justify-start"
        disabled={!page || !current()}
        onClick={() => {
          if (page && current()) onOpen({ environmentId, spaceId: page.spaceId, pageId });
        }}
      >
        <SpacePageGlyph icon={page?.icon} />
        {page ? (
          <span className="truncate">{page.title || gt`Untitled page`}</span>
        ) : (
          <Skeleton className="h-4 w-32" aria-label={gt`Loading page`} role="status" />
        )}
      </Button>
    </div>
  );
}

export const SpaceMediaWritableContext = createContext(false);
export function SpaceMediaView({ node }: NodeViewProps) {
  const gt = useGT();

  const renderMedia = useContext(SpaceAtomContext);
  const writable = useContext(SpaceMediaWritableContext);
  const block = node.attrs.block as SpaceBlock;
  return (
    <NodeViewWrapper as="figure" data-space-block={block.id}>
      <div contentEditable={false}>{renderMedia?.(block, true)}</div>
      <NodeViewContent<"figcaption">
        as="figcaption"
        aria-label={gt`Media caption`}
        contentEditable={writable}
      />
    </NodeViewWrapper>
  );
}
