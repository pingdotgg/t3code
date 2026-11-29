import { StackActions, useNavigation } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironments } from "../../state/environments";
import { useConnectLinkedEnvironment } from "../../state/linkedThread";
import { useEnvironmentQuery } from "../../state/query";
import { threadHandoffEnvironment, useCanMoveThreads } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";

/** Machines an unasked connect was tried for; a failed one leaves the card's button after that. */
const followTried = new Set<string>();

/**
 * An agent's ask to move the thread. Each machine that can take it is its own button, the
 * agent's suggestion first, so picking one is the answer; "Not now" declines.
 */
function ProposedMoveCard({
  thread,
  suggested,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly suggested: EnvironmentId | undefined;
}) {
  const gt = useGT();
  const canMove = useCanMoveThreads(thread.environmentId);
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: thread.environmentId,
      input: { threadId: thread.id },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const [busy, setBusy] = useState<EnvironmentId | "decline" | null>(null);
  // A message in the outbox exists only on this device, and a moved thread refuses it.
  const outboxWaiting = useQueuedThreadKeys().has(scopedThreadKey(thread.environmentId, thread.id));
  const options = targets.data?.options ?? [];
  const movable = options
    .filter((option) => option.reason === null)
    .sort(
      (left, right) =>
        Number(right.environmentId === suggested) - Number(left.environmentId === suggested),
    );
  const blocked = options.find((option) => option.reason !== null);

  const answer = async (
    key: EnvironmentId | "decline",
    title: string,
    send: () => ReturnType<typeof start> | ReturnType<typeof cancel>,
  ) => {
    setBusy(key);
    const result = await send();
    setBusy(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    Dialog.alert(title, failure instanceof Error ? failure.message : gt("Try again."));
  };

  return (
    <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
      <Text className="text-sm font-t3-bold text-foreground">
        {gt("The agent asks to move this thread to another machine")}
      </Text>
      <Text className="text-sm text-foreground-secondary">
        {outboxWaiting
          ? gt("A message is still waiting to send from this device. Send or discard it first.")
          : targets.data === null
            ? (targets.error ?? gt("Asking linked machines…"))
            : movable.length === 0
              ? (blocked?.reason ?? gt("This machine has no linked machines."))
              : gt(
                  "It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only.",
                )}
      </Text>
      {canMove ? (
        <View className="flex-row flex-wrap gap-2">
          {movable.map((option, index) => (
            <Button
              key={option.environmentId}
              label={gt("Move to {machine}", { machine: option.label })}
              size="compact"
              tone={index === 0 ? "primary" : "secondary"}
              loading={busy === option.environmentId}
              disabled={busy !== null || outboxWaiting}
              onPress={() =>
                void answer(
                  option.environmentId,
                  gt("Could not move the thread to {machine}", { machine: option.label }),
                  () =>
                    start({
                      environmentId: thread.environmentId,
                      input: { threadId: thread.id, environmentId: option.environmentId },
                    }),
                )
              }
            />
          ))}
          <Button
            label={gt("Not now")}
            size="compact"
            tone="text"
            loading={busy === "decline"}
            disabled={busy !== null}
            onPress={() =>
              void answer("decline", gt("Could not cancel the move"), () =>
                cancel({ environmentId: thread.environmentId, input: { threadId: thread.id } }),
              )
            }
          />
        </View>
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
  const { presentationById } = useEnvironments();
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
  const follow = useEffectEvent((reachable: boolean) => {
    if (moved === null) return;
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
    if (movedId !== undefined) follow(connectedThere);
  }, [movedId, connectedThere]);
  if (handoff === null || (handoff.state === "failed" && dismissed === handoff.handoffId)) {
    return null;
  }
  if (handoff.state === "proposed") {
    return <ProposedMoveCard thread={thread} suggested={handoff.environmentId} />;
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
      gt("Could not cancel the move"),
      failure instanceof Error ? failure.message : gt("Try again."),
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
      ? gt("Moving to {machine} when this turn ends", { machine })
      : handoff.state === "departing"
        ? gt("Moving to {machine}…", { machine })
        : handoff.state === "departed"
          ? connection.state.phase === "connecting"
            ? gt("Connecting to {machine}…", { machine })
            : gt("This thread continues on {machine}", { machine })
          : gt("Could not move to {machine}", { machine });
  const detail =
    handoff.state === "pending"
      ? gt("Sending a message keeps it here instead.")
      : handoff.state === "departed"
        ? gt("This copy is read-only.")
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
          label={gt("Keep it here")}
          size="compact"
          loading={cancelling}
          disabled={!canMove}
          onPress={() => void keepHere()}
        />
      ) : handoff.state === "departed" ? (
        <Button
          label={gt("Open on {machine}", { machine })}
          size="compact"
          icon="arrow.up.right"
          onPress={openThere}
        />
      ) : handoff.state === "failed" ? (
        <View className="flex-row gap-2">
          {canMove ? (
            <Button
              label={gt("Try again")}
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
            label={gt("Dismiss")}
            size="compact"
            tone="text"
            onPress={() => setDismissed(handoff.handoffId)}
          />
        </View>
      ) : null}
    </View>
  );
}
