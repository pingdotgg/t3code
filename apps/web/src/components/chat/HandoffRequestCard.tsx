import { useAtomValue } from "@effect/atom-react";
import {
  HANDOFF_LINK_DEFAULT_ACCESS,
  handoffLinkCandidates,
  handoffRequestDisplay,
  type HandoffRequestItem,
  handoffRequestTarget,
} from "@t3tools/client-runtime/handoff-request";
import { linkRequestFailureMessage } from "@t3tools/client-runtime/link-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type ProjectId,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { T, msg, useGT, useMessages } from "gt-react";
import { CheckIcon, LockIcon, MinusIcon, MonitorUpIcon } from "lucide-react";
import { useRef, useState } from "react";

import { mintPairingCodeOn } from "~/state/peerPairingCode";
import { peerLinkEnvironment, useLinkableMachines } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentsWithScope } from "~/state/session";
import { canMoveThreadsAtom, threadHandoffEnvironment } from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { LinkAccessPicker } from "../settings/LinkAccessPicker";
import { ConversationOnlyNote, useHandoffProject } from "./useHandoffProject";
import { WorkLogRow } from "./WorkLog";

const TITLE = msg("Move this thread");

/** An agent's ask to move its thread: the user picks the machine and moves it, or declines. */
export function HandoffRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: HandoffRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const m = useMessages();
  const display = handoffRequestDisplay(props.item, props.visibility, m);
  if (display.kind === "pending") {
    return <PendingHandoffRequest environmentId={props.environmentId} item={props.item} />;
  }
  const Icon =
    display.kind === "pending-elsewhere" ? LockIcon : display.accepted ? CheckIcon : MinusIcon;
  return (
    <WorkLogRow
      data-v2-item-type={props.item.type}
      icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
      label={
        <>
          {m(TITLE)} · {display.label}
        </>
      }
    />
  );
}

function PendingHandoffRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: HandoffRequestItem;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const canMove = useAtomValue(canMoveThreadsAtom(props.environmentId));
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: props.environmentId,
      input: { threadId: item.threadId },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const link = useAtomCommand(peerLinkEnvironment.link, {
    // The failure cause holds the request, and with it the code; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [justLinked, setJustLinked] = useState<EnvironmentId | null>(null);
  const [access, setAccess] = useState<AuthMcpClientAccess>(HANDOFF_LINK_DEFAULT_ACCESS);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before a render.
  const inFlight = useRef(false);
  const options = targets.data?.options ?? [];
  // Machines this client is connected to and may link the thread's environment to itself.
  const candidates = handoffLinkCandidates(useLinkableMachines(props.environmentId, true));
  const mayLink = useEnvironmentsWithScope(candidates, AuthAccessWriteScope);
  // Linking is changed on this thread's machine too, which this session may not be allowed to.
  const mayLinkHere = useAtomValue(peerLinkEnvironment.link.permissionAtom(props.environmentId));
  const linkable = candidates.filter(
    (machine) =>
      targets.data !== null &&
      mayLinkHere &&
      machine.environmentId !== justLinked &&
      mayLink.has(machine.environmentId) &&
      !options.some((option) => option.environmentId === machine.environmentId),
  );
  const canRetryTargets =
    targets.error !== null ||
    options.some((option) => option.reason !== null && !option.projectSelectionRequired) ||
    (justLinked !== null && !options.some((option) => option.environmentId === justLinked));
  const wanted = picked ?? item.environmentId;
  const toLink = linkable.find((machine) => machine.environmentId === wanted);
  const chosen = toLink === undefined ? handoffRequestTarget(options, wanted) : undefined;
  const target = toLink ?? chosen;
  const suggestedProject =
    target?.environmentId === item.environmentId ? item.projectId : undefined;
  const needsProject = suggestedProject === undefined && chosen?.projectSelectionRequired === true;
  const conversationOnly = chosen?.conversationOnly === true;
  const project = useHandoffProject(
    { environmentId: props.environmentId, threadId: item.threadId },
    target?.environmentId,
    needsProject,
    submitting || !canMove,
    chosen?.projectChoices,
  );

  const answer = async (send: () => ReturnType<typeof start> | ReturnType<typeof cancel>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await send().finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt`The thread could not be moved.`);
  };
  const disabled = submitting || !canMove;

  const move = (environmentId: EnvironmentId, projectId?: ProjectId) =>
    start({
      environmentId: props.environmentId,
      input: {
        threadId: item.threadId,
        environmentId,
        turnItemId: item.id,
        ...(projectId === undefined ? {} : { projectId }),
        ...(conversationOnly ? { conversationOnly } : {}),
      },
    });

  /** Links the thread's environment to `machine`; resolves to what went wrong, or null. */
  const linkTo = async (machine: (typeof linkable)[number]): Promise<unknown> => {
    const [url, ...alternateUrls] = machine.urls;
    if (url === undefined) return "interrupted";
    const code = await mintPairingCodeOn(machine.environmentId, access);
    if (Result.isFailure(code)) return code.failure;
    const linked = await link({
      environmentId: props.environmentId,
      input: {
        url,
        ...(alternateUrls.length === 0 ? {} : { alternateUrls }),
        pairingCode: code.success,
        access,
        expectedEnvironmentId: machine.environmentId,
        expectedLabel: machine.label,
      },
    });
    if (linked._tag !== "Failure") return null;
    return isAtomCommandInterrupted(linked) ? "interrupted" : squashAtomCommandFailure(linked);
  };

  const linkMachine = async (machine: (typeof linkable)[number]) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const failure = await linkTo(machine);
    inFlight.current = false;
    setSubmitting(false);
    if (failure !== null) {
      if (failure !== "interrupted") setError(linkRequestFailureMessage(failure, m));
      return;
    }
    setJustLinked(machine.environmentId);
    targets.refresh();
  };

  const moveToTarget = (projectId?: ProjectId) => {
    if (chosen !== undefined) void answer(() => move(chosen.environmentId, projectId));
  };

  return (
    <section
      data-v2-item-type={item.type}
      aria-label={m(TITLE)}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h3 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <MonitorUpIcon className="size-3.5 shrink-0 text-icon-muted" aria-hidden />
          <T>Move this thread to another machine?</T>
        </h3>
        <p className="text-xs text-muted-foreground">
          <T>This copy becomes read-only after the move.</T>
        </p>
      </div>
      <Select
        value={target?.environmentId ?? null}
        disabled={disabled || (options.length === 0 && linkable.length === 0)}
        onValueChange={(value) => {
          if (value) setPicked(value);
        }}
      >
        <SelectTrigger size="sm" aria-label={gt`Machine to continue on`}>
          <SelectValue>
            {target?.label ??
              (targets.data === null && targets.error === null
                ? gt`Asking linked machines…`
                : gt`Choose a machine`)}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {options.map((option) => (
            <SelectItem
              key={option.environmentId}
              value={option.environmentId}
              disabled={option.reason !== null && !option.projectSelectionRequired}
            >
              {option.reason === null || option.projectSelectionRequired
                ? option.label
                : `${option.label}: ${option.reason}`}
            </SelectItem>
          ))}
          {linkable.map((machine) => (
            <SelectItem key={machine.environmentId} value={machine.environmentId}>
              {gt`${{ machine: machine.label }} (not linked yet)`}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {toLink !== undefined ? (
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-xs text-muted-foreground">
            {gt`This machine is not linked to ${{ machine: toLink.label }} yet. Link the machines before you confirm the move. Choose what agents here may do there.`}
          </p>
          <LinkAccessPicker value={access} onChange={setAccess} disabled={disabled} forWriting />
        </div>
      ) : null}
      {canRetryTargets ? (
        <Button
          type="button"
          size="sm"
          variant="ghost-muted"
          disabled={disabled || targets.isPending}
          onClick={() => {
            setError(null);
            targets.refresh();
          }}
        >
          <T>Try again</T>
        </Button>
      ) : null}
      {project.picker}
      {conversationOnly ? <ConversationOnlyNote /> : null}
      {needsProject && project.picker === null && project.clone === undefined ? (
        <p className="text-xs text-muted-foreground">
          {chosen?.reason ?? gt`No project is available on this machine.`}
        </p>
      ) : null}
      {(error ?? targets.error) !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error ?? targets.error}
        </p>
      ) : !canMove ? (
        <p className="text-xs text-muted-foreground">
          <T>Only someone who can run agents on this machine can move it or decline.</T>
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost-muted"
          disabled={disabled}
          onClick={() =>
            void answer(() =>
              cancel({
                environmentId: props.environmentId,
                input: { threadId: item.threadId, turnItemId: item.id },
              }),
            )
          }
        >
          <T>Not now</T>
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={
            disabled ||
            target === undefined ||
            (needsProject && !project.projectId && !project.clone)
          }
          onClick={() => {
            if (toLink !== undefined) void linkMachine(toLink);
            else if (project.clone) project.clone(moveToTarget);
            else moveToTarget(project.projectId ?? suggestedProject);
          }}
        >
          {project.clone ? (
            gt`Add project and move`
          ) : toLink === undefined ? (
            conversationOnly ? (
              <T>Move conversation</T>
            ) : (
              <T>Move</T>
            )
          ) : (
            gt`Link machine`
          )}
        </Button>
      </div>
    </section>
  );
}
