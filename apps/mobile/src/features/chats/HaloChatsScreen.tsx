import { useAtomValue } from "@effect/atom-react";
import { CommonActions, useNavigation } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, type TextInputInstance, useWindowDimensions, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { SearchField } from "../../components/ui/SearchField";
import { Toolbar } from "../../components/ui/Toolbar";
import { createNativeHeaderMenu } from "../../components/ui/nativeHeaderMenu.ios";
import type { DrawerOrganization } from "../../persistence/mobile-preferences";
import { useProjects } from "../../state/entities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/adaptive-workspace-context";
import { WorkspaceThreadSidebar } from "../layout/workspace/WorkspaceThreadSidebar";
import {
  WorkspaceTabsContext,
  useWorkspaceTabControls,
} from "../layout/workspace/WorkspaceTabsContext";
import { useBarInset } from "../../components/ui/useBarInset";

const ORGANIZATIONS: ReadonlyArray<DrawerOrganization> = ["priority", "project", "chronological"];
const CHAT_BAR_HEIGHT = 52;

/**
 * Halo's Chat tab on iPhone: every chat, pinned first and grouped by priority, project or date,
 * with a bar at the bottom that starts a new one.
 */
export function HaloChatsScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const { startNewTask, setPrimarySidebarSearchQuery } = useAdaptiveWorkspaceLayout();
  const { primarySidebarSearchQuery } = useWorkspacePaneState();
  const workspace = useWorkspaceTabControls();
  // Hidden for the whole keyboard animation, since the workspace's clearance follows the keyboard.
  const keyboardShown = useKeyboardState((keyboard) => keyboard.height > 0);
  const barInset = useBarInset();
  const { width } = useWindowDimensions();
  const projects = useProjects();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  const organization = saved?.drawerOrganization ?? "project";
  const [expandedProjects, setExpandedProjects] = useState<ReadonlySet<string>>(() => new Set());
  const [searching, setSearching] = useState(false);
  const searchInputRef = useRef<TextInputInstance>(null);
  const searchOpen = searching || primarySidebarSearchQuery.length > 0;
  const lastProject =
    saved?.useLastProjectForNewThreads === false || !saved?.lastThreadProject
      ? undefined
      : projects.find(
          (project) =>
            String(project.environmentId) === saved.lastThreadProject?.environmentId &&
            String(project.id) === saved.lastThreadProject?.projectId &&
            project.archivedAt == null,
        );
  const bottomClearance = workspace?.bottomClearance ?? 0;
  const barClearance = bottomClearance + CHAT_BAR_HEIGHT + 16;
  const organizationTitles: Record<DrawerOrganization, string> = {
    priority: gt`Priority`,
    project: gt`By project`,
    chronological: gt`Chronological list`,
  };
  const organizationIcons: Record<DrawerOrganization, string> = {
    priority: "bell",
    project: "folder",
    chronological: "clock.arrow.circlepath",
  };

  return (
    <View className="flex-1 bg-drawer">
      <Toolbar placement="right">
        <Toolbar.Button
          identifier="halo-chats-search"
          accessibilityLabel={gt`Search threads`}
          icon="magnifyingglass"
          onPress={() => {
            setSearching(true);
            searchInputRef.current?.focus();
          }}
        />
        {createNativeHeaderMenu({
          title: gt`Organize chats`,
          icon: "ellipsis",
          separateBackground: false,
          items: ORGANIZATIONS.map((mode) => ({
            id: mode,
            title: organizationTitles[mode],
            icon: organizationIcons[mode],
            selected: mode === organization,
            onPress: () => void savePreferences({ drawerOrganization: mode }),
          })),
        })}
      </Toolbar>
      {searchOpen ? (
        // The header is transparent, so the field starts below it.
        <View
          className="flex-row items-center gap-3 px-4 pb-1"
          style={{ paddingTop: barInset + 8 }}
        >
          <View className="flex-1">
            <SearchField
              inputRef={searchInputRef}
              autoFocus
              accessibilityLabel={gt`Search threads`}
              clearAccessibilityLabel={gt`Clear search`}
              placeholder={gt({ context: "search field placeholder" })`Search`}
              value={primarySidebarSearchQuery}
              onChangeText={setPrimarySidebarSearchQuery}
              onSubmit={() => searchInputRef.current?.blur()}
            />
          </View>
          <Pressable
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => {
              setPrimarySidebarSearchQuery("");
              setSearching(false);
            }}
            className="active:opacity-60"
          >
            <Text className="text-[17px] text-primary">{gt`Cancel`}</Text>
          </Pressable>
        </View>
      ) : null}
      <WorkspaceTabsContext
        // The undo notice and host pill sit above the chat bar; on iPhone they drop 32pt below
        // the clearance they're given.
        value={workspace ? { ...workspace, bottomClearance: barClearance + 16 } : null}
      >
        <WorkspaceThreadSidebar
          // The phone layout has no list pane width, and the column sizes itself from this.
          width={width}
          visible
          showProjectGroups
          phoneDrawer
          organization={organization}
          expandedProjects={expandedProjects}
          onToggleProject={(key) =>
            setExpandedProjects((current) => {
              const next = new Set(current);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            })
          }
          listBottomInset={barClearance}
        />
      </WorkspaceTabsContext>
      {keyboardShown ? null : (
        <View
          pointerEvents="box-none"
          className="absolute inset-x-0 px-4"
          // The workspace's clearance already ends a small gap above the tab bar.
          style={{ bottom: bottomClearance }}
        >
          <GlassSurface
            className="flex-row items-center gap-1 px-1.5"
            style={{ height: CHAT_BAR_HEIGHT, borderRadius: CHAT_BAR_HEIGHT / 2 }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Choose a project for a new chat`}
              hitSlop={4}
              onPress={() => navigation.dispatch(CommonActions.navigate("NewTaskProject"))}
              className="h-10 w-10 items-center justify-center rounded-full active:opacity-60"
            >
              <SymbolView name="plus" size={20} tintColorClassName="accent-icon" />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                lastProject ? gt`New chat in ${{ project: lastProject.title }}` : gt`New chat`
              }
              onPress={startNewTask}
              className="h-full flex-1 flex-row items-center gap-2 pr-2 active:opacity-60"
            >
              <Text className="min-w-0 flex-1 text-[17px] text-foreground-muted" numberOfLines={1}>
                {lastProject ? gt`New chat in ${{ project: lastProject.title }}` : gt`New chat`}
              </Text>
              <View className="h-9 w-9 items-center justify-center rounded-full bg-subtle">
                <SymbolView name="square.and.pencil" size={17} tintColorClassName="accent-icon" />
              </View>
            </Pressable>
          </GlassSurface>
        </View>
      )}
    </View>
  );
}
