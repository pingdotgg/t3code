import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  saveUsageAccess,
  usageAccessReadsLabel,
  usagePromptKey as promptKey,
  type ContinueWithUsage,
  type UsageAccessPrompt,
} from "@t3tools/client-runtime/state/usage-access";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { RowPressable } from "../../components/ui/RowPressable";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";

export type { UsageAccessPrompt } from "@t3tools/client-runtime/state/usage-access";

/** Asks before T3 reads an agent's usage files or sign-in. It stays until every agent is answered. */
export function UsageAccessCard({
  prompts,
  intro,
  onContinue,
}: {
  readonly prompts: readonly UsageAccessPrompt[];
  readonly intro?: string;
  readonly onContinue?: ContinueWithUsage;
}) {
  const gt = useGT();
  const messages = useMessages();
  const mutateProviderInstance = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const [declined, setDeclined] = useState<ReadonlySet<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const showEnvironment =
    onContinue !== undefined || new Set(prompts.map((prompt) => prompt.environmentId)).size > 1;

  const [savedGrants, setSavedGrants] = useState<ReadonlySet<EnvironmentId>>(() => new Set());
  const answer = async (allowSelected: boolean) => {
    setSaving(true);
    setError(null);
    const { failure, grants } = await saveUsageAccess({
      prompts,
      declined,
      allowSelected,
      onlyUnanswered: onContinue !== undefined,
      configFor: (environmentId) =>
        appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
      mutate: mutateProviderInstance,
    });
    if (failure !== undefined) {
      setSaving(false);
      setSavedGrants(grants);
      if (failure && isAtomCommandInterrupted(failure)) return;
      const cause = failure && squashAtomCommandFailure(failure);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not save usage access`,
      );
      return;
    }

    await onContinue?.(grants);
    setSaving(false);
  };

  return (
    <View>
      <EmptyState
        variant="plain"
        title={gt`Show agent usage?`}
        detail={[
          intro,
          gt`T3 Code reads these from each agent, system-wide. Pick which agents to allow.`,
        ]
          .filter(Boolean)
          .join(" ")}
      />
      <View className="gap-5">
        <SettingsSection
          footer={gt`You can change this for each agent in web or desktop Settings → Providers.`}
        >
          {prompts.map((prompt) => {
            const key = promptKey(prompt);
            const snapshot = providersByEnvironment
              .get(prompt.environmentId)
              ?.find((provider) => provider.instanceId === prompt.instanceId);
            const label = resolveProviderInstanceDisplayName(
              snapshot ?? { instanceId: prompt.instanceId, driver: prompt.driver },
            );
            const allowed = !declined.has(key);
            const description = showEnvironment
              ? gt`${{ environment: prompt.environmentLabel }} · ${{ detail: usageAccessReadsLabel(prompt.driver, messages) }}`
              : usageAccessReadsLabel(prompt.driver, messages);
            const toggle = (value: boolean) =>
              setDeclined((current) => {
                const next = new Set(current);
                if (value) next.delete(key);
                else next.add(key);
                return next;
              });
            const row = (
              <ListRowLayout
                key={key}
                leading={
                  <ProviderIcon provider={prompt.driver} iconUrl={snapshot?.iconUrl} size={20} />
                }
                label={label}
                description={description}
                disabled={saving}
                accessory={
                  <ThemedSwitch
                    accessibilityLabel={label}
                    disabled={saving}
                    style={{ alignSelf: "center" }}
                    value={allowed}
                    onValueChange={toggle}
                  />
                }
              />
            );
            if (!onContinue) return row;
            return (
              <RowPressable
                key={key}
                accessibilityRole="switch"
                accessibilityLabel={`${label} · ${prompt.environmentLabel}`}
                accessibilityHint={usageAccessReadsLabel(prompt.driver, messages)}
                accessibilityState={{ checked: allowed, disabled: saving }}
                disabled={saving}
                onPress={() => toggle(!allowed)}
              >
                <View
                  pointerEvents="none"
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                >
                  {row}
                </View>
              </RowPressable>
            );
          })}
        </SettingsSection>
        {error ? <ErrorBanner message={error} /> : null}
        <View className="gap-2.5">
          <Button
            label={gt`Allow`}
            tone="primary"
            fullWidth
            loading={saving}
            disabled={prompts.every((prompt) => declined.has(promptKey(prompt)))}
            onPress={() => void answer(true)}
          />
          <Button
            label={gt`Don't allow`}
            fullWidth
            disabled={saving}
            onPress={() => void answer(false)}
          />
          {onContinue ? (
            <Button
              label={gt`Skip`}
              fullWidth
              disabled={saving}
              onPress={() => void onContinue(savedGrants)}
            />
          ) : null}
        </View>
      </View>
    </View>
  );
}
