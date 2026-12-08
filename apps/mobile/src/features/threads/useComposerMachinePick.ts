import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  type HeldMachinePick,
  heldMachinePickBlockReason,
  heldPickNow,
  heldPickUnavailableReason,
  linkOnSendCandidates,
  linkPickOnSend,
  type MachinePickRow,
  machinePickAvailable,
  machinePickRows,
} from "@t3tools/client-runtime/machine-pick";
import { threadAwaitsAdoption } from "@t3tools/client-runtime/state/peerLinks";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type ComposerContextRecord,
  type EnvironmentId,
  mcpClientScopes,
  type OrchestrationV2ThreadHandoffMessage,
  type PeerLinkSummary,
  type ProjectId,
  type ProviderInteractionMode,
  resolveEnvironmentMachineKind,
  type RuntimeMode,
  type ThreadHandoffOption,
} from "@t3tools/contracts";
import { threadContextsOutsideEnvironment } from "@t3tools/shared/composerContextReferences";
import { msg, useMessages } from "gt-react-native";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironments } from "../../state/environments";
import {
  peerLinkEnvironment,
  peerLinkListsAtom,
  useLinkableMachines,
  useLinkedEnvironments,
  useMachineUrls,
} from "../../state/peerLinks";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useEnvironmentsWithScopes } from "../../state/session";
import {
  dismissedThreadHandoffsAtom,
  threadHandoffEnvironment,
  useCanMoveThreads,
} from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { setComposerDraftMachinePick, useComposerDraft } from "../../state/use-composer-drafts";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { environmentServerConfigsAtom } from "../../state/server";
import { orchestrationEnvironment } from "../../state/orchestration";
import { threadEnvironment } from "../../state/threads";

/** Linking on send makes full-access links both ways, so this app needs these on each machine. */
const LINK_ON_SEND_SCOPES = [AuthAccessWriteScope, ...mcpClientScopes("full-access")];

export type ComposerMachinePick = ReturnType<typeof useComposerMachinePick>;

/**
 * A started thread's machine, picked in the composer like its model: held in the thread's draft
 * until the next message, which moves the thread there and runs on it. `listing` asks the other
 * machines now, for the picker; otherwise they are asked only while a pick is held.
 */
export function useComposerMachinePick(input: {
  readonly thread: EnvironmentThreadShell | null;
  /** The thread has started, so its machine is otherwise fixed. */
  readonly started: boolean;
  /** An agent's move card is waiting in the thread. */
  readonly openMoveRequest: boolean;
  readonly listing: boolean;
}) {
  const m = useMessages();
  const thread = input.thread;
  const sourceId = thread?.environmentId ?? null;
  const threadKey = thread === null ? null : scopedThreadKey(thread.environmentId, thread.id);
  const draft = useComposerDraft(threadKey);
  const { environments } = useEnvironments();
  // Providers come with the full server config, which the environment list does not carry.
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const canMove = useCanMoveThreads(sourceId);
  const dismissed = useAtomValue(dismissedThreadHandoffsAtom);
  // A message in the outbox exists only on this device, and a moved thread refuses it.
  const queuedThreadKeys = useQueuedThreadKeys();
  const outboxWaiting = threadKey !== null && queuedThreadKeys.has(threadKey);
  const source = environments.find((environment) => environment.environmentId === sourceId);
  const sourceLabel = source?.label ?? null;
  const sourceConnected = source?.connection.phase === "connected";
  const handoff = thread?.handoff ?? null;
  const failureDismissed = handoff?.state === "failed" && dismissed.has(handoff.handoffId);

  const available =
    input.started &&
    thread !== null &&
    machinePickAvailable({
      canMove,
      sourceConnected,
      archived: thread.archivedAt != null,
      awaitingAdoption: threadAwaitsAdoption(thread),
      sideChat: thread.lineage.sideChat === true,
      subagent: thread.lineage.relationshipToParent === "subagent",
      handoff,
      failureDismissed,
      openMoveRequest: input.openMoveRequest,
    });
  // While a message is moving the thread, or once it has moved, the move's own notices show where.
  const settledElsewhere =
    handoff?.state === "departing" ||
    handoff?.state === "departed" ||
    (handoff?.state === "pending" && handoff.message !== undefined);
  // A stored pick holds the next message even when the chip cannot open, so it never runs here.
  const pick = input.started && !settledElsewhere ? (draft.machinePick ?? null) : null;
  const asking = available && (input.listing || pick !== null);

  const selection = draft.modelSelection ?? thread?.modelSelection ?? null;
  const providerEntry = (
    sourceId === null ? undefined : serverConfigs.get(sourceId)
  )?.providers.find((provider) => provider.instanceId === selection?.instanceId);
  const linkedNames = useLinkedEnvironments(available ? sourceId : null);
  const optionsTarget =
    thread === null
      ? null
      : { environmentId: thread.environmentId, input: { threadId: thread.id } };
  const linkedQuery = useEnvironmentQuery(
    asking && optionsTarget !== null ? threadHandoffEnvironment.options(optionsTarget) : null,
  );
  const readOptions = useAtomQueryRunner(threadHandoffEnvironment.options, {
    refresh: true,
    reportFailure: false,
  });
  const linkable = useLinkableMachines(sourceId ?? ("" as EnvironmentId), false);
  const candidates = asking
    ? linkable.filter((machine) => machine.connected && !machine.connectOnly)
    : [];
  const writable = useEnvironmentsWithScopes(
    asking ? [...candidates, ...(sourceId === null ? [] : [{ environmentId: sourceId }])] : [],
    LINK_ON_SEND_SCOPES,
  );
  const sourceUrls = useMachineUrls(sourceId, asking);
  const offersLinks = (environmentId: EnvironmentId) =>
    offersLinkedEnvironments(
      environments.find((environment) => environment.environmentId === environmentId)?.serverConfig,
    );
  // Each machine's own links: one that already links back with less than full access is not
  // raised behind its owner's back.
  const listed = candidates
    .filter(
      (machine) =>
        sourceId !== null &&
        writable.has(sourceId) &&
        writable.has(machine.environmentId) &&
        offersLinks(machine.environmentId),
    )
    .map((machine) => machine.environmentId);
  const lists = useAtomValue(peerLinkListsAtom(listed.join("\n")));
  const linkBack = (environmentId: EnvironmentId) => {
    const list = lists[listed.indexOf(environmentId)];
    if (list === undefined || list._tag !== "Success") return undefined;
    return list.value.links.find(
      (candidate: PeerLinkSummary) =>
        candidate.environmentId === sourceId && candidate.status !== "expired",
    );
  };
  const link = useAtomCommand(peerLinkEnvironment.link, {
    // The failure cause holds the request, and with it the code; keep it out of the logs.
    reportFailure: false,
    reportDefect: false,
  });
  const unlink = useAtomCommand(peerLinkEnvironment.unlink, {
    reportFailure: false,
    reportDefect: false,
  });

  const connected = new Map(
    environments
      .filter((environment) => environment.connection.phase === "connected")
      .map((environment) => [
        environment.environmentId,
        {
          movesWithMessage:
            environment.serverConfig?.environment.capabilities.threadMoveWithMessage === true,
          providers: serverConfigs.get(environment.environmentId)?.providers ?? null,
        },
      ]),
  );
  const machines = new Map(
    environments.map((environment) => [
      environment.environmentId,
      resolveEnvironmentMachineKind(environment.serverConfig),
    ]),
  );
  const linksUnlessLinked = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.environment.capabilities.peerLinkUnlessLinked === true;
  const rowsFor = (linked: ReadonlyArray<ThreadHandoffOption> | null) =>
    !asking || source === undefined || linked === null || selection === null
      ? null
      : machinePickRows({
          source: {
            environmentId: source.environmentId,
            label: source.label,
            machine: resolveEnvironmentMachineKind(source.serverConfig),
            movesWithMessage:
              source.serverConfig?.environment.capabilities.threadMoveWithMessage === true,
          },
          linked,
          unlinked: linkOnSendCandidates({
            candidates,
            sourceId: source.environmentId,
            sourceUrls,
            linksUnlessLinked,
            mayLink: (environmentId) =>
              writable.has(source.environmentId) &&
              writable.has(environmentId) &&
              offersLinks(source.environmentId) &&
              offersLinks(environmentId),
            linkBackAccess: (environmentId) => linkBack(environmentId)?.access,
          }),
          machines,
          connected,
          provider: {
            instanceId: selection.instanceId,
            label: providerEntry ? resolveProviderInstanceDisplayName(providerEntry) : "",
            model: selection.model,
          },
          resolve: m,
        });
  const rows = rowsFor(linkedQuery.data?.options ?? null);
  const held = heldPickNow(pick, rows);
  const optionsError = linkedQuery.data === null ? linkedQuery.error : null;
  const unavailableReason = (machine: string) =>
    heldPickUnavailableReason(
      {
        machine,
        openMoveRequest: input.openMoveRequest,
        handoff,
        failureDismissed,
        canMove,
        source:
          sourceLabel === null || sourceId === null
            ? null
            : { label: sourceLabel, offersLinks: offersLinks(sourceId) },
      },
      m,
    );
  // A move cannot wait in the device outbox, and messages still in it would be stranded by it.
  const deviceReason = !sourceConnected
    ? m(msg("Connect to move this thread."))
    : outboxWaiting
      ? m(msg("A message is still waiting to send from this device. Send or discard it first."))
      : null;
  const blockReason =
    held === null
      ? null
      : (deviceReason ??
        (!available
          ? unavailableReason(held.label)
          : optionsError !== null
            ? optionsError
            : heldMachinePickBlockReason(held, rows, m)));
  /**
   * Why the held pick cannot go now. A reason from the machines' answer may be stale (one that
   * was off is back), so it is asked afresh once before refusing; any other reason holds at once.
   */
  const blockReasonNow = async (): Promise<string | null> => {
    if (
      held === null ||
      blockReason === null ||
      deviceReason !== null ||
      !available ||
      optionsTarget === null
    ) {
      return blockReason;
    }
    const fresh = await readOptions(optionsTarget);
    if (fresh._tag === "Failure") return formatEnvironmentQueryError(fresh.cause, m);
    const freshRows = rowsFor(fresh.value.options);
    const freshHeld = heldPickNow(pick, freshRows);
    return freshHeld === null ? null : heldMachinePickBlockReason(freshHeld, freshRows, m);
  };

  // The machines the picked one can read threads on; unknown while this app cannot ask it.
  const targetId = held?.environmentId ?? null;
  const targetLinks = useLinkedEnvironments(targetId);
  const targetKnown =
    targetId !== null &&
    environments.find((environment) => environment.environmentId === targetId)?.connection.phase ===
      "connected";
  /** Why a thread chip in the message cannot go with it to the picked machine. */
  const strandedThreadReason = (
    text: string,
    records: ReadonlyArray<ComposerContextRecord>,
  ): string | null => {
    if (held === null || sourceId === null) return null;
    // A pick that links on send links back to this thread's machine before the message goes.
    // When this app cannot read the target's links, the thread's own machine is given the
    // benefit of the doubt; any other machine's thread is refused, since nothing here can check.
    const linked =
      held.linksOnSend === true || !targetKnown
        ? new Map([...targetLinks, [sourceId, ""]])
        : targetLinks;
    const stranded = threadContextsOutsideEnvironment({
      text,
      records,
      environmentId: held.environmentId,
      linkedEnvironments: linked,
    })[0];
    if (stranded === undefined) return null;
    if (!targetKnown) {
      return m(
        msg`This app can't check whether ${{ machine: held.label }} can read "${{ title: stranded.title }}". Remove it to send.`,
      );
    }
    const owner = environments.find(
      (environment) => environment.environmentId === stranded.environmentId,
    )?.label;
    return owner === undefined
      ? m(
          msg`This machine's agent can't read "${{ title: stranded.title }}". Remove it, or switch back to its machine to send.`,
        )
      : m(
          msg`This machine's agent can't read "${{ title: stranded.title }}". Remove it, or switch back to ${{ owner }} to send.`,
        );
  };

  const setPick = (next: HeldMachinePick | null) => {
    if (threadKey !== null) setComposerDraftMachinePick(threadKey, next);
  };
  const pickRow = (row: MachinePickRow, projectId: ProjectId | null) =>
    setPick(
      row.current
        ? null
        : {
            environmentId: row.environmentId,
            label: row.label,
            ...(projectId === null ? {} : { projectId }),
            ...(row.linksOnSend ? { linksOnSend: true as const } : {}),
          },
    );

  /** Links both machines with full access when the pick needs it; resolves to why not, or null. */
  const linkBeforeSend = async (): Promise<string | null> => {
    if (held === null || held.linksOnSend !== true || sourceId === null) return null;
    return linkPickOnSend({
      pick: held,
      source: { environmentId: sourceId, label: sourceLabel ?? "", urls: sourceUrls },
      there: linkable.find(
        (machine) => machine.environmentId === held.environmentId && machine.connected,
      ),
      mintCode: (environmentId) => mintPairingCodeOn(environmentId, "full-access"),
      link: (environmentId, request) => link({ environmentId, input: request }),
      unlink: (environmentId, request) => unlink({ environmentId, input: request }),
      resolve: m,
    });
  };

  const startMove = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const setRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, { reportFailure: false });
  const setInteractionMode = useAtomCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  // Read fresh from the server: the shell this app holds can lag a failed start.
  const readThreadFamily = useAtomQueryRunner(orchestrationEnvironment.threadFamily, {
    reportFailure: false,
    refresh: true,
  });
  /**
   * Moves the thread to the held pick with `message`, linking first when the pick needs it.
   * `moving`: the server has the message and delivers it once. `kept`: the move failed and the
   * server keeps the message for desktop or web to take back. `failed`: nothing went; the draft
   * is the sender's to give back, with why.
   */
  const moveWithMessage = async (
    message: OrchestrationV2ThreadHandoffMessage,
    settings: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ): Promise<
    | { readonly outcome: "moving" }
    | { readonly outcome: "kept" }
    | { readonly outcome: "failed"; readonly reason: string }
  > => {
    if (held === null || thread === null) {
      return { outcome: "failed", reason: m(msg("The thread could not be moved.")) };
    }
    const failed = (failure: unknown) => ({
      outcome: "failed" as const,
      reason:
        (failure instanceof Error && failure.message.trim().length > 0 ? failure.message : null) ??
        m(msg("The thread could not be moved.")),
    });
    const linkFailure = await linkBeforeSend();
    if (linkFailure !== null) return { outcome: "failed", reason: linkFailure };
    const threadRef = { environmentId: thread.environmentId, input: { threadId: thread.id } };
    const createdAt = new Date().toISOString();
    // The draft's permission and plan modes ride the move, like its model.
    if (settings.runtimeMode !== thread.runtimeMode) {
      const saved = await setRuntimeMode({
        environmentId: thread.environmentId,
        input: { threadId: thread.id, runtimeMode: settings.runtimeMode, createdAt },
      });
      if (saved._tag === "Failure") return failed(squashAtomCommandFailure(saved));
    }
    if (settings.interactionMode !== thread.interactionMode) {
      const saved = await setInteractionMode({
        environmentId: thread.environmentId,
        input: { threadId: thread.id, interactionMode: settings.interactionMode, createdAt },
      });
      if (saved._tag === "Failure") return failed(squashAtomCommandFailure(saved));
    }
    const started = await startMove({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.id,
        environmentId: held.environmentId,
        ...(held.projectId === undefined ? {} : { projectId: held.projectId }),
        message,
      },
    });
    // A failed or cut-off start may still have reached the server, so ask it how the move stands.
    const handoffNow =
      started._tag === "Success"
        ? started.value
        : await readThreadFamily(threadRef).then((family) =>
            family._tag === "Success"
              ? (family.value.threads.find((candidate) => candidate.id === thread.id)?.handoff ??
                null)
              : null,
          );
    const carries =
      handoffNow !== null &&
      "message" in handoffNow &&
      handoffNow.message?.messageId === message.messageId;
    // The server holds this message and delivers it once; giving it back could send it twice.
    if (carries && (handoffNow?.state === "pending" || handoffNow?.state === "departing")) {
      return { outcome: "moving" };
    }
    if (carries && handoffNow?.state === "failed") return { outcome: "kept" };
    return started._tag === "Failure"
      ? failed(squashAtomCommandFailure(started))
      : { outcome: "failed", reason: m(msg("The thread could not be moved.")) };
  };

  const offersOtherMachines =
    available &&
    (linkedNames.size > 0 ||
      environments.some(
        (environment) =>
          environment.environmentId !== sourceId &&
          environment.connection.phase === "connected" &&
          offersLinkedEnvironments(environment.serverConfig),
      ));

  return {
    /** The chip opens the list of machines; otherwise it is the machine's name alone. */
    interactive: available && (offersOtherMachines || held !== null),
    rows,
    error: optionsError,
    retry: linkedQuery.refresh,
    held,
    sourceLabel,
    sourceMachine: resolveEnvironmentMachineKind(source?.serverConfig ?? null),
    blockReason,
    blockReasonNow,
    strandedThreadReason,
    moveWithMessage,
    pickRow,
    keepHere: () => setPick(null),
  };
}
