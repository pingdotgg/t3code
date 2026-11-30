import {
  canRenderIssueTableGrid,
  type EnvironmentId,
  type IssueRef,
  type IssueRichBlock,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { issueEnvironment } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";
import { PullRequestMarkdown } from "../pullRequest/PullRequestMarkdown";

interface IssueBodyContext {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly commentId?: string;
  readonly cwd: string;
  readonly threadRef: ScopedThreadRef | null;
}

function JiraImage({
  block,
  context,
}: {
  readonly block: Extract<IssueRichBlock, { kind: "image" }>;
  readonly context: IssueBodyContext;
}) {
  const gt = useGT();
  const { environmentId, reference, commentId } = context;
  const image = useEnvironmentQuery(
    issueEnvironment.image({
      environmentId,
      input: {
        ...reference,
        attachmentId: block.attachmentId,
        ...(commentId ? { commentId } : {}),
      },
    }),
  );
  if (!image.data) {
    return (
      <p className="text-sm text-muted-foreground">
        {image.isPending ? <T>Loading image…</T> : <T>Image unavailable</T>}
      </p>
    );
  }
  return (
    <img
      alt={block.alt || gt("Image")}
      src={`data:${image.data.mimeType};base64,${image.data.base64}`}
      className="max-h-120 max-w-full rounded-md object-contain"
    />
  );
}

function JiraExpand({
  block,
  context,
}: {
  readonly block: Extract<IssueRichBlock, { kind: "expand" }>;
  readonly context: IssueBodyContext;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details
      className="rounded-md border border-border/60"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="cursor-pointer px-3 py-2 text-sm font-medium">
        {block.title || <T>Details</T>}
      </summary>
      {expanded ? (
        <div className="min-w-0 border-t border-border/60 p-3">
          <IssueRichBody blocks={block.blocks} context={context} />
        </div>
      ) : null}
    </details>
  );
}

export function IssueRichBody({
  blocks,
  context,
}: {
  readonly blocks: ReadonlyArray<IssueRichBlock>;
  readonly context: IssueBodyContext;
}) {
  return (
    <div className="min-w-0 space-y-3">
      {blocks.map((block, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- Jira blocks are identified by document position
        <IssueBodyBlock key={index} block={block} context={context} />
      ))}
    </div>
  );
}

function IssueBodyBlock({
  block,
  context,
}: {
  readonly block: IssueRichBlock;
  readonly context: IssueBodyContext;
}) {
  switch (block.kind) {
    case "markdown":
      return (
        <PullRequestMarkdown
          text={block.text}
          cwd={context.cwd}
          environmentId={context.environmentId}
          threadRef={context.threadRef}
        />
      );
    case "expand":
      return <JiraExpand block={block} context={context} />;
    case "image":
      return <JiraImage key={block.attachmentId} block={block} context={context} />;
    case "quote":
      return (
        <blockquote className="border-s-2 border-border ps-3">
          <IssueRichBody blocks={block.blocks} context={context} />
        </blockquote>
      );
    case "list": {
      const start = block.start;
      const List = start === null ? "ul" : "ol";
      const manualMarkers = start !== null && start + block.items.length - 1 > 2_147_483_647;
      return (
        <List
          start={manualMarkers ? undefined : (start ?? undefined)}
          role={manualMarkers ? "list" : undefined}
          className={
            manualMarkers
              ? "space-y-2"
              : start === null
                ? "ms-5 list-disc space-y-2"
                : "ms-5 list-decimal space-y-2"
          }
        >
          {block.items.map((item, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- Jira list items are identified by document position
            <li key={index} className={manualMarkers ? "flex items-baseline gap-2" : undefined}>
              {manualMarkers ? <span>{`${BigInt(start) + BigInt(index)}.`}</span> : null}
              <IssueRichBody blocks={item} context={context} />
            </li>
          ))}
        </List>
      );
    }
    case "table":
      if (!canRenderIssueTableGrid(block)) {
        return (
          <IssueRichBody
            blocks={block.rows.flatMap((row) => row.flatMap((cell) => cell.blocks))}
            context={context}
          />
        );
      }
      return (
        <div className="max-w-full overflow-x-auto rounded-md border border-border/60">
          <table className="w-full border-collapse text-sm">
            <tbody>
              {block.rows.map((row, rowIndex) => (
                // oxlint-disable-next-line react/no-array-index-key -- Jira rows are identified by document position
                <tr key={rowIndex} className="border-b border-border/60 last:border-b-0">
                  {row.map((cell, cellIndex) => {
                    const Tag = cell.header ? "th" : "td";
                    return (
                      <Tag
                        // oxlint-disable-next-line react/no-array-index-key -- Jira cells are identified by document position
                        key={cellIndex}
                        colSpan={cell.colSpan}
                        rowSpan={cell.rowSpan}
                        className={
                          cell.header
                            ? "min-w-24 border-e border-border/60 bg-muted/40 px-3 py-2 text-start align-top last:border-e-0"
                            : "min-w-24 border-e border-border/60 px-3 py-2 align-top last:border-e-0"
                        }
                      >
                        <IssueRichBody blocks={cell.blocks} context={context} />
                      </Tag>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}
