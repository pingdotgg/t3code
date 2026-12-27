import {
  applyPendingPullRequestReactions,
  EMPTY_PENDING_REACTIONS,
  PULL_REQUEST_REACTION_ORDER,
  pullRequestReactionEmoji,
  pullRequestReactionName,
  retainPendingPullRequestReactions,
  togglePullRequestReaction,
} from "@t3tools/client-runtime/pull-request-reactions";
import type {
  PullRequestReaction,
  PullRequestReactionContent,
} from "@t3tools/contracts/pullRequest";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

const PILL = {
  flexDirection: "row",
  alignItems: "center",
  gap: 4,
  height: 32,
  paddingLeft: 10,
  paddingRight: 10,
  borderWidth: 1,
} as const;

/**
 * apps/mobile's reaction pills for any subject, with the add-reaction menu. `onReact` resolves
 * false when the host refused the change; the pill then goes back to what the host reported.
 */
export function ReactionPills(props: {
  readonly reactions: ReadonlyArray<PullRequestReaction>;
  readonly canReact: boolean;
  /** The subject reacted to, for lists that recycle rows. */
  readonly subjectKey: string;
  readonly onReact: (content: PullRequestReactionContent, reacted: boolean) => Promise<boolean>;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [pending, setPending] = useState(EMPTY_PENDING_REACTIONS);
  const values = retainPendingPullRequestReactions(props.reactions, pending);
  if (values.size !== pending.size) setPending(values);
  const shown = applyPendingPullRequestReactions(props.reactions, values);
  if (shown.length === 0 && !props.canReact) return null;
  const toggle = async (content: PullRequestReactionContent, reacted: boolean) => {
    const saved = await togglePullRequestReaction(content, reacted, props.onReact, setPending);
    if (!saved) {
      showAlert(mNow(msg("Couldn't save the reaction")), mNow(msg("Try again in a moment.")));
    }
  };
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      {shown.map((reaction) => {
        const pill = (
          <View
            layout={PILL}
            style={{
              background: reaction.viewerHasReacted
                ? colorWithAlpha(theme.primary, 0x1a / 255)
                : theme.groupedCard,
              cornerRadius: 16,
              borderColor: reaction.viewerHasReacted ? theme.primary : theme.borderSubtle,
            }}
          >
            <Text fontSize={14}>{pullRequestReactionEmoji(reaction.content)}</Text>
            <Text fontSize={12} fontWeight="medium" color={theme.muted}>
              {String(reaction.count)}
            </Text>
          </View>
        );
        return props.canReact ? (
          <Pressable
            key={reaction.content}
            onPress={() => void toggle(reaction.content, !reaction.viewerHasReacted)}
          >
            {pill}
          </Pressable>
        ) : (
          <View key={reaction.content}>{pill}</View>
        );
      })}
      {props.canReact ? (
        <View layout={PILL} style={{ cornerRadius: 16, borderColor: theme.borderSubtle }}>
          <Icon name="face.smiling" size={15} color={theme.iconMuted} />
          <MenuOverlay
            accessibilityTitle={m(msg("Add a reaction"))}
            resetKey={props.subjectKey}
            items={PULL_REQUEST_REACTION_ORDER.map((content) => ({
              id: content,
              title: `${pullRequestReactionEmoji(content)}  ${pullRequestReactionName(content, m)}`,
              group: m(msg({ context: "menu section, reaction choices" })`Reactions`),
              on: shown.some(
                (reaction) => reaction.content === content && reaction.viewerHasReacted,
              ),
            }))}
            onSelect={(id) => {
              const content = PULL_REQUEST_REACTION_ORDER.find((value) => value === id);
              if (content === undefined) return;
              const reacted = shown.some(
                (reaction) => reaction.content === content && reaction.viewerHasReacted,
              );
              void toggle(content, !reacted);
            }}
          />
        </View>
      ) : null}
    </View>
  );
}
