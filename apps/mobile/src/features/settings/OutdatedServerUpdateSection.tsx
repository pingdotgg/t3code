import { useAtomValue } from "@effect/atom-react";
import { managedUpdatesDenial } from "@l3tools/client-runtime/contract-labels";
import { errorDisplayMessage } from "@l3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@l3tools/client-runtime/state/runtime";
import {
  resolveServerUpdateOffer,
  serverUpdateFailureText,
} from "@l3tools/client-runtime/state/server";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type ServerConfig,
} from "@l3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { mobileServerUpdateActions } from "./serverUpdate.logic";

export function OutdatedServerUpdateSection({
  environmentId,
  label,
  config,
  connected,
  outdated,
  busy,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: ServerConfig | null;
  readonly connected: boolean;
  readonly outdated: boolean;
  readonly busy: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const state = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const canMaintain = useAtomValue(serverEnvironment.updateServer.permissionAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const update = useAtomCommand(serverEnvironment.updateServer, { reportFailure: false });
  const pending = useRef(false);
  const [notice, setNotice] = useState<
    { kind: "updated"; version: string } | { kind: "error"; message: string } | null
  >(null);

  const version = config?.environment.serverVersion;
  const supported = config?.environment.capabilities.serverUpdateStatus === true;
  const policy = config?.managedPolicy;
  const supportUrl = policy?.supportUrl;
  const denial = managedUpdatesDenial(policy, messages);
  const canCheck = connected && canRead && supported && denial === undefined;
  const status = useAtomValue(serverEnvironment.updateStatusAtom(canCheck ? environmentId : null));
  const offer = resolveServerUpdateOffer(status, version, canMaintain);
  const actions = mobileServerUpdateActions(offer, state, canCheck, busy || status.waiting);

  function requestUpdate(targetVersion: string) {
    Dialog.alert(
      gt`Update ${{ environment: label }}?`,
      gt`Install ${{ product: "L3 Code" }} ${{ version: targetVersion }}. The server will restart and reconnect. Running threads may be interrupted.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt({ context: "verb, install an update" })`Update`,
          onPress: () => {
            if (
              pending.current ||
              !appAtomRegistry.get(serverEnvironment.updateServer.permissionAtom(environmentId))
            )
              return;
            pending.current = true;
            setNotice(null);
            void update({ environmentId, input: { targetVersion } }).then((result) => {
              pending.current = false;
              if (result._tag === "Success") {
                setNotice({ kind: "updated", version: result.value.targetVersion });
              } else if (!isAtomCommandInterrupted(result)) {
                setNotice({
                  kind: "error",
                  message:
                    errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
                    gt`Could not update server`,
                });
              }
            });
          },
        },
      ],
    );
  }

  const description =
    denial ??
    (state.status === "running"
      ? state.stage === "resuming"
        ? gt`Restarting and reconnecting…`
        : state.stage === "installing"
          ? gt`Installing update…`
          : gt`Downloading update…`
      : outdated || (connected && !supported)
        ? gt`Update manually`
        : !connected || !canRead
          ? null
          : offer.kind === "check-error"
            ? (offer.reason ?? gt`Could not check for updates.`)
            : offer.kind === "checking"
              ? gt`Checking for updates…`
              : offer.kind === "up-to-date"
                ? gt`You are up to date.`
                : offer.kind === "no-release"
                  ? gt`No newer version is available yet.`
                  : gt`Version ${{ version: offer.version }} is available.`);

  const error =
    state.status === "failed"
      ? serverUpdateFailureText(state, messages)
      : notice?.kind === "error"
        ? notice.message
        : null;
  return (
    <SettingsSection title="L3 Code">
      <View className="gap-1 p-4">
        <Text className="text-base text-foreground">
          {version ? gt`Version ${{ version }}` : gt`Update required`}
        </Text>
        {policy ? (
          <Text className="text-sm text-foreground-muted">
            {gt`Managed by ${{ organization: policy.organization }}`}
          </Text>
        ) : null}
        {description ? <Text className="text-sm text-foreground-muted">{description}</Text> : null}
        {description && !denial && connected && offer.kind === "manual" ? (
          <Text selectable className="text-sm text-foreground-muted">
            {offer.reason ?? gt`Update manually`}
          </Text>
        ) : null}
        {error ? (
          <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        ) : notice?.kind === "updated" ? (
          <Text className="text-sm text-foreground-muted">
            {gt`Updated to ${{ version: notice.version }}.`}
          </Text>
        ) : null}
      </View>
      {policy && supportUrl ? (
        <SettingsActionRow
          icon="questionmark.bubble"
          label={gt`Get help from ${{ organization: policy.organization }}`}
          onPress={() => void tryOpenExternalUrl(supportUrl)}
        />
      ) : null}
      {actions.check ? (
        <SettingsActionRow
          icon="arrow.clockwise"
          label={gt`Check for updates`}
          disabled={busy || status.waiting}
          loading={status.waiting}
          onPress={() => serverEnvironment.refreshUpdateStatus(appAtomRegistry, environmentId)}
        />
      ) : null}
      {actions.install ? (
        <SettingsActionRow
          icon="arrow.up.circle"
          label={
            state.status === "failed"
              ? gt`Retry update`
              : gt`Update to ${{ version: actions.install.version }}`
          }
          disabled={actions.install.disabled}
          loading={state.status === "running"}
          onPress={() => {
            if (actions.install && !actions.install.disabled)
              requestUpdate(actions.install.version);
          }}
        />
      ) : null}
    </SettingsSection>
  );
}
