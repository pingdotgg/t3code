import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { use, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useAppForeground } from "../../lib/appState";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { activeBuildOverview, createBuildsAtom, noBuildsAtom } from "../../state/mobileActivity";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { pushSettingsPage } from "../settings/settings-navigation";
import { ProgressTaskRows } from "../threads/ThreadProgressCard";
import type { OpenThread } from "./HostPressurePill";

const buildsAtom = createBuildsAtom(connectedEnvironmentIdsAtom, serverEnvironment.progressTasks);
type Destination = { environmentId: EnvironmentId; threadId: string | null };

export function ActiveBuildsPill({ onOpenThread }: { onOpenThread: OpenThread }) {
  const gt = useGT();
  const navigation = useNavigation();
  const foreground = useAppForeground();
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const hosts = useAtomValue(foreground && tabActive ? buildsAtom : noBuildsAtom);
  const { groups, summary } = activeBuildOverview(hosts, useMessages());
  const [sheet, setSheet] = useState<"closed" | "open" | Destination>("closed");
  const title = gt`Active Builds & Lanes`;
  if (!summary && sheet === "closed") return null;
  return (
    <>
      {summary && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Active Builds & Lanes, ${{ summary: summary.title }}`}
          onPress={() => setSheet("open")}
          className="mb-2 min-h-11 flex-row items-center gap-2 rounded-full border border-border bg-card px-4"
        >
          <SymbolView name="hammer" size={16} tintColorClassName="accent-primary-text" />
          <AppText className="flex-1 font-t3-medium text-sm" numberOfLines={1}>
            {summary.title}
          </AppText>
          <SymbolView name="chevron.up" size={12} tintColorClassName="accent-foreground-muted" />
        </Pressable>
      )}
      {sheet !== "closed" && (
        <Sheet
          title={title}
          open={sheet === "open"}
          onClose={() => {
            setSheet("closed");
            if (sheet === "open") return;
            const { environmentId, threadId } = sheet;
            if (threadId) onOpenThread({ environmentId, threadId });
            else pushSettingsPage(navigation, "SettingsSystem", { environmentId });
          }}
        >
          <SheetScrollView contentContainerStyle={{ padding: 16, gap: 16 }}>
            {!summary && <AppText>{gt`No active builds`}</AppText>}
            {groups.map(({ environmentId, overview }) => (
              <View key={environmentId} className="gap-2">
                <BuildHostName environmentId={environmentId} />
                {overview.tasks.map((task) => (
                  <Pressable
                    key={task.id}
                    accessibilityRole="button"
                    className="rounded-xl bg-subtle px-3 pb-3"
                    onPress={() => setSheet({ environmentId, threadId: task.threadId })}
                  >
                    <ProgressTaskRows task={task} expanded />
                    <View className="flex-row items-center gap-1">
                      <AppText className="font-t3-medium text-xs text-primary-text">
                        {task.threadId ? gt`Open thread` : gt`System monitor`}
                      </AppText>
                      <SymbolView
                        name="arrow.up.right"
                        size={12}
                        tintColorClassName="accent-primary-text"
                      />
                    </View>
                  </Pressable>
                ))}
              </View>
            ))}
          </SheetScrollView>
        </Sheet>
      )}
    </>
  );
}

function BuildHostName({ environmentId }: { environmentId: EnvironmentId }) {
  const label = useAtomValue(
    environmentPresentations.presentationAtom(environmentId),
    (host) => host?.entry.target.label,
  );
  return <AppText className="font-t3-medium text-foreground-muted">{label}</AppText>;
}
