import { useAtomValue } from "@effect/atom-react";
import { summarizeProgress } from "@t3tools/shared/progressReporter";
import { progressOverview, progressRow } from "@t3tools/client-runtime/progress-reporter";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, part, plural } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useEffect } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment } from "../../state/server.ts";
import { connectedEnvironmentIdsAtom } from "../../state/threadList.ts";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ProgressTaskRows } from "../thread/ThreadProgressCard.tsx";
import { BUILD_PILL_HEIGHT, buildPillLayout } from "./homeLayout.ts";

const hostTasks = Atom.family((environmentId: EnvironmentId) =>
  Atom.map(serverEnvironment.progressTasks({ environmentId, input: {} }), (result) =>
    AsyncResult.isSuccess(result) ? result.value.tasks : null,
  ),
);
const buildsAtom = Atom.make((get) =>
  get(connectedEnvironmentIdsAtom).flatMap((environmentId) => {
    const tasks = get(hostTasks(environmentId));
    return tasks?.length ? [{ environmentId, tasks }] : [];
  }),
);
const noBuildsAtom = Atom.make([]);

function useBuildHosts() {
  const foreground = useAppForeground();
  const focused = useIsFocused();
  return useAtomValue(foreground && focused ? buildsAtom : noBuildsAtom);
}

export function ActiveBuildsPill({
  width,
  bottomInset,
  noticeClearance,
  onClearanceChange,
}: {
  width: number;
  bottomInset: number;
  noticeClearance: number;
  onClearanceChange: (height: number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const role = useSplitRole();
  const hosts = useBuildHosts();
  const summary = progressOverview(
    hosts.flatMap((host) => host.tasks),
    m,
  );
  const insets = useSafeArea("left", "right");
  const {
    bottom,
    side,
    clearance: pillClearance,
  } = buildPillLayout({
    android: Platform.OS === "android",
    bottomInset,
    availableWidth: width - insets.left - insets.right,
    floatingBottom: useFloatingBottom(12),
    noticeClearance,
  });
  const clearance = summary.tasks.length ? pillClearance : 0;
  useEffect(() => {
    onClearanceChange(clearance);
    return () => onClearanceChange(0);
  }, [clearance, onClearanceChange]);
  const first = summary.tasks[0];
  if (!first) return null;
  const count = summary.tasks.length;
  const builds = m(
    msg`${plural({ count }, { one: part`${{ count }} build`, other: part`${{ count }} builds` })}`,
  );
  const percent = progressRow({ ...first, ...summarizeProgress(summary.tasks, false) }, m).percent;
  return (
    <View
      layout={{
        position: "absolute",
        left: insets.left + side,
        right: insets.right + side,
        bottom,
        alignItems: "center",
      }}
    >
      <Pressable
        accessibilityTitle={m(msg`Active Builds & Lanes, ${{ summary: summary.title }}`)}
        onPress={() =>
          selectSplitDetail<DetailRoutes, "ActiveBuilds">(navigation, role, "ActiveBuilds")
        }
        layout={{
          height: BUILD_PILL_HEIGHT,
          maxWidth: "100%",
          paddingHorizontal: 14,
          gap: 8,
          borderWidth: 1,
          flexDirection: "row",
          alignItems: "center",
        }}
        style={{ background: theme.cardAlt, borderColor: theme.borderSubtle, cornerRadius: 18 }}
      >
        <View
          layout={{ width: 6, height: 6 }}
          style={{ background: theme.secondary, cornerRadius: 3 }}
        />
        <Text
          layout={{ flexShrink: 1, minWidth: 0 }}
          fontSize={13}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
        >
          {[builds, percent].filter(Boolean).join(" · ")}
        </Text>
        <Icon name="chevron.right" size={12} color={theme.muted} />
      </Pressable>
    </View>
  );
}

export function ActiveBuildsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const groups = useBuildHosts().flatMap(({ environmentId, tasks }) => {
    const overview = progressOverview(tasks, m);
    return overview.tasks.length ? [{ environmentId, overview }] : [];
  });
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Active Builds & Lanes")) }} />
      <ScrollPage gap={16} paddingTop={16} paddingHorizontal={16} paddingBottom={24}>
        {!groups.length && (
          <Text fontSize={14} color={theme.muted}>
            {m(msg("No active builds"))}
          </Text>
        )}
        {groups.map(({ environmentId, overview }) => (
          <View key={environmentId} layout={{ gap: 8 }}>
            <BuildHostName environmentId={environmentId} />
            <Text fontSize={12} color={theme.muted}>
              {overview.title}
            </Text>
            {overview.tasks.map((task) => (
              <ProgressTaskRows
                key={task.id}
                task={task}
                onOpen={() => {
                  if (!task.threadId) navigation.push("SystemMonitor", { environmentId });
                  else
                    navigation.push("Thread", {
                      environmentId,
                      threadId: ThreadId.make(task.threadId),
                      title: "",
                      subtitle: "",
                    });
                }}
              />
            ))}
          </View>
        ))}
      </ScrollPage>
    </View>
  );
}

function BuildHostName({ environmentId }: { environmentId: EnvironmentId }) {
  const theme = useTheme();
  const label = useAtomValue(
    environmentPresentations.presentationAtom(environmentId),
    (host) => host?.entry.target.label,
  );
  return (
    <Text fontSize={14} fontWeight="medium" color={theme.muted}>
      {label}
    </Text>
  );
}
