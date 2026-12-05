import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { BotServicesPanel } from "./BotServicesPanel";
import { BotSettingsScaffold } from "./BotSettingsScaffold";
import { botServiceDraft } from "./bot-service-draft.logic";
import { botCommandError, useBotRoster } from "./use-bot-platform";

function AddServiceForm(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const add = useAtomCommand(botPlatformEnvironment.connectionsAdd, { reportFailure: false });
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [bearerToken, setBearerToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draft = botServiceDraft(name, url, bearerToken);
  const submit = async () => {
    if (draft.kind !== "ready") return;
    setBusy(true);
    setError(null);
    const result = await add({ environmentId: props.environmentId, input: draft.input });
    setBusy(false);
    if (result._tag === "Success") {
      setName("");
      setUrl("");
      setBearerToken("");
    } else setError(botCommandError(result, m));
  };
  return (
    <SettingsSection
      title={gt("Add a service")}
      footer={gt("Bots reach services only through the app, which keeps their sign-ins.")}
    >
      <View className="gap-3 p-3">
        <TextInput
          accessibilityLabel={gt("Service name")}
          placeholder={gt("Service name")}
          value={name}
          onChangeText={(next) => {
            setName(next);
            setError(null);
          }}
          editable={!busy}
        />
        <TextInput
          accessibilityLabel={gt("Server address")}
          placeholder="https://mcp.example.com/mcp"
          value={url}
          onChangeText={(next) => {
            setUrl(next);
            setError(null);
          }}
          editable={!busy}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          spellCheck={false}
        />
        <TextInput
          accessibilityLabel={gt("Bearer token (optional)")}
          placeholder={gt("Bearer token (optional)")}
          value={bearerToken}
          onChangeText={(next) => {
            setBearerToken(next);
            setError(null);
          }}
          editable={!busy}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          spellCheck={false}
        />
        {draft.kind === "insecure" ? (
          <Text className="text-sm text-danger-foreground">{gt("Use an https:// address.")}</Text>
        ) : null}
        <Button
          label={gt("Add service")}
          icon="plus"
          tone="primary"
          size="compact"
          loading={busy}
          disabled={busy || draft.kind !== "ready"}
          onPress={() => void submit()}
        />
        {error === null || draft.kind === "insecure" ? null : (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        )}
      </View>
    </SettingsSection>
  );
}

function ServicesManager(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const roster = useBotRoster(props.environmentId);
  if (roster.unavailable) {
    return (
      <Text className="px-1 text-sm text-foreground-muted">
        {gt("This environment's server doesn't run the bot platform.")}
      </Text>
    );
  }
  return (
    <View className="gap-6">
      {roster.loading ? null : (
        <BotServicesPanel
          environmentId={props.environmentId}
          bots={roster.bots.filter((bot) => bot.deletedAt === null)}
        />
      )}
      <AddServiceForm environmentId={props.environmentId} />
    </View>
  );
}

/** Settings → Bot services: the shared catalog, sign-ins, and which bot may use what. */
export function SettingsBotServicesRouteScreen() {
  const gt = useGT();
  return (
    <BotSettingsScaffold title={gt("Bot services")}>
      {(environmentId) => <ServicesManager key={environmentId} environmentId={environmentId} />}
    </BotSettingsScaffold>
  );
}
