import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  saveUsageAccess,
  type UsageAccessAgent,
  usageAccessAgentKeys,
  usageAccessAgents,
  usageAccessEnvironmentLabel,
  type UsageAccessPrompt,
  usageAccessReadsLabel,
} from "@t3tools/client-runtime/state/usage-access";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { ProblemRow } from "../settings/ProblemRow.tsx";

/** Asks before T3 reads an agent's usage files or sign-in. It stays until every agent is answered. */
export function UsageAccessCard({
  prompts,
  shownEnvironments,
}: {
  readonly prompts: readonly UsageAccessPrompt[];
  /** How many environments the page shows, whether or not they ask. */
  readonly shownEnvironments: number;
}) {
  const m = useMessages();
  const theme = useTheme();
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
      (target) => runAtomCommand(appAtomRegistry, serverEnvironment.mutateProviderInstance, target),
    );
    setSaving(false);
    if (failure === null) return;
    const { cause } = failure;
    setError(
      cause instanceof Error
        ? (errorDisplayMessage(cause, m) ?? cause.message)
        : m(msg("The environment's settings haven't loaded yet.")),
    );
  };

  return (
    <View layout={{ gap: 20, paddingTop: 32 }}>
      <View layout={{ gap: 8, paddingLeft: 32, paddingRight: 32, paddingBottom: 12 }}>
        <Text fontSize={20} fontWeight="bold" color={theme.foreground} textAlign="center">
          {m(msg("Show agent usage?"))}
        </Text>
        <Text fontSize={16} color={theme.muted} textAlign="center" numberOfLines={0}>
          {m(msg("Pick the agents whose usage T3 Code may read."))}
        </Text>
      </View>
      <GroupedSection
        separated
        {...(environmentLabel === null ? {} : { title: environmentLabel })}
        footer={m(msg("You can change this in Settings → Providers."))}
      >
        {agents.map((agent) => (
          <UsageAccessRow
            key={agent.key}
            agent={agent}
            allowed={!isDeclined(agent)}
            disabled={saving}
            onToggle={() => setAllowed(agent, isDeclined(agent))}
          />
        ))}
      </GroupedSection>
      {error === null ? null : (
        <GroupedSection>
          <ProblemRow title={m(msg("Could not save usage access"))} reason={error} />
        </GroupedSection>
      )}
      <View layout={{ flexDirection: "row", gap: 10 }}>
        <View layout={{ flex: 1 }}>
          <Button
            label={m(msg("Don't allow"))}
            fullWidth
            disabled={saving}
            onPress={() => void answer(false)}
          />
        </View>
        <View layout={{ flex: 1 }}>
          <Button
            label={saving ? m(msg("Saving…")) : m(msg("Allow"))}
            tone="primary"
            fullWidth
            disabled={saving || allowed.length === 0}
            onPress={() => void answer(true)}
          />
        </View>
      </View>
    </View>
  );
}

function UsageAccessRow(props: {
  readonly agent: UsageAccessAgent;
  readonly allowed: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { agent } = props;
  return (
    <Pressable
      disabled={props.disabled}
      onPress={props.onToggle}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 56,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <ProviderIcon driver={agent.driver} iconUrl={agent.iconUrl} size={20} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={1}>
          {agent.name}
        </Text>
        <Text fontSize={14} color={theme.muted} numberOfLines={1}>
          {usageAccessReadsLabel(agent.driver, m)}
        </Text>
      </View>
      <Switch
        inRow
        value={props.allowed}
        disabled={props.disabled}
        accessibilityTitle={agent.name}
        onChange={props.onToggle}
      />
    </Pressable>
  );
}
