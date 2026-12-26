import { machineSwitchDraftBlocker } from "@t3tools/client-runtime/secret-request";
import { composerDraftsAtom } from "../../state/use-composer-drafts";
import { useAtomValue } from "@effect/atom-react";
import { handoffDestinations } from "@t3tools/client-runtime/connection";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { threadMoveWaitsForWork } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { useHandoffProject } from "./useHandoffProject";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useThreadShell } from "../../state/entities";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { threadHandoffEnvironment, writableEnvironmentIdsAtom } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import {
  ConnectionSummaryLine,
  useConnectionSummary,
} from "../connection/EnvironmentConnectionStatus";

const TITLE = msg("Continue on another machine");

type HandoffTarget = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Opened from the thread's own title: the moved thread waits for the next message. */
  readonly waitForPrompt?: true;
  /** Selected at first while it can take the thread: a retry keeps the machine that failed. */
  readonly preferredDestinationId?: EnvironmentId;
};

/**
 * The linked machines a thread can move to. Picking one starts the move and closes the sheet;
 * the thread's own notice shows how it goes.
 */
export function ThreadHandoffSheet({ route }: StaticScreenProps<HandoffTarget>) {
  const { environmentId, threadId, waitForPrompt, preferredDestinationId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({ environmentId, input: { threadId } }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const [picked, setPicked] = useState(preferredDestinationId);
  const [starting, setStarting] = useState<EnvironmentId | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A message in the outbox exists only on this device, and a moved thread refuses it.
  const outboxWaiting = useQueuedThreadKeys().has(scopedThreadKey(environmentId, threadId));
  const shell = useThreadShell({ environmentId, threadId });
  const waitsForWork = shell !== null && threadMoveWaitsForWork(shell);
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const draftKey = scopedThreadKey(environmentId, threadId);
  const draftBlocker = useAtomValue(composerDraftsAtom, (drafts) =>
    waitForPrompt ? machineSwitchDraftBlocker(drafts[draftKey]?.text ?? "", m) : null,
  );
  const blocked =
    draftBlocker !== null || outboxWaiting || waitsForWork || !connected.includes(environmentId);
  const { presentation, summary } = useConnectionSummary(environmentId);
  const hostLabel = presentation?.entry.target.label;
  const close = () => navigation.goBack();

  const choose = async (target: EnvironmentId, projectId?: ProjectId) => {
    void Haptics.selectionAsync();
    setStarting(target);
    setError(null);
    const result = await start({
      environmentId,
      input: {
        threadId,
        environmentId: target,
        ...(projectId === undefined ? {} : { projectId }),
        ...(waitForPrompt ? { waitForPrompt } : {}),
      },
    });
    setStarting(null);
    if (result._tag === "Success") {
      // Dismissed meanwhile, a plain goBack would pop the screen underneath instead.
      if (navigation.isFocused()) close();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt`Could not move the thread.`);
  };

  const options = handoffDestinations(
    targets.data?.options ?? [],
    connected,
    hostLabel,
    waitForPrompt,
    useAtomValue(writableEnvironmentIdsAtom),
    m,
  );
  const chosen = options.find((option) => option.environmentId === picked && option.movable);
  const needsProject = chosen?.projectSelectionRequired === true;
  const project = useHandoffProject(
    { environmentId, threadId },
    chosen?.environmentId,
    needsProject,
    starting !== null || blocked,
    chosen?.projectChoices,
    undefined,
    waitForPrompt,
  );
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
        {waitForPrompt ? <> {gt`It waits there for your next message.`}</> : null}
      </Text>
      {hostLabel === undefined ? null : (
        <View className="gap-1 pt-2">
          <Text className="text-base font-t3-medium text-foreground">
            {gt`Now on ${{ machine: hostLabel }}`}
          </Text>
          <ConnectionSummaryLine {...summary} />
        </View>
      )}
      {waitsForWork ? (
        <Text accessibilityRole="alert" className="pt-2 text-sm text-foreground-secondary">
          <T>This thread is still working. Stop it or let it finish, then move it.</T>
        </Text>
      ) : null}
      {draftBlocker !== null ? (
        <Text accessibilityRole="alert" className="pt-2 text-sm text-danger-foreground">
          {draftBlocker}
        </Text>
      ) : null}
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
          const { movable } = option;
          const disabled = !movable || starting !== null || blocked;
          const selected = chosen?.environmentId === option.environmentId;
          return (
            <Pressable
              key={option.environmentId}
              accessibilityRole="button"
              accessibilityState={{ disabled, selected, busy: starting === option.environmentId }}
              disabled={disabled}
              onPress={() => {
                if (option.projectSelectionRequired) setPicked(option.environmentId);
                else void choose(option.environmentId);
              }}
              className="flex-row items-center gap-3 border-b border-border py-3.5 active:opacity-70 disabled:opacity-50"
            >
              <View className="flex-1">
                <Text className="text-base font-t3-bold text-foreground">
                  {starting === option.environmentId
                    ? gt`Moving to ${{ machine: option.label }}…`
                    : option.label}
                </Text>
                <ConnectionSummaryLine {...option.status} />
              </View>
              {selected ? (
                <SymbolView name="checkmark" size={16} tintColorClassName="accent-icon" />
              ) : null}
            </Pressable>
          );
        })
      )}
      {project.picker}
      {chosen && (!needsProject || project.clone || project.projectId) ? (
        <Button
          label={project.clone ? gt`Add project and move` : gt`Move`}
          tone="primary"
          disabled={starting !== null || blocked}
          onPress={() => {
            if (project.clone) project.clone();
            else void choose(chosen.environmentId, project.projectId);
          }}
        />
      ) : null}
      {error === null ? null : (
        <Text accessibilityRole="alert" className="pt-3 text-sm text-danger-foreground">
          {error}
        </Text>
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
