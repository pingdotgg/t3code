import { normalizedUsageHubUrl } from "@t3tools/shared/mtalk/usage/sources";
import {
  readUsageDetection,
  supportsUsageDetection,
} from "@t3tools/client-runtime/mtalk/usage/detection";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, UsageHubDetection, UsageLimitSourceId } from "@t3tools/contracts";
import { sourceIdFromUrl } from "@t3tools/client-runtime/mtalk/usage/sources";
import { useEffect, useState } from "react";
import { T, useGT } from "gt-react-native";
import { Switch, TextInput, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { usageSourceAtoms } from "./state";
import * as Dialog from "../../components/ui/Dialog";

export function UsageSources({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canManage = useAtomValue(usageSourceAtoms.addDetected.permissionAtom(environmentId));
  const detect = useAtomCommand(usageSourceAtoms.detect, { reportFailure: false });
  const addDetected = useAtomCommand(usageSourceAtoms.addDetected);
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [found, setFound] = useState<UsageHubDetection | null>(null);
  const [port, setPort] = useState("");
  const [busy, setBusy] = useState(false);
  const [emptyPort, setEmptyPort] = useState(false);
  const [manual, setManual] = useState<"cliproxy" | "http" | null>(null);
  const [address, setAddress] = useState("");
  const [key, setKey] = useState("");
  const supported = supportsUsageDetection(config);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- query the selected Mac's listeners only when its server advertises detection
  useEffect(() => {
    if (!canManage) return;
    const controller = new AbortController();
    void readUsageDetection({ mtalkUsageDetection: supported }, () =>
      detect({ environmentId, input: {} }, { signal: controller.signal }),
    ).then((result) => {
      if (!controller.signal.aborted && result?._tag === "Success") setFound(result.value);
    });
    return () => controller.abort();
  }, [environmentId, supported, canManage, detect]);
  if (!settings) return null;
  if (!canManage)
    return (
      <View className="gap-2 border-t border-border-subtle p-4">
        <Text className="text-base font-t3-medium text-foreground">
          <T>Usage sources</T>
        </Text>
        <Text className="text-sm text-foreground">
          <T>Limited permissions</T>
        </Text>
        <Text className="text-xs text-foreground-muted">
          <T>Changing usage sources requires permission to manage providers and write settings.</T>
        </Text>
        {Object.entries(settings.usageLimitSources).map(([id, source]) => (
          <Text key={id} className="text-sm text-foreground-muted">
            {source.label ?? source.url}
          </Text>
        ))}
      </View>
    );
  const sources = settings.usageLimitSources;
  const parsedPort = Number(port);
  const validPort =
    /^\d+$/.test(port) && Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536;
  const endpoint = URL.canParse(address.trim()) ? new URL(address.trim()) : null;
  const canSave =
    !!endpoint &&
    /^https?:$/.test(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password &&
    (manual === "http" || key.trim().length > 0);
  const fieldClass = "min-h-11 rounded-xl border border-border-subtle px-3 text-foreground";
  const write = async (patch: Parameters<typeof update>[0]["input"]["patch"]) => {
    setBusy(true);
    const result = await update({ environmentId, input: { patch } });
    setBusy(false);
    return result._tag === "Success";
  };
  const remove = (id: UsageLimitSourceId) =>
    Dialog.alert(
      gt`Remove usage source?`,
      gt`The saved connection and its credentials are removed from this environment.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove`,
          style: "destructive",
          onPress: () => {
            void write({ usageLimitSources: { [id]: null } });
          },
        },
      ],
    );
  return (
    <View className="gap-4 border-t border-border-subtle p-4">
      <Text className="text-base font-t3-medium text-foreground">
        <T>Usage sources</T>
      </Text>
      {found && supported ? (
        <>
          <Text className="text-sm text-foreground-muted">
            <T>Detected on this Mac</T>
          </Text>
          {found.hubs.length === 0 ? (
            <Text className="text-xs text-foreground-muted">
              <T>No hubs found on this Mac</T>
            </Text>
          ) : null}
          {found.hubs
            .filter(
              (hub) =>
                !Object.values(sources).some(
                  (source) =>
                    source.kind === "cliproxy" &&
                    normalizedUsageHubUrl(source.url) === normalizedUsageHubUrl(hub.url),
                ),
            )
            .map((hub) => {
              return (
                <View key={hub.port} className="flex-row items-center justify-between gap-3">
                  <Text className="shrink text-sm text-foreground">{hub.label}</Text>
                  <ControlPill
                    label={gt`Add`}
                    disabled={busy}
                    onPress={async () => {
                      setBusy(true);
                      await addDetected({ environmentId, input: { port: hub.port } });
                      setBusy(false);
                    }}
                  />
                </View>
              );
            })}
          <TextInput
            className={fieldClass}
            accessibilityLabel={gt`Loopback port`}
            placeholder={gt`Loopback port`}
            value={port}
            onChangeText={setPort}
            keyboardType="number-pad"
          />
          <ControlPill
            label={gt`Look on another port`}
            disabled={busy || !validPort}
            onPress={async () => {
              setBusy(true);
              const result = await detect({ environmentId, input: { port: parsedPort } });
              if (result._tag === "Success") {
                setEmptyPort(result.value.hubs.length === 0);
                setFound({
                  ...result.value,
                  hubs: [
                    ...found.hubs.filter((hub) => hub.port !== parsedPort),
                    ...result.value.hubs,
                  ],
                });
              }
              setBusy(false);
            }}
          />
          {emptyPort ? (
            <Text className="text-xs text-foreground-muted">
              <T>No hub with a standard management key was found on that port.</T>
            </Text>
          ) : null}
          <View className="flex-row items-center justify-between gap-3">
            <Text className="shrink text-sm text-foreground">
              <T>Use this Mac's own agy sign-in</T>
            </Text>
            <Switch
              accessibilityLabel={gt`Use this Mac's own agy sign-in`}
              value={settings.mtalkUsageOwnAgySignIn}
              disabled={busy}
              onValueChange={(value) => {
                void write({ mtalkUsageOwnAgySignIn: value });
              }}
            />
          </View>
          {!found.ownAgyAvailable ? (
            <Text className="text-xs text-foreground-muted">
              <T>agy is not installed on this Mac.</T>
            </Text>
          ) : null}
        </>
      ) : null}
      {Object.entries(sources).map(([id, source]) => (
        <View key={id} className="gap-2">
          <Text className="text-sm text-foreground">{source.label ?? source.url}</Text>
          <ControlPill
            label={gt`Remove`}
            disabled={busy}
            onPress={() => remove(id as UsageLimitSourceId)}
          />
        </View>
      ))}
      <View className="flex-row flex-wrap gap-2">
        <ControlPill label={gt`Add hub`} onPress={() => setManual("cliproxy")} />
        <ControlPill label={gt`Add HTTP source`} onPress={() => setManual("http")} />
      </View>
      {manual ? (
        <View className="gap-3">
          <TextInput
            className={fieldClass}
            accessibilityLabel={gt`Address`}
            placeholder={gt`Address`}
            autoCapitalize="none"
            autoCorrect={false}
            value={address}
            onChangeText={setAddress}
            keyboardType="url"
          />
          <TextInput
            className={fieldClass}
            accessibilityLabel={gt`Management key or token`}
            placeholder={gt`Management key or token`}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            value={key}
            onChangeText={setKey}
          />
          <View className="flex-row gap-2">
            <ControlPill
              label={gt`Save`}
              disabled={!canSave || busy}
              onPress={async () => {
                const url = address.trim();
                const id = sourceIdFromUrl(url, sources, manual);
                const saved = await write({
                  usageLimitSources: {
                    [id]: {
                      kind: manual,
                      url,
                      managementKey: key.trim(),
                      enabled: true,
                    },
                  },
                });
                if (saved) {
                  setManual(null);
                  setKey("");
                  setAddress("");
                }
              }}
            />
            <ControlPill
              label={gt`Cancel`}
              onPress={() => {
                setManual(null);
                setKey("");
                setAddress("");
              }}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
