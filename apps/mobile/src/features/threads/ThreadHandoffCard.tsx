import { useAtom, useAtomValue } from "@effect/atom-react";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import { failedMoveRetriedBySending } from "@t3tools/client-runtime/machine-pick";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadAwaitsAdoption } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { useEnvironments } from "../../state/environments";
import { useConnectLinkedEnvironment } from "../../state/linkedThread";
import {
  dismissedThreadHandoffsAtom,
  threadHandoffEnvironment,
  useCanMoveThreads,
} from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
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
export function ThreadHandoffCard({ thread }: { readonly thread: EnvironmentThreadShell }) {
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
  const [cancelling, setCancelling] = useState(false);
  const [dismissed, setDismissed] = useAtom(dismissedThreadHandoffsAtom);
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
  const follow = useEffectEvent((reachable: boolean, focused: boolean) => {
    // Another screen the user opened on top is theirs to keep; coming back follows then.
    if (moved === null || !focused) return;
    if (reachable) {
      navigation.dispatch(
        StackActions.replace("Thread", {
          environmentId: moved.environmentId,
          threadId: moved.threadId,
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
    if (movedId !== undefined) follow(connectedThere, screenFocused);
  }, [movedId, connectedThere, screenFocused]);
  if (handoff === null && threadAwaitsAdoption(thread)) {
    return <AdoptMovedThread thread={thread} canAdopt={canAdopt} />;
  }
  if (handoff === null || (handoff.state === "failed" && dismissed.has(handoff.handoffId))) {
    return null;
  }
  const machine = handoff.label;

  const keepHere = async () => {
    setCancelling(true);
    const result = await cancel({
      environmentId: thread.environmentId,
      // Only the move this card shows; a newer one is refused, not ended.
      input: { threadId: thread.id, handoffId: handoff.handoffId },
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

  // A move that carries the user's message waits behind the queue, and removing it drops the message.
  const carriesMessage = handoff.state === "pending" && handoff.message !== undefined;
  // Trying a failed move again from here would move it without the message it carried; this app
  // does not take that message back yet.
  const returnsMessage = failedMoveRetriedBySending(handoff);
  const title =
    handoff.state === "pending"
      ? carriesMessage
        ? gt`Moving to ${{ machine }} after this turn`
        : gt`Moving to ${{ machine }} when this turn ends`
      : handoff.state === "departing"
        ? gt`Moving to ${{ machine }}…`
        : handoff.state === "departed"
          ? connection.state.phase === "connecting"
            ? gt`Connecting to ${{ machine }}…`
            : gt`This thread continues on ${{ machine }}`
          : gt`Could not move to ${{ machine }}`;
  const detail =
    handoff.state === "pending"
      ? !carriesMessage
        ? gt`Sending a message keeps it here instead.`
        : handoff.held === true
          ? gt`Stopped. Resume to move it.`
          : gt`Your message runs there once everything queued here is done.`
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
      {returnsMessage ? (
        <Text className="text-sm text-foreground-secondary">
          {gt`Your message was not sent. It comes back in the composer on desktop or web.`}
        </Text>
      ) : null}
      {handoff.state === "pending" ? (
        <Button
          label={carriesMessage ? gt`Remove from queue and keep the thread here` : gt`Keep it here`}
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
          {canMove && !returnsMessage ? (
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
            onPress={() => setDismissed(new Set([...dismissed, handoff.handoffId]))}
          />
        </View>
      ) : null}
    </View>
  );
}
