import type { BotSupervisionView } from "@t3tools/client-runtime/bot-inbox";
import { effectiveBotName, type EnvironmentId } from "@t3tools/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useActiveBotTarget } from "../../state/bot";
import { botMissionTabForView, type BotMissionTab } from "./BotMissionInspector";
import { BotMissionInspector } from "./BotMissionInspector";

/**
 * Pushed route form: it owns the native AppBar so the panel gets correct status-bar insets and
 * hardware back handling even when the Bot tab renders in `headerOnly` mode.
 */
export function BotSupervisionRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId?: EnvironmentId;
  readonly botName?: string;
  readonly initialTab?: BotSupervisionView | BotMissionTab;
}>) {
  const gt = useGT();
  const navigation = useNavigation();
  const activeTarget = useActiveBotTarget();
  const environmentId = route.params?.environmentId ?? activeTarget?.environmentId ?? null;
  const botName =
    route.params?.botName ??
    (activeTarget !== null ? effectiveBotName(activeTarget.settings.botName) : "");
  const [tab, setTab] = useState<BotMissionTab>(() =>
    botMissionTabForView(route.params?.initialTab),
  );
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt({ context: "bot supervision dashboard" })`Supervision`}
        onBack={() => navigation.goBack()}
      />
      <ScreenContent surface="screen">
        {environmentId === null ? (
          <View className="flex-1 items-center justify-center px-8">
            <EmptyState
              icon="cat"
              title={gt`Assistant unavailable`}
              detail={gt`Enable Bot on a connected environment in Bot settings.`}
            />
          </View>
        ) : (
          <BotMissionInspector
            environmentId={environmentId}
            botName={botName}
            activeTab={tab}
            onTabChange={setTab}
            onOpenThread={(threadId) =>
              navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }))
            }
            embedded
          />
        )}
      </ScreenContent>
    </View>
  );
}
