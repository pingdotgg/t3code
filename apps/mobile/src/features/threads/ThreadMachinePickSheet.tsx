import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { MachinePickRow } from "@t3tools/client-runtime/machine-pick";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Platform, ScrollView, type ScrollViewInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useThreadShell } from "../../state/entities";
import { SettingsSection } from "../settings/components/SettingsSection";
import { useComposerMachinePick } from "./useComposerMachinePick";
import { useHandoffProject } from "./useHandoffProject";

const TITLE = msg("Run on");

type MachinePickTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/**
 * The machines a started thread's next message can move it to, as the composer's machine chip
 * lists them. Picking one holds it in the draft; nothing moves until the next message.
 */
export function ThreadMachinePickSheet({ route }: StaticScreenProps<MachinePickTarget>) {
  const { environmentId, threadId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const threadRef = { environmentId, threadId };
  const thread = useThreadShell(threadRef);
  const pick = useComposerMachinePick({
    thread,
    started: true,
    listing: true,
  });
  // A machine that has none or several projects for this thread asks which one first.
  const [projectFor, setProjectFor] = useState<MachinePickRow | null>(null);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const project = useHandoffProject(
    threadRef,
    projectFor?.environmentId,
    projectFor !== null,
    false,
    projectFor?.projectChoices,
    undefined,
    projectFor === null ? undefined : { linksOnSend: projectFor.linksOnSend },
  );
  const close = () => navigation.goBack();
  const choose = (row: MachinePickRow) => {
    void Haptics.selectionAsync();
    if (!row.current && row.projectSelectionRequired && row.projectId === null) {
      setProjectFor(row);
      return;
    }
    pick.pickRow(row, row.projectId);
    close();
  };
  const picked = pick.held?.environmentId ?? null;
  // The project choice goes once the thread or the machine it is for can no longer take a move.
  const projectRowStillOpen =
    projectFor !== null &&
    pick.unavailableReason === null &&
    (pick.rows ?? []).some(
      (row) => row.environmentId === projectFor.environmentId && row.reason === null,
    );
  const rows = pick.rows ?? [];
  const current = rows.find((row) => row.current);

  const content = (
    <ScrollView
      ref={scrollRef}
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-4 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      <Text className="text-sm leading-normal text-foreground-secondary">
        <T>
          Your next message moves the thread there with its conversation and code, and runs there.
          This copy becomes read-only.
        </T>
      </Text>
      {pick.unavailableReason !== null ? (
        // The thread stopped being able to move while this was open.
        <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
          {pick.unavailableReason}
        </Text>
      ) : pick.rows === null ? (
        <View className="gap-2">
          <Text
            accessibilityRole={pick.error === null ? undefined : "alert"}
            className={
              pick.error === null
                ? "text-sm text-foreground-muted"
                : "text-sm text-danger-foreground"
            }
          >
            {pick.error ?? gt`Asking linked machines…`}
          </Text>
          {pick.error === null ? null : (
            <Button label={gt`Retry`} size="compact" tone="text" onPress={pick.retry} />
          )}
        </View>
      ) : (
        <SettingsSection>
          {[...(current === undefined ? [] : [current]), ...rows.filter((row) => !row.current)].map(
            (row, index) => (
              <ListChoiceRow
                key={row.environmentId}
                label={row.label}
                leading={
                  <EnvironmentMachineSymbol
                    kind={row.machine}
                    size={16}
                    tintColorClassName="accent-icon-muted"
                  />
                }
                description={row.reason ?? (row.linksOnSend ? gt`Links on send` : undefined)}
                selected={
                  projectFor !== null
                    ? projectFor.environmentId === row.environmentId
                    : row.current
                      ? picked === null
                      : picked === row.environmentId
                }
                separated={index > 0}
                disabled={row.reason !== null}
                onPress={() => choose(row)}
              />
            ),
          )}
        </SettingsSection>
      )}
      {projectFor === null || !projectRowStillOpen ? null : (
        // The half sheet would leave the project choice below its fold.
        <View className="gap-3" onLayout={() => scrollRef.current?.scrollToEnd({ animated: true })}>
          {project.picker ??
            (project.clone ? null : (
              <Text className="text-sm text-foreground-muted">
                {gt`No project on ${{ machine: projectFor.label }} has this repository.`}
              </Text>
            ))}
          {project.projectId || project.clone ? (
            <Button
              label={project.projectId ? gt`Use ${{ machine: projectFor.label }}` : gt`Add project`}
              tone="primary"
              onPress={() => {
                if (project.projectId) {
                  pick.pickRow(projectFor, project.projectId);
                  close();
                } else {
                  // The project is added there first; the pick is set once it is ready.
                  project.clone?.();
                }
              }}
            />
          ) : null}
        </View>
      )}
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
