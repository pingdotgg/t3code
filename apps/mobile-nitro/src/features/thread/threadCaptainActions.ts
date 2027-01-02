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
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Result from "effect/Result";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { m } from "../../i18n/messages.ts";
import { openTabDetail } from "../../navigation/rootNavigation.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { pickCaptainAvatar } from "../../state/composerAttachments.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { linkDraftAtom } from "../../state/linkDraft.ts";
import { mintPairingCodeOn, peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { alert, showAlert } from "../../ui/uikit.ts";
import { showThreadUndoNotice } from "../home/threadUndoNotice.ts";

/** The machines that hand threads to captains on other machines. */
export const readCaptainClaims = () =>
  captainClaimEnvironments(appAtomRegistry.get(environmentServerConfigsAtom));

export async function changeCaptainAvatar(
  { environmentId, threadId }: ScopedThreadRef,
  clear: boolean,
) {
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
    alert(title, m(msg("Choose another image and try again.")));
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
    alert(
      title,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Check the connection and try again.")),
    );
  }
}

async function sendCaptain(
  { environmentId, threadId }: ScopedThreadRef,
  captain: boolean,
): Promise<boolean> {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setCaptain,
    { environmentId, input: { threadId, captain } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return true;
  if (!isAtomCommandInterrupted(result)) {
    alert(
      captain
        ? m(msg("Could not make this thread a captain"))
        : m(msg("Could not turn this captain back into a thread")),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Check the connection and try again.")),
    );
  }
  return false;
}

async function askAboutGroup(offer: CaptainGroupOffer) {
  const move = { answer: "move" as const, action: { title: offer.move } };
  const alone = { answer: "alone" as const, action: { title: offer.alone } };
  const cancel = { answer: null, action: { title: offer.cancel, style: "cancel" as const } };
  // iOS stacks the first choice on top. Android makes the last one the main button.
  const choices = Platform.OS === "ios" ? [move, alone, cancel] : [cancel, alone, move];
  const index = await showAlert(
    offer.title,
    offer.message,
    choices.map(({ action }) => action),
  );
  return choices[index]?.answer ?? null;
}

/**
 * Makes a thread a captain, or an ordinary thread again. A thread in a group asks first whether
 * the rest of the group moves to it. Resolves to whether it did.
 */
export function setThreadCaptain(threadRef: ScopedThreadRef, captain: boolean): Promise<boolean> {
  if (!captain) return sendCaptain(threadRef, false);
  return makeCaptain(
    {
      ref: threadRef,
      readThreads: () =>
        appAtomRegistry.get(environmentThreadShells.liveNavigationThreadShellsAtom),
      claims: readCaptainClaims(),
      ask: askAboutGroup,
      promote: () => sendCaptain(threadRef, true),
      move: (threads) =>
        void moveThreads(
          threads.map(({ environmentId, id }) => ({ environmentId, threadId: id })),
          { to: threadRef },
        ),
    },
    m,
  );
}

const offerLink = (need: CaptainLinkNeed) => {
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
        showAlert(
          title,
          message,
          buttons.map((button) => ({
            title: button.title,
            ...(button.cancel ? { style: "cancel" as const } : {}),
          })),
        ),
      openForm: () => {
        appAtomRegistry.set(linkDraftAtom(source), captainLinkDraft(target));
        openTabDetail("SettingsTab", "LinkEnvironment", { environmentId: source });
      },
    },
    m,
  );
};

const moveThreads = (threads: ReadonlyArray<ScopedThreadRef>, move: CaptainMove) =>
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
        offerLink: offerLink,
      },
      alert,
      showUndo: showThreadUndoNotice,
    },
    m,
  );

/** Moves a thread to a captain, or takes it back from the one that runs it. Both can be undone. */
export function moveThreadToCaptain(threadRef: ScopedThreadRef, move: CaptainMove): Promise<void> {
  return moveThreads([threadRef], move);
}
