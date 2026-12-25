import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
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

const FLAG_READY = 1 << 0;
const FLAG_BORING_SIDEBAR = 1 << 1;
const FLAG_BORING_SIDEBAR_MULTILINE = 1 << 2;
const FLAG_WORKING_SHELF = 1 << 3;

function selectThreadListFlags(preferences: Atom.Type<typeof mobilePreferencesAtom>): number {
  if (!AsyncResult.isSuccess(preferences)) return 0;
  return (
    FLAG_READY |
    (preferences.value.boringSidebarEnabled === true ? FLAG_BORING_SIDEBAR : 0) |
    (preferences.value.boringSidebarMultilineRows === true ? FLAG_BORING_SIDEBAR_MULTILINE : 0) |
    (preferences.value.workingShelfEnabled !== false ? FLAG_WORKING_SHELF : 0)
  );
}

const FLAT_SKETCH_ROWS = [
  {
    key: "first",
    active: true,
    titleStyle: { width: "78%" } as const,
    detailStyle: { width: "48%" } as const,
  },
  {
    key: "second",
    active: false,
    titleStyle: { width: "64%" } as const,
    detailStyle: { width: "40%" } as const,
  },
  {
    key: "third",
    active: false,
    titleStyle: { width: "84%" } as const,
    detailStyle: { width: "52%" } as const,
  },
] as const;

const FOLDER_SKETCH_GROUPS = [
  {
    key: "first",
    active: true,
    nameStyle: { width: "46%" } as const,
    rowStyles: [{ width: "80%" }, { width: "62%" }] as const,
  },
  {
    key: "second",
    active: false,
    nameStyle: { width: "38%" } as const,
    rowStyles: [{ width: "74%" }] as const,
  },
] as const;

function FlatListSketch() {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="flex-1 justify-center gap-1.5 rounded-xl bg-screen p-2"
    >
      {FLAT_SKETCH_ROWS.map((row) => (
        <View
          key={row.key}
          className="flex-row items-center gap-1.5 rounded-md bg-subtle px-2 py-1.5"
        >
          <View
            className={cn(
              "size-2 rounded-full",
              row.active ? "bg-primary" : "bg-foreground-tertiary",
            )}
          />
          <View className="flex-1 gap-1">
            <View className="h-1 rounded-sm bg-foreground-secondary" style={row.titleStyle} />
            <View className="h-1 rounded-sm bg-foreground-tertiary" style={row.detailStyle} />
          </View>
        </View>
      ))}
    </View>
  );
}

function ProjectFoldersSketch() {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="flex-1 justify-center gap-1.5 rounded-xl bg-screen p-2"
    >
      {FOLDER_SKETCH_GROUPS.map((folder) => (
        <View key={folder.key} className="gap-1">
          <View className="flex-row items-center gap-1 px-1">
            <View
              className={cn(
                "size-2 rounded-[2px]",
                folder.active ? "bg-primary" : "bg-foreground-secondary",
              )}
            />
            <View className="h-1.5 rounded-sm bg-foreground-secondary" style={folder.nameStyle} />
            <View className="flex-1" />
            <SymbolView
              name="chevron.down"
              size={8}
              tintColorClassName="accent-foreground-tertiary"
              type="monochrome"
            />
          </View>
          <View className="ms-2.5 gap-1">
            {folder.rowStyles.map((rowStyle) => (
              <View key={rowStyle.width} className="rounded-md bg-subtle px-2 py-1">
                <View className="h-1 rounded-sm bg-foreground-secondary" style={rowStyle} />
              </View>
            ))}
          </View>
        </View>
      ))}
    </View>
  );
}

const FLAT_LIST_SKETCH = <FlatListSketch />;
const PROJECT_FOLDERS_SKETCH = <ProjectFoldersSketch />;

function ThreadListStyleChoice({
  label,
  picture,
  selected,
  disabled,
  onPress,
}: {
  readonly label: string;
  readonly picture: ReactNode;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ checked: selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      className={cn(
        "flex-1 justify-between gap-3 rounded-[24px] p-3 active:opacity-70",
        selected ? "border-2 border-primary bg-subtle" : "border border-border bg-grouped-card",
        disabled && "opacity-50",
      )}
    >
      {picture}
      <View className="flex-row items-center gap-2 px-0.5">
        {selected ? (
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="size-5 shrink-0 items-center justify-center rounded-full bg-primary"
          >
            <SymbolView name="checkmark" size={12} tintColorClassName="accent-primary-foreground" />
          </View>
        ) : (
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="size-5 shrink-0 rounded-full border-[1.5px] border-foreground-tertiary"
          />
        )}
        <Text
          className={cn(
            "shrink text-sm",
            selected ? "font-t3-bold text-foreground" : "font-t3-medium text-foreground-muted",
          )}
        >
          {label}
        </Text>
      </View>
    </Pressable>
  );
}

export function ThreadListAppearanceSection() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const flags = useAtomValue(mobilePreferencesAtom, selectThreadListFlags);
  const ready = (flags & FLAG_READY) !== 0;
  const boringSidebarEnabled = (flags & FLAG_BORING_SIDEBAR) !== 0;
  const boringSidebarMultilineRows = (flags & FLAG_BORING_SIDEBAR_MULTILINE) !== 0;
  const workingShelfEnabled = (flags & FLAG_WORKING_SHELF) !== 0;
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
          <ThreadListStyleChoice
            label={gt`Flat list`}
            picture={FLAT_LIST_SKETCH}
            selected={!boringSidebarEnabled}
            disabled={!ready}
            onPress={() => void savePreferences({ boringSidebarEnabled: false })}
          />
          <ThreadListStyleChoice
            label={gt`Project folders`}
            picture={PROJECT_FOLDERS_SKETCH}
            selected={boringSidebarEnabled}
            disabled={!ready}
            onPress={() => void savePreferences({ boringSidebarEnabled: true })}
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
