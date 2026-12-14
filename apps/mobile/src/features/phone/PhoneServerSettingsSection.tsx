import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { ListRow } from "../../components/ui/ListRow";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { setPhoneServerSettings, usePhoneServerSettings } from "../../state/phone-server-settings";
import {
  startAndReconnectPhoneServer,
  stopPhoneServerWhenSettled,
  updatePhoneServer,
  usePhoneServerRuntime,
} from "./phone-server";
import { useDeviceRuntimeStatus } from "../device-runtime/device-runtime";
import { PhoneSharingSection } from "./PhoneSharingSection";

/** Settings → Environments → <this phone>: the server phone setup runs inside this app. */
export function PhoneServerSettingsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly providerBusy: boolean;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const settings = usePhoneServerSettings();
  const runtime = usePhoneServerRuntime();
  const environment = useWorkspaceEnvironments().find(
    (candidate) => candidate.environmentId === props.environmentId,
  );
  const [busy, setBusy] = useState<"stopping" | "updating" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const { status } = useDeviceRuntimeStatus();
  const [notice, setNotice] = useState<string | null>(null);
  const disabled = busy !== null || runtime.starting || status.job?.running || props.providerBusy;
  if (settings === null || settings.environmentId !== props.environmentId) return null;
  const connected = environment?.connectionState === "connected";

  return (
    <>
      <SettingsSection
        title={gt`Phone server`}
        footer={
          actionError ??
          runtime.error ??
          notice ??
          gt`T3 Code runs inside this app, with a notification while it runs. Stop it here or from the notification.`
        }
      >
        <ListRow
          icon="iphone"
          label={gt`Setup and checks`}
          description={gt`Install agents, sign in or manage phone storage`}
          onPress={() => navigation.navigate("PhoneSetup")}
        />
        <ListRow
          icon="exclamationmark.shield"
          label={gt`Agent access`}
          description={gt`Location, contacts, messages and more: ask, allow or never`}
          onPress={() => navigation.navigate("AgentAccess")}
        />
        <SettingsSwitchRow
          icon="play"
          label={gt`Start when T3 Code opens`}
          subtitle={gt`Starts the server on this phone if it isn't running.`}
          value={settings.autoStart}
          onValueChange={(autoStart) => setPhoneServerSettings({ ...settings, autoStart })}
        />
        {connected ? (
          <ListRow
            icon="stop.fill"
            label={busy === "stopping" ? gt`Stopping…` : gt`Stop server`}
            description={gt`Also turns off starting when T3 Code opens.`}
            disabled={disabled}
            onPress={() => {
              setBusy("stopping");
              setActionError(null);
              setPhoneServerSettings({ ...settings, autoStart: false });
              stopPhoneServerWhenSettled()
                .catch((error: unknown) =>
                  setActionError(
                    error instanceof Error ? error.message : gt`Couldn't stop the server.`,
                  ),
                )
                .finally(() => setBusy(null));
            }}
          />
        ) : (
          <ListRow
            icon="play"
            label={runtime.starting ? gt`Starting…` : gt`Start server`}
            disabled={disabled || !environment?.isEnabled}
            onPress={() => void startAndReconnectPhoneServer(settings)}
          />
        )}
        <ListRow
          icon="arrow.down.circle"
          label={busy === "updating" ? gt`Updating…` : gt`Update phone server`}
          description={gt`Installs the latest T3 Code server. A restart can interrupt running threads.`}
          disabled={disabled}
          onPress={() => {
            setBusy("updating");
            setActionError(null);
            setNotice(null);
            updatePhoneServer(settings)
              .then((changed) =>
                setNotice(changed ? gt`Update succeeded` : gt`You are up to date.`),
              )
              .catch((error: unknown) =>
                setActionError(
                  error instanceof Error ? error.message : gt`The update didn't finish.`,
                ),
              )
              .finally(() => setBusy(null));
          }}
        />
      </SettingsSection>
      <PhoneSharingSection environmentId={props.environmentId} />
    </>
  );
}
