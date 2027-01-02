import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type CaptainGroupOffer,
  makeCaptain,
  prepareCaptainAvatar,
  supportsCaptainAvatars,
  moveThreadsWithOneUndo,
} from "@t3tools/client-runtime/state/captain";
import {
  captainClaimEnvironments,
  captainLinkDraft,
  type CaptainLinkNeed,
  type CaptainMove,
  offerCaptainLinkWithAlert,
} from "@t3tools/client-runtime/state/captain-moves";
import { linkableMachines } from "@t3tools/client-runtime/link-request";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import * as Result from "effect/Result";
import { msg, type M } from "gt-react-native";
import { Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { pickCaptainAvatar } from "../../lib/composerImages";
import { appAtomRegistry } from "../../state/atom-registry";
import { linkDraftAtom } from "../../state/linkDraft";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { environmentServerConfigsAtom } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { showThreadUndoNotice } from "../home/thread-undo-notice";

/** The machines that hand threads to captains on other machines. */
export const captainClaimEnvironmentsAtom = Atom.make((get) =>
  captainClaimEnvironments(get(environmentServerConfigsAtom)),
).pipe(Atom.withLabel("mobile-captain-claim-environments"));

type ThreadRef = Pick<EnvironmentThreadShell, "environmentId" | "id">;

export async function changeCaptainAvatar(thread: ThreadRef, clear: boolean, m: M) {
  const { environmentId, id: threadId } = thread;
  const title = m(msg("Could not update captain avatar"));
  let avatar: string | null | undefined;
  try {
    avatar = await prepareCaptainAvatar(
      { environmentId, threadId },
      clear ? null : pickCaptainAvatar,
      (id) =>
        readEnvironmentScope(id, AuthOrchestrationOperateScope) &&
        supportsCaptainAvatars(appAtomRegistry.get(environmentServerConfigsAtom).get(id)),
    );
  } catch {
    Dialog.alert(title, m(msg("Choose another image and try again.")));
    return;
  }
  if (avatar === undefined) return;
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setCaptainAvatar,
    { environmentId, input: { threadId, avatar } },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
    Dialog.alert(
      title,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Check the connection and try again.")),
    );
  }
}

async function sendCaptain(thread: ThreadRef, captain: boolean, m: M): Promise<boolean> {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setCaptain,
    { environmentId: thread.environmentId, input: { threadId: thread.id, captain } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return true;
  if (!isAtomCommandInterrupted(result)) {
    Dialog.alert(
      captain
        ? m(msg("Could not make this thread a captain"))
        : m(msg("Could not turn this captain back into a thread")),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Check the connection and try again.")),
    );
  }
  return false;
}

function askAboutGroup(offer: CaptainGroupOffer) {
  return new Promise<"move" | "alone" | null>((resolve) => {
    const move = { text: offer.move, isPreferred: true, onPress: () => resolve("move") };
    const alone = { text: offer.alone, onPress: () => resolve("alone") };
    const cancel = { text: offer.cancel, style: "cancel" as const, onPress: () => resolve(null) };
    Dialog.alert(
      offer.title,
      offer.message,
      // iOS stacks the first choice on top. Android fills the last one.
      Platform.OS === "ios" ? [move, alone, cancel] : [cancel, alone, move],
      { cancelable: true, onDismiss: () => resolve(null) },
    );
  });
}

/**
 * Makes a thread a captain, or an ordinary thread again. A thread in a group asks first whether
 * the rest of the group moves to it. Resolves to whether it did.
 */
export function setThreadCaptain(thread: ThreadRef, captain: boolean, m: M): Promise<boolean> {
  if (!captain) return sendCaptain(thread, false, m);
  return makeCaptain(
    {
      ref: { environmentId: thread.environmentId, threadId: thread.id },
      readThreads: () =>
        appAtomRegistry.get(environmentThreadShells.liveNavigationThreadShellsAtom),
      claims: appAtomRegistry.get(captainClaimEnvironmentsAtom),
      ask: askAboutGroup,
      promote: () => sendCaptain(thread, true, m),
      move: (threads) =>
        void moveThreads(
          threads.map(({ environmentId, id }) => ({ environmentId, threadId: id })),
          { to: { environmentId: thread.environmentId, threadId: thread.id } },
          m,
        ),
    },
    m,
  );
}

const offerLink = (need: CaptainLinkNeed, m: M) => {
  const { captainEnvironmentId: source, threadEnvironmentId: target } = need;
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const label = (id: EnvironmentId) => presentations.get(id)?.entry.target.label ?? "";
  return offerCaptainLinkWithAlert(
    {
      names: { source: label(source), target: label(target) },
      machine: linkableMachines({
        environments: [...presentations].map(([environmentId, presentation]) => ({
          ...presentation,
          environmentId,
        })),
        threadEnvironmentId: source,
        links: [],
        connect: appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom).environments,
      }).find((machine) => machine.environmentId === target),
      mint: mintPairingCodeOn,
      link: async (input) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          peerLinkEnvironment.link,
          { environmentId: source, input },
          // The failure cause holds the request, and with it the code; keep it out of the console.
          { reportFailure: false, reportDefect: false },
        );
        return result._tag === "Success"
          ? Result.succeed(result.value)
          : Result.fail(squashAtomCommandFailure(result));
      },
      ask: (title, message, buttons) =>
        new Promise((resolve) =>
          Dialog.alert(
            title,
            message,
            buttons.map((button, index) => ({
              text: button.title,
              ...(button.cancel ? { style: "cancel" as const } : {}),
              onPress: () => resolve(index),
            })),
            { cancelable: true, onDismiss: () => resolve(0) },
          ),
        ),
      openForm: () => {
        appAtomRegistry.set(linkDraftAtom(source), captainLinkDraft(target));
        whenRootNavigationReady(() =>
          rootNavigationRef.navigate("SettingsLinkEnvironment", { environmentId: source }),
        );
      },
    },
    m,
  );
};

const moveThreads = (threads: ReadonlyArray<ScopedThreadRef>, move: CaptainMove, m: M) =>
  moveThreadsWithOneUndo(
    threads,
    move,
    {
      moves: {
        assign: ({ environmentId, threadId }, direction) =>
          runAtomCommand(
            appAtomRegistry,
            threadEnvironment.assignCaptain,
            { environmentId, input: { threadId, move: direction } },
            { reportFailure: false },
          ),
        moveLinked: (captain, thread, direction) =>
          runAtomCommand(
            appAtomRegistry,
            threadEnvironment.moveLinkedToCaptain,
            {
              environmentId: captain.environmentId,
              input: {
                captainThreadId: captain.threadId,
                environmentId: thread.environmentId,
                threadId: thread.threadId,
                move: direction,
              },
            },
            { reportFailure: false },
          ),
        offerLink: (need) => offerLink(need, m),
      },
      alert: (title, message) => Dialog.alert(title, message),
      showUndo: showThreadUndoNotice,
    },
    m,
  );

/** Moves a thread to a captain, or takes it back from the one that runs it. Both can be undone. */
export function moveThreadToCaptain(thread: ThreadRef, move: CaptainMove, m: M): Promise<void> {
  return moveThreads([{ environmentId: thread.environmentId, threadId: thread.id }], move, m);
}
