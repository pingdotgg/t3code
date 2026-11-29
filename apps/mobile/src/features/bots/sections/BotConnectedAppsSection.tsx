import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  BotConnectedAppCatalogEntry,
  BotConnectedAppScope,
  BotWithLiveState,
  EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ErrorBanner } from "../../../components/ui/ErrorBanner";
import { ListSection } from "../../../components/ui/ListSection";
import { SecretTextInput } from "../../../components/ui/SecretTextInput";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { cn } from "../../../lib/cn";
import { botEnvironment } from "../../../state/bots";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";

export function BotConnectedAppsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
}) {
  const gt = useGT();
  const catalogQuery = useEnvironmentQuery(
    botEnvironment.connectedAppsCatalog({
      environmentId: props.environmentId,
      input: {},
    }),
  );
  const apps = catalogQuery.data?.apps ?? [];

  const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
  const [mcpUrl, setMcpUrl] = useState("");
  const [secretInput, setSecretInput] = useState("");
  const [scope, setScope] = useState<BotConnectedAppScope>("read");
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const recipeQuery = useEnvironmentQuery(
    selectedAppId
      ? botEnvironment.connectedAppsSetupRecipe({
          environmentId: props.environmentId,
          input: { appId: selectedAppId },
        })
      : null,
  );

  const canConfigure = useAtomValue(
    botEnvironment.connectedAppsConfigure.permissionAtom(props.environmentId),
  );
  const canUpdateBot = useAtomValue(botEnvironment.update.permissionAtom(props.environmentId));
  const configureApp = useAtomCommand(botEnvironment.connectedAppsConfigure);
  const updateBot = useAtomCommand(botEnvironment.update);

  const selectedApp = apps.find((app) => app.id === selectedAppId) ?? null;

  const openApp = (app: BotConnectedAppCatalogEntry) => {
    setSelectedAppId(app.id);
    setMcpUrl(app.mcpUrl ?? "");
    // Never pre-populate or echo saved secrets.
    setSecretInput("");
    setScope(app.defaultScope);
    setErrorMessage(null);
  };

  const handleToggleAssigned = async (appId: string) => {
    if (!canUpdateBot || saving) return;
    setSaving(true);
    setErrorMessage(null);
    const assigned = props.bot.connectedAppIds.includes(appId);
    const nextIds = assigned
      ? props.bot.connectedAppIds.filter((id) => id !== appId)
      : [...props.bot.connectedAppIds, appId];
    const result = await updateBot({
      environmentId: props.environmentId,
      input: {
        botId: props.bot.id,
        connectedAppIds: nextIds,
      },
    });
    setSaving(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setErrorMessage(
        failure instanceof Error ? failure.message : gt("Failed to update connected apps."),
      );
    }
  };

  const handleSaveConfig = async (overrideSecret?: string) => {
    if (!selectedApp || !canConfigure || saving) return;
    setSaving(true);
    setErrorMessage(null);
    const trimmedUrl = mcpUrl.trim();
    const rawSecret = (overrideSecret ?? secretInput).trim();
    const result = await configureApp({
      environmentId: props.environmentId,
      input: {
        appId: selectedApp.id,
        mcpUrl: trimmedUrl.length > 0 ? trimmedUrl : null,
        ...(rawSecret.length > 0 ? { secret: rawSecret } : {}),
        scope,
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setErrorMessage(
          failure instanceof Error ? failure.message : gt("Failed to configure app."),
        );
      }
      return;
    }
    setSecretInput("");
  };

  const handleDisconnect = async () => {
    if (!selectedApp || !canConfigure || saving) return;
    setSaving(true);
    setErrorMessage(null);
    const result = await configureApp({
      environmentId: props.environmentId,
      input: {
        appId: selectedApp.id,
        mcpUrl: null,
        clearSecret: true,
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setErrorMessage(
          failure instanceof Error ? failure.message : gt("Failed to disconnect app."),
        );
      }
      return;
    }
    setMcpUrl("");
    setSecretInput("");
  };

  return (
    <View className="gap-4">
      {errorMessage ? <ErrorBanner message={errorMessage} /> : null}
      {catalogQuery.error ? <ErrorBanner message={catalogQuery.error} /> : null}

      <ListSection title={gt("Connected apps catalog")}>
        {catalogQuery.isPending && apps.length === 0 ? (
          <View className="items-center py-6">
            <AppActivityIndicator />
          </View>
        ) : apps.length === 0 ? (
          <View className="p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              {gt("No connected apps available on this server.")}
            </Text>
          </View>
        ) : (
          apps.map((app, index) => {
            const assigned = props.bot.connectedAppIds.includes(app.id);
            const selected = selectedAppId === app.id;
            return (
              <View
                key={app.id}
                className={cn(
                  "flex-row items-center gap-3 px-4 py-3",
                  index > 0 && "border-t border-border",
                  selected && "bg-subtle",
                )}
              >
                <Pressable
                  accessibilityRole="button"
                  onPress={() => openApp(app)}
                  className="min-w-0 flex-1 gap-0.5 active:opacity-70"
                >
                  <Text className="text-base font-t3-medium text-foreground" numberOfLines={1}>
                    {app.name}
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted" numberOfLines={1}>
                    {app.status === "connected"
                      ? gt("Connected")
                      : app.status === "needs_config"
                        ? gt("Needs configuration")
                        : gt("Available")}
                    {app.hasSecret ? ` · ${gt("Secret saved")}` : ""}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityLabel={
                    assigned
                      ? gt("Unassign {name}", { name: app.name })
                      : gt("Assign {name}", { name: app.name })
                  }
                  accessibilityState={{ checked: assigned }}
                  disabled={!canUpdateBot || saving}
                  hitSlop={8}
                  onPress={() => void handleToggleAssigned(app.id)}
                >
                  <SymbolView
                    name={assigned ? "checkmark.circle.fill" : "circle"}
                    size={20}
                    tintColorClassName={assigned ? "accent-primary" : "accent-icon-subtle"}
                  />
                </Pressable>
              </View>
            );
          })
        )}
      </ListSection>

      {selectedApp ? (
        <ListSection title={selectedApp.name} footer={selectedApp.setupHint}>
          <View className="gap-3 p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              {selectedApp.description}
            </Text>

            {recipeQuery.data?.recipe ? (
              <View className="gap-1.5 rounded-xl bg-screen p-3">
                <Text textRole="footnote" className="font-t3-semibold text-foreground">
                  {gt("Setup recipe")}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {recipeQuery.data.recipe.summary}
                </Text>
                {recipeQuery.data.recipe.steps.map((step, idx) => (
                  <Text
                    key={`${recipeQuery.data?.recipe.appId ?? "step"}:${step}`}
                    textRole="caption"
                    className="text-foreground"
                  >
                    {`${idx + 1}. ${step}`}
                  </Text>
                ))}
              </View>
            ) : null}

            <View className="gap-1.5">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                {gt("MCP URL (optional)")}
              </Text>
              <TextInput
                value={mcpUrl}
                onChangeText={setMcpUrl}
                editable={canConfigure && !saving}
                placeholder="https://mcp.example.com"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
                placeholderTextColor="#888888"
              />
            </View>

            <View className="gap-1.5">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                {selectedApp.hasSecret
                  ? gt("Replace secret (saved secret is never shown)")
                  : gt("API key / secret")}
              </Text>
              <SecretTextInput
                accessibilityLabel={gt("Connected app secret")}
                placeholder={
                  selectedApp.hasSecret ? gt("Enter new secret to replace") : gt("Paste secret")
                }
                value={secretInput}
                onChangeText={setSecretInput}
                onSubmitEditing={(latestValue) => void handleSaveConfig(latestValue)}
                editable={canConfigure && !saving}
              />
            </View>

            <View className="gap-1.5">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                {gt("Access scope")}
              </Text>
              <SegmentedControl
                options={[
                  { value: "read", label: gt("Read only") },
                  { value: "write", label: gt("Read & write") },
                ]}
                selected={scope}
                onSelect={setScope}
                size="compact"
              />
            </View>

            <View className="flex-row flex-wrap gap-2">
              <Button
                label={gt("Save config")}
                tone="primary"
                size="compact"
                loading={saving}
                disabled={!canConfigure || saving}
                onPress={() => void handleSaveConfig()}
              />
              {selectedApp.hasSecret || selectedApp.mcpUrl ? (
                <Button
                  label={gt("Disconnect")}
                  tone="danger"
                  size="compact"
                  disabled={!canConfigure || saving}
                  onPress={() => void handleDisconnect()}
                />
              ) : null}
              <Button
                label={gt("Close")}
                tone="secondary"
                size="compact"
                onPress={() => setSelectedAppId(null)}
              />
            </View>
          </View>
        </ListSection>
      ) : null}
    </View>
  );
}
