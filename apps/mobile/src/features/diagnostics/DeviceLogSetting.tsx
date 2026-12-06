import { formatBytes } from "@t3tools/shared/formatBytes";
import { T, useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import {
  clearDeviceLog,
  getDeviceLogStats,
  setDeviceLogEnabled,
  shareDeviceLog,
  subscribeDeviceLog,
} from "./deviceLog";

/** Keeps the app's own log on this device, from launch, until the user turns it off. */
export function DeviceLogSetting() {
  const gt = useGT();
  const [stats, setStats] = useState(getDeviceLogStats);
  const [sharing, setSharing] = useState(false);
  const refresh = () => setStats(getDeviceLogStats());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external device-log state changes
  useEffect(() => subscribeDeviceLog(() => setStats(getDeviceLogStats())), []);

  const change = (value: boolean) => {
    try {
      setDeviceLogEnabled(value);
    } catch (error) {
      console.warn("[diagnostics] could not change the device log setting", error);
      Dialog.alert(gt`Could not change logging`, gt`The app could not write to its storage.`);
    }
    refresh();
  };

  const share = () => {
    setSharing(true);
    shareDeviceLog(gt`Share app log`)
      .then((result) => {
        if (result === "unavailable") {
          Dialog.alert(gt`Sharing unavailable`, gt`This device cannot share files.`);
        }
      })
      .catch((error: unknown) => {
        console.warn("[diagnostics] could not share the device log", error);
        Dialog.alert(gt`Could not share the log`, gt`Try again.`);
      })
      .finally(() => {
        setSharing(false);
        refresh();
      });
  };

  const confirmClear = () => {
    Dialog.confirm({
      title: gt`Clear the app log?`,
      message: gt`This deletes everything logged on this device so far.`,
      confirmText: gt`Clear Log`,
      destructive: true,
      onConfirm: () => {
        try {
          clearDeviceLog();
        } catch (error) {
          console.warn("[diagnostics] could not clear the device log", error);
        }
        refresh();
      },
    });
  };

  return (
    <View className="gap-3">
      <SettingsSection title={gt`App log`}>
        <SettingsSwitchRow
          icon="doc.text"
          label={gt`Keep a log on this device`}
          subtitle={
            stats.bytes > 0 ? gt`${{ size: formatBytes(stats.bytes) }} on this device` : undefined
          }
          value={stats.enabled}
          onValueChange={change}
        />
        <SettingsActionRow
          icon="square.and.arrow.up"
          label={gt`Share log`}
          disabled={!stats.hasLog}
          loading={sharing}
          onPress={share}
        />
        <SettingsActionRow
          icon="trash"
          label={gt`Clear log`}
          tone="danger"
          disabled={!stats.hasLog || sharing}
          onPress={confirmClear}
        />
      </SettingsSection>
      <Text className="px-2 text-sm leading-normal text-foreground-muted">
        <T>
          Writes startup messages and errors to a local file from launch until you turn this off.
          Sharing also includes recent startup crashes. The app never uploads it; check it before
          sharing, as it can include server addresses and thread names.
        </T>
      </Text>
    </View>
  );
}
