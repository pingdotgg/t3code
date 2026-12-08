import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { threadContextsOutsideEnvironment } from "@t3tools/shared/composerContextReferences";
import { carriesLinkCredentials } from "@t3tools/shared/hostClassification";
import {
  type ComposerContextRecord,
  type EnvironmentId,
  type EnvironmentMachineKind,
  linkOriginIsFenced,
  type MessageId,
  type OrchestrationV2LinkOrigin,
  type ThreadContextRecord,
  type OrchestrationV2ThreadHandoff,
  type OrchestrationV2ThreadShellHandoff,
  type PeerLinkCreateInput,
  type PeerLinkCreateResult,
  type PeerLinkRemoveInput,
  type PeerLinkRemoveResult,
  type ProjectId,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type ThreadHandoffOption,
  type ThreadHandoffProjectChoice,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Result from "effect/Result";

import { linkRequestFailureMessage } from "./linkRequest.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./state/runtime.ts";

/**
 * A machine the composer can move a started thread to with its next message, the way it picks
 * a model: held until that message, which moves the thread and runs there.
 */
export interface MachinePickRow {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  /** The thread's own machine; picking it keeps the thread here. */
  readonly current: boolean;
  /** Not linked yet: the two machines are linked both ways, with full access, at send. */
  readonly linksOnSend: boolean;
  /** Why it cannot take the thread now; null when it can. */
  readonly reason: string | null;
  readonly projectId: ProjectId | null;
  readonly projectSelectionRequired: boolean;
  readonly projectChoices?: ReadonlyArray<ThreadHandoffProjectChoice>;
}

/** The pick a draft holds until its next message. */
export interface HeldMachinePick {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId?: ProjectId;
  /** Picked before the machines were linked: the send links them both ways first. */
  readonly linksOnSend?: true;
}

interface MachinePickMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
}

/** What this client sees of a machine it is connected to; unknown for one it only reaches by link. */
interface ConnectedMachineFacts {
  readonly movesWithMessage: boolean;
  readonly providers: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly enabled: boolean;
    readonly models?: ReadonlyArray<{ readonly slug: string }>;
  }> | null;
}

/**
 * Why this client cannot link a connected machine and the thread's both ways at send: one of
 * them runs a version that cannot link on send, it may not link on one of them, one has no
 * address the other can reach, or only addresses a link may not be made at, or the machine
 * already links back with less than full access, which only its owner may raise.
 */
export type LinkBlock =
  | "update-source"
  | "update"
  | "links-off-source"
  | "links-off"
  | "permission"
  | "no-address"
  | "no-address-back"
  | "no-safe-address"
  | "no-safe-address-back"
  | "restricted-back";

/** The addresses a link may be made at: the server refuses to send its credentials elsewhere. */
export const linkableUrls = (urls: ReadonlyArray<string>) => urls.filter(carriesLinkCredentials);

/** What linking on send needs to know of each machine, as this client sees it. */
interface LinkOnSendMachine {
  /** It decides itself whether it already links there, so racing sends never replace a link. */
  readonly linksUnlessLinked: boolean;
  /** Its Linked environments setting is on. */
  readonly offersLinks: boolean;
  /** Where the other machine reaches it. */
  readonly urls: ReadonlyArray<string>;
}

/** Why this client cannot link the thread's machine and a connected one both ways at send. */
export function linkOnSendBlock(input: {
  readonly source: LinkOnSendMachine;
  readonly target: LinkOnSendMachine;
  /** This device may mint full-access codes and link on both. */
  readonly mayLink: boolean;
  /** The access the target already links back to the thread's machine with, if it does. */
  readonly linkBackAccess: string | undefined;
}): LinkBlock | null {
  if (!input.source.linksUnlessLinked) return "update-source";
  if (!input.target.linksUnlessLinked) return "update";
  if (!input.source.offersLinks) return "links-off-source";
  if (!input.target.offersLinks) return "links-off";
  if (!input.mayLink) return "permission";
  if (input.target.urls.length === 0) return "no-address";
  if (linkableUrls(input.target.urls).length === 0) return "no-safe-address";
  if (input.source.urls.length === 0) return "no-address-back";
  if (linkableUrls(input.source.urls).length === 0) return "no-safe-address-back";
  if ((input.linkBackAccess ?? "full-access") !== "full-access") return "restricted-back";
  return null;
}

/**
 * The request that links the machine it is sent to with `to`, with full access, unless that
 * machine already links there. Null when no address of `to` can carry the code.
 */
export function linkOnSendRequest(
  to: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly urls: ReadonlyArray<string>;
  },
  pairingCode: string,
): PeerLinkCreateInput | null {
  const [url, ...alternateUrls] = linkableUrls(to.urls);
  if (url === undefined) return null;
  const label = to.label.trim();
  return {
    url,
    ...(alternateUrls.length === 0 ? {} : { alternateUrls }),
    pairingCode,
    access: "full-access",
    // Addresses that answer as another machine are skipped.
    expectedEnvironmentId: to.environmentId,
    ...(label === "" ? {} : { expectedLabel: label }),
    unlessLinked: true,
  };
}

/** Removes the link a send made, and only while it is still that link. */
export const linkOnSendUndo = (
  environmentId: EnvironmentId,
  made: Pick<PeerLinkCreateResult, "linkedAt">,
): PeerLinkRemoveInput => ({ environmentId, linkedAt: made.linkedAt });

/** Why an existing link between the two machines keeps them from linking on send. */
const restrictedLinkBackReason = (
  names: { readonly source: string; readonly machine: string },
  resolve: M = mFallback,
) =>
  resolve(
    msg`${{ machine: names.machine }} links to ${{ source: names.source }} with limited access. Give it full access in Settings → Connections on ${{ machine: names.machine }}.`,
  );

/** Why a machine cannot be linked on send, between the thread's machine and the target. */
function linkBlockReason(
  block: LinkBlock,
  names: { readonly source: string; readonly machine: string },
  resolve: M,
): string {
  switch (block) {
    case "update-source":
      return resolve(msg`Update mTalk on ${{ machine: names.source }}`);
    case "update":
      return resolve(msg`Update mTalk on ${{ machine: names.machine }}`);
    case "links-off-source":
      return resolve(msg`Linked environments is off on ${{ via: names.source }}`);
    case "links-off":
      return resolve(msg`Linked environments is off on ${{ via: names.machine }}`);
    case "permission":
      return resolve(msg("This device cannot link these machines."));
    case "no-address":
      return resolve(
        msg`${{ source: names.source }} has no address for ${{ machine: names.machine }}.`,
      );
    case "no-address-back":
      return resolve(
        msg`${{ source: names.machine }} has no address for ${{ machine: names.source }}.`,
      );
    case "no-safe-address":
      return resolve(
        msg`${{ machine: names.machine }} has no https or Tailscale name that ${{ source: names.source }} can link to.`,
      );
    case "no-safe-address-back":
      return resolve(
        msg`${{ machine: names.source }} has no https or Tailscale name that ${{ source: names.machine }} can link to.`,
      );
    case "restricted-back":
      return restrictedLinkBackReason(names, resolve);
  }
}

/**
 * The picker's rows: the thread's machine, the machines it is linked to (as its server says),
 * then machines this client is connected to that it can link at send. Rows that cannot take the
 * thread stay listed, greyed out with why.
 */
export function machinePickRows(input: {
  readonly source: MachinePickMachine & { readonly movesWithMessage: boolean };
  readonly linked: ReadonlyArray<ThreadHandoffOption>;
  readonly unlinked: ReadonlyArray<MachinePickMachine & { readonly blocked: LinkBlock | null }>;
  readonly machines: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly connected: ReadonlyMap<EnvironmentId, ConnectedMachineFacts>;
  /** The provider and model the thread's next message runs on, and what to call the provider. */
  readonly provider: {
    readonly instanceId: ProviderInstanceId;
    readonly label: string;
    readonly model?: string;
  };
  readonly resolve?: M;
}): ReadonlyArray<MachinePickRow> {
  const resolve = input.resolve ?? mFallback;
  const sourceTooOld = input.source.movesWithMessage
    ? null
    : resolve(msg`Update mTalk on ${{ machine: input.source.label }}`);
  const targetReason = (
    target: MachinePickMachine,
    movesWithMessage: boolean | undefined,
  ): string | null => {
    if (sourceTooOld !== null) return sourceTooOld;
    if (movesWithMessage !== true)
      return resolve(msg`Update mTalk on ${{ machine: target.label }}`);
    const providers = input.connected.get(target.environmentId)?.providers;
    // A machine reached only by link cannot be checked; the moved thread says if it fails there.
    if (providers == null) return null;
    const there = providers.find(
      (provider) => provider.instanceId === input.provider.instanceId && provider.enabled,
    );
    const model = input.provider.model;
    // A provider that lists its models there must list this one; one that lists none takes any.
    const missing =
      there === undefined
        ? input.provider.label.trim() || input.provider.instanceId
        : model !== undefined &&
            (there.models?.length ?? 0) > 0 &&
            !there.models!.some((candidate) => candidate.slug === model)
          ? model
          : null;
    if (missing !== null) {
      return resolve(
        msg`No ${{ provider: missing }} on ${{ machine: target.label }}. Switch model first.`,
      );
    }
    return null;
  };
  const linkedIds = new Set(input.linked.map((option) => option.environmentId));
  const linked = input.linked
    .filter((option) => option.environmentId !== input.source.environmentId)
    .map((option): MachinePickRow => {
      const target = {
        environmentId: option.environmentId,
        label: option.label,
        machine: input.machines.get(option.environmentId) ?? "server",
      };
      // A project still to choose is asked at pick time; any other reason greys it out.
      const blocked = option.reason !== null && option.projectSelectionRequired !== true;
      return {
        ...target,
        current: false,
        linksOnSend: false,
        reason: blocked
          ? option.reason
          : targetReason(
              target,
              option.moveWithMessage ?? input.connected.get(option.environmentId)?.movesWithMessage,
            ),
        projectId: option.projectId,
        projectSelectionRequired: option.projectSelectionRequired === true,
        ...(option.projectChoices === undefined ? {} : { projectChoices: option.projectChoices }),
      };
    });
  const unlinked = input.unlinked
    .filter(
      (machine) =>
        machine.environmentId !== input.source.environmentId &&
        !linkedIds.has(machine.environmentId),
    )
    .map((machine): MachinePickRow => ({
      environmentId: machine.environmentId,
      label: machine.label,
      machine: machine.machine,
      current: false,
      linksOnSend: true,
      reason:
        targetReason(machine, input.connected.get(machine.environmentId)?.movesWithMessage) ??
        (machine.blocked === null
          ? null
          : linkBlockReason(
              machine.blocked,
              { source: input.source.label, machine: machine.label },
              resolve,
            )),
      projectId: null,
      projectSelectionRequired: true,
    }));
  return [
    {
      ...input.source,
      current: true,
      linksOnSend: false,
      reason: null,
      projectId: null,
      projectSelectionRequired: false,
    },
    ...linked,
    ...unlinked,
  ];
}

/** Why a held pick cannot move the thread now; the pick stays until the user changes it. */
export function heldMachinePickBlockReason(
  pick: HeldMachinePick,
  rows: ReadonlyArray<MachinePickRow> | null,
  resolve: M = mFallback,
): string | null {
  // Still asking the machines: the send waits for an answer rather than guessing.
  if (rows === null) return resolve(msg`Checking ${{ machine: pick.label }}…`);
  const row = rows.find((candidate) => candidate.environmentId === pick.environmentId);
  if (row === undefined || row.current) {
    return resolve(msg`${{ machine: pick.label }} can no longer take this thread.`);
  }
  if (row.reason !== null) return row.reason;
  if (row.projectSelectionRequired && pick.projectId === undefined && row.projectId === null) {
    return resolve(msg`Choose a project on ${{ machine: pick.label }}.`);
  }
  return null;
}

/** Whether a started thread can be offered another machine at all; otherwise the label stays locked. */
export function machinePickAvailable(input: {
  readonly canMove: boolean;
  readonly sourceConnected: boolean;
  readonly archived: boolean;
  /** Where a thread that arrived over a link came from; one still fenced to it cannot move on. */
  readonly linkOrigin: OrchestrationV2LinkOrigin | null | undefined;
  readonly sideChat: boolean;
  readonly subagent: boolean;
  readonly handoff: OrchestrationV2ThreadShellHandoff | null | undefined;
  /** Dismissed failures no longer hold the control. */
  readonly failureDismissed: boolean;
  /** An agent's move card is waiting for an answer. */
  readonly openMoveRequest: boolean;
}): boolean {
  const handoff = input.handoff;
  // A failed move that handed its message back is retried by sending; another holds the
  // control until its notice is dismissed.
  const moveUnresolved =
    handoff != null &&
    (handoff.state !== "failed" ||
      (!input.failureDismissed && !failedMoveRetriedBySending(handoff)));
  return (
    input.canMove &&
    input.sourceConnected &&
    !input.archived &&
    // The same rule the server refuses a move by.
    !(input.linkOrigin != null && linkOriginIsFenced(input.linkOrigin)) &&
    !input.sideChat &&
    !input.subagent &&
    !input.openMoveRequest &&
    !moveUnresolved
  );
}

/** A failed move that carried a message, held or already taken back: sending it again retries. */
export function failedMoveRetriedBySending(
  handoff: OrchestrationV2ThreadShellHandoff | null | undefined,
): boolean {
  return (
    handoff?.state === "failed" &&
    (handoff.message !== undefined || handoff.messageReturned === true)
  );
}

/**
 * The message a failed move hands back: it goes back into the composer with the pick set again,
 * so sending retries. Each device takes it back once.
 */
export function returnedMoveMessage(handoff: OrchestrationV2ThreadHandoff | null | undefined) {
  if (handoff?.state !== "failed" || handoff.message === undefined) return null;
  return {
    handoffId: handoff.handoffId,
    message: handoff.message,
    pick: pickOfMove(handoff),
  };
}

/** The pick a move went with, held again so that sending its message retries it. */
export const pickOfMove = (move: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId?: ProjectId | undefined;
}): HeldMachinePick => ({
  environmentId: move.environmentId,
  label: move.label,
  ...(move.projectId === undefined ? {} : { projectId: move.projectId }),
});

/** The cancel that tells the thread this device has a failed move's message back. */
export const moveMessageTakenBack = (
  threadRef: ScopedThreadRef,
  move: { readonly handoffId: string; readonly messageId: MessageId },
) => ({
  environmentId: threadRef.environmentId,
  input: { threadId: threadRef.threadId, handoffId: move.handoffId, messageId: move.messageId },
});

/** A machine's answer to linking unless linked: the link it made, or the one it already had. */
interface LinkAnswer {
  readonly alreadyLinked: boolean;
  readonly access: string;
}

/**
 * Links the thread's machine and a pick that links on send both ways, with full access, before
 * the message moves the thread; resolves to why it could not, or null. Each machine decides
 * whether it is already linked, so racing sends never replace a link; a link this send made there
 * goes again when the one back fails, and only while it is still that link.
 */
export async function linkBothWays<There extends LinkAnswer>(input: {
  readonly linkThere: () => Promise<There | string>;
  readonly linkBack: () => Promise<LinkAnswer | string>;
  readonly restrictedThere: string;
  readonly restrictedBack: string;
  /** Removes the link this send made there; false when it could not or that link was replaced. */
  readonly unlinkThere: (made: There) => Promise<boolean>;
  /** What to say when the link back failed and the one made there could not be removed. */
  readonly leftThere: (linkBackFailure: string) => string;
}): Promise<string | null> {
  // A link with less than full access is its owner's to raise, never this send's.
  const refusal = (answer: LinkAnswer | string, restricted: string) =>
    typeof answer === "string"
      ? answer
      : answer.alreadyLinked && answer.access !== "full-access"
        ? restricted
        : null;
  const there = await input.linkThere();
  const thereRefused = refusal(there, input.restrictedThere);
  if (thereRefused !== null || typeof there === "string") return thereRefused;
  const back = refusal(await input.linkBack(), input.restrictedBack);
  // Only a link this send made is this send's to undo.
  if (back === null || there.alreadyLinked) return back;
  return (await input.unlinkThere(there).catch(() => false)) ? back : input.leftThere(back);
}

/** The pick as the machines answer it: one made to link on send whose machine linked since moves as a linked one. */
export function heldPickNow(
  pick: HeldMachinePick | null,
  rows: ReadonlyArray<MachinePickRow> | null,
): HeldMachinePick | null {
  const row = rows?.find((candidate) => candidate.environmentId === pick?.environmentId);
  if (pick?.linksOnSend !== true || row === undefined || row.linksOnSend) return pick;
  const { linksOnSend: _linksOnSend, ...linked } = pick;
  return linked;
}

/**
 * The connected machines a pick could link on send, each with why it cannot, as `machinePickRows`
 * takes them. Linking both ways needs this client to link on each machine, and each to reach the other.
 */
export function linkOnSendCandidates(input: {
  readonly candidates: ReadonlyArray<MachinePickMachine & { readonly urls: ReadonlyArray<string> }>;
  readonly sourceId: EnvironmentId;
  readonly sourceUrls: ReadonlyArray<string>;
  /** The machine decides itself whether it already links there. */
  readonly linksUnlessLinked: (environmentId: EnvironmentId) => boolean;
  /** The machine's Linked environments setting is on. */
  readonly offersLinks: (environmentId: EnvironmentId) => boolean;
  /** This client may link on both the thread's machine and this one. */
  readonly mayLink: (environmentId: EnvironmentId) => boolean;
  readonly linkBackAccess: (environmentId: EnvironmentId) => string | undefined;
}): ReadonlyArray<MachinePickMachine & { readonly blocked: LinkBlock | null }> {
  return input.candidates.map((machine) => ({
    environmentId: machine.environmentId,
    label: machine.label,
    machine: machine.machine,
    blocked: linkOnSendBlock({
      source: {
        linksUnlessLinked: input.linksUnlessLinked(input.sourceId),
        offersLinks: input.offersLinks(input.sourceId),
        urls: input.sourceUrls,
      },
      target: {
        linksUnlessLinked: input.linksUnlessLinked(machine.environmentId),
        offersLinks: input.offersLinks(machine.environmentId),
        urls: machine.urls,
      },
      mayLink: input.mayLink(machine.environmentId),
      linkBackAccess: input.linkBackAccess(machine.environmentId),
    }),
  }));
}

/** Why a held pick cannot go while the thread cannot be offered another machine at all. */
export function heldPickUnavailableReason(
  input: {
    /** The held pick's machine; null when nothing is picked yet. */
    readonly machine: string | null;
    readonly openMoveRequest: boolean;
    readonly handoff: OrchestrationV2ThreadShellHandoff | null | undefined;
    readonly failureDismissed: boolean;
    readonly canMove: boolean;
    /** The thread's machine, and whether it offers links. */
    readonly source: { readonly label: string; readonly offersLinks: boolean } | null;
  },
  resolve: M = mFallback,
): string {
  const handoff = input.handoff;
  if (input.openMoveRequest) {
    return resolve(msg`Answer the agent's request to move this thread first.`);
  }
  if (handoff?.state === "pending" || handoff?.state === "departing") {
    return resolve(msg`A move to ${{ machine: handoff.label }} is already waiting.`);
  }
  if (
    handoff?.state === "failed" &&
    !failedMoveRetriedBySending(handoff) &&
    !input.failureDismissed
  ) {
    return resolve(msg`Dismiss the notice of the move that failed first.`);
  }
  if (!input.canMove && input.source !== null) {
    return input.source.offersLinks
      ? resolve(msg`This app may not move threads on ${{ machine: input.source.label }}.`)
      : resolve(msg`Linked environments is off on ${{ via: input.source.label }}`);
  }
  return input.machine === null
    ? resolve(msg("This thread cannot move to another machine now."))
    : resolve(msg`${{ machine: input.machine }} can no longer take this thread.`);
}

interface LinkOnSendEnd {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly urls: ReadonlyArray<string>;
}

/**
 * Links the thread's machine and a pick that links on send both ways, with full access, before
 * the message moves the thread; resolves to why it could not, or null. The client supplies how
 * it mints a code and links or unlinks on one machine.
 */
export async function linkPickOnSend(input: {
  readonly pick: HeldMachinePick;
  readonly source: LinkOnSendEnd;
  /** The picked machine as this client is connected to it; undefined when it is not. */
  readonly there: LinkOnSendEnd | undefined;
  readonly mintCode: (environmentId: EnvironmentId) => Promise<Result.Result<string, unknown>>;
  readonly link: (
    from: EnvironmentId,
    request: PeerLinkCreateInput,
  ) => Promise<AtomCommandResult<PeerLinkCreateResult, unknown>>;
  readonly unlink: (
    from: EnvironmentId,
    request: PeerLinkRemoveInput,
  ) => Promise<AtomCommandResult<PeerLinkRemoveResult, unknown>>;
  readonly resolve?: M;
}): Promise<string | null> {
  const resolve = input.resolve ?? mFallback;
  const { pick, source, there } = input;
  if (pick.linksOnSend !== true) return null;
  // Linking reads and writes on both machines, so it needs this client connected to each.
  if (there === undefined) {
    return resolve(msg`${{ machine: pick.label }} can no longer take this thread.`);
  }
  const couldNotLink = resolve(msg`Could not link these machines. Try again.`);
  const failureMessage = (failure: unknown) =>
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "PeerPairingCodeError"
      ? "reason" in failure && failure.reason === "not_allowed"
        ? resolve(msg("This device cannot link these machines."))
        : couldNotLink
      : linkRequestFailureMessage(failure, resolve, couldNotLink);
  /** Links `from` to `to` unless `from` already links there; the link, or why not. */
  const linkOnce = async (
    from: EnvironmentId,
    to: LinkOnSendEnd,
  ): Promise<(PeerLinkCreateResult & { readonly alreadyLinked: boolean }) | string> => {
    const noAddress = resolve(msg`No address reaches ${{ machine: to.label }}.`);
    if (linkableUrls(to.urls).length === 0) return noAddress;
    const code = await input.mintCode(to.environmentId);
    if (Result.isFailure(code)) return failureMessage(code.failure);
    const request = linkOnSendRequest(to, code.success);
    if (request === null) return noAddress;
    const linked = await input.link(from, request);
    if (linked._tag === "Success") {
      return { ...linked.value, alreadyLinked: linked.value.alreadyLinked === true };
    }
    return isAtomCommandInterrupted(linked)
      ? resolve(msg`Linking was interrupted.`)
      : failureMessage(squashAtomCommandFailure(linked));
  };
  const sourceName = source.label;
  // Both ways before anything moves, so the thread can come home the same way.
  return linkBothWays({
    linkThere: () => linkOnce(source.environmentId, there),
    linkBack: () => linkOnce(pick.environmentId, source),
    restrictedThere: restrictedLinkBackReason({ source: pick.label, machine: sourceName }, resolve),
    restrictedBack: restrictedLinkBackReason({ source: sourceName, machine: pick.label }, resolve),
    unlinkThere: (made) =>
      input
        .unlink(source.environmentId, linkOnSendUndo(pick.environmentId, made))
        .then((result) => result._tag === "Success" && result.value.removed),
    leftThere: (linkBackFailure) =>
      `${linkBackFailure} ${resolve(
        msg`A link from ${{ source: sourceName }} to ${{ machine: pick.label }} was left. Remove it in Settings → Connections on ${{ source: sourceName }}.`,
      )}`,
  });
}

/**
 * Why a held pick cannot move the thread with the next message now, or null. `device` is what
 * only a client that keeps an outbox knows: a move cannot wait in it, and messages still in it
 * would be stranded by the move. `keepsFailedMessage` is for a client that cannot take back the
 * message a failed move holds: moving again would replace that move, and its message with it.
 */
export function heldPickSendBlockReason(
  input: {
    readonly held: HeldMachinePick | null;
    readonly rows: ReadonlyArray<MachinePickRow> | null;
    /** The thread can be offered another machine at all; otherwise `unavailable` says why not. */
    readonly available: boolean;
    readonly unavailable: Omit<Parameters<typeof heldPickUnavailableReason>[0], "machine">;
    /** Why asking the machines failed, while they have not answered. */
    readonly optionsError: string | null;
    readonly device?: { readonly sourceConnected: boolean; readonly outboxWaiting: boolean };
    readonly keepsFailedMessage?: boolean;
  },
  resolve: M = mFallback,
): string | null {
  const held = input.held;
  if (held === null) return null;
  if (input.device !== undefined && !input.device.sourceConnected) {
    return resolve(msg("Connect to move this thread."));
  }
  if (input.device?.outboxWaiting === true) {
    return resolve(
      msg("A message is still waiting to send from this device. Send or discard it first."),
    );
  }
  const handoff = input.unavailable.handoff;
  if (
    input.keepsFailedMessage === true &&
    handoff?.state === "failed" &&
    handoff.message !== undefined
  ) {
    return resolve(
      msg("This thread holds a message that was not sent. Get it back on desktop or web first."),
    );
  }
  if (!input.available) {
    return heldPickUnavailableReason({ ...input.unavailable, machine: held.label }, resolve);
  }
  if (input.optionsError !== null) return input.optionsError;
  return heldMachinePickBlockReason(held, input.rows, resolve);
}

/** A thread chip a moving message cannot take along; `unchecked` when nothing here could tell. */
export interface StrandedMoveThread {
  readonly thread: ThreadContextRecord;
  readonly unchecked: boolean;
}

/**
 * The first thread chip in a message that moves the thread which the picked machine cannot read.
 * A pick that links on send links back to the thread's machine before the message goes. When this
 * client cannot read the target's links, the thread's own machine is given the benefit of the
 * doubt; any other machine's thread is refused, since nothing here can check it.
 */
export function strandedThreadForMove(input: {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly sourceId: EnvironmentId;
  readonly pick: HeldMachinePick;
  /** The machines the picked one links to, by name. */
  readonly targetLinks: ReadonlyMap<EnvironmentId, string>;
  /** Whether `targetLinks` is the target's own answer. */
  readonly targetLinksKnown: boolean;
}): StrandedMoveThread | null {
  const linked =
    input.pick.linksOnSend === true || !input.targetLinksKnown
      ? new Map([...input.targetLinks, [input.sourceId, ""]])
      : input.targetLinks;
  const thread = threadContextsOutsideEnvironment({
    text: input.text,
    records: input.records,
    environmentId: input.pick.environmentId,
    linkedEnvironments: linked,
  })[0];
  return thread === undefined ? null : { thread, unchecked: !input.targetLinksKnown };
}

/** What to say about a thread chip that cannot go with the message. */
export function strandedThreadMoveReason(
  stranded: StrandedMoveThread,
  names: { readonly pick: string; readonly owner: string | null },
  resolve: M = mFallback,
): string {
  const title = stranded.thread.title;
  if (stranded.unchecked) {
    return resolve(
      msg`This app can't check whether ${{ machine: names.pick }} can read "${{ title }}". Remove it to send.`,
    );
  }
  return names.owner === null
    ? resolve(
        msg`This machine's agent can't read "${{ title }}". Remove it, or switch back to its machine to send.`,
      )
    : resolve(
        msg`This machine's agent can't read "${{ title }}". Remove it, or switch back to ${{ owner: names.owner }} to send.`,
      );
}

/**
 * How a move that carries a message stands once its start settled. `moving`: the server has the
 * message and delivers it once (a thread already departed took it along). `kept`: the move failed
 * and the thread holds the message. `failed`: the server did not take it. `unknown`: the server
 * could not be asked, or it moved by a start that may have been this one.
 */
export type MoveSendOutcome = "moving" | "kept" | "failed" | "unknown";

type MoveHandoff = OrchestrationV2ThreadShellHandoff;

export async function moveSendOutcome(input: {
  readonly messageId: string;
  /** The start's answer; null when the start failed or was cut off. */
  readonly answer: MoveHandoff | null;
  /** Asks the server how the thread's move stands; undefined when it could not answer. */
  readonly read: () => Promise<MoveHandoff | null | undefined>;
}): Promise<{ readonly outcome: MoveSendOutcome; readonly handoff: MoveHandoff | null }> {
  const carries = (handoff: MoveHandoff) =>
    "message" in handoff && handoff.message?.messageId === input.messageId;
  if (input.answer !== null) {
    const answer = input.answer;
    if (answer.state !== "failed") return { outcome: "moving", handoff: answer };
    return { outcome: carries(answer) ? "kept" : "failed", handoff: answer };
  }
  const now = await input.read();
  if (now === undefined) return { outcome: "unknown", handoff: null };
  if (now === null) return { outcome: "failed", handoff: null };
  if ((now.state === "pending" || now.state === "departing") && carries(now)) {
    return { outcome: "moving", handoff: now };
  }
  if (now.state === "failed" && carries(now)) return { outcome: "kept", handoff: now };
  // A departed thread carries no message, so this start may be the one that moved it.
  if (now.state === "departed") return { outcome: "unknown", handoff: now };
  return { outcome: "failed", handoff: now };
}

/**
 * The steps a message that moves the thread takes once its draft is ready: link when the pick
 * needs it, save the draft's modes on the thread, start the move, then see how it stands. A step
 * that fails stops the rest, so nothing starts after a link or a mode that did not take.
 */
export async function sendMoveWithMessage(input: {
  readonly messageId: string;
  /** Why linking failed, or null when it linked or needed nothing. */
  readonly linkBeforeSend: () => Promise<string | null>;
  /** Each saves one of the draft's modes on the thread when it differs; failures stop the move. */
  readonly saveModes: ReadonlyArray<() => Promise<AtomCommandResult<unknown, unknown>>>;
  readonly start: () => Promise<AtomCommandResult<MoveHandoff, unknown>>;
  readonly read: () => Promise<MoveHandoff | null | undefined>;
  readonly resolve?: M;
}): Promise<{ readonly outcome: MoveSendOutcome; readonly reason: string }> {
  const resolve = input.resolve ?? mFallback;
  const couldNotMove = resolve(msg("The thread could not be moved."));
  const failureReason = (result: { readonly cause: Cause.Cause<unknown> }) => {
    const failure = squashAtomCommandFailure(result);
    return failure instanceof Error && failure.message.trim().length > 0
      ? failure.message
      : couldNotMove;
  };
  const linkFailure = await input.linkBeforeSend();
  if (linkFailure !== null) return { outcome: "failed", reason: linkFailure };
  for (const save of input.saveModes) {
    const saved = await save();
    if (saved._tag === "Failure") return { outcome: "failed", reason: failureReason(saved) };
  }
  const started = await input.start();
  const { outcome } = await moveSendOutcome({
    messageId: input.messageId,
    answer: started._tag === "Success" ? started.value : null,
    read: input.read,
  });
  return {
    outcome,
    reason:
      outcome === "unknown"
        ? resolve(msg("Could not tell whether the thread moved. Check it before sending again."))
        : started._tag === "Failure"
          ? failureReason(started)
          : couldNotMove,
  };
}
