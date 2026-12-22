import { useAtomValue } from "@effect/atom-react";
import {
  SourceControlProviderKind,
  isMeituanServiceEnabled,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../../components/ui/AppText";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { useEnvironmentQuery } from "../../../state/query";
import { sourceControlEnvironment } from "../../../state/sourceControl";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

const input = { provider: SourceControlProviderKind.make("meituan"), host: "git.sankuai.com" };

export function MeituanCodeSettingsSection(props: {
  readonly environment: SettingsTarget;
  readonly disabled: boolean;
  readonly multiple: boolean;
  readonly initialExpanded?: boolean;
}) {
  const t = useUiTranslation();
  const environmentId = props.environment.environmentId;
  const discovery = useEnvironmentQuery(
    isMeituanServiceEnabled(props.environment.serverConfig.settings, "sourceControl")
      ? sourceControlEnvironment.discovery({ environmentId, input: {} })
      : null,
  );
  const item = discovery.data?.sourceControlProviders.find((entry) => entry.kind === "meituan");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSignIn = useAtomValue(
    sourceControlEnvironment.startSignIn.permissionAtom(environmentId),
  );
  const start = useAtomCommand(sourceControlEnvironment.startSignIn, { reportFailure: false });
  const wait = useAtomCommand(sourceControlEnvironment.waitForSignIn, { reportFailure: false });
  const cancel = useAtomCommand(sourceControlEnvironment.cancelSignIn, { reportFailure: false });
  const pending = item?.authorization?.status === "pending";
  const authenticated = item?.auth.status === "authenticated";
  const accountLogin = item ? Option.getOrUndefined(item.auth.account) : undefined;
  const observe = useEffectEvent(async (environmentId: EnvironmentId, active: () => boolean) => {
    await wait({ environmentId, input });
    if (active()) discovery.refresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for the server-owned authorization to finish and refreshes discovery without polling
  useEffect(() => {
    if (!pending || !canSignIn) return;
    let active = true;
    void observe(environmentId, () => active);
    return () => {
      active = false;
    };
  }, [environmentId, pending, canSignIn]);
  const errorMessage = error ?? (authenticated ? null : item?.authorization?.detail);
  const request = async () => {
    setBusy(true);
    setError(null);
    const result = await (pending ? cancel : start)({
      environmentId,
      input: pending ? input : { ...input, method: "browser" as const },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setError(t("Could not start authorization. Rescan the server and try again."));
    }
    discovery.refresh();
  };
  return (
    <SettingsSection
      title={
        props.multiple
          ? t("Meituan Code · {account}", { account: props.environment.label })
          : t("Meituan Code")
      }
    >
      <SettingsRow
        icon="person.crop.circle"
        label={t("Authentication")}
        value={
          pending
            ? t("Signing in…")
            : authenticated
              ? accountLogin
                ? `${t("Authenticated")} · ${accountLogin}`
                : t("Authenticated")
              : item?.auth.status === "unauthenticated"
                ? t("Not authenticated")
                : t("Status unknown")
        }
      />
      {errorMessage ? (
        <View className="px-4 py-2">
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {t(errorMessage)}
          </Text>
        </View>
      ) : null}
      <SettingsRow
        icon="person.crop.circle"
        label={t(pending ? "Cancel sign-in" : authenticated ? "Re-authorize" : "Sign in")}
        disabled={
          props.disabled || !canSignIn || busy || (!pending && item?.status !== "available")
        }
        onPress={() => void request()}
      />
      {!authenticated || pending ? (
        <View className="px-4 py-3">
          <Text className="text-sm text-foreground-muted">
            {t("Browser SSO opens on the server. Complete sign-in on that computer.")}
          </Text>
        </View>
      ) : null}
    </SettingsSection>
  );
}
