import { useAtomValue } from "@effect/atom-react";
import {
  pullRequestViewMatches,
  type PullRequestSavedView,
  type PullRequestSavedViewScope,
} from "@t3tools/client-runtime/pull-request-list";
import { savedViewNameError } from "@t3tools/client-runtime/saved-views";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";
import { Text, TextInput, View } from "react-nitro-renderer";

import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { FilterMenuChip } from "../../ui/MenuChips.tsx";
import type { NavigationFilter } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";

function persistViews(
  transform: (views: ReadonlyArray<PullRequestSavedView>) => ReadonlyArray<PullRequestSavedView>,
) {
  return savePreferences({
    pullRequestSavedViews: transform(readPreferences().pullRequestSavedViews),
  });
}

/** apps/mobile's SavedViewsMenu for pull requests: apply, save, update, rename and delete views. */
export function PullRequestSavedViewsChip(props: {
  readonly scope: PullRequestSavedViewScope;
  readonly suggestedName: string;
  readonly onApply: (view: PullRequestSavedView) => void;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const views = useAtomValue(preferencesAtom).pullRequestSavedViews;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedView =
    views.find((view) => view.id === selectedId) ??
    views.find((view) => pullRequestViewMatches(view, props.scope));
  const modified = selectedView !== undefined && !pullRequestViewMatches(selectedView, props.scope);
  const items: NavigationFilter[] = [
    ...views.map((view) => ({
      id: `apply:${view.id}`,
      title: view.name,
      group: "Views",
      on: selectedView?.id === view.id && !modified,
    })),
    { id: "save", title: "Save current view…", group: "", on: false },
    ...(selectedView
      ? [
          ...(modified ? [{ id: "update", title: "Update saved view", group: "", on: false }] : []),
          { id: "rename", title: "Rename view…", group: "", on: false },
          { id: "delete", title: "Delete view", group: "", on: false },
        ]
      : []),
  ];
  return (
    <FilterMenuChip
      label={selectedView ? `${selectedView.name}${modified ? " *" : ""}` : "Views"}
      active={selectedView !== undefined}
      accessibilityTitle="Saved pull request views"
      items={items}
      onSelect={(id) => {
        const view = views.find((item) => `apply:${item.id}` === id);
        if (view) {
          setSelectedId(view.id);
          props.onApply(view);
        } else if (id === "save")
          navigation.push("PullRequestSavedView", {
            scope: props.scope,
            initialName: props.suggestedName,
          });
        else if (id === "rename" && selectedView)
          navigation.push("PullRequestSavedView", {
            scope: props.scope,
            initialName: selectedView.name,
            viewId: selectedView.id,
          });
        else if (id === "update" && selectedView)
          void persistViews((current) =>
            current.map((item) =>
              item.id === selectedView.id ? { ...item, ...props.scope } : item,
            ),
          );
        else if (id === "delete" && selectedView) {
          setSelectedId(null);
          void persistViews((current) => current.filter((item) => item.id !== selectedView.id));
        }
      }}
    />
  );
}

/** Names a new view of the list's current scope, or renames `viewId`; the RN app's text prompt. */
export function PullRequestSavedViewScreen() {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequestSavedView"];
  const [name, setName] = useState(params.initialName);
  const [error, setError] = useState<string | null>(null);
  const save = () => {
    const views = readPreferences().pullRequestSavedViews;
    const failure = savedViewNameError(name, views, params.viewId);
    if (failure) {
      setError(failure);
      return;
    }
    dismissKeyboard();
    const trimmed = name.trim();
    void persistViews((current) =>
      params.viewId
        ? current.map((item) => (item.id === params.viewId ? { ...item, name: trimmed } : item))
        : [...current, { ...params.scope, id: randomUUID(), name: trimmed }],
    );
    navigation.goBack();
  };
  const canSave = name.trim() !== "";
  return (
    <ScrollPage
      gap={16}
      paddingTop={24}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.screen}
    >
      <View
        style={{ background: theme.groupedCard, cornerRadius: 16 }}
        layout={{ paddingLeft: 16, paddingRight: 16 }}
      >
        <TextInput
          defaultValue={params.initialName}
          placeholder="View name"
          onTextChanged={(change) => {
            setName(change.text);
            setError(null);
          }}
          layout={{ height: 52 }}
        />
      </View>
      <Pressable
        onPress={() => {
          if (canSave) save();
        }}
        layout={{ height: 52, justifyContent: "center", alignItems: "center" }}
        style={{ background: canSave ? theme.primary : theme.groupedCard, cornerRadius: 26 }}
      >
        <Text
          fontSize={17}
          fontWeight="semibold"
          color={canSave ? theme.primaryForeground : theme.tertiary}
        >
          Save
        </Text>
      </Pressable>
      {error === null ? null : (
        <Text fontSize={14} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      )}
    </ScrollPage>
  );
}
