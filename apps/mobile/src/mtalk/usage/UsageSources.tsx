import { useStableCallback } from "../../lib/useStableCallback";
import {
  mergeUsageDetection,
  usageOwnershipNotices,
  usageDetectionView,
  usagePortFeedback,
  usageCommandError,
  readUsageDetection,
  supportsUsageDetection,
} from "@t3tools/client-runtime/mtalk/usage/detection";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, UsageHubDetection, UsageLimitSourceId } from "@t3tools/contracts";
import { sourceIdFromUrl } from "@t3tools/client-runtime/mtalk/usage/sources";
import { useEffect, useRef, useState } from "react";
import { T, useGT, useMessages } from "gt-react-native";
import { AccessibilityInfo, Platform, Switch, TextInput, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { usageSourceAtoms } from "./state";
import * as Dialog from "../../components/ui/Dialog";

export function UsageSources({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canManage = useAtomValue(usageSourceAtoms.addDetected.permissionAtom(environmentId));
  const detect = useAtomCommand(usageSourceAtoms.detect, { reportFailure: false });
  const addDetected = useAtomCommand(usageSourceAtoms.addDetected, { reportFailure: false });
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [found, setFound] = useState<UsageHubDetection | null>(null);
  const [port, setPort] = useState("");
  const [running, setRunning] = useState<readonly string[]>([]);
  const start = (action: string) => setRunning((previous) => [...previous, action]);
  const finish = (action: string) =>
    setRunning((previous) => previous.filter((entry) => entry !== action));
  const [completedScanKey, setCompletedScanKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    text: string;
    sourceIds: string;
    error: boolean;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [addError, setAddError] = useState<{ port: number; message: string } | null>(null);
  const [manual, setManual] = useState<"cliproxy" | "http" | null>(null);
  const [address, setAddress] = useState("");
  const [key, setKey] = useState("");
  const supported = supportsUsageDetection(config);
  const settingsReady = settings !== undefined && settings !== null;
  const sourceIds = Object.keys(settings?.usageLimitSources ?? {})
    .sort()
    .join(",");
  const commandError = useStableCallback((result: Parameters<typeof usageCommandError>[0]) =>
    usageCommandError(result, m),
  );
  const scanKey = JSON.stringify([environmentId, sourceIds]);
  const scanning = settingsReady && supported && canManage && completedScanKey !== scanKey;
  const looking = running.includes("look");
  const announcedScan = useRef<string | null>(null);
  const announceScan = useStableCallback(() =>
    AccessibilityInfo.announceForAccessibilityWithOptions(gt`Looking for hubs…`, { queue: true }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces new committed scans through iOS VoiceOver; Android uses its live region
  useEffect(() => {
    if (!scanning) {
      announcedScan.current = null;
      return;
    }
    if (announcedScan.current === scanKey) return;
    announcedScan.current = scanKey;
    if (Platform.OS === "ios") announceScan();
  }, [scanning, scanKey, announceScan, announcedScan]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- query the selected Mac's listeners on mount and when its configured source list changes
  useEffect(() => {
    if (!settingsReady || !canManage || !supported) return;
    const controller = new AbortController();
    void readUsageDetection({ mtalkUsageDetection: supported }, () =>
      detect({ environmentId, input: {} }, { signal: controller.signal }),
    ).then((result) => {
      if (controller.signal.aborted || !result) return;
      setCompletedScanKey(scanKey);
      if (result._tag === "Success") {
        setFound((previous) => mergeUsageDetection(previous, result.value));
        setScanError(null);
      } else setScanError(commandError(result));
    });
    return () => controller.abort();
  }, [environmentId, supported, canManage, detect, scanKey, commandError, settingsReady]);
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
  const portMessage = feedback?.sourceIds === sourceIds ? feedback.text : null;
  const setPortMessage = (text: string | null, error = false) =>
    setFeedback(text === null ? null : { text, sourceIds, error });
  const view = usageDetectionView(found, sources);
  const ownershipNotices = usageOwnershipNotices(found, m);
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
  const write = async (patch: Parameters<typeof update>[0]["input"]["patch"], action: string) => {
    start(action);
    const result = await update({ environmentId, input: { patch } });
    finish(action);
    setError(usageCommandError(result, m));
    if (result._tag === "Success") {
      setPortMessage(null);
      setAddError(null);
    }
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
            void write({ usageLimitSources: { [id]: null } }, `remove:${id}`);
          },
        },
      ],
    );
  return (
    <View className="gap-4 border-t border-border-subtle p-4">
      <Text className="text-base font-t3-medium text-foreground">
        <T>Usage sources</T>
      </Text>
      {scanning ? (
        <Text
          accessibilityRole="text"
          accessibilityLiveRegion="polite"
          className="text-xs text-foreground-muted"
        >
          <T>Looking for hubs…</T>
        </Text>
      ) : null}
      {scanError ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {scanError}
        </Text>
      ) : null}
      {ownershipNotices.map((notice) => (
        <Text
          key={notice.port}
          accessibilityRole="alert"
          className="text-xs text-danger-foreground"
        >
          {notice.message}
        </Text>
      ))}
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {supported ? (
        <>
          {view.hubs.length ? (
            <Text className="text-sm text-foreground-muted">
              <T>Detected on this Mac</T>
            </Text>
          ) : null}
          {view.empty ? (
            <Text className="text-xs text-foreground-muted">
              <T>No hubs found on this Mac</T>
            </Text>
          ) : null}
          {view.hubs.map((hub) => {
            return (
              <View key={hub.port} className="flex-row items-center justify-between gap-3">
                <View className="min-w-0 flex-1">
                  <Text className="text-sm text-foreground">{hub.label}</Text>
                  {addError?.port === hub.port ? (
                    <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
                      {addError.message}
                    </Text>
                  ) : null}
                </View>
                <Button
                  label={gt`Add`}
                  disabled={running.includes(`add:${hub.port}`)}
                  loading={running.includes(`add:${hub.port}`)}
                  onPress={async () => {
                    start(`add:${hub.port}`);
                    const result = await addDetected({ environmentId, input: { port: hub.port } });
                    const message = usageCommandError(result, m);
                    setAddError(message ? { port: hub.port, message } : null);
                    if (result._tag === "Success") {
                      setScanError(null);
                      setPortMessage(null);
                      setFound((previous) => mergeUsageDetection(previous, result.value, hub.port));
                    }
                    finish(`add:${hub.port}`);
                  }}
                />
              </View>
            );
          })}
          <Text className="text-sm text-foreground-muted">
            <T>Look on another port</T>
          </Text>
          <View className="flex-row items-center gap-2">
            <View className="min-w-0 flex-1">
              <TextInput
                className={fieldClass}
                style={{ minHeight: 44 }}
                accessibilityLabel={gt`Loopback port`}
                placeholder={gt`Loopback port`}
                value={port}
                onChangeText={(value) => {
                  setPort(value);
                  setPortMessage(null);
                }}
                keyboardType="number-pad"
              />
            </View>
            <Button
              label={gt`Look`}
              loading={looking || scanning}
              disabled={looking || scanning || !validPort}
              onPress={async () => {
                start("look");
                const result = await detect({ environmentId, input: { port: parsedPort } });
                if (result._tag === "Success") {
                  setPortMessage(
                    result.value.ownershipUnverifiedPorts?.length
                      ? null
                      : usagePortFeedback(result.value, m),
                  );
                  setScanError(null);
                  setAddError(null);
                  setFound((previous) => mergeUsageDetection(previous, result.value, parsedPort));
                } else setPortMessage(usageCommandError(result, m), true);
                finish("look");
              }}
            />
          </View>
          {portMessage ? (
            <Text
              accessibilityRole={feedback?.error ? "alert" : undefined}
              accessibilityLiveRegion="polite"
              className={
                feedback?.error ? "text-xs text-danger-foreground" : "text-xs text-foreground-muted"
              }
            >
              {portMessage}
            </Text>
          ) : null}
          <View className="flex-row items-center justify-between gap-3">
            <Text className="shrink text-sm text-foreground">
              <T>Use this Mac's own agy sign-in</T>
            </Text>
            <Switch
              accessibilityLabel={gt`Use this Mac's own agy sign-in`}
              value={settings.mtalkUsageOwnAgySignIn}
              disabled={running.includes("agy")}
              onValueChange={(value) => {
                void write({ mtalkUsageOwnAgySignIn: value }, "agy");
              }}
            />
          </View>
          {found?.ownAgyAvailable === false ? (
            <Text className="text-xs text-foreground-muted">
              <T>agy is not installed on this Mac.</T>
            </Text>
          ) : null}
        </>
      ) : null}
      {Object.entries(sources).map(([id, source]) => (
        <View key={id} className="flex-row items-center justify-between gap-2">
          <View className="min-w-0 flex-1">
            <Text className="text-sm text-foreground">{source.label ?? source.url}</Text>
            {source.label ? (
              <Text className="text-xs text-foreground-muted">{source.url}</Text>
            ) : null}
          </View>
          <Button
            label={gt`Remove`}
            tone="text"
            disabled={running.includes(`remove:${id}`)}
            loading={running.includes(`remove:${id}`)}
            onPress={() => remove(id as UsageLimitSourceId)}
          />
        </View>
      ))}
      <View>
        <ListActionRow icon="plus" label={gt`Add hub`} onPress={() => setManual("cliproxy")} />
        <ListActionRow icon="plus" label={gt`Add HTTP source`} onPress={() => setManual("http")} />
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
            <Button
              label={gt`Save`}
              disabled={!canSave || running.includes("save")}
              loading={running.includes("save")}
              onPress={async () => {
                const url = address.trim();
                const id = sourceIdFromUrl(url, sources, manual);
                const saved = await write(
                  {
                    usageLimitSources: {
                      [id]: {
                        kind: manual,
                        url,
                        managementKey: key.trim(),
                        enabled: true,
                      },
                    },
                  },
                  "save",
                );
                if (saved) {
                  setManual(null);
                  setKey("");
                  setAddress("");
                }
              }}
            />
            <Button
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
