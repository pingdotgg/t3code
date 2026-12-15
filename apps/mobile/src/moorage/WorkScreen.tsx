/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { LegendList } from "@legendapp/list/react-native";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import {
  findWorkScope,
  isOpenWork,
  type Milestone,
  type ProjectEntry,
  type WorkRow,
} from "@t3tools/client-runtime/moorage-sample-work";
import { useState } from "react";
import { Keyboard, Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../components/ui/AppBar";
import { Chip } from "../components/ui/Chip";
import { EmptyState } from "../components/ui/EmptyState";
import { ScreenContent } from "../components/ui/ScreenContent";
import { useContentTopInset } from "../components/ui/useBarInset";
import { WorkspaceConnectionTitle } from "../features/home/WorkspaceConnectionTitle";
import { useSelectWorkspaceDetail } from "../features/layout/workspace/useSelectWorkspaceDetail";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../features/layout/workspace/WorkspaceTabsContext";
import { openSettings } from "../features/settings/settings-navigation";
import { useHardwareBack } from "../lib/backHandler";
import { NativeScrollView } from "../native/NativeScrollViewMarker";
import { useProducts } from "./products";
import { MilestoneRowView, WorkRowView } from "./WorkRows";
import { WorkTitle } from "./WorkTitle";
import { useWorkScope, workInScope } from "./work";

const STATES = [
  { key: "all", label: "All open" },
  { key: "accepted", label: "Ready" },
  { key: "in_progress", label: "In progress" },
  { key: "proposed", label: "Proposed" },
] as const;

/** The item open beside the list on a tablet, as `slug:number`. */
function openItemKey(state: {
  readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object }>;
}) {
  const params = state.routes.findLast((route) => route.name === "WorkItem")?.params as
    | { readonly slug: string; readonly number: number }
    | undefined;
  return params ? `${params.slug}:${params.number}` : null;
}

type Entry =
  | { readonly key: string; readonly project: ProjectEntry; readonly row: WorkRow }
  | {
      readonly key: string;
      readonly project: ProjectEntry;
      readonly milestone: Milestone;
      readonly members: ReadonlyArray<WorkRow>;
    };

/**
 * The Work tab. A phone has no left side, so the web's left-side choices sit above the list: the
 * Project in the title, then Items or Milestones, then the state.
 */
export function WorkScreen({ sidebar = false }: { readonly sidebar?: boolean }) {
  const navigation = useNavigation();
  const workspace = useWorkspaceTabControls()!;
  const tab = useWorkspaceTabsSelector((state) => state.tabs.work)!;
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const selectDetail = useSelectWorkspaceDetail();
  const [scope, setScope] = useWorkScope();
  const openItem = useNavigationState(openItemKey);
  const [state, setState] = useState<(typeof STATES)[number]["key"]>("all");
  const { products, loading } = useProducts();
  const work = workInScope(products, scope.slug);
  const showProject = findWorkScope(products, scope.slug)?.project == null;
  const open = work.rows.filter((entry) => isOpenWork(entry.row));
  const searching = tab.searchMode !== "resting";
  const query = searching ? tab.query.trim().toLowerCase() : "";
  const closeSearch = () => {
    Keyboard.dismiss();
    workspace.dispatch({ type: "cancel", tab: "work" });
  };
  useHardwareBack(searching && workspace.isTabActive("work"), () => {
    closeSearch();
    return true;
  });

  const entries: ReadonlyArray<Entry> =
    scope.view === "milestones"
      ? work.milestones
          .filter((entry) => entry.milestone.title.toLowerCase().includes(query))
          .map((entry) => ({ key: `${entry.project.slug}:${entry.milestone.key}`, ...entry }))
      : open
          .filter(
            ({ row }) =>
              (state === "all" || row.state === state) &&
              (String(row.number).startsWith(query) || row.title.toLowerCase().includes(query)),
          )
          .map((entry) => ({ key: `${entry.project.slug}:${entry.row.number}`, ...entry }));

  const list = (
    <LegendList
      key={`${scope.slug}:${scope.view}`}
      data={entries}
      extraData={openItem}
      keyExtractor={(entry) => entry.key}
      estimatedItemSize={84}
      recycleItems
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      renderScrollComponent={Platform.OS === "ios" ? NativeScrollView : undefined}
      contentInset={Platform.OS === "ios" ? { top: contentTopInset } : undefined}
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, workspace.bottomClearance) }}
      ListHeaderComponent={
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{
            paddingHorizontal: sidebar ? 20 : 12,
            paddingTop: 12,
            paddingBottom: 8,
            gap: 8,
            alignItems: "center",
          }}
        >
          <Chip
            label="Items"
            selected={scope.view === "items"}
            onPress={() => setScope({ ...scope, view: "items" })}
          />
          <Chip
            label="Milestones"
            selected={scope.view === "milestones"}
            onPress={() => setScope({ ...scope, view: "milestones" })}
          />
          {scope.view === "items" ? (
            <>
              <View className="mx-1 h-5 w-px bg-border" />
              {STATES.map((entry) => (
                <Chip
                  key={entry.key}
                  label={`${entry.label} ${entry.key === "all" ? open.length : open.filter(({ row }) => row.state === entry.key).length}`}
                  selected={state === entry.key}
                  onPress={() => setState(entry.key)}
                />
              ))}
            </>
          ) : null}
        </ScrollView>
      }
      ListEmptyComponent={
        // Until the server's list is read, nothing: never "Nothing here" for a moment.
        loading ? null : (
          <View className="px-8 pt-16">
            <EmptyState
              title={scope.view === "milestones" ? "No open Milestones" : "Nothing here"}
              detail={query ? "Nothing matches your search." : "There is none yet."}
              variant="plain"
            />
          </View>
        )
      }
      renderItem={({ item }) =>
        "row" in item ? (
          <WorkRowView
            row={item.row}
            projectName={showProject ? item.project.name : undefined}
            sidebar={sidebar}
            selected={sidebar && openItem === item.key}
            onPress={() => {
              Keyboard.dismiss();
              selectDetail({
                name: "WorkItem",
                params: { slug: item.project.slug, number: item.row.number },
              });
            }}
          />
        ) : (
          <MilestoneRowView
            milestone={item.milestone}
            projectName={showProject ? item.project.name : undefined}
            members={item.members}
            onPress={() =>
              selectDetail({
                name: "Milestone",
                params: { slug: item.project.slug, milestone: item.milestone.key },
              })
            }
          />
        )
      }
    />
  );

  if (Platform.OS === "ios")
    return <View className={sidebar ? "flex-1 bg-drawer" : "flex-1 bg-screen"}>{list}</View>;
  return (
    <View className="flex-1 bg-header">
      <AppBar
        title="Work"
        titleContent={
          <WorkspaceConnectionTitle
            grow
            onPress={() => openSettings(navigation, "SettingsEnvironments")}
            brand={<WorkTitle />}
          />
        }
        search={{
          value: tab.query,
          onChangeText: (next) => workspace.dispatch({ type: "query", tab: "work", query: next }),
          placeholder: scope.view === "milestones" ? "Search Milestones" : "Number or title",
          active: searching,
          onOpen: () => workspace.dispatch({ type: "search", tab: "work" }),
          onClose: closeSearch,
        }}
      />
      <ScreenContent {...(sidebar ? { insetHorizontal: true } : {})}>{list}</ScreenContent>
    </View>
  );
}
