import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  saveUsageAccess,
  type UsageAccessAgent,
  usageAccessAgentKeys,
  usageAccessAgents,
  usageAccessEnvironmentLabel,
  type UsageAccessPrompt,
  usageAccessReadsLabel,
} from "@t3tools/client-runtime/state/usage-access";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProblemRow } from "../settings/components/ProblemRow";
import { SettingsSection } from "../settings/components/SettingsSection";

/** Asks before T3 reads an agent's usage files or sign-in. It stays until every agent is answered. */
export function UsageAccessCard({
  prompts,
  shownEnvironments,
}: {
  readonly prompts: readonly UsageAccessPrompt[];
  /** How many environments the page shows, whether or not they ask. */
  readonly shownEnvironments: number;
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
  const agents = usageAccessAgents(prompts, providersByEnvironment);
  const environmentLabel = usageAccessEnvironmentLabel(prompts, shownEnvironments);
  const isDeclined = (agent: UsageAccessAgent) =>
    usageAccessAgentKeys(agent).some((key) => declined.has(key));
  const allowed = agents.filter((agent) => !isDeclined(agent));

  const setAllowed = (agent: UsageAccessAgent, allow: boolean) =>
    setDeclined((current) => {
      const next = new Set(current);
      for (const key of usageAccessAgentKeys(agent)) {
        if (allow) next.delete(key);
        else next.add(key);
      }
      return next;
    });
  const answer = async (allowSelected: boolean) => {
    setSaving(true);
    setError(null);
    const failure = await saveUsageAccess(
      prompts,
      (prompt) => allowSelected && allowed.some((agent) => agent.prompts.includes(prompt)),
      (environmentId) => appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
      mutateProviderInstance,
    );
    setSaving(false);
    if (failure === null) return;
    const { cause } = failure;
    setError(
      cause instanceof Error
        ? (errorDisplayMessage(cause, messages) ?? cause.message)
        : gt`The environment's settings haven't loaded yet.`,
    );
  };

  return (
    <View>
      <EmptyState
        variant="plain"
        title={gt`Show agent usage?`}
        detail={gt`Pick the agents whose usage T3 Code may read.`}
      />
      <View className="gap-5">
        <SettingsSection
          separated
          {...(environmentLabel === null ? {} : { title: environmentLabel })}
          footer={gt`You can change this in Settings → Providers.`}
        >
          {agents.map((agent) => (
            <ListRowLayout
              key={agent.key}
              leading={<ProviderIcon provider={agent.driver} iconUrl={agent.iconUrl} size={20} />}
              label={agent.name}
              description={usageAccessReadsLabel(agent.driver, messages)}
              oneLine
              disabled={saving}
              accessory={
                <ThemedSwitch
                  accessibilityLabel={agent.name}
                  disabled={saving}
                  style={{ alignSelf: "center" }}
                  value={!isDeclined(agent)}
                  onValueChange={(allow) => setAllowed(agent, allow)}
                />
              }
            />
          ))}
        </SettingsSection>
        {error === null ? null : (
          <SettingsSection>
            <ProblemRow title={gt`Could not save usage access`} reason={error} />
          </SettingsSection>
        )}
        <View className="flex-row gap-2.5">
          <View className="min-w-0 flex-1">
            <Button
              label={gt`Don't allow`}
              fullWidth
              disabled={saving}
              onPress={() => void answer(false)}
            />
          </View>
          <View className="min-w-0 flex-1">
            <Button
              label={gt`Allow`}
              tone="primary"
              fullWidth
              loading={saving}
              disabled={allowed.length === 0}
              onPress={() => void answer(true)}
            />
          </View>
        </View>
      </View>
    </View>
  );
}
