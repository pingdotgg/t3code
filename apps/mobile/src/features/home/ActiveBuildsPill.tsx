import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { progressRow } from "@t3tools/client-runtime/progress-reporter";
import { summarizeProgress } from "@t3tools/shared/progressReporter";
import { useGT, useMessages, part, plural } from "gt-react-native";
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
  const m = useMessages();
  const { groups, summary } = activeBuildOverview(hosts, m);
  const [sheet, setSheet] = useState<"closed" | "open" | Destination>("closed");
  const title = gt`Active Builds & Lanes`;
  if (!summary && sheet === "closed") return null;
  const count = summary?.tasks.length ?? 0;
  const builds = gt`${plural({ count }, { one: part`${{ count }} build`, other: part`${{ count }} builds` })}`;
  const percent = summary?.tasks[0]
    ? progressRow({ ...summary.tasks[0], ...summarizeProgress(summary.tasks, false) }, m).percent
    : "";
  return (
    <>
      {summary && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Active Builds & Lanes, ${{ summary: summary.title }}`}
          onPress={() => setSheet("open")}
          hitSlop={4}
          className="mb-2 min-h-9 self-center flex-row items-center gap-2 rounded-full border border-border-subtle bg-card px-3.5"
        >
          <View className="size-1.5 rounded-full bg-foreground-secondary" />
          <AppText className="shrink font-t3-medium text-xs tabular-nums" numberOfLines={1}>
            {[builds, percent].filter(Boolean).join(" · ")}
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
                <AppText className="text-xs text-foreground-muted tabular-nums">
                  {overview.title}
                </AppText>
                {overview.tasks.map((task) => (
                  <ProgressTaskRows
                    key={task.id}
                    task={task}
                    onOpen={() => setSheet({ environmentId, threadId: task.threadId })}
                  />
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
