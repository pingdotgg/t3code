import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { useNavigation, useRoute, type StackNavigationProp } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { issueAutoFix, serverEnvironment } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import type { Controls } from "../issueAutoFix/controls.ts";
import { Management, TestMatches } from "../issueAutoFix/Management.tsx";
import { RuleEditor } from "../issueAutoFix/RuleEditor.tsx";
import { FieldRow, Note, SettingsPage, TextBlock, ToggleRow, ValueRow } from "./controls.tsx";
import { settingsTargetsAtom } from "./EnvironmentPicker.tsx";

export const issueAutoFixControls: Controls = {
  Config({ environmentId, children }) {
    return children(useAtomValue(serverEnvironment.configValueAtom(environmentId)));
  },
  Confirmation: ({ children }) => (
    <ScrollView layout={{ height: 380 }} contentInsetAdjustmentBehavior="never">
      <ScrollViewContent layout={{ gap: 12, paddingBottom: 12 }}>{children}</ScrollViewContent>
    </ScrollView>
  ),
  Page: ({ children }) => <SettingsPage lazy>{children}</SettingsPage>,
  Section: GroupedSection,
  Card: ({ children }) => <View layout={{ padding: 16, gap: 12 }}>{children}</View>,
  Actions: ({ children }) => (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      {children}
    </View>
  ),
  Badge({ children }) {
    const theme = useTheme();
    return (
      <View
        layout={{
          alignSelf: "flex-start",
          maxWidth: "100%",
          paddingHorizontal: 12,
          paddingVertical: 5,
        }}
        style={{ background: theme.subtleStrong, cornerRadius: 16 }}
      >
        <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
          {children}
        </Text>
      </View>
    );
  },
  Note,
  Title({ children, onPress }) {
    const theme = useTheme();
    const text = (
      <Text
        fontSize={17}
        fontWeight="medium"
        color={onPress ? theme.primaryText : theme.foreground}
        numberOfLines={0}
      >
        {children}
      </Text>
    );
    return onPress ? (
      <Pressable
        accessibilityTitle={children}
        layout={{ minHeight: 48, justifyContent: "center" }}
        onPress={onPress}
      >
        {text}
      </Pressable>
    ) : (
      text
    );
  },
  Button,
  Toggle: ToggleRow,
  Field({ label, value, onChange, kind }) {
    const theme = useTheme();
    return (
      <View layout={{ paddingTop: 10 }}>
        <Text
          color={theme.secondary}
          fontSize={14}
          numberOfLines={0}
          layout={{ paddingLeft: 18, paddingRight: 18 }}
        >
          {label}
        </Text>
        <FieldRow
          defaultValue={value}
          verbatim
          multiline={kind === "multiline"}
          onChange={onChange}
        />
      </View>
    );
  },
  Picker: ({ label, value, options, onSelect }) =>
    options.length ? (
      <ValueRow
        label={label}
        value={value}
        chevron="menu"
        menu={
          <MenuOverlay
            accessibilityTitle={[label, value].join(", ")}
            items={options.map(({ id, title, selected }) => ({
              id,
              title,
              on: selected,
              group: "choice",
            }))}
            onSelect={onSelect}
          />
        }
      />
    ) : (
      <TextBlock lines={[label, value]} />
    ),
};
function useScreenProps() {
  return {
    m: useMessages(),
    ui: issueAutoFixControls,
    targets: useAtomValue(settingsTargetsAtom),
    projects: useAtomValue(environmentProjects.projectsAtom),
    registry: appAtomRegistry,
    commands: issueAutoFix,
  };
}
export function IssueAutoFixScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const props = useScreenProps();
  const { m } = props;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  return (
    <Management
      {...props}
      focused={focused && foreground}
      edit={(params) => navigation.push("IssueAutoFixEditor", params)}
      test={(params) => navigation.push("IssueAutoFixTest", params)}
      thread={(environmentId, threadId, title, subtitle) =>
        navigation.push("Thread", { environmentId, threadId, title, subtitle })
      }
      pullRequest={(environmentId, pr, title) =>
        navigation.push("PullRequest", { ...pr, environmentId, title })
      }
      confirmDelete={(message, remove) =>
        void confirmAlert({
          title: m(msg("Delete rule?")),
          message,
          confirmTitle: m(msg("Delete")),
          destructive: true,
        }).then((confirmed) => {
          if (confirmed) remove();
        })
      }
      alert={alert}
    />
  );
}
export function IssueAutoFixEditorScreen() {
  const params = useRoute().params as DetailRoutes["IssueAutoFixEditor"];
  const navigation = useNavigation();
  return (
    <RuleEditor
      {...useScreenProps()}
      {...params}
      close={() => {
        if (navigation.isFocused()) navigation.goBack();
      }}
    />
  );
}
export function IssueAutoFixTestScreen() {
  const params = useRoute().params as DetailRoutes["IssueAutoFixTest"];
  return <TestMatches {...useScreenProps()} {...params} />;
}
