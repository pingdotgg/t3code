import {
  type UsageSourceKind,
  usageSourceKindLabel,
  usageSourceName,
} from "@t3tools/client-runtime/usage-sources";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { T, useGT, useMessages, Var } from "gt-react";
import { LinkIcon, NetworkIcon, PlusIcon } from "lucide-react";
import { useContext, useState } from "react";

import {
  updateClientSettings,
  useClientSettings,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { useServerConfigs } from "../../state/entities";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { UsageLimitSourceDialog, type UsageSourceTarget } from "./AddUsageLimitSourceDialog";
import {
  RemoveSettingsItemDialog,
  SettingsItemRow,
  useSaveEnvironmentSettings,
} from "./SettingsItemRow";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsMachineGroupContext, SettingsRow, SettingsSection } from "./settingsLayout";

const KIND_ICONS = { cliproxy: NetworkIcon, http: LinkIcon };

/** Rows that list, add, edit, and remove the places one environment reads usage limits from. */
export function UsageProviderSettings({
  environmentId,
  environmentLabel,
  sources,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const saveSettings = useSaveEnvironmentSettings(environmentId);
  const readings = useServerConfigs().get(environmentId)?.usageLimitSources;
  const [editing, setEditing] = useState<UsageSourceTarget | null>(null);
  const [removing, setRemoving] = useState<{
    readonly id: UsageLimitSourceId;
    readonly name: string;
  } | null>(null);
  const kinds: ReadonlyArray<{ readonly kind: UsageSourceKind; readonly description: string }> = [
    { kind: "cliproxy", description: gt`Limits of every account a hub pools` },
    { kind: "http", description: gt`Limits your own endpoint reports as JSON` },
  ];

  return (
    <>
      <SettingsSection
        {...searchableSetting("usage-providers")}
        description={gt`Other places to read subscription limits from, shown in Usage.`}
        headerAction={
          !readOnly ? (
            <Menu>
              <MenuTrigger render={<Button size="sm" variant="outline" />}>
                <PlusIcon aria-hidden />
                <T>Add source</T>
              </MenuTrigger>
              <MenuPopup align="end">
                {kinds.map(({ kind, description }) => {
                  const Icon = KIND_ICONS[kind];
                  return (
                    <MenuItem key={kind} onClick={() => setEditing({ kind, saved: null })}>
                      <Icon aria-hidden />
                      <span className="grid py-0.5">
                        <span>{usageSourceKindLabel(kind, m)}</span>
                        <span className="text-xs text-muted-foreground">{description}</span>
                      </span>
                    </MenuItem>
                  );
                })}
              </MenuPopup>
            </Menu>
          ) : null
        }
      >
        {Object.keys(sources).length === 0 ? (
          <SettingsEmpty>
            <T>No sources yet. Signed-in accounts report their limits on their own.</T>
          </SettingsEmpty>
        ) : null}
        {Object.entries(sources).map(([key, source]) => {
          const id = UsageLimitSourceId.make(key);
          const name = usageSourceName(source);
          const Icon = KIND_ICONS[source.kind];
          return (
            <SettingsItemRow
              key={id}
              environmentId={environmentId}
              settingPath={`usageLimitSources.${id}`}
              icon={<Icon aria-hidden />}
              name={name}
              detail={
                <>
                  {usageSourceKindLabel(source.kind, m)}, <bdi dir="ltr">{source.url}</bdi>
                </>
              }
              problem={
                source.enabled ? readings?.find((reading) => reading.id === id)?.error : undefined
              }
              enabled={source.enabled}
              readOnly={readOnly}
              onEnabledChange={(enabled) =>
                updateSettings({ usageLimitSources: { [id]: { ...source, enabled } } })
              }
              onEdit={() => setEditing({ kind: source.kind, saved: { id, source } })}
              onRemove={() => setRemoving({ id, name })}
            />
          );
        })}
      </SettingsSection>
      {editing !== null && !readOnly ? (
        <UsageLimitSourceDialog
          target={editing}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
          // A save that finishes after another dialog opened leaves that one open.
          onClose={() => setEditing((current) => (current === editing ? null : current))}
        />
      ) : null}
      {removing !== null && !readOnly ? (
        <RemoveSettingsItemDialog
          name={removing.name}
          description={
            <T>
              Its limits no longer show in Usage. Any key stored on <Var>{environmentLabel}</Var> is
              deleted.
            </T>
          }
          onRemove={() => saveSettings({ usageLimitSources: { [removing.id]: null } })}
          onClose={() => setRemoving((current) => (current === removing ? null : current))}
        />
      ) : null}
    </>
  );
}

/** Which way the limit bars fill, on this device. */
export function UsageShownRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const machine = useContext(SettingsMachineGroupContext);
  // One choice for this device, so it shows once and not under every machine.
  if (machine && !machine.first) return null;
  return (
    <SettingsRow
      {...searchableSetting("usage-limits-show-used")}
      devicePreference
      description={gt`Limit bars fill up as you use them, instead of draining.`}
      control={
        <Switch
          checked={showUsed}
          onCheckedChange={(checked) =>
            void updateClientSettings({ usageLimitsShowUsed: Boolean(checked) })
          }
          aria-label={gt`Show usage consumed`}
        />
      }
    />
  );
}
