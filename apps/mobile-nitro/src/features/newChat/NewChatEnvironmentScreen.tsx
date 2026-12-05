import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { type NewChatDraft, newChatDraftAtom, updateNewChat } from "../../state/newChat.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../home/ThreadListRow.tsx";
import { environmentStatusText, phaseColor } from "../settings/environmentStatus.ts";
import { useNewChatContext } from "./newChatContext.ts";

function EnvironmentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const presentation = useAtomValue(environmentPresentations.presentationAtom(props.environmentId));
  const connection = presentation?.connection;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 64,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 12,
        paddingBottom: 12,
      }}
    >
      <Icon
        name={
          ENVIRONMENT_MACHINE_SYMBOLS[
            resolveEnvironmentMachineKind(presentation?.serverConfig ?? null)
          ]
        }
        size={20}
        color={theme.iconMuted}
      />
      <View layout={{ flex: 1, gap: 4 }}>
        <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
          {props.title}
        </Text>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            layout={{ width: 6, height: 6 }}
            style={{
              background: phaseColor(theme, connection?.phase ?? "offline"),
              cornerRadius: 3,
            }}
          />
          <Text fontSize={12} color={theme.muted} numberOfLines={2} layout={{ flexShrink: 1 }}>
            {connection === undefined ? m(msg("Offline")) : environmentStatusText(connection, m)}
          </Text>
        </View>
      </View>
      {props.selected ? <Icon name="checkmark" size={16} color={theme.foreground} /> : null}
    </Pressable>
  );
}

function EnvironmentPicker(props: { readonly draft: NewChatDraft }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const { targets, allProjects, environmentId, project } = useNewChatContext(props.draft);
  const select = (chosen: EnvironmentId) => {
    if (chosen !== environmentId) {
      // The same project on the other machine, matched by title as apps/mobile falls back to.
      const match = allProjects.find(
        (entry) => entry.environmentId === chosen && entry.title === project?.title,
      );
      updateNewChat({
        environmentId: chosen,
        projectId: match?.id ?? null,
        baseBranch: null,
        repositories: null,
      });
    }
    navigation.goBack();
  };
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Environment")) }} />
      <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        <GroupedSection key="environments">
          {targets.map((target) => (
            <EnvironmentRow
              key={target.environmentId}
              environmentId={target.environmentId}
              title={target.label}
              selected={target.environmentId === environmentId}
              onPress={() => select(target.environmentId)}
            />
          ))}
        </GroupedSection>
      </ScrollPage>
    </View>
  );
}

/** apps/mobile's NewTaskEnvironment picker: each enabled environment with its connection status. */
export function NewChatEnvironmentScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <EnvironmentPicker draft={draft} />;
}
