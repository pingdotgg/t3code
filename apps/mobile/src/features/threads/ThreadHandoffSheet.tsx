import { handoffTargetMode } from "@t3tools/client-runtime/handoff-request";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadHandoffStartInput, ThreadId } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { Button } from "../../components/ui/Button";
import { useHandoffProject } from "./useHandoffProject";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useEnvironmentQuery } from "../../state/query";
import { threadHandoffEnvironment, useCanMoveThreads } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";

const TITLE = msg("Continue on another machine");

type HandoffTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadHandoffSheet({ route }: StaticScreenProps<HandoffTarget>) {
  const { environmentId, threadId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({ environmentId, input: { threadId } }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId>();
  const canMove = useCanMoveThreads(environmentId);
  const outboxWaiting = useQueuedThreadKeys().has(scopedThreadKey(environmentId, threadId));
  const close = () => navigation.goBack();

  // The RPC can wait for the clone. Return to the thread so the user can cancel it.
  const choose = async (input: ThreadHandoffStartInput) => {
    if (!navigation.isFocused()) return;
    void Haptics.selectionAsync();
    close();
    const result = await start({ environmentId, input });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    Dialog.alert(
      gt`Could not move the thread.`,
      failure instanceof Error ? failure.message : gt`Try again.`,
    );
  };

  const options = targets.data?.options ?? [];
  const chosen = options.find((option) => option.environmentId === picked);
  const project = useHandoffProject({ environmentId, threadId }, chosen, !canMove || outboxWaiting);

  const content = (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      <Text className="pb-2 text-sm leading-normal text-foreground-secondary">
        <T>
          The thread moves with its conversation and its code, including commits you have not pushed
          and uncommitted changes. This copy becomes read-only.
        </T>
      </Text>
      {outboxWaiting ? (
        <Text accessibilityRole="alert" className="pt-2 text-sm text-danger-foreground">
          <T>A message is still waiting to send from this device. Send or discard it first.</T>
        </Text>
      ) : null}
      {targets.data === null ? (
        <Text className="pt-4 text-sm text-foreground-muted">
          {targets.error ?? gt`Asking linked machines…`}
        </Text>
      ) : options.length === 0 ? (
        <Text className="pt-4 text-sm text-foreground-muted">
          <T>This machine has no linked machines. Link one in Settings on desktop or web.</T>
        </Text>
      ) : (
        options.map((option) => {
          const mode = handoffTargetMode(option);
          const disabled = mode === "disabled" || !canMove || outboxWaiting;
          return (
            <Pressable
              key={option.environmentId}
              accessibilityRole="button"
              accessibilityState={{ disabled, selected: picked === option.environmentId }}
              disabled={disabled}
              onPress={() => {
                if (mode === "project") setPicked(option.environmentId);
                else if (mode === "move")
                  void choose({ threadId, environmentId: option.environmentId });
              }}
              className="border-b border-border py-3.5 active:opacity-70 disabled:opacity-50"
            >
              <Text
                className={
                  picked === option.environmentId
                    ? "text-base font-t3-bold text-primary"
                    : "text-base font-t3-bold text-foreground"
                }
              >
                {option.label}
              </Text>
              {option.reason === null || option.canProvisionProject ? null : (
                <Text className="text-xs text-foreground-muted">{option.reason}</Text>
              )}
            </Pressable>
          );
        })
      )}
      {chosen ? (
        <View className="gap-3 pt-4">
          {project.details}
          {project.picker}
          <Button
            label={project.action.label}
            tone="primary"
            fullWidth
            disabled={project.disabled}
            onPress={() => {
              if (project.action.kind === "folder") project.clone?.();
              else if (project.action.kind === "move") void choose(project.action.input);
            }}
          />
          {project.action.chooseFolder ? (
            <Button
              tone="text"
              fullWidth
              label={gt`Choose folder…`}
              disabled={project.disabled}
              onPress={() => project.clone?.()}
            />
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader presentation="native" title={m(TITLE)} onClose={close} />
        {content}
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={m(TITLE)} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
