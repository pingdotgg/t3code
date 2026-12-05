import { StackActions, useNavigation } from "@react-navigation/native";
import type { BotSession } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { use, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetPane } from "../../components/ui/SheetPane";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { openSettings } from "../settings/settings-navigation";
import { BotAppAccessSection } from "./BotAppAccessSection";
import { BotDeleteButton } from "./BotDeleteButton";
import { BotIdentitySection } from "./BotIdentitySection";
import { BotMemoryPanel } from "./BotMemoryPanel";
import { BotServicesPanel } from "./BotServicesPanel";
import { BotSessionsSection } from "./BotSessionsSection";
import type { BotThreadContext } from "./use-bot-platform";

function PaneSection(props: {
  readonly title: string;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
}) {
  return (
    <View className="gap-3">
      <Text className="px-1 font-t3-bold text-sm text-foreground">{props.title}</Text>
      {props.children}
      {props.footer}
    </View>
  );
}

/**
 * The bot beside its chat: a column on wide windows, a sheet elsewhere. The workspace shell
 * decides which; this pane only lays out the bot's identity, memory, services and sessions.
 */
export function BotInspectorPane(props: {
  readonly context: BotThreadContext;
  readonly startingSession: boolean;
  readonly onNewSession: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const closeSheet = use(InspectorSheetContext);
  const { context } = props;
  // A route presented over the inspector sheet would race its dismissal, so close it first.
  const afterSheet = (then: () => void) => (closeSheet ? closeSheet(then) : then());
  const openSession = (session: BotSession) =>
    afterSheet(() =>
      navigation.dispatch(
        StackActions.replace("Thread", {
          environmentId: context.environmentId,
          threadId: session.threadId,
        }),
      ),
    );
  return (
    <SheetPane surface="screen">
      <AppBar title={context.bot.name} subtitle={gt("Bot details")} />
      <ScreenContent insetHorizontal>
        <NativeScrollView
          // Starts the content below the translucent AppBar, in a sheet and in a column alike.
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerClassName="gap-7 px-4 py-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          <BotIdentitySection environmentId={context.environmentId} bot={context.bot} />
          <PaneSection title={gt("T3 Code & Projects")}>
            <BotAppAccessSection environmentId={context.environmentId} bot={context.bot} />
          </PaneSection>
          <PaneSection
            title={gt("Memory")}
            footer={
              <Button
                label={gt("Manage all memory")}
                tone="text"
                size="compact"
                onPress={() => afterSheet(() => openSettings(navigation, "SettingsMemory"))}
              />
            }
          >
            <BotMemoryPanel environmentId={context.environmentId} botId={context.bot.id} />
          </PaneSection>
          <PaneSection
            title={gt("Services")}
            footer={
              <Button
                label={gt("Manage bot services")}
                tone="text"
                size="compact"
                onPress={() => afterSheet(() => openSettings(navigation, "SettingsBotServices"))}
              />
            }
          >
            <BotServicesPanel
              environmentId={context.environmentId}
              bots={[context.bot]}
              bot={context.bot}
              threadId={context.session.threadId}
            />
          </PaneSection>
          <PaneSection title={gt("Sessions")}>
            <BotSessionsSection
              context={context}
              startingSession={props.startingSession}
              onOpenSession={openSession}
              onNewSession={() => afterSheet(props.onNewSession)}
            />
          </PaneSection>
          <BotDeleteButton
            environmentId={context.environmentId}
            bot={context.bot}
            onDeleted={() => afterSheet(() => navigation.goBack())}
          />
        </NativeScrollView>
      </ScreenContent>
    </SheetPane>
  );
}
