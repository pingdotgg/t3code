import { useAtomValue } from "@effect/atom-react";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { movedSidePanel } from "@t3tools/client-runtime/moved-side-panel";
import { environmentTurnedOff } from "@t3tools/client-runtime/state/connections";
import { threadAwaitsAdoption } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import { useEnvironments } from "../../state/environments";
import { useConnectLinkedEnvironment } from "../../state/linkedThread";
import { continueThreadBrowserTabs } from "../../state/preview";
import { threadHandoffEnvironment, useCanMoveThreads } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspacePaneState } from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadSidePanel } from "./thread-inspector-navigation";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";

/** Machines an unasked connect was tried for; a failed one leaves the card's button after that. */
const followTried = new Set<string>();

/**
 * A thread that was moved here over a link below full access: its agent stays limited to what
 * that link started until someone who may run agents here takes the thread over.
 */
function AdoptMovedThread(props: {
  readonly thread: EnvironmentThreadShell;
  readonly canAdopt: boolean;
}) {
  const gt = useGT();
  const adopt = useAtomCommand(threadHandoffEnvironment.adopt, { reportFailure: false });
  const [adopting, setAdopting] = useState(false);
  const makeNormal = async () => {
    setAdopting(true);
    const result = await adopt({
      environmentId: props.thread.environmentId,
      input: { threadId: props.thread.id },
    });
    setAdopting(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    Dialog.alert(
      gt`Could not make it a normal thread`,
      failure instanceof Error ? failure.message : gt`Try again.`,
    );
  };
  return (
    <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
      <Text className="text-sm font-t3-bold text-foreground">
        {gt`This thread was moved here over a limited link`}
      </Text>
      <Text className="text-sm text-foreground-secondary">
        {gt`Its agent can change only what ${{ origin: props.thread.linkOrigin?.label ?? "" }} started here and cannot use this machine's links, until you make it a normal thread.`}
      </Text>
      {props.canAdopt ? (
        <Button
          label={gt`Make it a normal thread`}
          size="compact"
          loading={adopting}
          onPress={() => void makeNormal()}
        />
      ) : null}
    </View>
  );
}

/**
 * A thread's move to a linked machine: asked for by its agent, waiting for its turn to end (with a way to keep it here),
 * under way, or failed (with a way to try again). A moved thread is followed to where it
 * continues, pairing with that machine first when needed, so it reads as one thread; the card
 * stays only when this device cannot reach the machine.
 */
export function ThreadHandoffCard({
  thread,
  sidePanel = { mode: null, target: null },
}: {
  readonly thread: EnvironmentThreadShell;
  /** What the screen's inspector shows, which goes along when the thread moves. */
  readonly sidePanel?: ThreadSidePanel | undefined;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const openThread = useOpenLinkedThread();
  const openLinkedRead = useOpenLinkedThreadRead();
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const canMove = useCanMoveThreads(thread.environmentId);
  // Adopting is local to this machine, so it does not need linked environments switched on.
  const canAdopt = useAtomValue(
    threadHandoffEnvironment.adopt.permissionAtom(thread.environmentId),
  );
  const { presentationById } = useEnvironments();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const [cancelling, setCancelling] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const handoff = thread.handoff;
  const moved = handoff?.state === "departed" ? handoff : null;
  const movedId = moved?.handoffId;
  const connectedThere =
    moved !== null && presentationById.get(moved.environmentId)?.connection.phase === "connected";
  const connection = useConnectLinkedEnvironment({
    viaEnvironmentId: thread.environmentId,
    environmentId: moved?.environmentId ?? thread.environmentId,
    threadId: moved?.threadId ?? thread.id,
    label: moved?.label ?? "",
    title: thread.title,
  });
  const screenFocused = useIsFocused();
  const { fileInspector, fileInspectorPreferredVisible } = useWorkspacePaneState();
  // A machine the user switched off is not followed; this copy stays.
  const turnedOff = moved !== null && environmentTurnedOff(catalog, moved.environmentId);
  const follow = useEffectEvent((reachable: boolean, focused: boolean, off: boolean) => {
    // Another screen the user opened on top is theirs to keep; coming back follows then.
    if (moved === null || !focused || off) return;
    if (reachable) {
      const from = scopeThreadRef(thread.environmentId, thread.id);
      const to = scopeThreadRef(moved.environmentId, moved.threadId);
      void continueThreadBrowserTabs(from, to);
      // A target opens the pane, so one the user has hidden stays behind.
      const shown =
        fileInspector.supported && fileInspectorPreferredVisible
          ? sidePanel
          : { ...sidePanel, target: null };
      const { mode, target } = movedSidePanel(shown, to);
      navigation.dispatch(
        StackActions.replace("Thread", {
          ...to,
          ...(mode === null ? {} : { inspectorMode: mode }),
          ...(target === null ? {} : { inspector: target }),
        }),
      );
      return;
    }
    if (followTried.has(moved.environmentId)) return;
    followTried.add(moved.environmentId);
    void connection.connect();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a move the server reports takes the screen to the thread it continues as, pairing over the network first
  useEffect(() => {
    if (movedId !== undefined) follow(connectedThere, screenFocused, turnedOff);
  }, [movedId, connectedThere, screenFocused, turnedOff]);
  if (handoff === null && threadAwaitsAdoption(thread)) {
    return <AdoptMovedThread thread={thread} canAdopt={canAdopt} />;
  }
  if (handoff === null || (handoff.state === "failed" && dismissed === handoff.handoffId)) {
    return null;
  }
  const machine = handoff.label;

  const keepHere = async () => {
    setCancelling(true);
    const result = await cancel({
      environmentId: thread.environmentId,
      input: { threadId: thread.id },
    });
    setCancelling(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    Dialog.alert(
      gt`Could not cancel the move`,
      failure instanceof Error ? failure.message : gt`Try again.`,
    );
  };

  const openThere = () => {
    if (handoff.state !== "departed") return;
    if (presentationById.get(handoff.environmentId)?.connection.phase === "connected") {
      openThread({ environmentId: handoff.environmentId, threadId: handoff.threadId });
      return;
    }
    // Without a connection to that machine, this one reads the thread over its link.
    openLinkedRead(
      { environmentId: handoff.environmentId, threadId: handoff.threadId },
      { viaEnvironmentId: thread.environmentId, label: machine },
      thread.title,
    );
  };

  const title =
    handoff.state === "pending"
      ? gt`Moving to ${{ machine }} when this turn ends`
      : handoff.state === "departing"
        ? gt`Moving to ${{ machine }}…`
        : handoff.state === "departed"
          ? connection.state.phase === "connecting"
            ? gt`Connecting to ${{ machine }}…`
            : gt`This thread continues on ${{ machine }}`
          : gt`Could not move to ${{ machine }}`;
  const detail =
    handoff.state === "pending"
      ? handoff.idle === true
        ? gt`Messages you queue go with it and run there.`
        : gt`Sending a message keeps it here instead.`
      : handoff.state === "departed"
        ? gt`This copy is read-only.`
        : handoff.state === "failed"
          ? handoff.lastError
          : null;

  return (
    <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
      <Text
        className={cn(
          "text-sm font-t3-bold",
          handoff.state === "failed" ? "text-danger-foreground" : "text-foreground",
        )}
      >
        {title}
      </Text>
      {detail === null ? null : <Text className="text-sm text-foreground-secondary">{detail}</Text>}
      {handoff.state === "pending" ? (
        <Button
          label={gt`Keep it here`}
          size="compact"
          loading={cancelling}
          disabled={!canMove}
          onPress={() => void keepHere()}
        />
      ) : handoff.state === "departed" ? (
        <Button
          label={gt`Open on ${{ machine }}`}
          size="compact"
          icon="arrow.up.right"
          onPress={openThere}
        />
      ) : handoff.state === "failed" ? (
        <View className="flex-row gap-2">
          {canMove ? (
            <Button
              label={gt`Try again`}
              size="compact"
              onPress={() =>
                navigation.navigate("ThreadHandoff", {
                  environmentId: thread.environmentId,
                  threadId: thread.id,
                })
              }
            />
          ) : null}
          <Button
            label={gt`Dismiss`}
            size="compact"
            tone="text"
            onPress={() => {
              // Hidden here at once; clearing it on the environment closes it on every device.
              setDismissed(handoff.handoffId);
              void cancel({
                environmentId: thread.environmentId,
                input: { threadId: thread.id, handoffId: handoff.handoffId },
              });
            }}
          />
        </View>
      ) : null}
    </View>
  );
}
