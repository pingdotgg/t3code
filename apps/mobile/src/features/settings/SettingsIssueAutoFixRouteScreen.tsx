import { useNavigation, useIsFocused, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  Management,
  TestMatches,
} from "../../../../mobile-nitro/src/features/issueAutoFix/Management";
import { RuleEditor } from "../../../../mobile-nitro/src/features/issueAutoFix/RuleEditor";
import type {
  Controls,
  EditorParams,
  TestParams,
} from "../../../../mobile-nitro/src/features/issueAutoFix/controls";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useAppForeground } from "../../lib/appState";
import { appAtomRegistry } from "../../state/atom-registry";
import { Sheet } from "../../components/ui/Sheet";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import { issueAutoFix } from "../../state/server";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { pushSettingsPage } from "./settings-navigation";

export const issueAutoFixControls: Controls = {
  Config({ environmentId, children }) {
    return children(useEnvironmentServerConfig(environmentId));
  },
  Confirmation: ({ title, close, children }) => (
    <Sheet title={title} onClose={close} fullHeight>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 p-4"
      >
        {children}
      </ScreenScrollView>
    </Sheet>
  ),
  Page({ children }) {
    const insets = useSafeAreaInsets();
    return (
      <ScreenScrollView
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        keyboardDismissMode="on-drag"
      >
        {children}
      </ScreenScrollView>
    );
  },
  Section: SettingsSection,
  Card: ({ children }) => <View className="gap-3 p-4">{children}</View>,
  Actions: ({ children }) => (
    <View className="flex-row flex-wrap items-center gap-2">{children}</View>
  ),
  Badge: ({ children }) => (
    <View className="max-w-full self-start rounded-2xl bg-subtle-strong px-3 py-1">
      <Text textRole="footnote" className="font-t3-medium text-foreground">
        {children}
      </Text>
    </View>
  ),
  Note: ({ children, tone }) => (
    <Text
      textRole="footnote"
      className={tone === "danger" ? "text-danger-foreground" : "text-foreground-muted"}
    >
      {children}
    </Text>
  ),
  Title: ({ children, onPress }) =>
    onPress ? (
      <Pressable
        accessibilityRole="link"
        className="min-h-12 justify-center active:opacity-70"
        onPress={onPress}
      >
        <Text className="font-t3-medium text-primary-text">{children}</Text>
      </Pressable>
    ) : (
      <Text className="font-t3-medium text-foreground">{children}</Text>
    ),
  Button,
  Toggle: ({ title, value, onChange, disabled }) => (
    <View className="min-h-14 flex-row items-center gap-3 px-4 py-2">
      <Text className="flex-1 text-foreground">{title}</Text>
      <ThemedSwitch
        accessibilityLabel={title}
        value={value}
        onValueChange={onChange}
        disabled={disabled}
      />
    </View>
  ),
  Field: ({ label, value, onChange, kind }) => (
    <View className="gap-1 px-4 py-2">
      <Text textRole="footnote" className="text-foreground-muted">
        {label}
      </Text>
      <TextInput
        accessibilityLabel={label}
        autoCorrect={false}
        autoCapitalize="none"
        value={value}
        onChangeText={onChange}
        keyboardType={
          kind === "integer" ? "number-pad" : kind === "decimal" ? "decimal-pad" : "default"
        }
        multiline={kind === "multiline"}
        textAlignVertical={kind === "multiline" ? "top" : "center"}
        className={
          kind === "multiline"
            ? "min-h-28 font-sans text-base text-foreground"
            : "min-h-12 font-sans text-base text-foreground"
        }
      />
    </View>
  ),
  Picker: ({ options, ...props }) => (
    <SettingsSelectRow
      {...props}
      actions={options.map(({ id, title, selected }) => ({
        id,
        title,
        state: selected ? "on" : "off",
      }))}
    />
  ),
};
function useScreenProps() {
  const { availableTargets } = useSettingsEnvironmentFilter();
  return {
    m: useMessages(),
    ui: issueAutoFixControls,
    projects: useProjects(),
    targets: availableTargets,
    registry: appAtomRegistry,
    commands: issueAutoFix,
  };
}

export function SettingsIssueAutoFixRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const select = useSelectWorkspaceDetail();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  return (
    <SettingsScreen title={gt`Issue Auto-Fix`}>
      <Management
        {...useScreenProps()}
        focused={focused && foreground}
        edit={(params) => pushSettingsPage(navigation, "SettingsIssueAutoFixEditor", params)}
        test={(params) => pushSettingsPage(navigation, "SettingsIssueAutoFixTest", params)}
        thread={(environmentId, threadId) =>
          select({ name: "Thread", params: { environmentId, threadId } })
        }
        pullRequest={(environmentId, pr) =>
          select({ name: "PullRequest", params: { ...pr, environmentId } })
        }
        confirmDelete={(message, onConfirm) =>
          void Dialog.confirm({
            title: gt`Delete rule?`,
            message,
            confirmText: gt`Delete`,
            destructive: true,
            onConfirm,
          })
        }
        alert={Dialog.alert}
      />
    </SettingsScreen>
  );
}
export function SettingsIssueAutoFixEditorRouteScreen({ route }: StaticScreenProps<EditorParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <SettingsScreen title={route.params.rule ? gt`Edit rule` : gt`New rule`}>
      <RuleEditor
        {...useScreenProps()}
        {...route.params}
        close={() => {
          if (navigation.isFocused()) navigation.goBack();
        }}
      />
    </SettingsScreen>
  );
}
export function SettingsIssueAutoFixTestRouteScreen({ route }: StaticScreenProps<TestParams>) {
  const gt = useGT();
  return (
    <SettingsScreen title={gt`Test match`}>
      <TestMatches {...useScreenProps()} {...route.params} />
    </SettingsScreen>
  );
}
