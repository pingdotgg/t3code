import {
  DEFAULT_UNIFIED_SETTINGS,
  MAX_SIDEBAR_AUTO_ARCHIVE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_ARCHIVE_AFTER_DAYS,
} from "@t3tools/contracts/settings";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Input } from "../ui/input";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ScopedSwitch } from "./ScopedSwitch";
import { SecretInput } from "./SecretInput";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const AUTO_ARCHIVE_DEFAULT_DAYS = 30;

const PROTOCOL_ITEMS = [
  { value: "off", label: msg("Off") },
  { value: "webdav", label: msg("WebDAV") },
  { value: "sftp", label: msg("SFTP") },
  { value: "ftp", label: msg("FTP(S)") },
  { value: "smb", label: msg("SMB (mounted path)") },
] as const;

function DaysInput(props: {
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly ariaLabel: string;
  readonly onCommit: (days: number) => void;
}) {
  const { value, min, max, ariaLabel, onCommit } = props;
  const [draft, setDraft] = useState(String(value));
  const [focused, setFocused] = useState(false);
  const commit = () => {
    const days = Number(draft);
    if (Number.isInteger(days) && days >= min && days <= max) {
      onCommit(days);
    } else {
      setDraft(String(value));
    }
  };
  return (
    <Input
      size="sm"
      type="number"
      min={min}
      max={max}
      className="w-full sm:w-24"
      value={focused ? draft : String(value)}
      onFocus={() => {
        setDraft(String(value));
        setFocused(true);
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        commit();
        setFocused(false);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.key === "Enter") commit();
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setDraft(String(value));
        }
      }}
      aria-label={ariaLabel}
    />
  );
}

export function AutoArchiveSettingsSection() {
  const subsection = useSettingsSubsection();
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const enabled = settings.sidebarAutoArchiveAfterDays !== null;

  return (
    <SettingsSection {...subsection("auto-archive")}>
      <SettingsRow
        serverScoped
        settingKeys={["sidebarAutoArchiveAfterDays"]}
        {...setting("auto-archive-settled-threads")}
        description={<T>Archive threads once they have been settled for this many days.</T>}
        resetAction={
          settings.sidebarAutoArchiveAfterDays !==
          DEFAULT_UNIFIED_SETTINGS.sidebarAutoArchiveAfterDays ? (
            <SettingResetButton
              ariaLabel={gt`Reset auto-archive to default`}
              onClick={() =>
                updateSettings({
                  sidebarAutoArchiveAfterDays: DEFAULT_UNIFIED_SETTINGS.sidebarAutoArchiveAfterDays,
                })
              }
            />
          ) : null
        }
        control={
          <ScopedSwitch
            settingKeys={["sidebarAutoArchiveAfterDays"]}
            checked={enabled}
            onCheckedChange={(checked) =>
              updateSettings({
                sidebarAutoArchiveAfterDays: checked ? AUTO_ARCHIVE_DEFAULT_DAYS : null,
              })
            }
            aria-label={gt`Auto-archive settled threads`}
          />
        }
      />
      {enabled ? (
        <SettingsRow
          serverScoped
          settingKeys={["sidebarAutoArchiveAfterDays"]}
          {...setting("days-before-auto-archive")}
          title={gt`Days before auto-archive`}
          description={<T>Days a thread stays settled before it is archived.</T>}
          control={
            <DaysInput
              value={settings.sidebarAutoArchiveAfterDays ?? AUTO_ARCHIVE_DEFAULT_DAYS}
              min={MIN_SIDEBAR_AUTO_ARCHIVE_AFTER_DAYS}
              max={MAX_SIDEBAR_AUTO_ARCHIVE_AFTER_DAYS}
              ariaLabel={gt`Days before auto-archive`}
              onCommit={(days) => updateSettings({ sidebarAutoArchiveAfterDays: days })}
            />
          }
        />
      ) : null}
    </SettingsSection>
  );
}

export function RemoteArchiveSettingsSection() {
  const subsection = useSettingsSubsection();
  const setting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const protocol = settings.remoteArchiveProtocol;
  const configured = protocol !== null;
  const needsAddress = protocol !== null;
  const hasCredentials = protocol === "webdav" || protocol === "sftp" || protocol === "ftp";
  const savedPassword =
    typeof settings.remoteArchivePassword === "string" && settings.remoteArchivePassword.length > 0;

  return (
    <SettingsSection {...subsection("remote-archive")}>
      <SettingsRow
        serverScoped
        settingKeys={["remoteArchiveProtocol"]}
        {...setting("remote-archive-destination")}
        description={
          <T>
            Offload archived threads to a remote server to free local storage. Archived threads stay
            restorable from the Archive page.
          </T>
        }
        control={
          <Select
            value={protocol ?? "off"}
            onValueChange={(value) => {
              updateSettings({
                remoteArchiveProtocol:
                  value === "off" ? null : (value as "webdav" | "sftp" | "ftp" | "smb"),
              });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-auto sm:min-w-44!"
              aria-label={gt`Remote archive protocol`}
            >
              <SelectValue>
                {m(
                  PROTOCOL_ITEMS.find((item) => item.value === (protocol ?? "off"))?.label ??
                    msg("Off"),
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {PROTOCOL_ITEMS.map((item) => (
                <SelectItem hideIndicator key={item.value} value={item.value}>
                  {m(item.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {needsAddress ? (
        <>
          <SettingsRow
            serverScoped
            settingKeys={["remoteArchiveUrl"]}
            {...setting("remote-archive-address")}
            description={
              protocol === "smb" ? (
                <T>Path where the SMB share is mounted on this machine.</T>
              ) : (
                <T>Address of the remote storage server.</T>
              )
            }
            control={
              <DraftInput
                size="sm"
                className="w-full sm:w-80"
                dir="ltr"
                value={settings.remoteArchiveUrl}
                placeholder={
                  protocol === "webdav"
                    ? "https://example.com/remote.php/dav/files/me"
                    : protocol === "sftp"
                      ? "sftp://host:22"
                      : protocol === "ftp"
                        ? "ftp://host:21"
                        : "/Volumes/archive"
                }
                onCommit={(next) => updateSettings({ remoteArchiveUrl: next })}
                aria-label={gt`Remote archive address`}
              />
            }
          />
          <SettingsRow
            serverScoped
            settingKeys={["remoteArchiveDirectory"]}
            {...setting("remote-archive-directory")}
            description={<T>Folder on the remote server, created if missing.</T>}
            control={
              <DraftInput
                size="sm"
                className="w-full sm:w-64"
                dir="ltr"
                value={settings.remoteArchiveDirectory}
                onCommit={(next) => updateSettings({ remoteArchiveDirectory: next })}
                aria-label={gt`Remote archive folder`}
              />
            }
          />
          {hasCredentials ? (
            <>
              <SettingsRow
                serverScoped
                settingKeys={["remoteArchiveUsername"]}
                {...setting("remote-archive-username")}
                description={<T>User name used to sign in to the remote server.</T>}
                control={
                  <DraftInput
                    size="sm"
                    className="w-full sm:w-64"
                    dir="ltr"
                    autoComplete="off"
                    value={settings.remoteArchiveUsername}
                    onCommit={(next) => updateSettings({ remoteArchiveUsername: next })}
                    aria-label={gt`Remote archive user name`}
                  />
                }
              />
              {protocol === "sftp" ? (
                <SettingsRow
                  serverScoped
                  settingKeys={["remoteArchiveHostKeyFingerprint"]}
                  {...setting("remote-archive-host-key-fingerprint")}
                  description={
                    <T>
                      SHA-256 fingerprint of the SFTP server's host key, required before connecting.
                    </T>
                  }
                  control={
                    <DraftInput
                      size="sm"
                      className="w-full sm:w-80"
                      dir="ltr"
                      autoComplete="off"
                      value={settings.remoteArchiveHostKeyFingerprint}
                      onCommit={(next) => updateSettings({ remoteArchiveHostKeyFingerprint: next })}
                      aria-label={gt`Remote archive host key fingerprint`}
                    />
                  }
                />
              ) : null}
              <SettingsRow
                serverScoped
                settingKeys={["remoteArchivePassword"]}
                {...setting("remote-archive-password")}
                description={<T>Password stored in the server's secret store.</T>}
                control={
                  <SecretInput
                    size="sm"
                    className="w-full sm:w-64"
                    dir="ltr"
                    configured={savedPassword}
                    value=""
                    onCommit={(next) => updateSettings({ remoteArchivePassword: next })}
                    aria-label={gt`Remote archive password`}
                  />
                }
              />
            </>
          ) : null}
          <SettingsRow
            serverScoped
            settingKeys={["remoteArchiveAutoOffload"]}
            {...setting("remote-archive-auto-offload")}
            description={<T>Offload a thread to the remote server as soon as it is archived.</T>}
            control={
              <ScopedSwitch
                settingKeys={["remoteArchiveAutoOffload"]}
                checked={settings.remoteArchiveAutoOffload}
                disabled={!configured}
                onCheckedChange={(checked) =>
                  updateSettings({ remoteArchiveAutoOffload: Boolean(checked) })
                }
                aria-label={gt`Offload archived threads automatically`}
              />
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
