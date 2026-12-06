import { summarizeBotAutonomyPosture } from "@t3tools/client-runtime/state/bot-platform-cockpit";
import type { BotAutonomyLevel, BotAutonomyPolicy } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { SettingsSection } from "../settings/components/SettingsSection";

const LEVEL_OPTIONS: ReadonlyArray<{
  readonly value: BotAutonomyLevel;
  readonly label: string;
  readonly detail: string;
}> = [
  {
    value: "co-build",
    label: msg("Co-Build"),
    detail: msg("Builds fast and asks before structural choices."),
  },
  {
    value: "co-pilot",
    label: msg("Co-Pilot"),
    detail: msg("Runs recurring work and proposes changes for approval."),
  },
  {
    value: "autopilot",
    label: msg("Autopilot"),
    detail: msg("Approved classes run end to end inside guardrails."),
  },
];

/**
 * A bot's operating posture: how much it does alone, which classes it may repeat without asking,
 * and the domains that always ask first.
 */
export function BotAutonomySection(props: {
  readonly policy: BotAutonomyPolicy;
  readonly activeTriggerCount: number;
  readonly activeWorkerCount: number;
  readonly onSetLevel: (level: BotAutonomyLevel) => void;
  readonly onSetRequireVerification: (value: boolean) => void;
  readonly onRemoveAutoAllowedClass: (actionClass: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const posture = summarizeBotAutonomyPosture(props.policy);
  const selected =
    LEVEL_OPTIONS.find((option) => option.value === posture.level) ?? LEVEL_OPTIONS[0]!;
  return (
    <View className="gap-3">
      <View className="flex-row gap-2">
        {LEVEL_OPTIONS.map((option) => (
          <View key={option.value} className="flex-1">
            <Button
              label={m(option.label)}
              tone={posture.level === option.value ? "primary" : "secondary"}
              size="compact"
              onPress={() => props.onSetLevel(option.value)}
              fullWidth
            />
          </View>
        ))}
      </View>
      <Text className="px-1 text-xs text-foreground-muted">{m(selected.detail)}</Text>
      <SettingsSection
        footer={gt("Verification runs tests and a browser or device pass before anything ships.")}
      >
        <ListToggleRow
          label={gt("Verify before ship")}
          value={posture.requireVerificationBeforeShip}
          onValueChange={props.onSetRequireVerification}
        />
      </SettingsSection>
      <View className="gap-2 rounded-2xl border border-border-subtle bg-grouped-card p-4">
        <Text className="text-sm text-foreground">
          {gt("Up to {count, plural, =1 {# run} other {# runs}} a day", {
            count: posture.maxRunsPerDay,
          })}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt(
            "{triggers, plural, =1 {# active trigger} other {# active triggers}} · {workers, plural, =1 {# active worker} other {# active workers}}",
            { triggers: props.activeTriggerCount, workers: props.activeWorkerCount },
          )}
        </Text>
      </View>
      <View className="gap-2">
        <Text className="px-1 font-t3-medium text-xs text-foreground-muted">
          {gt("Auto-allowed classes")}
        </Text>
        {props.policy.autoAllowedClasses.length === 0 ? (
          <Text className="px-1 text-sm text-foreground-muted">
            {gt("Nothing is auto-allowed yet.")}
          </Text>
        ) : (
          <View className="flex-row flex-wrap gap-2">
            {props.policy.autoAllowedClasses.map((actionClass) => (
              <Pressable
                key={actionClass}
                accessibilityRole="button"
                accessibilityLabel={gt("Stop auto-allowing {actionClass}", { actionClass })}
                onPress={() => props.onRemoveAutoAllowedClass(actionClass)}
                className="flex-row items-center gap-1.5 rounded-full bg-subtle-strong px-3 py-1.5 active:opacity-70"
              >
                <Text className="font-t3-medium text-xs text-foreground">{actionClass}</Text>
                <SymbolView
                  name="xmark.circle.fill"
                  size={10}
                  tintColorClassName="accent-foreground-muted"
                  type="monochrome"
                />
              </Pressable>
            ))}
          </View>
        )}
      </View>
      <View className="gap-2">
        <Text className="px-1 font-t3-medium text-xs text-foreground-muted">
          {gt("Protected domains")}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          {props.policy.protectedDomains.map((domain) => (
            <View
              key={domain}
              className="rounded-full border border-border-subtle bg-grouped-card px-3 py-1.5"
            >
              <Text className="text-xs text-foreground-muted">{domain}</Text>
            </View>
          ))}
        </View>
        <Text className="px-1 text-2xs text-foreground-muted">
          {gt("Protected domains always ask first, even on Autopilot.")}
        </Text>
      </View>
    </View>
  );
}
