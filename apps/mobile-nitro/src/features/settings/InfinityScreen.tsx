// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { useAtomValue } from "@effect/atom-react";
import {
  addInfinityThreadPane,
  deleteInfinityDesktop,
  infinityOverview,
  loadInfinityLayout,
  removeInfinityPane,
  saveDesktopName,
  setActiveInfinityDesktop,
  type InfinityLayoutState,
} from "@t3tools/client-runtime/infinityStore";
import { msg } from "gt-i18n";
import { useState } from "react";
import { View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, prompt } from "../../ui/uikit.ts";
import { FieldRow } from "./controls.tsx";

export function InfinityScreen() {
  const m = useMessages();
  const theme = useTheme();
  const raw = useAtomValue(preferencesAtom, (p) => p.infinityLayout);
  const save = (next: InfinityLayoutState) =>
    void savePreferences({ infinityLayout: JSON.stringify(next) });
  const state = loadInfinityLayout(raw, m(msg("Desktop 1")));
  const [query, setQuery] = useState("");
  const { desktop, pinned, candidates } = infinityOverview(
    state,
    useAtomValue(environmentThreadShells.visibleThreadShellsAtom),
    query,
    useAtomValue(environmentPresentations.presentationsAtom),
  );
  const name = async (rename: boolean) => {
    const value = await prompt({
      title: rename ? m(msg("Rename desktop")) : m(msg("New desktop")),
      message: m(msg("Desktop name")),
      initialValue: rename ? desktop.name : "",
      confirmText: m(msg("Save")),
    });
    if (value) save(saveDesktopName(state, value, rename));
  };
  const remove = async () => {
    if (
      await confirmAlert({
        title: m(msg("Delete desktop?")),
        message: m(msg("Your threads will be kept.")),
        confirmTitle: m(msg("Delete")),
        destructive: true,
      })
    )
      save(deleteInfinityDesktop(state, desktop.id));
  };
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Spatial Canvas")) }} />
      <ScrollPage gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        <GroupedSection title={m(msg("Desktops"))}>
          {state.desktops.map((d) => (
            <GroupedRow
              key={d.id}
              icon={d.id === desktop.id ? "checkmark" : "square.on.square"}
              title={d.name}
              detail={String(d.panes.length)}
              onPress={() => save(setActiveInfinityDesktop(state, d.id))}
            />
          ))}
          <GroupedRow icon="plus" title={m(msg("New desktop"))} onPress={() => void name(false)} />
          <GroupedRow
            icon="pencil"
            title={m(msg("Rename desktop"))}
            onPress={() => void name(true)}
          />
          {state.desktops.length > 1 && (
            <GroupedRow
              icon="trash"
              title={m(msg("Delete desktop"))}
              onPress={() => void remove()}
            />
          )}
        </GroupedSection>
        {pinned.length > 0 && (
          <GroupedSection title={desktop.name}>
            {pinned.map(({ id, thread }) => (
              <View key={id}>
                {thread && (
                  <GroupedRow
                    icon="text.bubble"
                    title={thread.title || m(msg("Untitled thread"))}
                    subtitle={[thread.host, m(thread.status)].filter(Boolean).join(" · ")}
                    chevron
                    onPress={() => openAppLink({ kind: "thread", ...thread.ref })}
                  />
                )}
                <GroupedRow
                  icon="pin.slash"
                  title={thread ? m(msg("Unpin thread")) : m(msg("Unpin unavailable thread"))}
                  onPress={() => save(removeInfinityPane(state, desktop.id, id))}
                />
              </View>
            ))}
          </GroupedSection>
        )}
        <GroupedSection title={m(msg("Pin a thread"))}>
          <FieldRow placeholder={m(msg("Search threads"))} defaultValue="" onChange={setQuery} />
          {candidates.map((thread) => (
            <GroupedRow
              key={thread.id}
              icon="plus"
              title={thread.title || m(msg("Untitled thread"))}
              subtitle={[thread.host, m(thread.status)].filter(Boolean).join(" · ")}
              onPress={() => save(addInfinityThreadPane(state, desktop.id, thread.id).state)}
            />
          ))}
        </GroupedSection>
      </ScrollPage>
    </View>
  );
}
