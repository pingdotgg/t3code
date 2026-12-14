import {
  AuthSettingsWriteScope,
  DEFAULT_ZEN_COOKIE_AUTO_SYNC,
  type BrowserImportSource,
  type ZenCookieAutoSyncMapping,
  type ZenCookieAutoSyncSettings,
  type ZenCookieAutoSyncStatus,
  resolveBrowserProfiles,
} from "@t3tools/contracts";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { part, plural, T, useGT, useMessages } from "gt-react";

import { previewBridge } from "~/components/preview/previewBridge";
import {
  useClientSettings,
  usePrimarySettings,
  useUpdatePrimarySettings,
} from "~/hooks/useSettings";
import { usePrimaryEnvironment } from "~/state/environments";
import { usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { useEnvironmentScope } from "~/state/session";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  awaitZenCookieAutoSyncConfigured,
  mappingSignature,
  subscribeZenCookieAutoSyncConfigured,
} from "./ZenCookieAutoSyncBridge";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const DEFAULT_CONTAINER = { userContextId: 0, name: "Default" } as const;

const sourceKey = (sourceId: string, directory: string) => JSON.stringify([sourceId, directory]);

export function ZenCookieSyncSettings() {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  // The watchers belong to this device, so the setting reads and writes the primary environment
  // regardless of the settings scope on screen.
  const settings = usePrimarySettings((current) => current.zenCookieAutoSync);
  const updateSettings = useUpdatePrimarySettings();
  const policy = usePrimaryManagedPolicy();
  const primaryEnvironment = usePrimaryEnvironment();
  const environmentId = primaryEnvironment?.environmentId ?? null;
  const timestampFormat = useClientSettings((current) => current.timestampFormat);
  const browserProfiles = useClientSettings((current) => current.browserProfiles);
  const denial = managedCapabilityDenial(policy, "browserCookieImport", messages);

  const [sources, setSources] = useState<ReadonlyArray<BrowserImportSource> | null>(null);
  const [status, setStatus] = useState<ZenCookieAutoSyncStatus | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [draftSource, setDraftSource] = useState("");
  const [draftContainer, setDraftContainer] = useState("0");
  const [draftTarget, setDraftTarget] = useState("");

  const current = settings ?? DEFAULT_ZEN_COOKIE_AUTO_SYNC;
  // Writing this device's setting over another environment's connection needs the same permission
  // as every other settings write, not just a readable policy.
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const writeDisabled = denial !== undefined || environmentId === null || !canWriteSettings;
  const bridge = previewBridge;
  const canLoad = bridge !== null && current.enabled && denial === undefined;
  const hasMappings = current.mappings.length > 0;
  const visibleStatus = hasMappings ? status : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reads the desktop browser profiles over IPC, which has no React atom, only while the opt-in setting is on.
  useEffect(() => {
    if (!canLoad) return;
    let active = true;
    void bridge!
      .listBrowserImportSources()
      .then((list) => {
        if (active) setSources(list);
      })
      .catch(() => {
        if (active) setSources([]);
      });
    return () => {
      active = false;
    };
  }, [canLoad]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reads the desktop sync status over IPC, which has no React atom, on mount and whenever the bridge finishes applying a mapping change.
  useEffect(() => {
    if (!canLoad || !hasMappings) return;
    let active = true;
    let requestId = 0;
    let settledConfigure: Promise<void> | null = null;
    const refresh = () => {
      const id = requestId + 1;
      requestId = id;
      void bridge!
        .getZenCookieAutoSyncStatus()
        .then((next) => {
          if (active && id === requestId) setStatus(next);
        })
        .catch(() => undefined);
    };
    const unsubscribe = subscribeZenCookieAutoSyncConfigured((completed) => {
      if (completed === settledConfigure) return;
      settledConfigure = completed;
      refresh();
    });
    const initialConfigure = awaitZenCookieAutoSyncConfigured();
    void initialConfigure.then(() => {
      if (!active || initialConfigure === settledConfigure) return;
      settledConfigure = initialConfigure;
      refresh();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [canLoad, hasMappings]);

  if (bridge === null) return null;

  const persist = (next: ZenCookieAutoSyncSettings) => {
    updateSettings({ zenCookieAutoSync: next });
  };

  const setEnabled = (enabled: boolean) => {
    if (enabled && writeDisabled) return;
    persist({ enabled, mappings: [...current.mappings] });
  };

  const profileSources = (sources ?? []).flatMap((source) =>
    source.unavailable !== undefined || (source.id !== "zen" && source.id !== "firefox")
      ? []
      : source.profiles.map((profile) => ({
          source,
          profile,
          key: sourceKey(source.id, profile.directory),
        })),
  );
  const draft = profileSources.find((entry) => entry.key === draftSource);
  const containers = draft?.profile.containers ?? [DEFAULT_CONTAINER];
  const targetProfiles = resolveBrowserProfiles(browserProfiles).filter(
    (profile) => profile.kind !== "incognito",
  );
  const targetName = (id: string) =>
    resolveBrowserProfiles(browserProfiles).find((profile) => profile.id === id)?.name ?? id;

  const addMapping = () => {
    if (draft === undefined || draftTarget === "") return;
    const mapping: ZenCookieAutoSyncMapping = {
      sourceId: draft.source.id as "zen" | "firefox",
      sourceProfileDirectory: draft.profile.directory,
      sourceContainerId: Number(draftContainer),
      targetProfileId: draftTarget,
    };
    if (current.mappings.some((entry) => mappingSignature(entry) === mappingSignature(mapping))) {
      return;
    }
    persist({ ...current, mappings: [...current.mappings, mapping] });
    setDraftSource("");
    setDraftContainer("0");
    setDraftTarget("");
  };

  const removeMapping = (index: number) => {
    const nextMappings = current.mappings.filter((_, at) => at !== index);
    if (nextMappings.length === 0) setStatus(null);
    persist({ ...current, mappings: nextMappings });
  };

  const syncNow = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      // A mapping added a moment ago may not have reached the main process through the bridge's
      // effect yet. Push the current configuration first so `Sync now` sees it.
      if (environmentId !== null) {
        await bridge.configureZenCookieAutoSync({
          environmentId,
          enabled: current.enabled && denial === undefined,
          mappings: [...current.mappings],
        });
      }
      const outcome = await bridge.syncZenCookiesNow().then(
        (result) => ({ ok: true as const, result }),
        (cause: unknown) => ({ ok: false as const, cause }),
      );
      if (outcome.ok) {
        const nextStatus = await bridge.getZenCookieAutoSyncStatus();
        setStatus(nextStatus);
        const { imported, totalSynced, skipped } = outcome.result;
        const addedOrUpdatedTitle =
          imported > 0
            ? gt`${plural(
                { count: imported },
                {
                  one: part`${{ count: imported }} cookie added or updated`,
                  other: part`${{ count: imported }} cookies added or updated`,
                },
              )}`
            : gt`No new or updated cookies`;
        if (nextStatus.lastError !== null) {
          if (imported === 0) {
            toastManager.add({
              type: "error",
              title: gt`Cookie sync failed`,
              description: nextStatus.lastError,
            });
          } else {
            toastManager.add({
              type: "warning",
              title: addedOrUpdatedTitle,
              description:
                skipped > 0
                  ? gt`${plural(
                      { total: totalSynced },
                      {
                        one: part`${{ total: totalSynced }} cookie synced in total`,
                        other: part`${{ total: totalSynced }} cookies synced in total`,
                      },
                    )} · ${{ skipped }} skipped · ${{ error: nextStatus.lastError }}`
                  : gt`${plural(
                      { total: totalSynced },
                      {
                        one: part`${{ total: totalSynced }} cookie synced in total`,
                        other: part`${{ total: totalSynced }} cookies synced in total`,
                      },
                    )} · ${{ error: nextStatus.lastError }}`,
            });
          }
        } else {
          toastManager.add({
            type: skipped > 0 ? "warning" : "success",
            title: addedOrUpdatedTitle,
            description:
              skipped > 0
                ? gt`${plural(
                    { total: totalSynced },
                    {
                      one: part`${{ total: totalSynced }} cookie synced in total`,
                      other: part`${{ total: totalSynced }} cookies synced in total`,
                    },
                  )} · ${{ skipped }} skipped`
                : gt`${plural(
                    { total: totalSynced },
                    {
                      one: part`${{ total: totalSynced }} cookie synced in total`,
                      other: part`${{ total: totalSynced }} cookies synced in total`,
                    },
                  )}`,
          });
        }
      } else {
        toastManager.add({
          type: "error",
          title: gt`Cookie sync failed`,
          description: outcome.cause instanceof Error ? outcome.cause.message : undefined,
        });
      }
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: gt`Cookie sync failed`,
        description: cause instanceof Error ? cause.message : undefined,
      });
    }
    // The React Compiler rejects `finally`, so every path above must clear the spinner.
    setSyncing(false);
  };

  const profileLabel = (mapping: ZenCookieAutoSyncMapping) => {
    const entry = profileSources.find(
      (candidate) =>
        candidate.source.id === mapping.sourceId &&
        candidate.profile.directory === mapping.sourceProfileDirectory,
    );
    const sourceName = entry?.source.name ?? mapping.sourceId;
    const profileName = entry?.profile.name ?? mapping.sourceProfileDirectory;
    const container =
      (entry?.profile.containers ?? [DEFAULT_CONTAINER]).find(
        (candidate) => candidate.userContextId === mapping.sourceContainerId,
      )?.name ?? `Container ${mapping.sourceContainerId}`;
    return `${sourceName} · ${profileName} · ${container}`;
  };

  return (
    <SettingsRow
      {...searchableSetting("browser-zen-cookie-sync")}
      serverScoped
      settingKeys={["zenCookieAutoSync"]}
      managed={denial}
      title={gt`Zen cookie sync`}
      description={gt`Optional and off by default. When on, T3 Code copies cookies from a running Zen or Firefox profile into a built-in browser profile without quitting the browser or asking for Keychain access. It is one way and cookies only: nothing is written back to Zen, and localStorage and passkeys are never copied. For Chromium browsers, use remote debugging (CDP) instead.`}
      control={
        <Switch
          disabled={writeDisabled}
          checked={current.enabled && denial === undefined}
          onCheckedChange={(checked) => setEnabled(Boolean(checked))}
          aria-label={gt`Zen cookie sync`}
        />
      }
    >
      {current.enabled && denial === undefined ? (
        <div className="mt-3 space-y-3">
          {canWriteSettings ? null : (
            <p className="text-sm text-muted-foreground">
              <T>This connection lacks permission to change settings.</T>
            </p>
          )}
          {current.mappings.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {gt`No mappings yet. Add one to choose which Zen profile and container go to which browser profile.`}
            </p>
          ) : (
            <ul className="space-y-2">
              {current.mappings.map((mapping, index) => (
                <li
                  key={mappingSignature(mapping)}
                  className="flex items-center gap-3 rounded-lg border border-border/60 px-3 py-2"
                >
                  <span className="min-w-0 flex-1 text-sm text-foreground">
                    <span className="block truncate">{profileLabel(mapping)}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {gt`to ${{ target: targetName(mapping.targetProfileId) }}`}
                    </span>
                  </span>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Remove mapping`}
                    disabled={writeDisabled}
                    onClick={() => removeMapping(index)}
                  >
                    <Trash2 />
                  </Button>
                </li>
              ))}
            </ul>
          )}

          <div className="grid gap-2 sm:grid-cols-3">
            <Select
              value={draftSource}
              onValueChange={(value) => {
                if (value === null) return;
                setDraftSource(value);
                const next = profileSources.find((entry) => entry.key === value);
                setDraftContainer(
                  String(
                    next?.profile.containers?.[0]?.userContextId ?? DEFAULT_CONTAINER.userContextId,
                  ),
                );
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Source profile`}>
                <SelectValue>
                  {draft === undefined
                    ? gt`Source profile`
                    : `${draft.source.name} · ${draft.profile.name}`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {profileSources.length === 0 ? (
                  <SelectItem value="__none__" disabled>
                    {gt`No Zen or Firefox profiles found`}
                  </SelectItem>
                ) : null}
                {profileSources.map((entry) => (
                  <SelectItem key={entry.key} value={entry.key}>
                    {entry.source.name} · {entry.profile.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>

            <Select
              value={draftContainer}
              onValueChange={(value) => {
                if (value !== null) setDraftContainer(value);
              }}
              disabled={draft === undefined}
            >
              <SelectTrigger size="sm" aria-label={gt`Container`}>
                <SelectValue>
                  {containers.find(
                    (container) => String(container.userContextId) === draftContainer,
                  )?.name ?? gt`Container`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {containers.map((container) => (
                  <SelectItem key={container.userContextId} value={String(container.userContextId)}>
                    {container.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>

            <Select
              value={draftTarget}
              onValueChange={(value) => {
                if (value !== null) setDraftTarget(value);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Browser profile`}>
                <SelectValue>
                  {draftTarget === "" ? gt`Browser profile` : targetName(draftTarget)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {targetProfiles.map((profile) => (
                  <SelectItem key={profile.id} value={profile.id}>
                    {profile.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={writeDisabled || draft === undefined || draftTarget === ""}
              onClick={addMapping}
            >
              <Plus />
              {gt`Add mapping`}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={syncing || current.mappings.length === 0}
              onClick={() => void syncNow()}
            >
              {syncing ? gt`Syncing…` : gt`Sync now`}
            </Button>
            <span className="text-xs text-muted-foreground">
              {visibleStatus?.lastSyncedAt
                ? gt`Last synced ${{
                    time: formatDateTimeTimestamp(visibleStatus.lastSyncedAt, timestampFormat),
                  }} · ${plural(
                    { count: visibleStatus.totalSynced },
                    {
                      one: part`${{ count: visibleStatus.totalSynced }} cookie synced`,
                      other: part`${{ count: visibleStatus.totalSynced }} cookies synced`,
                    },
                  )}`
                : gt`Not synced yet`}
            </span>
          </div>
          {visibleStatus?.lastError ? (
            <p role="alert" className="text-sm text-destructive">
              {visibleStatus.lastError}
            </p>
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}
