import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { serverEnvironment } from "../../state/server";
import { phoneSignInNeeded } from "./phone-provider";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { usePhoneServerSettings } from "../../state/phone-server-settings";
import { startAndReconnectPhoneServer, usePhoneServerRuntime } from "./phone-server";

/**
 * Keep a way back to phone setup when the server is down or an account needs attention.
 */
export function PhoneServerChip(props: { readonly className?: string }) {
  const navigation = useNavigation();
  const gt = useGT();
  const settings = usePhoneServerSettings();
  const runtime = usePhoneServerRuntime();
  const phone = useWorkspaceEnvironments().find(
    (environment) => environment.environmentId === settings?.environmentId,
  );
  if (settings === null || !phone?.isEnabled) return null;
  if (phone.connectionState === "connected")
    return <PhoneSignInChip environmentId={settings.environmentId} className={props.className} />;
  if (phone.connectionState === "connecting") return null;
  const needsSetup =
    runtime.error !== null ||
    phone.connectionState === "error" ||
    phone.connectionState === "unsupported";
  const label = runtime.starting
    ? gt`Starting…`
    : needsSetup
      ? gt`Setup and checks`
      : gt({ context: "server state" })`Stopped`;

  return (
    <View className={cn("flex-row px-5 pb-2.5", props.className)}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`${{ environment: phone.environmentLabel }}, ${{ state: label }}`}
        accessibilityHint={needsSetup ? gt`Opens phone setup` : gt`Starts the server`}
        disabled={runtime.starting}
        onPress={() => {
          if (needsSetup) navigation.navigate("PhoneSetup");
          else void startAndReconnectPhoneServer(settings);
        }}
        className="min-h-11 flex-row items-center gap-1.5 rounded-lg border border-border bg-subtle pl-2.5 pr-2 active:opacity-70"
      >
        {runtime.starting ? (
          <AppActivityIndicator size={14} />
        ) : (
          <SymbolView
            name={needsSetup ? "exclamationmark.triangle" : "iphone"}
            size={14}
            tintColorClassName="accent-icon-muted"
          />
        )}
        <Text
          textRole="footnote"
          numberOfLines={1}
          className="max-w-[160px] font-t3-medium text-foreground"
        >
          {phone.environmentLabel}
        </Text>
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          {label}
        </Text>
        {runtime.starting ? null : (
          <SymbolView
            name={needsSetup ? "chevron.right" : "play"}
            size={11}
            tintColorClassName="accent-icon-muted"
          />
        )}
      </Pressable>
    </View>
  );
}

function PhoneSignInChip(props: {
  readonly environmentId: EnvironmentId;
  readonly className: string | undefined;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const name = useAtomValue(
    serverEnvironment.providersValueAtom(props.environmentId),
    (providers) => {
      const signedOut = providers?.find(phoneSignInNeeded);
      return (
        signedOut?.displayName ??
        (signedOut ? (signedOut.driver === "codex" ? "Codex" : "Claude Code") : null)
      );
    },
  );
  if (!name) return null;
  return (
    <View className={cn("flex-row px-5 pb-2.5", props.className)}>
      <Pressable
        accessibilityRole="button"
        accessibilityHint={gt`Opens phone setup`}
        onPress={() => navigation.navigate("PhoneSetup")}
        className="min-h-11 flex-row items-center gap-2 rounded-lg border border-border bg-subtle px-3 active:opacity-70"
      >
        <SymbolView name="iphone" size={14} tintColorClassName="accent-icon-muted" />
        <Text textRole="footnote" className="shrink font-t3-medium text-foreground">
          {gt`Sign in to ${{ provider: name }} on this phone`}
        </Text>
      </Pressable>
    </View>
  );
}
