import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  voiceConsentDisplay,
  voiceConsentFailureMessage,
  type VoiceConsentItem,
} from "@t3tools/client-runtime/voice-updates";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { T, msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useAtomCommand } from "../../state/use-atom-command";
import { voiceUpdatesEnvironment } from "../../state/voiceUpdates";

const TITLE = msg("Voice updates");
const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };

export function VoiceConsentCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "voice_consent_request") return null;
  const display = voiceConsentDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingVoiceConsent environmentId={props.environmentId} item={item} />;
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere"
      ? LOCK_SYMBOL
      : display.outcome === "allowed"
        ? "checkmark"
        : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {display.kind === "pending-elsewhere" ? `${m(TITLE)} · ${display.label}` : display.label}
      </Text>
    </View>
  );
}

function PendingVoiceConsent(props: {
  readonly environmentId: EnvironmentId;
  readonly item: VoiceConsentItem;
}) {
  const m = useMessages();
  const gt = useGT();
  const answer = useAtomCommand(voiceUpdatesEnvironment.answerConsent, {
    label: "answer voice consent",
    reportFailure: false,
  });
  const canAnswer = useAtomValue(
    voiceUpdatesEnvironment.answerConsent.permissionAtom(props.environmentId),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);

  const reply = async (choice: "allow" | "decline") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await answer({
      environmentId: props.environmentId,
      input: { threadId: props.item.threadId, turnItemId: props.item.id, answer: choice },
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    setError(voiceConsentFailureMessage(squashAtomCommandFailure(result), m));
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-t3-bold text-base text-foreground">
          <T>Let the agent talk to you out loud in this chat?</T>
        </Text>
        <Text className="font-sans text-xs text-foreground-muted">
          <T>
            It speaks short lines on the device you used last, and always shows them as text too.
            You can turn this off again from the chat menu.
          </T>
        </Text>
      </View>
      {error !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : !canAnswer ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>Only someone who can run agents on this machine can answer it.</T>
        </Text>
      ) : null}
      <Button
        label={gt`Allow`}
        tone="primary"
        fullWidth
        disabled={submitting || !canAnswer}
        onPress={() => void reply("allow")}
      />
      <Button
        label={gt`Not now`}
        tone="text"
        disabled={submitting || !canAnswer}
        onPress={() => void reply("decline")}
      />
    </View>
  );
}
