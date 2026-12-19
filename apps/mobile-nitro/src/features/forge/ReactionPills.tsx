import {
  applyPendingPullRequestReactions,
  type PendingPullRequestReaction,
  PULL_REQUEST_REACTION_ORDER,
  pullRequestReactionEmoji,
  pullRequestReactionName,
  pullRequestReactionsSignature,
  retainPendingPullRequestReactions,
} from "@t3tools/client-runtime/pull-request-reactions";
import type { PullRequestReaction, PullRequestReactionContent } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

const EMPTY_PENDING: ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction> =
  new Map();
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
  readonly onReact: (content: PullRequestReactionContent, reacted: boolean) => Promise<boolean>;
}) {
  const m = useMessages();
  const theme = useTheme();
  // Keyed by what the host last reported, so a refresh that lands the change drops the overlay.
  const [pending, setPending] = useState<{
    readonly signature: string;
    readonly reactions: ReadonlyArray<PullRequestReaction> | null;
    readonly values: ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction>;
  }>({ signature: "", reactions: null, values: EMPTY_PENDING });
  const signature = pullRequestReactionsSignature(props.reactions);
  let values = pending.values;
  if (
    values.size > 0 &&
    (pending.signature !== signature || pending.reactions !== props.reactions)
  ) {
    values = retainPendingPullRequestReactions(props.reactions, values);
    setPending({ signature, reactions: props.reactions, values });
  }
  const shown = applyPendingPullRequestReactions(props.reactions, values);
  if (shown.length === 0 && !props.canReact) return null;
  const toggle = async (content: PullRequestReactionContent, reacted: boolean) => {
    const entry: PendingPullRequestReaction = { reacted };
    setPending((current) => {
      const base =
        current.values.size > 0 &&
        (current.signature !== signature || current.reactions !== props.reactions)
          ? retainPendingPullRequestReactions(props.reactions, current.values)
          : current.values;
      const next = new Map(base);
      next.set(content, entry);
      return { signature, reactions: props.reactions, values: next };
    });
    const saved = await props.onReact(content, reacted);
    setPending((current) => {
      if (current.values.get(content) !== entry) return current;
      const next = new Map(current.values);
      if (saved) next.set(content, { ...entry, saved });
      else next.delete(content);
      return { signature: current.signature, reactions: current.reactions, values: next };
    });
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
              background: reaction.viewerHasReacted ? `${theme.primary}1a` : theme.groupedCard,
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
