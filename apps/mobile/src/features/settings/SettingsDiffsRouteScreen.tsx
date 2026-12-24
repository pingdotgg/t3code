import { useAtomValue } from "@effect/atom-react";
import { DIFF_COLOR_SCHEMES, diffColorOverrides } from "@t3tools/client-runtime/diff-colors";
import type { DiffColorScheme } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import {
  diffColorSchemeAtom,
  diffFilesCollapsedAtom,
  diffIgnoreWhitespaceAtom,
} from "../../state/diff-preferences";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

function DiffColorSwatch({ scheme }: { readonly scheme: DiffColorScheme }) {
  const { themeAppearance } = useAppearancePreferences();
  const colors = diffColorOverrides(scheme, themeAppearance);
  return (
    <View className="flex-row gap-1">
      <View
        className="size-2.5 rounded-full bg-danger-foreground"
        style={colors && { backgroundColor: colors.deleteText }}
      />
      <View
        className="size-2.5 rounded-full bg-adaptive-emerald-600-400"
        style={colors && { backgroundColor: colors.addText }}
      />
    </View>
  );
}

/** How this device shows the changes of a thread or a pull request. */
export function SettingsDiffsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const loaded = AsyncResult.isSuccess(useAtomValue(mobilePreferencesAtom));
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const ignoreWhitespace = useAtomValue(diffIgnoreWhitespaceAtom);
  const filesCollapsed = useAtomValue(diffFilesCollapsedAtom);
  const colorScheme = useAtomValue(diffColorSchemeAtom);
  return (
    <SettingsScreen title={gt`Diffs`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection>
          <SettingsSwitchRow
            icon="text.word.spacing"
            label={gt`Ignore whitespace`}
            value={ignoreWhitespace}
            disabled={!loaded}
            onValueChange={(diffIgnoreWhitespace) => void savePreferences({ diffIgnoreWhitespace })}
          />
          <SettingsSwitchRow
            icon="arrow.down.right.and.arrow.up.left"
            label={gt`Collapse files`}
            value={filesCollapsed}
            disabled={!loaded}
            onValueChange={(diffFilesCollapsed) => void savePreferences({ diffFilesCollapsed })}
          />
        </SettingsSection>
        <SettingsSection title={gt`Diff colors`}>
          {DIFF_COLOR_SCHEMES.map(({ scheme, label }, index) => (
            <ListChoiceRow
              key={scheme}
              label={m(label)}
              leading={<DiffColorSwatch scheme={scheme} />}
              selected={loaded && scheme === colorScheme}
              separated={index > 0}
              disabled={!loaded}
              onPress={() => void savePreferences({ diffColorScheme: scheme })}
            />
          ))}
        </SettingsSection>
      </ScreenScrollView>
    </SettingsScreen>
  );
}
