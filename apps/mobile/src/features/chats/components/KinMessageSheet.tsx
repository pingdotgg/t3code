import type { KinReplyButton } from "@t3tools/client-runtime/kin/kinReplyButtons";
import type { KinMessageLinkTarget, KinReactionEmoji } from "@t3tools/contracts";
import { useState } from "react";
import { Pressable, ScrollView, Text as SystemText, useWindowDimensions, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListSection } from "../../../components/ui/ListSection";
import { Sheet } from "../../../components/ui/Sheet";
import { cn } from "../../../lib/cn";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import {
  SelectableMarkdownText,
  type NativeMarkdownTextStyle,
} from "../../../native/SelectableMarkdownText";
import { kinBodyMarkdown, kinImageSource } from "@t3tools/client-runtime/kin/kinChatFeed";
import {
  KIN_PICKER_REACTIONS,
  KIN_QUICK_REACTIONS,
  KIN_REACTION_NAMES,
} from "@t3tools/client-runtime/kin/kinReactions";

const PER_ROW = 6;
const ALL_ROWS = [KIN_PICKER_REACTIONS.slice(0, PER_ROW), KIN_PICKER_REACTIONS.slice(PER_ROW)];

/**
 * A message's long-press sheet: five reactions and More on top, then what the reply names to open,
 * then Copy and Select text. Reply and mark as unread are left out until Kin can do them: the lead
 * never reads `replyTo`, and read state only moves forward.
 */
export function KinMessageSheet(props: {
  readonly body: string;
  readonly markdownStyle: NativeMarkdownTextStyle;
  /** The viewer's own reactions on this message, shown selected. */
  readonly mine: ReadonlySet<KinReactionEmoji>;
  /** Null where the viewer can't react here, such as a guest or a privileged card. */
  readonly onReact: ((emoji: KinReactionEmoji) => void) | null;
  /** What the reply names, each a row that opens it (`kinReplyButtons`). */
  readonly opens: ReadonlyArray<KinReplyButton>;
  readonly onOpen: (to: KinMessageLinkTarget) => void;
  readonly onClose: () => void;
}) {
  const [selecting, setSelecting] = useState(false);
  const [allReactions, setAllReactions] = useState(false);
  const rows = allReactions ? ALL_ROWS : [KIN_QUICK_REACTIONS];
  // An explicit height, so the sheet measures the text rather than its own current size.
  const [textHeight, setTextHeight] = useState(0);
  const { height } = useWindowDimensions();
  const { onReact, onClose } = props;
  const hasBody = props.body.trim().length > 0;
  return (
    <Sheet variant="plain" title="Message actions" onClose={onClose}>
      {selecting ? (
        <ScrollView
          style={{ height: Math.min(textHeight, height * 0.7), flexGrow: 0 }}
          onContentSizeChange={(_, contentHeight) => setTextHeight(Math.ceil(contentHeight))}
          contentContainerClassName="px-5 pt-6 pb-10"
          accessibilityLabel="Message text"
        >
          <SelectableMarkdownText
            markdown={kinBodyMarkdown(props.body)}
            textStyle={props.markdownStyle}
            preserveSoftBreaks
            resolveImageSource={kinImageSource}
          />
        </ScrollView>
      ) : (
        <View className="gap-4 px-4 pt-7 pb-10">
          {onReact === null ? null : (
            <View className="gap-3" accessibilityRole="toolbar" accessibilityLabel="Reactions">
              {rows.map((row) => (
                <View key={row[0]} className="flex-row justify-between">
                  {Array.from({ length: PER_ROW }, (_, column) => {
                    const emoji = row[column];
                    if (emoji === undefined && !allReactions)
                      return (
                        <Pressable
                          key="more"
                          accessibilityRole="button"
                          accessibilityLabel="More reactions"
                          onPress={() => setAllReactions(true)}
                          className="size-13 items-center justify-center rounded-full bg-subtle-strong active:opacity-70"
                        >
                          <SymbolView
                            name="ellipsis"
                            size={20}
                            tintColorClassName="accent-icon-muted"
                          />
                        </Pressable>
                      );
                    if (emoji === undefined) return <View key={column} className="size-13" />;
                    const selected = props.mine.has(emoji);
                    return (
                      <Pressable
                        key={emoji}
                        accessibilityRole="button"
                        accessibilityLabel={`${selected ? "Remove" : "React"} ${KIN_REACTION_NAMES[emoji]}`}
                        accessibilityState={{ selected }}
                        onPress={() => {
                          onReact(emoji);
                          onClose();
                        }}
                        className={cn(
                          "size-13 items-center justify-center rounded-full active:opacity-70",
                          selected ? "border-2 border-primary bg-primary/15" : "bg-subtle-strong",
                        )}
                      >
                        <SystemText style={{ fontSize: 26 }} allowFontScaling={false}>
                          {emoji}
                        </SystemText>
                      </Pressable>
                    );
                  })}
                </View>
              ))}
            </View>
          )}
          {props.opens.length === 0 ? null : (
            <ListSection>
              {props.opens.map((open, index) => (
                <View key={open.id} className={cn(index > 0 && "border-t border-border-subtle")}>
                  <ListActionRow
                    icon="arrow.up.right"
                    label={open.label}
                    {...(open.note === null ? {} : { description: open.note })}
                    onPress={() => {
                      onClose();
                      props.onOpen(open.to);
                    }}
                  />
                </View>
              ))}
            </ListSection>
          )}
          {hasBody ? (
            <ListSection>
              <ListActionRow
                icon="doc.on.doc"
                label="Copy"
                onPress={() => {
                  copyTextWithHaptic(props.body, { target: "kin-message" });
                  onClose();
                }}
              />
              <View className="border-t border-border-subtle">
                <ListActionRow
                  icon="text.alignleft"
                  label="Select text"
                  onPress={() => setSelecting(true)}
                />
              </View>
            </ListSection>
          ) : null}
        </View>
      )}
    </Sheet>
  );
}
