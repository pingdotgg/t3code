/**
 * Opt-in conversational decision cards on mobile (behind decisionCardsEnabled).
 * Mobile thread feeds have no reply-sending callback, so choices are copyable:
 * copying yields the exact `[card:<id>] ...` reply the user can paste into the
 * composer. Cards never grant tool permissions.
 */
import { useState } from "react";
import { T, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import type { ResolvedDecisionCard } from "@t3tools/client-runtime/decision-cards";
import { formatDecisionCardReply } from "@t3tools/client-runtime/decision-cards";

import { AppText as Text } from "../../components/ui/AppText";

function DecisionCardOne({ resolved }: { readonly resolved: ResolvedDecisionCard }) {
  const gt = useGT();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const { card, resolution } = resolved;

  const copy = (optionId: string, replyText: string) => {
    copyTextWithHaptic(formatDecisionCardReply(card.id, replyText), {
      target: "decision card reply",
    });
    setCopiedId(optionId);
  };

  return (
    <View className="mt-2 gap-1.5 rounded-xl border border-border-subtle px-3 py-2">
      <Text className="text-sm font-t3-medium text-foreground">{card.title}</Text>
      {card.body !== null && card.body.trim() !== "" ? (
        <Text className="text-xs text-foreground-muted">{card.body}</Text>
      ) : null}
      {resolution.status === "open" || resolution.status === "unknown-truncated" ? (
        <View className="flex-row flex-wrap gap-1.5">
          {card.options.map((option) => (
            <Pressable
              key={option.id}
              accessibilityRole="button"
              disabled={resolution.status !== "open"}
              onPress={() => copy(option.id, option.replyText)}
              className="rounded-full border border-border-subtle px-3 py-1.5 active:opacity-70"
            >
              <Text className="text-xs text-foreground">
                {resolution.status !== "open"
                  ? option.label
                  : copiedId === option.id
                    ? gt("Copied!")
                    : gt("Copy: {label}", { label: option.label })}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {resolution.status === "answered" || resolution.status === "rejected" ? (
        <Text className="text-xs text-foreground-muted">
          {resolution.status === "answered" ? gt("Answered:") : gt("Declined:")}{" "}
          <Text className="text-foreground">{resolution.replyText}</Text>
        </Text>
      ) : null}
      {resolution.status === "closed" ? (
        <Text className="text-xs text-foreground-muted">
          {gt("Closed")}
          {resolution.reason !== null ? `, ${resolution.reason}` : ""}
        </Text>
      ) : null}
      {resolution.status === "superseded" ? (
        <Text className="text-xs text-foreground-muted">
          <T>Replaced by a newer prompt</T>
        </Text>
      ) : null}
      {resolution.status === "unknown-truncated" ? (
        <Text className="text-xs text-foreground-muted">
          <T>Earlier in history. Load newer messages to confirm status</T>
        </Text>
      ) : null}
      <Text className="text-2xs text-foreground-muted">
        <T>Conversation reply, does not grant tool permissions</T>
      </Text>
    </View>
  );
}

export function DecisionCardView({
  cards,
}: {
  readonly cards: ReadonlyArray<ResolvedDecisionCard>;
}) {
  if (cards.length === 0) return null;
  return (
    <View className="gap-1.5">
      {cards.map((resolved) => (
        <DecisionCardOne key={resolved.card.id} resolved={resolved} />
      ))}
    </View>
  );
}
