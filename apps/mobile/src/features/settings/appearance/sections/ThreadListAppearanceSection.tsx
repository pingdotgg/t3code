import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../../components/ui/AppText";
import { cn } from "../../../../lib/cn";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../../../state/preferences";
import { useAtomCommand } from "../../../../state/use-atom-command";
import { SettingsRow } from "../../components/SettingsRow";
import { SettingsSection } from "../../components/SettingsSection";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";

const FLAT_ROWS = [
  { active: true, title: "78%" as const, detail: "48%" as const },
  { active: false, title: "64%" as const, detail: "40%" as const },
  { active: false, title: "84%" as const, detail: "52%" as const },
];

const FOLDER_GROUPS = [
  { active: true, name: "46%" as const, rows: ["80%" as const, "62%" as const] },
  { active: false, name: "38%" as const, rows: ["74%" as const] },
];

function ListStyleChoice(props: {
  readonly label: string;
  readonly picture: ReactNode;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "flex-1 justify-between gap-3 rounded-[24px] p-3 active:opacity-70",
        props.selected
          ? "border-2 border-primary bg-subtle"
          : "border border-border bg-grouped-card",
        props.disabled && "opacity-50",
      )}
    >
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="flex-1 justify-center gap-1.5 rounded-xl bg-screen p-2"
      >
        {props.picture}
      </View>
      <View className="flex-row items-center gap-2 px-0.5">
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className={cn(
            "size-5 shrink-0 items-center justify-center rounded-full",
            props.selected ? "bg-primary" : "border-[1.5px] border-foreground-tertiary",
          )}
        >
          {props.selected ? (
            <SymbolView name="checkmark" size={12} tintColorClassName="accent-primary-foreground" />
          ) : null}
        </View>
        <Text
          className={cn(
            "shrink text-sm",
            props.selected
              ? "font-t3-bold text-foreground"
              : "font-t3-medium text-foreground-muted",
          )}
        >
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}

export function ThreadListAppearanceSection() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const ready = AsyncResult.isSuccess(preferences);
  const boringSidebarEnabled = ready && preferences.value.boringSidebarEnabled === true;
  const boringSidebarMultilineRows = ready && preferences.value.boringSidebarMultilineRows === true;
  const workingShelfEnabled = !ready || preferences.value.workingShelfEnabled !== false;
  const threadListLabel = gt`Thread list`;

  return (
    <View className="gap-3">
      <View className="gap-2">
        <Text
          accessibilityRole="header"
          className="px-2 text-sm font-t3-medium text-foreground-muted"
        >
          {threadListLabel}
        </Text>
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel={threadListLabel}
          className="flex-row gap-2.5"
        >
          <ListStyleChoice
            label={gt`Flat list`}
            selected={!boringSidebarEnabled}
            disabled={!ready}
            onPress={() => void savePreferences({ boringSidebarEnabled: false })}
            picture={FLAT_ROWS.map((row) => (
              <View
                key={row.title}
                className="flex-row items-center gap-1.5 rounded-md bg-subtle px-2 py-1.5"
              >
                <View
                  className={cn(
                    "size-2 rounded-full",
                    row.active ? "bg-primary" : "bg-foreground-tertiary",
                  )}
                />
                <View className="flex-1 gap-1">
                  <View
                    className="h-1 rounded-sm bg-foreground-secondary"
                    style={{ width: row.title }}
                  />
                  <View
                    className="h-1 rounded-sm bg-foreground-tertiary"
                    style={{ width: row.detail }}
                  />
                </View>
              </View>
            ))}
          />
          <ListStyleChoice
            label={gt`Project folders`}
            selected={boringSidebarEnabled}
            disabled={!ready}
            onPress={() => void savePreferences({ boringSidebarEnabled: true })}
            picture={FOLDER_GROUPS.map((folder) => (
              <View key={folder.name} className="gap-1">
                <View className="flex-row items-center gap-1 px-1">
                  <View
                    className={cn(
                      "size-2 rounded-[2px]",
                      folder.active ? "bg-primary" : "bg-foreground-secondary",
                    )}
                  />
                  <View
                    className="h-1.5 rounded-sm bg-foreground-secondary"
                    style={{ width: folder.name }}
                  />
                  <View className="flex-1" />
                  <SymbolView
                    name="chevron.down"
                    size={8}
                    tintColorClassName="accent-foreground-tertiary"
                    type="monochrome"
                  />
                </View>
                <View className="ms-2.5 gap-1">
                  {folder.rows.map((width) => (
                    <View key={width} className="rounded-md bg-subtle px-2 py-1">
                      <View className="h-1 rounded-sm bg-foreground-secondary" style={{ width }} />
                    </View>
                  ))}
                </View>
              </View>
            ))}
          />
        </View>
      </View>
      <SettingsSection>
        {boringSidebarEnabled ? (
          <SettingsSwitchRow
            icon="list.bullet.indent"
            label={gt`Two-line folder rows`}
            subtitle={gt`Show folder threads on two lines: the title, then the items you place in Thread rows.`}
            disabled={!ready}
            value={boringSidebarMultilineRows}
            onValueChange={(value) => void savePreferences({ boringSidebarMultilineRows: value })}
          />
        ) : (
          <SettingsSwitchRow
            icon="bolt.circle"
            label={gt`Working section`}
            subtitle={gt`Group active agent runs into a collapsible Working section.`}
            disabled={!ready}
            value={workingShelfEnabled}
            onValueChange={(value) => void savePreferences({ workingShelfEnabled: value })}
          />
        )}
        <SettingsRow icon="text.alignleft" label={gt`Thread rows`} target="SettingsThreadRows" />
      </SettingsSection>
    </View>
  );
}
