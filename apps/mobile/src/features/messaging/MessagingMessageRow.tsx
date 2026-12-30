import { displayName } from "@t3tools/client-runtime/state/team-relay-messaging";
import { parseQuotedReply } from "@t3tools/client-runtime/state/team-relay-messaging-actions";
import { messageMarkdown } from "@t3tools/client-runtime/state/team-relay-messaging-formatting";
import type {
  TeamRelayAttachment,
  TeamRelayChatMessage,
  TeamRelayChatOverview,
} from "@t3tools/contracts/teamRelayChat";
import { part, plural, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { PingAvatar, type PingAvatarFace } from "./PingAvatar";

export function MessageRow(props: {
  readonly message: TeamRelayChatMessage;
  readonly overview: TeamRelayChatOverview;
  readonly avatar: PingAvatarFace;
  /** First of a run from one person: shows the avatar, name and time. */
  readonly startsRun: boolean;
  readonly replies: number;
  readonly saved: boolean;
  readonly onLongPress: () => void;
  readonly onOpenThread: () => void;
  readonly onDownload: (attachment: TeamRelayAttachment) => void;
  readonly onAnswer: (decision: "accept" | "decline") => void;
}) {
  const { message, overview } = props;
  const gt = useGT();
  const markdown = useMarkdownPreviewStyles();
  const sent = new Date(message.createdAt * 1000);
  const sentAt = sent.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const author = displayName(message.author, overview.people);
  const mentionsMe = message.mentions?.includes(overview.me) === true;
  const canAnswer = message.approval?.askers.includes(overview.me) === true;
  const quoted = parseQuotedReply(message.content);
  const body = quoted === null ? message.content : quoted.body;

  const tags = [
    message.edited ? gt({ context: "label on a message that was changed" })`edited` : null,
    message.sentByAgent
      ? gt({ context: "label on a chat message an AI agent sent for a person" })`sent by agent`
      : null,
    message.pinned ? gt`Pinned` : null,
    props.saved ? gt`Saved` : null,
  ].filter((tag) => tag !== null);

  return (
    <View
      className={cn(
        "flex-row gap-2.5 px-4",
        props.startsRun ? "pt-2.5 pb-0.5" : "py-0.5",
        mentionsMe && "bg-subtle",
      )}
    >
      <View className="w-9">
        {props.startsRun ? <PingAvatar avatar={props.avatar} size="message" /> : null}
      </View>
      <View className="min-w-0 flex-1">
        <Pressable
          accessibilityRole="button"
          // The native Markdown view adds nothing to the row's own label.
          accessibilityLabel={[author, sentAt, quoted?.excerpt, body].filter(Boolean).join(", ")}
          accessibilityHint={gt`Long press for message actions`}
          onLongPress={props.onLongPress}
          className="gap-1 active:opacity-80"
        >
          {props.startsRun ? (
            <View className="flex-row flex-wrap items-baseline gap-2">
              <Text className="font-t3-bold text-sm text-foreground">{author}</Text>
              <Text className="text-xs text-foreground-muted">
                <RelativeTime timestamp={sent.toISOString()} />
                {tags.map((tag) => ` · ${tag}`).join("")}
              </Text>
            </View>
          ) : null}
          {quoted === null ? null : (
            <View className="my-0.5 rounded-lg border-l-2 border-primary bg-subtle px-2.5 py-1.5">
              <Text
                numberOfLines={1}
                className="font-t3-semibold text-xs text-foreground-secondary"
              >
                {quoted.author}
              </Text>
              <Text numberOfLines={2} className="text-xs text-foreground-muted">
                {quoted.excerpt}
              </Text>
            </View>
          )}
          {body.length > 0 ? (
            <SelectableMarkdownText
              markdown={messageMarkdown(body)}
              textStyle={markdown.nativeTextStyle}
              selectable={false}
              preserveSoftBreaks
              onLinkPress={(href) => void tryOpenWebLink(href, "markdown-link")}
            />
          ) : null}
          {!props.startsRun && tags.length > 0 ? (
            <Text className="text-xs text-foreground-muted">{tags.join(" · ")}</Text>
          ) : null}
        </Pressable>
        {message.attachments.map((attachment) => (
          <Pressable
            key={attachment.sha256}
            accessibilityRole="button"
            accessibilityLabel={gt`Download ${{ name: attachment.name }}`}
            onPress={() => props.onDownload(attachment)}
            className="mt-1 self-start rounded-lg border border-border-subtle px-3 py-2 active:bg-subtle"
          >
            <Text className="text-sm text-foreground">📎 {attachment.name}</Text>
          </Pressable>
        ))}
        {message.reactions && message.reactions.length > 0 ? (
          <View className="mt-1 flex-row flex-wrap gap-1">
            {message.reactions.map((reaction) => (
              <View
                key={reaction.emoji}
                className={cn(
                  "rounded-full border px-2 py-0.5",
                  reaction.myEventId === undefined
                    ? "border-border-subtle"
                    : "border-primary bg-primary/10",
                )}
              >
                <Text className="text-xs text-foreground">
                  {reaction.emoji} {reaction.count}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
        {canAnswer ? (
          <View className="mt-2 flex-row gap-2">
            <Button label={gt`Approve`} size="compact" onPress={() => props.onAnswer("accept")} />
            <Button
              label={gt`Decline`}
              tone="secondary"
              size="compact"
              onPress={() => props.onAnswer("decline")}
            />
          </View>
        ) : null}
        {props.replies > 0 ? (
          <Pressable
            accessibilityRole="link"
            onPress={props.onOpenThread}
            className="mt-1 self-start"
          >
            <Text className="text-sm text-primary">
              {gt`${plural(
                { count: props.replies },
                {
                  one: part`${{ count: props.replies }} reply`,
                  other: part`${{ count: props.replies }} replies`,
                },
              )}`}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
