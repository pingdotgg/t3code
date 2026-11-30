import { canRenderIssueTableGrid, type IssueRichBlock } from "@t3tools/contracts";
import { Image } from "expo-image";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { issueEnvironment } from "../../state/issues";
import { useEnvironmentQuery } from "../../state/query";
import { PullRequestMarkdown } from "../pull-requests/PullRequestMarkdown";
import { issueTarget, type IssueParams } from "./issueParams";

interface IssueBodyContext {
  readonly params: IssueParams;
  readonly commentId?: string;
}

function JiraImage({
  block,
  context,
}: {
  readonly block: Extract<IssueRichBlock, { kind: "image" }>;
  readonly context: IssueBodyContext;
}) {
  const gt = useGT();
  const target = issueTarget(context.params);
  const [ratio, setRatio] = useState(1.6);
  const image = useEnvironmentQuery(
    issueEnvironment.image({
      ...target,
      input: {
        ...target.input,
        attachmentId: block.attachmentId,
        ...(context.commentId ? { commentId: context.commentId } : {}),
      },
    }),
  );
  if (!image.data) {
    return (
      <Text className="text-sm text-foreground-muted">
        {image.isPending ? <T>Loading image…</T> : <T>Image unavailable</T>}
      </Text>
    );
  }
  return (
    <Image
      source={`data:${image.data.mimeType};base64,${image.data.base64}`}
      accessibilityLabel={block.alt || gt("Image")}
      accessibilityRole="image"
      accessible
      style={{ width: "100%", aspectRatio: ratio, maxHeight: 360, borderRadius: 8 }}
      cachePolicy="none"
      contentFit="contain"
      onLoad={({ source }) => {
        if (source.width && source.height) setRatio(source.width / source.height);
      }}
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
    <View className="rounded-xl border border-separator">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        className="min-h-[44px] flex-row items-center gap-2 px-3"
        onPress={() => setExpanded(!expanded)}
      >
        <SymbolView
          name={expanded ? "chevron.down" : "chevron.right"}
          size={12}
          tintColorClassName="accent-foreground"
        />
        <Text className="flex-1 py-2 font-t3-medium">{block.title || <T>Details</T>}</Text>
      </Pressable>
      {expanded ? (
        <View className="border-t border-separator p-3">
          <IssueRichBody blocks={block.blocks} context={context} />
        </View>
      ) : null}
    </View>
  );
}

function JiraTable({
  block,
  context,
}: {
  readonly block: Extract<IssueRichBlock, { kind: "table" }>;
  readonly context: IssueBodyContext;
}) {
  const [width, setWidth] = useState(0);
  const [heights, setHeights] = useState<Readonly<Record<string, number>>>({});
  const occupiedUntil: number[] = [];
  const rowHeights = block.rows.map(() => 44);
  const cells = block.rows.flatMap((row, rowIndex) => {
    let column = 0;
    return row.map((cell, index) => {
      while ((occupiedUntil[column] ?? 0) > rowIndex) column += 1;
      const fromColumn = column;
      const endRow = Math.min(block.rows.length, rowIndex + cell.rowSpan);
      for (let offset = 0; offset < cell.colSpan; offset += 1) {
        occupiedUntil[column] = endRow;
        column += 1;
      }
      const key = `${rowIndex}:${index}`;
      const minHeight = (heights[key] ?? 0) / (endRow - rowIndex);
      for (let i = rowIndex; i < endRow; i += 1) {
        rowHeights[i] = Math.max(rowHeights[i] ?? 0, minHeight);
      }
      return { cell, key, column: fromColumn, rowIndex, endRow };
    });
  });
  const columnWidth = Math.max(132, width / Math.max(1, occupiedUntil.length));
  const offsets = [0];
  for (const height of rowHeights) offsets.push((offsets.at(-1) ?? 0) + height);
  return (
    <View
      className="overflow-hidden rounded-xl border border-separator"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      <ScrollView horizontal nestedScrollEnabled keyboardShouldPersistTaps="handled">
        <View style={{ width: occupiedUntil.length * columnWidth, height: offsets.at(-1) }}>
          {cells.map(({ cell, key, column, rowIndex, endRow }) => (
            <View
              key={key}
              className={
                cell.header
                  ? "absolute border-b border-e border-separator bg-grouped-card"
                  : "absolute border-b border-e border-separator"
              }
              style={{
                start: columnWidth * column,
                width: columnWidth * cell.colSpan,
                top: offsets[rowIndex],
                height: (offsets[endRow] ?? 0) - (offsets[rowIndex] ?? 0),
              }}
              accessibilityRole={cell.header ? "header" : undefined}
            >
              <View
                className="absolute inset-x-0 top-0 p-2.5"
                onLayout={(event) => {
                  const height = Math.ceil(event.nativeEvent.layout.height);
                  setHeights((previous) =>
                    previous[key] === height ? previous : { ...previous, [key]: height },
                  );
                }}
              >
                <IssueRichBody blocks={cell.blocks} context={context} />
              </View>
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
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
    <View className="gap-3">
      {blocks.map((block, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- Jira blocks are identified by document position
        <IssueBodyBlock key={index} block={block} context={context} />
      ))}
    </View>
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
      return <PullRequestMarkdown markdown={block.text} />;
    case "expand":
      return <JiraExpand block={block} context={context} />;
    case "image":
      return <JiraImage key={block.attachmentId} block={block} context={context} />;
    case "quote":
      return (
        <View className="border-s-2 border-separator ps-3">
          <IssueRichBody blocks={block.blocks} context={context} />
        </View>
      );
    case "list":
      return (
        <View role="list" className="gap-2">
          {block.items.map((item, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- Jira list items are identified by document position
            <View key={index} role="listitem" className="flex-row items-start gap-2">
              <Text>{block.start === null ? "•" : `${BigInt(block.start) + BigInt(index)}.`}</Text>
              <View className="min-w-0 flex-1">
                <IssueRichBody blocks={item} context={context} />
              </View>
            </View>
          ))}
        </View>
      );
    case "table":
      if (!canRenderIssueTableGrid(block)) {
        return (
          <IssueRichBody
            blocks={block.rows.flatMap((row) => row.flatMap((cell) => cell.blocks))}
            context={context}
          />
        );
      }
      return <JiraTable block={block} context={context} />;
  }
}
