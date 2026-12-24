import { useAtomValue } from "@effect/atom-react";
import { environmentTurnedOff } from "@t3tools/client-runtime/state/connections";
import { threadAwaitsAdoption } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import {
  threadHandoffEnvironment,
  useCanMoveThreads,
  useConnectLinkedEnvironment,
} from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";

/** Machines an unasked connect was tried for; a failed one leaves the card's button after that. */
const followTried = new Set<string>();

function AdoptMovedThread(props: {
  readonly thread: EnvironmentThreadShell;
  readonly canAdopt: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [adopting, setAdopting] = useState(false);

  const makeNormal = async () => {
    setAdopting(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.adopt,
      {
        environmentId: props.thread.environmentId,
        input: { threadId: props.thread.id },
      },
      { reportFailure: false },
    );
    setAdopting(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    alert(
      mNow(msg("Could not make it a normal thread")),
      failure instanceof Error ? failure.message : mNow(msg("Try again.")),
    );
  };

  return (
    <View
      layout={{ gap: 8, padding: 12, borderWidth: 1 }}
      style={{ background: theme.screen, borderColor: theme.borderSubtle, cornerRadius: 12 }}
    >
      <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
        {m(msg("This thread was moved here over a limited link"))}
      </Text>
      <Text fontSize={14} color={theme.secondary}>
        {m(
          msg`Its agent can change only what ${{ origin: props.thread.linkOrigin?.label ?? "" }} started here and cannot use this machine's links, until you make it a normal thread.`,
        )}
      </Text>
      {props.canAdopt ? (
        <Button
          label={adopting ? m(msg("Working…")) : m(msg("Make it a normal thread"))}
          compact
          disabled={adopting}
          onPress={() => void makeNormal()}
        />
      ) : null}
    </View>
  );
}

/**
 * apps/mobile's ThreadHandoffCard: shows a thread's move to a linked machine (pending, departing,
 * departed, failed) or an adoption prompt for threads moved here over a limited link.
 */
export function ThreadHandoffCard(props: { readonly thread: EnvironmentThreadShell }) {
  if (props.thread.handoff === null && !threadAwaitsAdoption(props.thread)) return null;
  return <ThreadHandoffCardContent thread={props.thread} />;
}

function ThreadHandoffCardContent(props: { readonly thread: EnvironmentThreadShell }) {
  const { thread } = props;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const screenFocused = useIsFocused();
  const canMove = useCanMoveThreads(thread.environmentId);
  const canAdopt = useAtomValue(
    threadHandoffEnvironment.adopt.permissionAtom(thread.environmentId),
  );
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const [openPressed, setOpenPressed] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const handoff = thread.handoff;
  const moved = handoff?.state === "departed" ? handoff : null;
  const movedId = moved?.handoffId;
  const phaseThere = moved && presentations.get(moved.environmentId)?.connection.phase;
  const connectedThere = phaseThere === "connected";
  const openFailed =
    openPressed && ["offline", "reconnecting", "error", "unsupported"].includes(phaseThere ?? "");
  const connection = useConnectLinkedEnvironment({
    viaEnvironmentId: thread.environmentId,
    environmentId: moved?.environmentId ?? thread.environmentId,
    threadId: moved?.threadId ?? thread.id,
    label: moved?.label ?? "",
    title: thread.title,
  });

  const latestRef = useRef({ moved, navigation, connection, title: thread.title });
  useEffect(() => {
    latestRef.current = { moved, navigation, connection, title: thread.title };
  }, [moved, navigation, connection, thread.title]);

  // A departed thread follows to the destination machine once focused, pairing first if needed,
  // unless the user switched that machine off or removed it; then this copy stays.
  const turnedOff = moved !== null && environmentTurnedOff(catalog, moved.environmentId);
  useEffect(() => {
    const current = latestRef.current.moved;
    if (movedId === undefined || current === null || !screenFocused || turnedOff) return;
    if (connectedThere) {
      latestRef.current.navigation.replace("Thread", {
        environmentId: current.environmentId,
        threadId: current.threadId,
        title: latestRef.current.title,
        subtitle: "",
      });
      return;
    }
    if (openFailed) {
      latestRef.current.navigation.push("LinkedThread", {
        viaEnvironmentId: thread.environmentId,
        environmentId: current.environmentId,
        threadId: current.threadId,
        label: current.label,
        title: latestRef.current.title,
      });
      return () => setOpenPressed(false);
    }
    if (followTried.has(current.environmentId)) return;
    followTried.add(current.environmentId);
    void latestRef.current.connection.connect();
  }, [movedId, connectedThere, openFailed, screenFocused, turnedOff, thread.environmentId]);

  if (handoff === null && threadAwaitsAdoption(thread)) {
    return <AdoptMovedThread thread={thread} canAdopt={canAdopt} />;
  }
  if (handoff === null || (handoff.state === "failed" && dismissed === handoff.handoffId)) {
    return null;
  }
  const machine = handoff.label;

  const keepHere = async () => {
    setCancelling(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.cancel,
      {
        environmentId: thread.environmentId,
        input: { threadId: thread.id },
      },
      { reportFailure: false },
    );
    setCancelling(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    alert(
      mNow(msg("Could not cancel the move")),
      failure instanceof Error ? failure.message : mNow(msg("Try again.")),
    );
  };

  const openThere = async () => {
    if (handoff.state !== "departed") return;
    if (presentations.get(handoff.environmentId)?.connection.phase === "connected") {
      navigation.push("Thread", {
        environmentId: handoff.environmentId,
        threadId: handoff.threadId,
        title: thread.title,
        subtitle: "",
      });
      return;
    }
    // The read-only view has no way to connect, so this press brings a removed machine back.
    if (turnedOff && !catalog.entries.has(handoff.environmentId)) {
      followTried.add(handoff.environmentId);
      setOpenPressed(true);
      const outcome = await connection.connect();
      // The effect above opens the thread, or the read-only view if the connection fails.
      if (outcome.type === "connected" || !navigation.isFocused()) return;
    }
    setOpenPressed(false);
    navigation.push("LinkedThread", {
      viaEnvironmentId: thread.environmentId,
      environmentId: handoff.environmentId,
      threadId: handoff.threadId,
      label: machine,
      title: thread.title,
    });
  };

  const title =
    handoff.state === "pending"
      ? m(msg`Moving to ${{ machine }} when this turn ends`)
      : handoff.state === "departing"
        ? m(msg`Moving to ${{ machine }}…`)
        : handoff.state === "departed"
          ? connection.state.phase === "connecting" || (openPressed && phaseThere === "connecting")
            ? m(msg`Connecting to ${{ machine }}…`)
            : m(msg`This thread continues on ${{ machine }}`)
          : m(msg`Could not move to ${{ machine }}`);
  const detail =
    handoff.state === "pending"
      ? m(msg("Sending a message keeps it here instead."))
      : handoff.state === "departed"
        ? m(msg("This copy is read-only."))
        : handoff.state === "failed"
          ? handoff.lastError
          : null;

  return (
    <View
      layout={{ gap: 8, padding: 12, borderWidth: 1 }}
      style={{ background: theme.screen, borderColor: theme.borderSubtle, cornerRadius: 12 }}
    >
      <Text
        fontSize={14}
        fontWeight="bold"
        color={handoff.state === "failed" ? theme.danger : theme.foreground}
      >
        {title}
      </Text>
      {detail === null ? null : (
        <Text fontSize={14} color={theme.secondary}>
          {detail}
        </Text>
      )}
      {handoff.state === "pending" ? (
        <Button
          label={cancelling ? m(msg("Cancelling…")) : m(msg("Keep it here"))}
          compact
          disabled={cancelling || !canMove}
          onPress={() => void keepHere()}
        />
      ) : handoff.state === "departed" ? (
        <Button
          label={m(msg`Open on ${{ machine }}`)}
          icon="arrow.up.right"
          compact
          disabled={connection.state.phase === "connecting"}
          onPress={() => void openThere()}
        />
      ) : handoff.state === "failed" ? (
        <View layout={{ flexDirection: "row", gap: 8 }}>
          {canMove ? (
            <Button
              label={m(msg("Try again"))}
              compact
              onPress={() =>
                navigation.push("ThreadHandoff", {
                  environmentId: thread.environmentId,
                  threadId: thread.id,
                })
              }
            />
          ) : null}
          <Button
            label={m(msg("Dismiss"))}
            compact
            tone="text"
            onPress={() => {
              // Hidden here at once; clearing it on the environment closes it on every device.
              setDismissed(handoff.handoffId);
              void runAtomCommand(
                appAtomRegistry,
                threadHandoffEnvironment.cancel,
                {
                  environmentId: thread.environmentId,
                  input: { threadId: thread.id, handoffId: handoff.handoffId },
                },
                { reportFailure: false },
              );
            }}
          />
        </View>
      ) : null}
    </View>
  );
}
