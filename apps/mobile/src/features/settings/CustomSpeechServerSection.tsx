import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { CustomSpeechServer } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react-native";
import { useState } from "react";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import type { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

const decodeServer = Schema.decodeUnknownOption(CustomSpeechServer);

/** The environment's own speech server, which read aloud sends replies to. */
export function CustomSpeechServerSection({
  environment,
  onSaved,
}: {
  readonly environment: Pick<
    ReturnType<typeof useEnvironments>["environments"][number],
    "environmentId" | "label" | "serverConfig"
  >;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const { environmentId } = environment;
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  // A failure's cause can hold the key, so it isn't logged.
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "speech server update",
    reportFailure: false,
    reportDefect: false,
  });
  const saved = environment.serverConfig?.settings.customSpeechServer ?? null;
  const [draftUrl, setDraftUrl] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const baseUrl = draftUrl ?? saved?.baseUrl ?? "";
  const server = decodeServer({
    baseUrl: baseUrl.trim(),
    // Sending the saved key's marker or reference back keeps it, unless the address changed.
    apiKey: key.trim() || (saved?.apiKey ?? ""),
  });
  const save = async (customSpeechServer: CustomSpeechServer | null) => {
    if (saving) return;
    setSaving(true);
    const result = await updateSettings({
      environmentId,
      input: { patch: { customSpeechServer } },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      Dialog.alert(
        gt`Could not save the speech server`,
        gt`Check the environment connection and your settings permissions.`,
      );
      return;
    }
    setDraftUrl(null);
    setKey("");
    onSaved();
  };
  return (
    <ListSection
      title={gt`Custom speech server`}
      footer={
        canManage
          ? gt`Replies you play are sent to this server from ${{ environment: environment.label }}. It must accept OpenAI’s speech requests.`
          : gt`Ask an administrator on ${{ environment: environment.label }} to change this server.`
      }
      separated
    >
      <ListInputRow
        label={gt`URL`}
        accessibilityLabel={gt`Base URL`}
        keyboard="url"
        placeholder="http://localhost:8880/v1"
        value={baseUrl}
        disabled={!canManage || saving}
        onChangeText={setDraftUrl}
      />
      {canManage && (
        <ListInputRow
          label={gt`API key`}
          accessibilityLabel={gt`API key (optional)`}
          placeholder={gt({ context: "a field that can be left empty" })`Optional`}
          secret
          stored={Boolean(saved?.apiKey)}
          saving={saving}
          value={key}
          disabled={saving}
          onChangeText={setKey}
        />
      )}
      {canManage && (
        <ListActionRow
          label={gt`Save`}
          disabled={saving || Option.isNone(server) || (draftUrl === null && !key.trim())}
          onPress={() => {
            if (Option.isSome(server)) void save(server.value);
          }}
        />
      )}
      {canManage && saved && (
        <ListActionRow
          label={gt`Remove server`}
          tone="danger"
          disabled={saving}
          onPress={() => void save(null)}
        />
      )}
    </ListSection>
  );
}
