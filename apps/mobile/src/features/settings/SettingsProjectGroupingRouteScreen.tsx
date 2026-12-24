import { msg, useGT, useMessages } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import {
  HOME_PROJECT_SORT_ORDER_LABELS,
  HomeProjectSortOrder,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { TIMESTAMP_FORMAT_LABELS } from "@t3tools/client-runtime/clock-format";
import { SidebarProjectGroupingMode, TimestampFormat } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SettingsScreen } from "./components/SettingsScreen";
import {
  mobileProjectGroupingModePatch,
  resolveMobileProjectGroupingSettings,
} from "../../state/project-grouping";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { LanguageSettingsRow } from "./SettingsLanguageRouteScreen";
import { NewThreadSettingsSection, WorkingSectionSettings } from "./ThreadSettingsSections";

const isGroupingMode = Schema.is(SidebarProjectGroupingMode);
const isTimestampFormat = Schema.is(TimestampFormat);
const isHomeProjectSortOrder = Schema.is(HomeProjectSortOrder);

const GROUPING_OPTIONS: Record<
  SidebarProjectGroupingMode,
  { readonly label: string; readonly description: string }
> = {
  repository: {
    label: msg("Repository"),
    description: msg("Matching repositories appear as one project."),
  },
  repository_path: {
    label: msg("Repository path"),
    description: msg("Keep monorepo paths separate."),
  },
  separate: {
    label: msg("Separate"),
    description: msg("Show every workspace as its own project."),
  },
};

const CONFIRMATIONS = [
  {
    key: "confirmThreadUnpin",
    icon: "pin.slash",
    label: msg("Unpin thread"),
    byDefault: false,
  },
  {
    key: "confirmThreadArchive",
    icon: "archivebox",
    label: msg("Archive thread"),
    byDefault: false,
  },
  { key: "confirmThreadDelete", icon: "trash", label: msg("Delete thread"), byDefault: true },
  {
    key: "confirmTerminalClose",
    icon: "terminal",
    label: msg("Close terminal"),
    byDefault: true,
  },
] as const;

export function SettingsProjectGroupingRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const preferences = AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : null;
  const timestampFormat = preferences?.timestampFormat ?? "locale";
  const projectSortOrder = preferences?.projectSortOrder ?? "updated_at";
  const groupingMode = resolveMobileProjectGroupingSettings(
    preferences ?? {},
  ).sidebarProjectGroupingMode;

  return (
    <SettingsScreen title={gt`General`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection>
          <LanguageSettingsRow />
          <SettingsSelectRow
            icon="clock"
            label={gt`Time format`}
            value={m(TIMESTAMP_FORMAT_LABELS[timestampFormat])}
            actions={
              preferencesReady
                ? TimestampFormat.literals.map((format) => ({
                    id: format,
                    title: m(TIMESTAMP_FORMAT_LABELS[format]),
                    state: format === timestampFormat ? "on" : "off",
                  }))
                : []
            }
            onSelect={(format) => {
              if (isTimestampFormat(format)) void savePreferences({ timestampFormat: format });
            }}
          />
        </SettingsSection>
        <SettingsSection title={gt`Projects`}>
          <SettingsSelectRow
            icon="folder"
            label={gt`Project grouping`}
            value={m(GROUPING_OPTIONS[groupingMode].label)}
            actions={
              preferencesReady
                ? SidebarProjectGroupingMode.literals.map((mode) => ({
                    id: mode,
                    title: m(GROUPING_OPTIONS[mode].label),
                    subtitle: m(GROUPING_OPTIONS[mode].description),
                    state: mode === groupingMode ? "on" : "off",
                  }))
                : []
            }
            onSelect={(mode) => {
              if (isGroupingMode(mode)) void savePreferences(mobileProjectGroupingModePatch(mode));
            }}
          />
          <SettingsSelectRow
            icon="list.number"
            label={gt`Project order`}
            value={m(HOME_PROJECT_SORT_ORDER_LABELS[projectSortOrder])}
            actions={
              preferencesReady
                ? HomeProjectSortOrder.literals.map((order) => ({
                    id: order,
                    title: m(HOME_PROJECT_SORT_ORDER_LABELS[order]),
                    state: order === projectSortOrder ? "on" : "off",
                  }))
                : []
            }
            onSelect={(order) => {
              if (isHomeProjectSortOrder(order)) void savePreferences({ projectSortOrder: order });
            }}
          />
        </SettingsSection>
        <SettingsSection title={gt`Confirmations`}>
          {CONFIRMATIONS.map((confirmation) => (
            <SettingsSwitchRow
              key={confirmation.key}
              icon={confirmation.icon}
              label={m(confirmation.label)}
              value={preferences?.[confirmation.key] ?? confirmation.byDefault}
              disabled={!preferencesReady}
              onValueChange={(value) => void savePreferences({ [confirmation.key]: value })}
            />
          ))}
        </SettingsSection>
        <WorkingSectionSettings />
        <NewThreadSettingsSection />
      </ScrollView>
    </SettingsScreen>
  );
}
