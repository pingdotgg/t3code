import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  connectableWrappedEnvironments,
  deduplicateWrappedEnvironments,
  T3_WORDMARK_PATH,
  WRAPPED_START as START,
  type WrappedMachineStatus,
} from "@t3tools/client-runtime/state/wrapped";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { WRAPPED_MIN_PROMPTS, type WrappedReport } from "@t3tools/shared/wrappedReport";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { useEffect, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Image, ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import {
  cloudAccountAtom,
  connectRelayEnvironment,
  relayEnvironmentDiscovery,
} from "../../state/cloud.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { useWrapped } from "../../state/wrapped.ts";
import { markWrappedOpened } from "../../state/wrappedNotice.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert, rasterizeSvg } from "../../ui/uikit.ts";
import { UsageAccessCard } from "../usage/UsageAccessCard.tsx";
import { WrappedStoryView } from "./WrappedStoryView.tsx";

const MARK = 230;
const HORIZON = Math.round(MARK * 0.6034);

// The mark is 94.4 wide and 57 tall, so this square holds it and two thirds of its reflection.
const MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="15.5309 37 94.3941 94.3941"><path fill="${START.accent}" d="${T3_WORDMARK_PATH}"/><path fill="${START.accent}" transform="matrix(1 0 0 -1 0 187.92)" d="${T3_WORDMARK_PATH}"/></svg>`;

/** The app's button in the slide's colors. */
function SlideButton(props: {
  readonly label: string;
  readonly primary?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled === true}
      layout={{ alignItems: "center", justifyContent: "center", minHeight: 48 }}
      style={{
        background: props.primary ? START.accent : "rgba(28,16,54,0.1)",
        cornerRadius: 24,
        opacity: props.disabled ? 0.45 : 1,
      }}
    >
      <Text fontSize={16} fontWeight="semibold" color={props.primary ? "#FFFFFF" : START.ink}>
        {props.label}
      </Text>
    </Pressable>
  );
}

/** The T3 on its own reflection. */
function T3Reflection() {
  const [image] = useState(
    () => new ImageLoader(() => rasterizeSvg(MARK_SVG, MARK * 3), { allowCaching: true }),
  );
  return (
    <View layout={{ height: MARK }}>
      <View
        layout={{ position: "absolute", top: HORIZON, bottom: 0, left: -24, right: -24 }}
        style={{ background: START.water }}
      />
      <Image
        image={image}
        resizeMode="contain"
        layout={{ position: "absolute", top: 0, left: 0, width: MARK, height: MARK }}
      />
      <View
        layout={{ position: "absolute", top: HORIZON, bottom: 0, left: -24, right: -24 }}
        style={{
          background: {
            type: "linear-gradient",
            colors: ["rgba(198,177,250,0.58)", START.bg],
            locations: [0, 0.85],
            start: { x: 0.5, y: 0 },
            end: { x: 0.5, y: 1 },
          },
        }}
      />
      <View
        layout={{ position: "absolute", top: HORIZON, height: 3, left: -24, right: -24 }}
        style={{ background: START.accent }}
      />
    </View>
  );
}

/** The account's other T3 Connect machines, and adding them without leaving Wrapped. */
function useConnectableMachines(live: ReturnType<typeof useWrapped>) {
  const m = useMessages();
  const signedIn = useAtomValue(cloudAccountAtom) !== null;
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const [connectingIds, setConnectingIds] = useState<ReadonlySet<EnvironmentId>>(() => new Set());

  useEffect(() => {
    if (!signedIn) return;
    if (appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom).refreshing) return;
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined);
  }, [signedIn]);

  const connect = async ({ environmentId, label }: RelayClientEnvironmentRecord) => {
    setConnectingIds((ids) => new Set([...ids, environmentId]));
    try {
      await connectRelayEnvironment(environmentId, label);
    } catch (error) {
      alert(m(msg("Could not connect")), error instanceof Error ? error.message : String(error));
    }
    setConnectingIds((ids) => new Set([...ids].filter((id) => id !== environmentId)));
  };
  return {
    machines: signedIn
      ? connectableWrappedEnvironments(live.environments, discovery.environments.values())
      : [],
    connectingIds,
    connect: (machine: RelayClientEnvironmentRecord) => void connect(machine),
  };
}

export function WrappedScreen() {
  const m = useMessages();
  const insets = useSafeArea("top", "left", "right");
  const bottomInset = useBottomInset();
  const navigation = useNavigation();
  const theme = useTheme();
  const { appearance } = theme;
  const live = useWrapped();
  const machines = deduplicateWrappedEnvironments(live.environments);
  const connectable = useConnectableMachines(live);
  // The story keeps the report it started with, whatever connects while it plays.
  const [playing, setPlaying] = useState<WrappedReport | null>(null);
  const [declined, setDeclined] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    markWrappedOpened();
  }, []);

  const isBusy = live.isPending || connectable.connectingIds.size > 0;
  const hasStory = playing !== null && playing.prompts >= WRAPPED_MIN_PROMPTS;
  // Another computer can still bring enough, and there is no report while one is being read.
  const isTooFew =
    playing !== null && live.report !== null && live.report.prompts < WRAPPED_MIN_PROMPTS;
  const unread = machines.filter(({ status }) => status === "offline" || status === "failed");
  const notes: Record<WrappedMachineStatus, string | null> = {
    ready: null,
    loading: m(msg("reading…")),
    offline: m(msg("offline")),
    outdated: m(msg("update T3 Code there")),
    denied: m(msg("no access to its history")),
    failed: m(msg("could not be read")),
  };

  const reconnect = () => {
    for (const { environmentId, status } of unread) {
      void runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId);
      if (status === "failed") {
        appAtomRegistry.refresh(serverEnvironment.wrappedHistory({ environmentId, input: {} }));
      }
    }
  };

  if (!hasStory && live.accessPrompts.length > 0) {
    return (
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        {Platform.OS === "ios" ? <NavigationBar title={{ text: "" }} /> : null}
        <ScrollView contentInsetAdjustmentBehavior="never" layout={{ flex: 1 }}>
          <ScrollViewContent
            layout={{
              paddingTop: insets.top,
              paddingBottom: bottomInset + 24,
              paddingLeft: insets.left + 16,
              paddingRight: insets.right + 16,
            }}
          >
            <UsageAccessCard
              prompts={live.accessPrompts}
              declined={declined}
              setDeclined={setDeclined}
            />
          </ScrollViewContent>
        </ScrollView>
      </View>
    );
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: START.bg }}>
      {Platform.OS === "ios" ? <NavigationBar title={{ text: "" }} /> : null}

      {hasStory ? (
        <WrappedStoryView
          report={playing}
          appearance={appearance}
          background={START.bg}
          insets={{ top: insets.top, bottom: bottomInset }}
          onClose={() => navigation.goBack()}
        />
      ) : (
        <View
          layout={{
            flex: 1,
            paddingTop: insets.top,
            paddingBottom: bottomInset + 24,
          }}
        >
          <ScrollView contentInsetAdjustmentBehavior="never" layout={{ flex: 1 }}>
            <ScrollViewContent
              layout={{
                gap: 6,
                paddingTop: 28,
                paddingBottom: 16,
                paddingLeft: insets.left + 24,
                paddingRight: insets.right + 24,
              }}
            >
              <Text fontSize={46} fontWeight="bold" color={START.ink} layout={{ maxWidth: 300 }}>
                {isTooFew ? m(msg("Not enough prompts.")) : m(msg("Your year in T3 Code."))}
              </Text>
              <View layout={{ height: 18 }} />
              <T3Reflection />
              <View layout={{ gap: 6, paddingTop: 18 }}>
                {machines.map((machine) => (
                  <View
                    key={machine.environmentId}
                    layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}
                  >
                    <View
                      layout={{ width: 8, height: 8 }}
                      style={{
                        background:
                          machine.status === "ready" ? START.accent : "rgba(28,16,54,0.3)",
                        cornerRadius: 4,
                      }}
                    />
                    <Text
                      fontSize={15}
                      color={machine.status === "ready" ? START.ink : START.dim}
                      numberOfLines={1}
                      iosRenderer="core-text"
                    >
                      {notes[machine.status]
                        ? `${machine.label} · ${notes[machine.status]}`
                        : machine.label}
                    </Text>
                  </View>
                ))}
                {connectable.machines.map((machine) => {
                  const connecting = connectable.connectingIds.has(machine.environmentId);
                  return (
                    <Pressable
                      key={machine.environmentId}
                      disabled={connecting}
                      onPress={() => connectable.connect(machine)}
                      layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}
                    >
                      <View
                        layout={{ width: 8, height: 8 }}
                        style={{ background: "rgba(28,16,54,0.3)", cornerRadius: 4 }}
                      />
                      <Text
                        fontSize={15}
                        color={START.dim}
                        numberOfLines={1}
                        iosRenderer="core-text"
                        layout={{ flexShrink: 1 }}
                      >
                        {machine.label}
                      </Text>
                      <Text fontSize={15} fontWeight="semibold" color={START.accent}>
                        {connecting ? m(msg("Connecting…")) : m(msg("Connect"))}
                      </Text>
                    </Pressable>
                  );
                })}
                <Pressable
                  onPress={() =>
                    openAppLink({ kind: "settings", screen: { name: "Environments" } })
                  }
                  layout={{ justifyContent: "center", minHeight: 44 }}
                >
                  <Text fontSize={15} fontWeight="semibold" color={START.accent}>
                    {m(msg("Connect devices"))}
                  </Text>
                </Pressable>
              </View>
            </ScrollViewContent>
          </ScrollView>

          <View
            layout={{
              gap: 10,
              paddingTop: 8,
              paddingLeft: insets.left + 24,
              paddingRight: insets.right + 24,
            }}
          >
            {unread.length > 0 ? (
              <SlideButton label={m(msg("Reconnect"))} onPress={reconnect} />
            ) : null}
            {live.isLoading && !isBusy && !isTooFew && live.report !== null ? (
              <SlideButton label={m(msg("Start anyway"))} onPress={() => setPlaying(live.report)} />
            ) : null}
            {isTooFew ? null : machines.length === 0 && connectable.machines.length > 0 ? (
              <SlideButton
                label={m(msg("Connect all"))}
                primary
                disabled={connectable.connectingIds.size > 0}
                onPress={() => connectable.machines.forEach(connectable.connect)}
              />
            ) : (
              <SlideButton
                label={isBusy || live.isLoading ? m(msg("Reading your year…")) : m(msg("Start"))}
                primary
                disabled={isBusy || live.isLoading || live.report === null}
                onPress={() => setPlaying(live.report)}
              />
            )}
          </View>
        </View>
      )}
    </View>
  );
}
