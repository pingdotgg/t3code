import { useGT, T, Var } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import {
  isKnownSpaceBlock,
  isSafeSpaceLink,
  isSpaceBookmarkBlock,
  isSpaceTableBlock,
} from "@t2code/client-runtime/spaces";
import type { SpacePageNavigationTarget } from "@t2code/client-runtime/spaces";
import { SpaceKnownMark, type SpaceBlock, type SpaceRichText } from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { ScrollView, View, useColorScheme } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import type { VisibleSpaceBlock, TocTarget } from "./blockVisibility";
import { SpacesBookmarkBlock } from "./SpacesBookmarkBlock";
import { SpacesTableBlock } from "./SpacesTableBlock";
import { SpacesTocBlock } from "./SpacesTocBlock";
import type { MobileSpaceReference } from "./references";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { openableThreadMention } from "./threadMention";

const textColors = {
  light: {
    gray: "#787774",
    brown: "#9f6b53",
    orange: "#d9730d",
    yellow: "#b8860b",
    green: "#448361",
    blue: "#337ea9",
    purple: "#9065b0",
    pink: "#c14c8a",
    red: "#d44c47",
  },
  dark: {
    gray: "#9b9b9b",
    brown: "#ba856f",
    orange: "#c77d48",
    yellow: "#ca9849",
    green: "#529e72",
    blue: "#5e87c9",
    purple: "#9d68d3",
    pink: "#d15796",
    red: "#df5452",
  },
} as const;

const decodeMark = Schema.decodeUnknownOption(SpaceKnownMark, { onExcessProperty: "error" });

function RichText(props: {
  runs: SpaceRichText;
  heading?: 1 | 2 | 3;
  large?: boolean;
  target: SpacePageNavigationTarget;
  onOpen: (target: MobileSpaceReference) => void;
}) {
  const palette = textColors[useColorScheme() === "dark" ? "dark" : "light"];
  const navigation = useNavigation();
  const connected = new Set(useAtomValue(connectedEnvironmentIdsAtom));
  const runs: { run: SpaceRichText[number]; start: number }[] = [];
  let offset = 0;
  for (const run of props.runs) {
    if (run.text) runs.push({ run, start: offset });
    offset += run.text.length;
  }
  return (
    <Text
      selectable
      accessibilityRole={props.heading ? "header" : undefined}
      className={
        props.heading === 1
          ? "text-2xl font-bold text-foreground"
          : props.heading === 2
            ? "text-xl font-bold text-foreground"
            : props.heading === 3
              ? "text-lg font-bold text-foreground"
              : props.large
                ? "text-lg text-foreground"
                : "text-base text-foreground"
      }
    >
      {runs.map(({ run, start }) => {
        const marks = run.marks.flatMap((mark) => {
          const known = decodeMark(mark);
          return known._tag === "Some" ? [known.value] : [];
        });
        const colorOf = (type: "color" | "highlight") =>
          marks.flatMap((mark) => (mark.type === type && "value" in mark ? [mark.value] : []))[0];
        const color = colorOf("color");
        const highlight = colorOf("highlight");
        const decorations = [
          marks.some((mark) => mark.type === "underline") ? "underline" : null,
          marks.some((mark) => mark.type === "strike") ? "line-through" : null,
        ].filter((value) => value !== null);
        const link = marks.find((mark) => mark.type === "link" && isSafeSpaceLink(mark.href));
        const mention = marks.find(
          (mark) => mark.type === "page_mention" || mark.type === "block_mention",
        );
        const thread = openableThreadMention(marks, connected);
        return (
          <Text
            key={start}
            accessibilityRole={link || mention || thread ? "link" : undefined}
            style={{
              fontWeight: marks.some((mark) => mark.type === "bold") ? "bold" : undefined,
              fontStyle: marks.some((mark) => mark.type === "italic") ? "italic" : undefined,
              textDecorationLine: decorations.length
                ? (decorations.join(" ") as "underline line-through")
                : undefined,
              color: color ? palette[color] : undefined,
              backgroundColor: highlight ? `${palette[highlight]}38` : undefined,
            }}
            className={
              thread
                ? "bg-subtle font-semibold"
                : marks.some((mark) => mark.type === "code")
                  ? "font-mono"
                  : undefined
            }
            onPress={
              thread
                ? () =>
                    navigation.dispatch(
                      StackActions.push("Thread", {
                        environmentId: thread.environmentId,
                        threadId: thread.threadId,
                      }),
                    )
                : mention && (mention.type === "page_mention" || mention.type === "block_mention")
                  ? () =>
                      props.onOpen({
                        environmentId: mention.target.environmentId,
                        target:
                          mention.type === "block_mention"
                            ? { kind: "block", blockId: mention.target.blockId }
                            : { kind: "page", pageId: mention.target.pageId },
                      })
                  : link?.type === "link"
                    ? () => void tryOpenExternalUrl(link.href, "markdown-link")
                    : undefined
            }
          >
            {run.text}
          </Text>
        );
      })}
    </Text>
  );
}

export function SpaceBlockReader(props: {
  block: SpaceBlock;
  target: SpacePageNavigationTarget;
  depth: number;
  selected: boolean;
  agentChanged?: boolean;
  tabs?: VisibleSpaceBlock["tabs"];
  onSelectPane?: (paneId: string) => void;
  headings?: readonly TocTarget[];
  onJump?: (index: number) => void;
  onImage: (block: SpaceBlock) => void;
  onOpen: (target: MobileSpaceReference) => void;
}) {
  const gt = useGT();

  const { block } = props;
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const known = isKnownSpaceBlock(block);
  async function copy() {
    try {
      await Clipboard.setStringAsync(JSON.stringify(block));
      setCopyStatus(gt`Original block copied.`);
    } catch {
      setCopyStatus(gt`Could not copy this block.`);
    }
  }
  if (block.type === "tabs" && props.tabs)
    return (
      <View
        accessibilityRole="tablist"
        className="flex-row flex-wrap gap-2 px-4 py-3"
        style={{ marginLeft: props.depth * 16 }}
      >
        {props.tabs.panes.map((pane) => (
          <ControlPill
            key={pane.id}
            variant={pane.id === props.tabs?.active ? "primary" : "pill"}
            label={`${pane.icon ? `${pane.icon} ` : ""}${pane.title || "Untitled"}`}
            onPress={() => props.onSelectPane?.(pane.id)}
          />
        ))}
        {props.tabs.panes.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Tabs are still loading.</T>
          </Text>
        ) : null}
      </View>
    );
  if (block.type === "synced_block")
    return (
      <View className="px-4 py-2" style={{ marginLeft: props.depth * 16 }}>
        <Text className="text-sm text-foreground-muted">
          <T>Synced block</T>
        </Text>
      </View>
    );
  if (isSpaceTableBlock(block)) return <SpacesTableBlock block={block} depth={props.depth} />;
  if (isSpaceBookmarkBlock(block)) return <SpacesBookmarkBlock block={block} depth={props.depth} />;
  if (block.type === "table_of_contents")
    return (
      <SpacesTocBlock
        headings={props.headings ?? []}
        depth={props.depth}
        onJump={(index) => props.onJump?.(index)}
      />
    );
  return (
    <View
      className={cn(
        "gap-2 px-4 py-3",
        props.agentChanged && "bg-primary/10",
        props.selected && "border-l-2 border-border bg-subtle",
      )}
      style={{ marginLeft: props.depth * 16 }}
    >
      {!known ? (
        <Text selectable className="text-foreground-muted">
          <T>
            Unsupported <Var>{block.type}</Var> block · version <Var>{block.version}</Var>. Original
            content retained.
          </T>
        </Text>
      ) : block.type === "divider" ? (
        <View accessibilityRole="separator" className="border-t border-border" />
      ) : block.type === "code" ? (
        <>
          <Text className="text-sm text-foreground-muted">
            {block.content.language || gt`Plain text`}
          </Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <Text selectable className="font-mono text-foreground">
              {block.content.text}
            </Text>
          </ScrollView>
        </>
      ) : block.type === "child_page" ? (
        <ControlPill
          variant="pill"
          label={gt`Open child page`}
          onPress={() =>
            props.onOpen({
              environmentId: props.target.environmentId,
              target: { kind: "page", pageId: block.content.pageId },
            })
          }
        />
      ) : "runs" in block.content ? (
        <>
          {block.type === "todo_item" ? (
            <Text className="text-foreground-muted">
              {block.content.checked ? gt`☑ Completed` : gt`☐ To do`}
            </Text>
          ) : null}
          {block.type === "bulleted_item" ||
          block.type === "numbered_item" ||
          block.type === "toggle" ? (
            <Text className="text-foreground-muted">
              {block.type === "numbered_item"
                ? gt`Numbered item`
                : block.type === "toggle"
                  ? gt`▸ Toggle`
                  : "•"}
            </Text>
          ) : null}
          <View
            className={
              block.type === "quote"
                ? "border-l-[3px] border-foreground pl-3"
                : block.type === "callout"
                  ? "flex-row gap-2 rounded-lg bg-subtle p-3"
                  : undefined
            }
          >
            {block.type === "callout" ? (
              <Text className="text-foreground">{block.content.icon || "💡"}</Text>
            ) : null}
            <RichText
              runs={block.content.runs}
              heading={block.type === "heading" ? block.content.level : undefined}
              large={block.type === "quote"}
              target={props.target}
              onOpen={props.onOpen}
            />
          </View>
        </>
      ) : "assetId" in block.content ? (
        <>
          <Text selectable className="text-foreground">
            {block.type} · {block.content.assetId}
          </Text>
          {block.type === "image" || block.type === "pdf" || block.type === "video" ? (
            <ControlPill
              variant="pill"
              label={gt`Open ${{ type: String(block.type) }}`}
              onPress={() => props.onImage(block)}
            />
          ) : (
            <Text className="text-sm text-foreground-muted">
              <T>PDF and video viewing is not yet available in mobile Spaces.</T>
            </Text>
          )}
          {block.content.caption ? (
            <RichText runs={block.content.caption} target={props.target} onOpen={props.onOpen} />
          ) : null}
        </>
      ) : null}
      <View className="items-start">
        <ControlPill variant="pill" label={gt`Copy original block`} onPress={() => void copy()} />
      </View>
      {copyStatus ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {copyStatus}
        </Text>
      ) : null}
    </View>
  );
}
