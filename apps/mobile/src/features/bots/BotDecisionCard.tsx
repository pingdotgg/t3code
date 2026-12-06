import { isActionClassProtected } from "@t3tools/client-runtime/state/bot-platform-cockpit";
import type { BotDecision, BotDecisionResolution } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";

const RISK_SURFACE: Record<BotDecision["risk"], string> = {
  high: "bg-danger/15",
  medium: "bg-warning/20",
  low: "bg-subtle-strong",
};

const RISK_TEXT: Record<BotDecision["risk"], string> = {
  high: "text-danger-foreground",
  medium: "text-warning-foreground",
  low: "text-foreground-secondary",
};

/**
 * One thing a bot wants to do that needs a person: what it proposes, why, and the four answers.
 * "Auto-allow" is withheld for high-risk and protected classes, which the server would refuse.
 */
export function BotDecisionCard(props: {
  readonly decision: BotDecision;
  readonly botName?: string;
  readonly protectedDomains?: ReadonlyArray<string>;
  readonly busy?: boolean;
  readonly onResolve: (resolution: BotDecisionResolution, note?: string) => void;
}) {
  const gt = useGT();
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [tweakOpen, setTweakOpen] = useState(false);
  const [note, setNote] = useState("");
  const { decision } = props;
  const busy = props.busy === true;
  const protectedClass = isActionClassProtected(decision.actionClass, props.protectedDomains);
  const autoAllowAvailable =
    !protectedClass && decision.risk !== "high" && decision.actionKind !== "custom";
  const riskLabel =
    decision.risk === "high"
      ? gt("High risk")
      : decision.risk === "medium"
        ? gt("Medium risk")
        : gt("Low risk");
  const resolve = (resolution: BotDecisionResolution, resolutionNote?: string) => {
    if (busy) return;
    void Haptics.notificationAsync(
      resolution === "reject"
        ? Haptics.NotificationFeedbackType.Warning
        : Haptics.NotificationFeedbackType.Success,
    );
    props.onResolve(resolution, resolutionNote);
  };
  const submitTweak = () => {
    const trimmed = note.trim();
    if (trimmed.length > 0) resolve("tweak", trimmed);
  };
  return (
    <View className="gap-3 rounded-2xl border border-border-subtle bg-grouped-card p-4">
      <View className="flex-row items-start gap-2">
        <Text className="min-w-0 flex-1 font-t3-medium text-base text-foreground">
          {decision.title}
        </Text>
        <View className={cn("rounded-full px-2 py-0.5", RISK_SURFACE[decision.risk])}>
          <Text className={cn("font-t3-medium text-2xs", RISK_TEXT[decision.risk])}>
            {riskLabel}
          </Text>
        </View>
      </View>
      <Text className="text-2xs text-foreground-muted">
        {props.botName === undefined
          ? decision.actionClass
          : `${props.botName} · ${decision.actionClass}`}
      </Text>
      {decision.summary.length === 0 ? null : (
        <Text className="text-sm leading-5 text-foreground">{decision.summary}</Text>
      )}
      {decision.evidence.length === 0 ? null : (
        <View className="gap-2">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: evidenceOpen }}
            hitSlop={8}
            onPress={() => setEvidenceOpen(!evidenceOpen)}
            className="flex-row items-center gap-1 active:opacity-70"
          >
            <SymbolView
              name={evidenceOpen ? "chevron.down" : "chevron.right"}
              size={11}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
            <Text className="font-t3-medium text-xs text-foreground-muted">
              {gt("Evidence ({count})", { count: decision.evidence.length })}
            </Text>
          </Pressable>
          {evidenceOpen ? (
            <View className="gap-1.5">
              {decision.evidence.map((item) => (
                <View key={item} className="flex-row gap-2">
                  <Text className="text-xs text-foreground-muted">•</Text>
                  <Text className="min-w-0 flex-1 text-xs leading-5 text-foreground-secondary">
                    {item}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      )}
      {tweakOpen ? (
        <View className="gap-2">
          <TextInput
            accessibilityLabel={gt("What should change")}
            placeholder={gt("Tell the bot what to adjust")}
            value={note}
            onChangeText={setNote}
            editable={!busy}
            multiline
            returnKeyType="done"
            onSubmitEditing={submitTweak}
          />
          <View className="flex-row gap-3">
            <View className="flex-1">
              <Button
                label={gt("Send tweak")}
                tone="primary"
                size="compact"
                disabled={busy || note.trim().length === 0}
                onPress={submitTweak}
                fullWidth
              />
            </View>
            <View className="flex-1">
              <Button
                label={gt("Cancel")}
                tone="secondary"
                size="compact"
                disabled={busy}
                onPress={() => {
                  setTweakOpen(false);
                  setNote("");
                }}
                fullWidth
              />
            </View>
          </View>
        </View>
      ) : (
        <View className="flex-row flex-wrap gap-2">
          <View className="flex-1">
            <Button
              label={gt("Approve")}
              icon="checkmark.circle"
              tone="primary"
              size="compact"
              disabled={busy}
              onPress={() => resolve("approve")}
              fullWidth
            />
          </View>
          {autoAllowAvailable ? (
            <View className="flex-1">
              <Button
                label={gt("Auto-allow")}
                tone="secondary"
                size="compact"
                disabled={busy}
                onPress={() => resolve("approve_auto")}
                fullWidth
              />
            </View>
          ) : null}
          <View className="flex-1">
            <Button
              label={gt("Tweak")}
              tone="secondary"
              size="compact"
              disabled={busy}
              onPress={() => setTweakOpen(true)}
              fullWidth
            />
          </View>
          <View className="flex-1">
            <Button
              label={gt("Reject")}
              tone="secondary"
              size="compact"
              disabled={busy}
              onPress={() => resolve("reject")}
              fullWidth
            />
          </View>
        </View>
      )}
      {autoAllowAvailable || tweakOpen || (!protectedClass && decision.risk !== "high") ? null : (
        <Text className="text-2xs text-foreground-muted">
          {protectedClass
            ? gt("Auto-allow stays off for protected classes.")
            : gt("Auto-allow stays off for high-risk decisions.")}
        </Text>
      )}
    </View>
  );
}
