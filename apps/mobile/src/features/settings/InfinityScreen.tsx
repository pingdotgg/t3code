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
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Dialog from "../../components/ui/Dialog";
import { FormField } from "../../components/ui/FormSection";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironments } from "../../state/environments";
import { useVisibleThreadShells } from "../../state/entities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { SettingsScreen } from "./components/SettingsScreen";

export function InfinityScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const select = useSelectWorkspaceDetail();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const write = useAtomCommand(saveMobilePreferences);
  const save = (next: InfinityLayoutState) => void write({ infinityLayout: JSON.stringify(next) });
  const state = loadInfinityLayout(
    preferences._tag === "Success" ? preferences.value.infinityLayout : null,
    gt`Desktop 1`,
  );
  const [query, setQuery] = useState("");
  const { desktop, pinned, candidates } = infinityOverview(
    state,
    useVisibleThreadShells(),
    query,
    useEnvironments().presentationById,
  );
  const name = (rename: boolean) =>
    void Dialog.prompt({
      title: rename ? gt`Rename desktop` : gt`New desktop`,
      initialValue: rename ? desktop.name : "",
      confirmText: gt`Save`,
      onConfirm: (value) => save(saveDesktopName(state, value, rename)),
    });
  return (
    <SettingsScreen title={gt`Spatial Canvas`}>
      <ScreenScrollView
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
      >
        {preferences._tag === "Success" && (
          <>
            <ListSection title={gt`Desktops`}>
              {state.desktops.map((d) => (
                <ListRow
                  key={d.id}
                  icon="square.on.square"
                  label={d.name}
                  detail={String(d.panes.length)}
                  selected={d.id === desktop.id}
                  onPress={() => save(setActiveInfinityDesktop(state, d.id))}
                />
              ))}
              <ListActionRow icon="plus" label={gt`New desktop`} onPress={() => name(false)} />
              <ListActionRow icon="pencil" label={gt`Rename desktop`} onPress={() => name(true)} />
              {state.desktops.length > 1 && (
                <ListActionRow
                  tone="danger"
                  icon="trash"
                  label={gt`Delete desktop`}
                  onPress={() =>
                    void Dialog.confirm({
                      title: gt`Delete desktop?`,
                      message: gt`Your threads will be kept.`,
                      confirmText: gt`Delete`,
                      destructive: true,
                      onConfirm: () => save(deleteInfinityDesktop(state, desktop.id)),
                    })
                  }
                />
              )}
            </ListSection>
            {pinned.length > 0 && (
              <ListSection title={desktop.name}>
                {pinned.map(({ id, thread }) => (
                  <View key={id}>
                    {thread && (
                      <ListRow
                        icon="text.bubble"
                        label={thread.title || gt`Untitled thread`}
                        description={[thread.host, m(thread.status)].filter(Boolean).join(" · ")}
                        onPress={() => select({ name: "Thread", params: { ...thread.ref } })}
                      />
                    )}
                    <ListActionRow
                      icon="pin.slash"
                      label={thread ? gt`Unpin thread` : gt`Unpin unavailable thread`}
                      onPress={() => save(removeInfinityPane(state, desktop.id, id))}
                    />
                  </View>
                ))}
              </ListSection>
            )}
            <ListSection title={gt`Pin a thread`}>
              <View className="p-3">
                <FormField
                  accessibilityLabel={gt`Search threads`}
                  placeholder={gt`Search threads`}
                  value={query}
                  onChangeText={setQuery}
                />
              </View>
              {candidates.map((thread) => (
                <ListActionRow
                  key={thread.id}
                  icon="plus"
                  label={thread.title || gt`Untitled thread`}
                  description={[thread.host, m(thread.status)].filter(Boolean).join(" · ")}
                  onPress={() => save(addInfinityThreadPane(state, desktop.id, thread.id).state)}
                />
              ))}
            </ListSection>
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
