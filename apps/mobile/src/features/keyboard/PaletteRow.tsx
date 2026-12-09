import type { EnvironmentThreadSearchMatch } from "@t2code/client-runtime/state/thread-search";
import { splitSearchText } from "@t2code/shared/paletteSearch";
import { searchMatchHintLabel } from "@t2code/shared/paletteSearchCopy";
import { POP_DIRECTIONAL_ISOLATE, textDirectionIsolate } from "@t2code/shared/textDirection";
import { useMessages } from "gt-react-native";
import { Text as NativeText, View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { ThreadSearchMatchExcerpt } from "../threads/thread-search-match";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import type { CommandPaletteItem, CommandPaletteResult } from "./commandPaletteItems";

export const ROW_MIN_HEIGHT = 50;

const ACTION_ICONS: Record<string, AppSymbolName> = {
  newTask: "square.and.pencil",
  newThread: "square.and.pencil",
  addProject: "folder.badge.plus",
  settings: "gearshape",
  spaces: "doc.text",
  appearance: "paintbrush",
  toggleBoringSidebar: "folder",
  environments: "desktopcomputer",
  usage: "chart.bar.xaxis",
  archive: "archivebox",
  files: "doc.text",
  agents: "person.2",
  terminal: "terminal",
  review: PullRequestGlyph.pullRequest,
  copyThreadReference: "link",
};

function itemIcon(item: CommandPaletteItem): AppSymbolName {
  if (item.kind === "thread") return "text.bubble";
  return ACTION_ICONS[item.key] ?? "ellipsis";
}

export function PaletteRow(props: {
  readonly item: CommandPaletteResult;
  readonly index: number;
  readonly selected: boolean;
  readonly searchMatch?: EnvironmentThreadSearchMatch;
  readonly searchQuery: string;
  readonly onSelect: () => void;
}) {
  const foregroundClassName = props.selected
    ? "text-thread-selected-foreground"
    : "text-foreground";
  const mutedForegroundClassName = props.selected
    ? "text-thread-selected-foreground-muted"
    : "text-foreground-muted";
  const m = useMessages();
  const detail = props.searchMatch ? (
    <ThreadSearchMatchExcerpt
      match={props.searchMatch}
      query={props.searchQuery}
      selected={props.selected}
      compact
    />
  ) : props.item.matchHint ? (
    <Text numberOfLines={1} className={cn("text-sm", mutedForegroundClassName)}>
      {searchMatchHintLabel(props.item.matchHint.field, m)}:{" "}
      {textDirectionIsolate(props.item.matchHint.text)}
      {splitSearchText(props.item.matchHint.text, props.item.matchHint.ranges).map((part) => (
        <Text key={part.start} className={cn("text-sm", part.highlighted && "font-t2-bold")}>
          {part.text}
        </Text>
      ))}
      {POP_DIRECTIONAL_ISOLATE}
    </Text>
  ) : props.item.detail ? (
    <Text numberOfLines={1} className={cn("text-sm", mutedForegroundClassName)}>
      {props.item.detail}
    </Text>
  ) : null;

  return (
    <RowPressable
      accessibilityRole="button"
      interactionOpacity={props.selected ? 0 : 1}
      accessibilityState={{ selected: props.selected }}
      onPress={props.onSelect}
      className={cn(
        "mx-2 flex-row items-center gap-3 rounded-xl px-3 py-1",
        props.selected && "bg-thread-selected",
      )}
      style={{ minHeight: ROW_MIN_HEIGHT }}
    >
      <View className="min-w-0 flex-1">
        <View className="flex-row items-center">
          <View className="w-10 shrink-0 items-center pe-3">
            {props.item.project ? (
              <ProjectFavicon
                environmentId={props.item.project.environmentId}
                faviconPath={props.item.project.faviconPath}
                projectIcon={props.item.project.projectIcon}
                projectTitle={props.item.project.title}
                size={20}
                workspaceRoot={props.item.project.workspaceRoot}
              />
            ) : (
              <SymbolView
                name={itemIcon(props.item)}
                size={20}
                tintColorClassName={
                  props.selected ? "accent-thread-selected-foreground" : "accent-icon"
                }
              />
            )}
          </View>
          <View className="min-w-0 flex-1 flex-row items-baseline gap-2">
            <Text numberOfLines={1} className={cn("shrink text-base", foregroundClassName)}>
              {props.item.titleRanges?.length
                ? splitSearchText(props.item.title, props.item.titleRanges).map((part) => (
                    <Text
                      key={part.start}
                      className={cn("text-base", part.highlighted && "font-t2-bold")}
                    >
                      {part.text}
                    </Text>
                  ))
                : props.item.title}
            </Text>
            {/* The second line shows the snippet or hint, so keep where the thread
              lives, unless the hint already names it. */}
            {(props.searchMatch ||
              (props.item.matchHint &&
                props.item.matchHint.field !== "project" &&
                props.item.matchHint.field !== "environment")) &&
            props.item.detail ? (
              <Text
                numberOfLines={1}
                className={cn("max-w-[45%] shrink-0 text-sm", mutedForegroundClassName)}
              >
                {props.item.detail}
              </Text>
            ) : null}
          </View>
        </View>
        {detail ? <View className="ps-10">{detail}</View> : null}
      </View>
      {props.index < 9 ? (
        <NativeText
          numberOfLines={1}
          className={cn(
            "min-w-8 shrink-0 text-right text-sm tabular-nums",
            mutedForegroundClassName,
          )}
        >
          ⌘{props.index + 1}
        </NativeText>
      ) : null}
    </RowPressable>
  );
}
