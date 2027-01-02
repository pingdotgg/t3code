import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import { msg, part, plural, T, useGT, useMessages } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import * as Dialog from "../../components/ui/Dialog";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  MAX_SIDEBAR_AUTO_ARCHIVE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_ARCHIVE_AFTER_DAYS,
  type ServerSettings,
  type ServerSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
} from "@t3tools/contracts/settings";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { useState } from "react";
import { useEnvironmentsWithScope } from "../../state/session";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ComponentProps } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { settingSwitch } from "@t3tools/client-runtime/scoped-switch";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";
import { AppText as Text } from "../../components/ui/AppText";
import { ScopedSwitchRow } from "../../components/ui/ScopedSwitchRow";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { planAutoSettleSettingsSync, type AutoSettleSettings } from "./autoSettleSettingsSync";
import { type SettingsTarget, useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { managedSettingReason, resolveMobileSettingsTargets } from "./settings-scoped-server";
import { useEnvironmentSettingSave } from "./useSettingsWriter";

export function SettingsLabsRouteScreen() {
  const m = useMessages();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const { environments } = useEnvironments();
  const connected = environments.some(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig != null,
  );

  // Preference load errors resolve to empty preferences, so this only waits out the first read.
  if (!AsyncResult.isSuccess(preferences))
    return <SettingsScreen title={gt`Labs`}>{null}</SettingsScreen>;

  return (
    <SettingsScreen title={gt`Labs`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {preferences.value.labsWarningAccepted ? null : (
          <Notice
            tone="warning"
            icon="exclamationmark.triangle"
            title={gt`These are EXPERIMENTAL features.`}
            message={gt`Things here can break, change and disappear at any point`}
            dismissLabel={gt`Dismiss`}
            onDismiss={() => void savePreferences({ labsWarningAccepted: true })}
          />
        )}
        <MachineBetaSection
          title={gt`Thread groups`}
          icon="square.grid.2x2"
          capability="threadGroups"
          setting="threadGroupsEnabled"
          description={gt`Group related threads together by long-pressing any thread.`}
        />
        <MachineBetaSection
          title={gt`Delete old tool calls`}
          icon="trash"
          capability="deleteOldToolCalls"
          setting="deleteOldToolCalls"
          description={gt`Permanently delete outdated tool calls from old threads.`}
        />
        <MachineBetaSection
          title={gt`Background compaction`}
          icon="arrow.down.right.and.arrow.up.left"
          setting="backgroundCompactionEnabled"
          description={m(backgroundCompactionDescription)}
        />
        {connected ? null : (
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Connect an environment to try its betas.`}
          </Text>
        )}
        <View className="gap-3">
          <SettingsSection title={gt`REALLY EARLY BE WARNED`}>
            <SettingsSwitchRow
              icon="text.bubble"
              label={gt`Fold background updates`}
              value={preferences.value.foldBackgroundUpdates === true}
              onValueChange={(value) => void savePreferences({ foldBackgroundUpdates: value })}
            />
          </SettingsSection>
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Collapse short subagent and PR updates once a newer reply arrives.`}
          </Text>
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}

const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 7;
const AUTO_ARCHIVE_DEFAULT_DAYS = 30;
const OTHER_ARCHIVE_DAYS = "other";

const REMOTE_ARCHIVE_PROTOCOLS = [
  { id: "off", label: msg("Off") },
  { id: "webdav", label: msg("WebDAV") },
  { id: "sftp", label: msg("SFTP") },
  { id: "ftp", label: msg("FTP(S)") },
  { id: "smb", label: msg("SMB (mounted path)") },
] as const;

function RemoteArchiveSettingsRows(props: {
  readonly write: (patch: ServerSettingsPatch) => void;
  readonly pending: boolean;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const projectMembers = selectedProject?.members.map((member) => member.project) ?? null;
  const displayTargets = resolveMobileSettingsTargets(selectedTargets, projectMembers);
  const referenceTarget =
    displayTargets.find((target) => target.settings.remoteArchiveProtocol !== null) ??
    displayTargets[0];
  const reference = referenceTarget?.settings ?? null;
  const [url, setUrl] = useState(reference?.remoteArchiveUrl ?? "");
  const [directory, setDirectory] = useState(reference?.remoteArchiveDirectory ?? "");
  const [username, setUsername] = useState(reference?.remoteArchiveUsername ?? "");
  const [hostKeyFingerprint, setHostKeyFingerprint] = useState(
    reference?.remoteArchiveHostKeyFingerprint ?? "",
  );
  const [password, setPassword] = useState("");
  if (reference === null) return null;
  const disabled = props.disabled || props.pending;
  const disabledFor = (key: keyof ServerSettings) =>
    disabled || managedSettingReason(displayTargets, [key], m) !== undefined;
  const protocols = displayTargets.map((target) => target.settings.remoteArchiveProtocol);
  const mixedProtocol = protocols.some((protocol) => protocol !== protocols[0]);
  const protocol = mixedProtocol ? null : (protocols[0] ?? null);
  const configuredProtocol = protocols.find((value) => value !== null) ?? null;
  const credentialProtocol =
    protocols.find((value) => value === "webdav" || value === "sftp" || value === "ftp") ?? null;
  const hasSftp = protocols.some((value) => value === "sftp");
  const fieldProtocol = credentialProtocol ?? configuredProtocol;
  const configured = displayTargets.some(
    ({ settings }) =>
      typeof settings.remoteArchivePassword === "string" &&
      settings.remoteArchivePassword.length > 0,
  );
  const protocolLabel = (value: typeof protocol) =>
    m(REMOTE_ARCHIVE_PROTOCOLS.find((item) => item.id === (value ?? "off"))?.label ?? msg("Off"));
  return (
    <SettingsSection separated title={gt`Remote archive`}>
      <SettingsSelectRow
        icon="internaldrive"
        label={gt`Destination`}
        value={
          mixedProtocol
            ? gt({ context: "values differ across targets" })`Mixed`
            : protocolLabel(protocol)
        }
        actions={REMOTE_ARCHIVE_PROTOCOLS.map((item) => ({
          id: item.id,
          title: m(item.label),
          state: !mixedProtocol && item.id === (protocol ?? "off") ? ("on" as const) : undefined,
        }))}
        disabled={disabledFor("remoteArchiveProtocol")}
        onSelect={(id) =>
          props.write({
            remoteArchiveProtocol: id === "off" ? null : (id as "webdav" | "sftp" | "ftp" | "smb"),
          })
        }
      />
      {configuredProtocol === null ? null : (
        <>
          <ListInputRow
            label={gt`Address`}
            keyboard="url"
            value={url}
            onChangeText={setUrl}
            onEndEditing={(value) => props.write({ remoteArchiveUrl: value })}
            disabled={disabledFor("remoteArchiveUrl")}
            placeholder={
              fieldProtocol === "smb"
                ? "/Volumes/archive"
                : fieldProtocol === "webdav"
                  ? "https://example.com/dav"
                  : fieldProtocol === "sftp"
                    ? "sftp://host:22"
                    : "ftp://host:21"
            }
          />
          <ListInputRow
            label={gt`Folder`}
            keyboard="verbatim"
            value={directory}
            onChangeText={setDirectory}
            onEndEditing={(value) => props.write({ remoteArchiveDirectory: value })}
            disabled={disabledFor("remoteArchiveDirectory")}
          />
          {credentialProtocol === null ? null : (
            <>
              <ListInputRow
                label={gt`User name`}
                keyboard="verbatim"
                value={username}
                onChangeText={setUsername}
                onEndEditing={(value) => props.write({ remoteArchiveUsername: value })}
                disabled={disabledFor("remoteArchiveUsername")}
              />
              {hasSftp ? (
                <ListInputRow
                  label={gt`Host key fingerprint`}
                  keyboard="verbatim"
                  value={hostKeyFingerprint}
                  onChangeText={setHostKeyFingerprint}
                  onEndEditing={(value) => props.write({ remoteArchiveHostKeyFingerprint: value })}
                  disabled={disabledFor("remoteArchiveHostKeyFingerprint")}
                />
              ) : null}
              <ListInputRow
                label={gt`Password`}
                secret
                stored={configured}
                value={password}
                onChangeText={setPassword}
                onSubmit={(value) => {
                  props.write({ remoteArchivePassword: value });
                  setPassword("");
                }}
                disabled={disabledFor("remoteArchivePassword")}
              />
            </>
          )}
          <ScopedSwitchRow
            icon="arrow.up.circle"
            label={gt`Offload automatically`}
            description={gt`When a thread is archived`}
            state={{
              ...settingSwitch(
                displayTargets,
                (settings) => settings.remoteArchiveAutoOffload,
                managedSettingReason(displayTargets, ["remoteArchiveAutoOffload"], m),
                m,
              ),
              disabled: disabledFor("remoteArchiveAutoOffload"),
            }}
            saving={false}
            onChange={(value) => props.write({ remoteArchiveAutoOffload: value })}
          />
        </>
      )}
    </SettingsSection>
  );
}

/**
 * Usage-limit and auto-settle rows. The Threads page owns their writes, so they share its queue
 * with the page's other project overrides, and their project override reset.
 */
export function AutoSettleSettingsRows(props: {
  readonly write: (patch: ServerSettingsPatch) => void;
  readonly pending: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;

  const projectMembers = projectSelected
    ? (selectedProject?.members.map((member) => member.project) ?? [])
    : null;
  const displayTargets = resolveMobileSettingsTargets(
    selectedTargets.filter(supportsSharedSettingsSync),
    projectMembers,
  );
  const pageTargets = resolveMobileSettingsTargets(selectedTargets, projectMembers);
  // The page saves to all its targets, so any read-only one blocks the save.
  const canWriteSettings =
    displayTargets.length > 0 &&
    pageTargets.every((target) => writableEnvironments.has(target.environment.environmentId));
  const reference = displayTargets[0] ?? null;
  const referenceSettings = reference?.settings ?? null;

  if (reference === null || referenceSettings === null) {
    return null;
  }

  const writeToAll = (
    patch: Partial<AutoSettleSettings> & {
      autoResumeLimitedThreads?: boolean;
      snoozeLimitedThreads?: boolean;
      sidebarAutoSettleKeepPullRequests?: boolean;
      sidebarAutoArchiveAfterDays?: number | null;
    },
  ) => props.write(patch);

  const { patch: autoSettlePatch, mismatches } = planAutoSettleSettingsSync(
    {
      environmentId: reference.environment.environmentId,
      projectId: reference.projectId,
      settings: referenceSettings,
    },
    displayTargets.map((target) => ({
      environmentId: target.environment.environmentId,
      projectId: target.projectId,
      label: target.environment.label,
      settings: target.settings,
    })),
  );

  const disabled = !canWriteSettings || props.pending;
  const managed = (...keys: string[]) => managedSettingReason(displayTargets, keys, m);
  const disabledFor = (...keys: string[]) => disabled || managed(...keys) !== undefined;
  const inactiveDays = displayTargets.flatMap(
    ({ settings }) => settings.sidebarAutoSettleAfterDays ?? [],
  );
  /** The first count in use, so turning it on for the rest keeps what is already set. */
  const afterDays = inactiveDays[0] ?? AUTO_SETTLE_DEFAULT_DAYS;
  const settlesInactive = inactiveDays.length === displayTargets.length;
  const archiveDays = displayTargets.flatMap(
    ({ settings }) => settings.sidebarAutoArchiveAfterDays ?? [],
  );
  const archiveAfterDays = archiveDays[0] ?? AUTO_ARCHIVE_DEFAULT_DAYS;
  const archivesInactive = archiveDays.length === displayTargets.length;
  const archiveDaysMixed = archivesInactive && archiveDays.some((days) => days !== archiveDays[0]);
  const daysLabel = (days: number) =>
    gt`${plural(
      { count: days },
      {
        one: part`${{ count: days }} day`,
        other: part`${{ count: days }} days`,
      },
    )}`;
  const remoteArchiveKey = pageTargets
    .map((target) => `${target.environment.environmentId}:${target.projectId ?? ""}`)
    .join(",");
  // An older environment would settle these threads anyway.
  const offersKeepPullRequests =
    inactiveDays.length > 0 &&
    pageTargets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.threadAutoSettlementScope === true,
    );
  const switchRow = (
    key:
      | "autoResumeLimitedThreads"
      | "snoozeLimitedThreads"
      | "sidebarAutoSettleOnMerge"
      | "sidebarAutoSettleKeepPullRequests",
    icon: ComponentProps<typeof ScopedSwitchRow>["icon"],
    label: string,
    description: string,
  ) => (
    <ScopedSwitchRow
      icon={icon}
      label={label}
      description={description}
      state={{
        ...settingSwitch(displayTargets, (settings) => settings[key], managed(key), m),
        disabled: disabledFor(key),
      }}
      saving={false}
      onChange={(value) => writeToAll({ [key]: value })}
    />
  );

  return (
    <View className="gap-6">
      {!projectSelected ? (
        <SettingsSection
          separated
          title={gt`Usage limits`}
          footer={gt`Snoozed threads continue only if resuming is on. You can cancel a resume in its thread.`}
        >
          {switchRow(
            "autoResumeLimitedThreads",
            "clock",
            gt`Resume threads`,
            gt`When their limits reset`,
          )}
          {switchRow(
            "snoozeLimitedThreads",
            "alarm",
            gt`Snooze threads`,
            gt`Until their limits reset`,
          )}
        </SettingsSection>
      ) : null}
      <SettingsSection separated title={gt`Auto-settle`}>
        {switchRow(
          "sidebarAutoSettleOnMerge",
          PullRequestGlyph.merged,
          gt`Merged threads`,
          gt`When the pull request merges`,
        )}
        <ScopedSwitchRow
          icon="clock"
          label={gt`Inactive threads`}
          description={gt`After days without activity`}
          state={{
            ...settingSwitch(
              displayTargets,
              (settings) => settings.sidebarAutoSettleAfterDays !== null,
              managed("sidebarAutoSettleAfterDays"),
              m,
            ),
            disabled: disabledFor("sidebarAutoSettleAfterDays"),
          }}
          saving={false}
          onChange={(on) => writeToAll({ sidebarAutoSettleAfterDays: on ? afterDays : null })}
        />
        {settlesInactive ? (
          <View className="min-h-14 flex-row items-center gap-3 px-4 py-3">
            <View className="size-6" />
            <Text textRole="body" className="flex-1 text-foreground">
              {gt`Inactive days`}
            </Text>
            <AutoSettleDaysField
              value={afterDays}
              disabled={disabledFor("sidebarAutoSettleAfterDays")}
              onValueChange={(value) => writeToAll({ sidebarAutoSettleAfterDays: value })}
            />
          </View>
        ) : null}
        {offersKeepPullRequests
          ? switchRow(
              "sidebarAutoSettleKeepPullRequests",
              PullRequestGlyph.pullRequest,
              gt`Keep threads with a PR`,
              gt`Until it merges or closes`,
            )
          : null}
      </SettingsSection>
      <SettingsSection separated title={gt`Auto-archive`}>
        <ScopedSwitchRow
          icon="archivebox"
          label={gt`Settled threads`}
          description={gt`After days settled`}
          state={{
            ...settingSwitch(
              displayTargets,
              (settings) => settings.sidebarAutoArchiveAfterDays !== null,
              managed("sidebarAutoArchiveAfterDays"),
              m,
            ),
            disabled: disabledFor("sidebarAutoArchiveAfterDays"),
          }}
          saving={false}
          onChange={(on) =>
            writeToAll({ sidebarAutoArchiveAfterDays: on ? archiveAfterDays : null })
          }
        />
        {archivesInactive ? (
          archiveDaysMixed ? (
            <SettingsSelectRow
              label={gt`Days before archive`}
              value={gt({ context: "values differ across targets" })`Mixed`}
              disabled={disabledFor("sidebarAutoArchiveAfterDays")}
              actions={[
                ...Array.from(new Set(archiveDays))
                  .sort((left, right) => left - right)
                  .map((days) => ({
                    id: String(days),
                    title: daysLabel(days),
                    state: "off" as const,
                  })),
                {
                  id: OTHER_ARCHIVE_DAYS,
                  title: gt({ context: "enter another number of days" })`Other…`,
                },
              ]}
              onSelect={(id) => {
                if (id === OTHER_ARCHIVE_DAYS) {
                  void Dialog.prompt({
                    title: gt`Days before archive`,
                    initialValue: String(archiveAfterDays),
                    confirmText: gt`Save`,
                    onConfirm: (text) => {
                      const days = Number(text.trim());
                      if (
                        Number.isInteger(days) &&
                        days >= MIN_SIDEBAR_AUTO_ARCHIVE_AFTER_DAYS &&
                        days <= MAX_SIDEBAR_AUTO_ARCHIVE_AFTER_DAYS
                      ) {
                        writeToAll({ sidebarAutoArchiveAfterDays: days });
                      } else {
                        Dialog.alert(gt`Enter a number of days`);
                      }
                    },
                  });
                  return;
                }
                const days = Number(id);
                if (Number.isInteger(days)) {
                  writeToAll({ sidebarAutoArchiveAfterDays: days });
                }
              }}
            />
          ) : (
            <View className="min-h-14 flex-row items-center gap-3 px-4 py-3">
              <View className="size-6" />
              <Text textRole="body" className="flex-1 text-foreground">
                {gt`Days before archive`}
              </Text>
              <AutoSettleDaysField
                value={archiveAfterDays}
                min={MIN_SIDEBAR_AUTO_ARCHIVE_AFTER_DAYS}
                max={MAX_SIDEBAR_AUTO_ARCHIVE_AFTER_DAYS}
                label={gt`Days before auto-archive`}
                disabled={disabledFor("sidebarAutoArchiveAfterDays")}
                onValueChange={(value) => writeToAll({ sidebarAutoArchiveAfterDays: value })}
              />
            </View>
          )
        ) : null}
      </SettingsSection>
      {!projectSelected ? (
        <RemoteArchiveSettingsRows
          key={remoteArchiveKey}
          write={(patch) => props.write(patch)}
          pending={props.pending}
          disabled={!canWriteSettings}
        />
      ) : null}
      {!props.pending && mismatches.length > 0 ? (
        <SettingsSection title={gt`Across environments`}>
          <View className="gap-3 p-4">
            <Text className="text-base text-foreground">
              <T>Auto-settle defaults differ</T>
            </Text>
            <Text className="text-sm text-foreground-muted">
              {mismatches.map((mismatch) => mismatch.label).join(", ")}
            </Text>
            <Button
              label={gt`Apply auto-settle defaults`}
              tone="secondary"
              disabled={disabledFor("sidebarAutoSettleOnMerge", "sidebarAutoSettleAfterDays")}
              onPress={() => writeToAll(autoSettlePatch)}
            />
          </View>
        </SettingsSection>
      ) : null}
    </View>
  );
}

export function SidebarSettings() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const workingShelfEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.workingShelfEnabled !== false;
  const boringSidebarEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.boringSidebarEnabled === true;

  return (
    <View className="gap-3">
      <SettingsSection title={gt`Sidebar`}>
        <SettingsSwitchRow
          icon="bolt.circle"
          label={gt`Working section`}
          value={workingShelfEnabled}
          onValueChange={(value) => {
            void savePreferences({ workingShelfEnabled: value });
          }}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Fold working and monitoring threads into a Working section. They return to the top of the
          list when they need you. While this is on, active threads are ordered by time and cannot
          be moved.
        </T>
      </Text>
      <SettingsSection>
        <SettingsSwitchRow
          icon="folder"
          label={gt`Boring sidebar (group by project)`}
          value={boringSidebarEnabled}
          onValueChange={(value) => {
            void savePreferences({ boringSidebarEnabled: value });
          }}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt`Organize threads into project folders, similar to ${{ claudeCode: "Claude Code" }} and ${{ codex: "Codex" }}.`}
      </Text>
    </View>
  );
}

export function NewThreadSettingsSection() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const useLastProject =
    AsyncResult.isSuccess(preferences) && preferences.value.useLastProjectForNewThreads !== false;

  return (
    <SettingsSection title={gt`New threads`}>
      <SettingsSwitchRow
        icon="square.and.pencil"
        label={gt`Use last project`}
        subtitle={gt`Start new threads in the last project you used on this device.`}
        value={useLastProject}
        onValueChange={(value) => {
          void savePreferences({ useLastProjectForNewThreads: value });
        }}
      />
    </SettingsSection>
  );
}

type MachineBetaSetting =
  | "deleteOldToolCalls"
  | "threadGroupsEnabled"
  | "backgroundCompactionEnabled";

/** One switch per connected machine that offers the beta, since each machine's own setting decides. */
function MachineBetaSection({
  title,
  icon,
  capability,
  setting,
  description,
}: {
  readonly title: string;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly capability?: "deleteOldToolCalls" | "threadGroups";
  readonly setting: MachineBetaSetting;
  readonly description: string;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const supported = environments.filter(
    (environment): environment is SettingsTarget =>
      environment.connection.phase === "connected" &&
      environment.serverConfig != null &&
      (capability === undefined ||
        environment.serverConfig.environment.capabilities[capability] === true),
  );
  const writable = useEnvironmentsWithScope(supported, AuthSettingsWriteScope);
  const saveSetting = useEnvironmentSettingSave(`${setting} beta update`);
  if (supported.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt`Beta: ${{ feature: title }}`}>
        {supported.map((environment) => {
          const policy = environment.serverConfig.managedPolicy;
          const managed = isManagedSettingPath(policy, setting);
          return (
            <SettingsSwitchRow
              key={environment.environmentId}
              icon={icon}
              label={environment.label}
              {...(managed
                ? {
                    subtitle: gt`Managed by ${{ organization: policy?.organization }}.`,
                  }
                : {})}
              value={environment.serverConfig.settings[setting] === true}
              disabled={managed || !writable.has(environment.environmentId)}
              onValueChange={(value) => void saveSetting(environment, { [setting]: value })}
            />
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">{description}</Text>
    </View>
  );
}
