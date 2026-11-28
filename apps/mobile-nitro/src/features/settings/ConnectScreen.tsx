import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "react-nitro-renderer";

import {
  availableRelayEnvironmentsAtom,
  cloudAccountAtom,
  connectRelayEnvironment,
  relayEnvironmentDiscovery,
  signInToConnect,
  signOutOfConnect,
} from "../../state/cloud.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { StatusDot } from "./EnvironmentsScreen.tsx";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function availabilityColor(theme: Theme, availability: string): string {
  if (availability === "online") return theme.online;
  if (availability === "checking") return theme.working;
  return theme.danger;
}

function PillButton(props: {
  readonly title: string;
  readonly busy?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{ paddingLeft: 14, paddingRight: 14, height: 32, justifyContent: "center" }}
      style={{ background: theme.primary, cornerRadius: 16 }}
    >
      <Text fontSize={15} fontWeight="semibold" color={theme.primaryForeground}>
        {props.busy === true ? "…" : props.title}
      </Text>
    </Pressable>
  );
}

export function ConnectScreen() {
  const theme = useTheme();
  const account = useAtomValue(cloudAccountAtom);
  const available = useAtomValue(availableRelayEnvironmentsAtom);
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = (key: string, action: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    action()
      .catch((cause: unknown) => setError(errorText(cause)))
      .finally(() => setBusy(null));
  };

  return (
    <ScrollView style={{ background: theme.screen }}>
      <ScrollViewContent
        layout={{
          paddingTop: 16,
          paddingBottom: 24,
          paddingLeft: 16,
          paddingRight: 16,
          gap: 28,
        }}
      >
        <View
          layout={{
            alignItems: "center",
            gap: 10,
            paddingTop: 8,
            paddingLeft: 12,
            paddingRight: 12,
          }}
        >
          <Icon name="cloud" size={40} color={theme.primary} />
          <Text fontSize={24} fontWeight="bold" color={theme.foreground}>
            T3 Connect
          </Text>
          <Text fontSize={15} color={theme.secondary} numberOfLines={0}>
            Reach your linked machines from anywhere, without opening ports or setting up a VPN.
          </Text>
        </View>

        {account === null ? (
          <Pressable
            onPress={() => run("sign-in", signInToConnect)}
            layout={{ height: 52, justifyContent: "center", alignItems: "center" }}
            style={{ background: theme.primary, cornerRadius: 26 }}
          >
            <Text fontSize={17} fontWeight="semibold" color={theme.primaryForeground}>
              {busy === "sign-in" ? "Signing in…" : "Sign in"}
            </Text>
          </Pressable>
        ) : (
          <>
            <GroupedSection
              title="Your environments"
              footer={
                discovery.refreshing && available.length === 0
                  ? "Looking for linked environments…"
                  : available.length === 0
                    ? "Every linked environment is already on this device. Link more from T3 Code on your computer."
                    : undefined
              }
            >
              {available.map((entry) => (
                <GroupedRow
                  key={entry.environment.environmentId}
                  title={entry.environment.label}
                  subtitle={
                    entry.availability === "online"
                      ? "Online"
                      : entry.availability === "checking"
                        ? "Checking…"
                        : "Offline"
                  }
                  accessory={
                    <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                      <StatusDot color={availabilityColor(theme, entry.availability)} />
                      <PillButton
                        title="Connect"
                        busy={busy === entry.environment.environmentId}
                        onPress={() =>
                          run(entry.environment.environmentId, () =>
                            connectRelayEnvironment(
                              entry.environment.environmentId,
                              entry.environment.label,
                            ),
                          )
                        }
                      />
                    </View>
                  }
                />
              ))}
            </GroupedSection>
            <GroupedSection title="Account">
              <GroupedRow icon="person.crop.circle" title={account.email ?? "Signed in"} />
              <GroupedRow
                icon="rectangle.portrait.and.arrow.right"
                title={busy === "sign-out" ? "Signing out…" : "Sign out"}
                tint={theme.danger}
                onPress={() => run("sign-out", signOutOfConnect)}
              />
            </GroupedSection>
          </>
        )}
        {error === null ? null : (
          <Text fontSize={14} color={theme.danger} numberOfLines={0}>
            {error}
          </Text>
        )}
      </ScrollViewContent>
    </ScrollView>
  );
}
