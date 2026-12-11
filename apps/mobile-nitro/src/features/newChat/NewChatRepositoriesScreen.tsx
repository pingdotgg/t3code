import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { type NewChatDraft, newChatDraftAtom, updateNewChat } from "../../state/newChat.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { useNewChatContext } from "./newChatContext.ts";

function RepositoriesChecklist(props: { readonly draft: NewChatDraft }) {
  const theme = useTheme();
  const m = useMessages();
  const { repositoryChoices: choices, repositorySelection: selection } = useNewChatContext(
    props.draft,
  );
  const selected = new Set(selection.selected);
  const toggle = (path: string) => {
    if (choices === null) return;
    updateNewChat({
      repositories: choices.flatMap((choice) =>
        (choice.repositoryPath === path) !== selected.has(choice.repositoryPath)
          ? [choice.repositoryPath]
          : [],
      ),
    });
  };
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Repositories")) }} />
      {choices === null || choices.length === 0 ? (
        <ListMessage
          icon="folder"
          title={
            choices === null
              ? m(msg("Loading repositories…"))
              : m(msg("This project tracks no repositories"))
          }
        />
      ) : (
        <ScrollPage gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
          <Text key="hint" fontSize={13} color={theme.secondary} numberOfLines={0}>
            {selection.needsChoice
              ? m(msg("Choose the repositories this thread works on."))
              : m(msg("Each gets its own worktree on the thread's branch."))}
          </Text>
          <View key="bulk" layout={{ flexDirection: "row", gap: 8 }}>
            <Button
              label={m(msg("Select all"))}
              compact
              disabled={!selection.canSelectAll}
              onPress={() =>
                updateNewChat({ repositories: choices.map((choice) => choice.repositoryPath) })
              }
            />
            <Button
              label={m(msg("Select none"))}
              compact
              disabled={!selection.needsChoice && selected.size === 0}
              onPress={() => updateNewChat({ repositories: [] })}
            />
          </View>
          <GroupedSection key="choices">
            {choices.map((choice) => (
              <GroupedRow
                key={choice.repositoryPath}
                icon="folder"
                title={choice.name}
                {...(choice.relativePath !== undefined && choice.relativePath !== choice.name
                  ? { subtitle: choice.relativePath }
                  : {})}
                accessory={
                  <Icon
                    name={selected.has(choice.repositoryPath) ? "checkmark.circle.fill" : "circle"}
                    size={22}
                    color={selected.has(choice.repositoryPath) ? theme.primary : theme.iconMuted}
                  />
                }
                disabled={!selection.canSelectMore && !selected.has(choice.repositoryPath)}
                onPress={() => toggle(choice.repositoryPath)}
              />
            ))}
          </GroupedSection>
        </ScrollPage>
      )}
    </View>
  );
}

/** apps/mobile's NewTaskRepositories checklist: the tracked repositories a new worktree takes. */
export function NewChatRepositoriesScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <RepositoriesChecklist draft={draft} />;
}
