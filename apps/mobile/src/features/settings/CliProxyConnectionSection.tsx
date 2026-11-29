import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CliProxyConnection } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { m } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ConnectionFormField } from "../connection/ConnectionFormField";
import type { SettingsTarget } from "./settings-environment-filter";
import { SettingsSection } from "./components/SettingsSection";
import { planCliProxyConnectionSave } from "./cli-proxy";

const saveFailure = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : m(msg("The settings could not be saved."));
};

export function CliProxyConnectionSection({
  environment,
}: {
  readonly environment: SettingsTarget;
}) {
  const gt = useGT();
  const { environmentId } = environment;
  const saved = environment.serverConfig.settings.cliProxy;
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save CLI proxy settings",
    reportFailure: false,
    reportDefect: false,
  });
  const [draft, setDraft] = useState<{ addresses: string; key: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const keySaved = Boolean(saved?.apiKey);
  // The draft is seeded when the form opens, so it never shows an address another device changed.
  function edit() {
    if (!canUpdate) return;
    setFailure(null);
    setDraft({ addresses: saved?.addresses.join(", ") ?? "", key: "" });
  }

  async function save(connection: CliProxyConnection | undefined) {
    setSaving(true);
    setFailure(null);
    const result = await updateSettings({
      environmentId,
      input: { patch: { cliProxy: connection ?? { addresses: [], apiKey: "" } } },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) setFailure(saveFailure(result));
      return;
    }
    setDraft(null);
  }
  function saveDraft() {
    if (!draft) return;
    const plan = planCliProxyConnectionSave({
      current: saved,
      addressesText: draft.addresses,
      keyDraft: draft.key,
    });
    if ("error" in plan) {
      setFailure(plan.error);
      return;
    }
    void save(plan.connection);
  }

  return (
    <SettingsSection
      title={gt("CLI proxy")}
      footer={gt(
        "Addresses are reached from {environment}, so localhost means that machine. The key is the proxy's client key.",
        { environment: environment.label },
      )}
    >
      {draft ? (
        <View className="gap-3 p-4">
          <ConnectionFormField
            label={gt("Proxy addresses")}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            placeholder="http://192.168.0.101:8317, https://nas.example.ts.net:8443"
            editable={!saving}
            value={draft.addresses}
            onChangeText={(addresses) => setDraft({ ...draft, addresses })}
          />
          <SecretTextInput
            accessibilityLabel={gt("Client API key")}
            placeholder={
              keySaved ? gt("Saved. Enter a new key to replace it") : gt("Client API key")
            }
            value={draft.key}
            onChangeText={(key) => setDraft({ ...draft, key })}
            onSubmitEditing={saveDraft}
            editable={!saving}
          />
          {failure ? (
            <Text accessibilityRole="alert" selectable className="text-xs text-danger-foreground">
              {failure}
            </Text>
          ) : null}
          <View className="flex-row flex-wrap justify-end gap-2">
            <Button
              label={gt("Cancel")}
              tone="secondary"
              size="compact"
              disabled={saving}
              onPress={() => setDraft(null)}
            />
            <Button
              label={gt("Save")}
              tone="primary"
              size="compact"
              loading={saving}
              disabled={saving}
              onPress={saveDraft}
            />
          </View>
        </View>
      ) : saved?.addresses.length ? (
        <ListActionRow
          icon="globe"
          label={saved.addresses.join(", ")}
          description={keySaved ? gt("Client key saved") : gt("No client key set")}
          disabled={!canUpdate}
          onPress={edit}
        />
      ) : (
        <ListActionRow
          icon="plus"
          label={gt("Add CLI proxy")}
          description={gt("Send Claude and Codex model requests through a proxy you run.")}
          disabled={!canUpdate}
          onPress={edit}
        />
      )}
      {draft === null && saved?.addresses.length ? (
        <ListActionRow
          icon="trash"
          label={gt("Remove CLI proxy")}
          tone="danger"
          disabled={!canUpdate || saving}
          onPress={() =>
            Dialog.alert(
              gt("Remove the CLI proxy?"),
              gt("Instances set to use it cannot run until you turn the switch off for them."),
              [
                { text: gt("Cancel"), style: "cancel" },
                { text: gt("Remove"), style: "destructive", onPress: () => void save(undefined) },
              ],
            )
          }
        />
      ) : null}
    </SettingsSection>
  );
}
