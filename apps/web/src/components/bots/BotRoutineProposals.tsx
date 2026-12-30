import { useAtomValue } from "@effect/atom-react";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { Bot } from "@t3tools/contracts/bots";
import type {
  BotRoutineProposal,
  BotRoutineProposalItem,
} from "@t3tools/contracts/botRoutineProposals";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTaskSchedule } from "@t3tools/contracts/scheduledTask";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { CalendarClockIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { botsEnvironment } from "~/state/bots";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { Button } from "../ui/button";

/** Schedules the settings label already words; the rest show their kind. */
const LABELLED_SCHEDULES = new Set(["interval", "fixed_time", "once"]);

/**
 * Routines the bot proposed from a turn its owner didn't start, shown in the owner's chat with the
 * bot. One click makes them exactly as proposed.
 */
export function BotRoutineProposals({
  environmentId,
  bot,
  refreshKey,
  className = "mx-auto flex w-full max-w-3xl flex-col gap-2 px-4 pt-3",
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  /** Changes when the chat gets a new turn, which is how a new proposal arrives. */
  readonly refreshKey: string | null;
  readonly className?: string;
}) {
  const query = useEnvironmentQuery(
    botsEnvironment.routineProposals({ environmentId, input: { botId: bot.id } }),
  );
  const { refresh } = query;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches the server's proposals when the chat gets a new turn, the way a new proposal arrives; proposals have no live feed.
  useEffect(() => {
    if (refreshKey !== null) refresh();
  }, [refreshKey, refresh]);
  const proposals = query.data?.proposals ?? [];
  if (proposals.length === 0) return null;
  return (
    <div className={className}>
      {proposals.map((proposal) => (
        <ProposalCard key={proposal.id} environmentId={environmentId} proposal={proposal} />
      ))}
    </div>
  );
}

function ProposalCard({
  environmentId,
  proposal,
}: {
  readonly environmentId: EnvironmentId;
  readonly proposal: BotRoutineProposal;
}) {
  const gt = useGT();
  const canDecide = useAtomValue(
    botsEnvironment.approveRoutineProposal.permissionAtom(environmentId),
  );
  const approve = useAtomCommand(botsEnvironment.approveRoutineProposal, {
    label: "approve bot routine proposal",
    reportFailure: false,
  });
  const discard = useAtomCommand(botsEnvironment.discardRoutineProposal, {
    label: "discard bot routine proposal",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const decide = async (command: typeof approve) => {
    setBusy(true);
    setFailure(null);
    const result = await command({
      environmentId,
      input: { botId: proposal.botId, proposalId: proposal.id },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
    }
  };

  const count = proposal.routines.length;
  return (
    <section
      className="rounded-lg border border-border bg-card p-3 text-sm"
      aria-label={gt`Routine proposal`}
    >
      <div className="flex items-start gap-2">
        <CalendarClockIcon className="mt-0.5 size-4 shrink-0 text-icon-muted" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            {count === 1 ? (
              <T>
                <Var>{proposal.requestedBy}</Var> asked for a routine
              </T>
            ) : (
              <T>
                <Var>{proposal.requestedBy}</Var> asked for <Var>{count}</Var> routines
              </T>
            )}
          </p>
          {proposal.reason === null ? null : (
            <p className="mt-0.5 text-muted-foreground">{proposal.reason}</p>
          )}
          <ul className="mt-2 flex flex-col gap-1.5">
            {proposal.routines.map((routine, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- a proposal's routines never change or reorder, and titles may repeat.
              <ProposedRoutine key={index} routine={routine} />
            ))}
          </ul>
          <p className="mt-2 text-muted-foreground text-xs">
            <T>Routines run as you and count against your budget.</T>
          </p>
          {failure === null ? null : (
            <p className="mt-1 text-destructive text-xs" role="alert">
              {failure}
            </p>
          )}
          {canDecide ? (
            <div className="mt-2 flex gap-2">
              <Button size="sm" disabled={busy} onClick={() => void decide(approve)}>
                {count === 1 ? gt`Approve routine` : gt`Approve ${{ count }} routines`}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void decide(discard)}
              >
                <T>Discard</T>
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

function ProposedRoutine({ routine }: { readonly routine: BotRoutineProposalItem }) {
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const when = LABELLED_SCHEDULES.has(routine.schedule.type)
    ? scheduleLabel(
        routine.schedule as ScheduledTaskSchedule,
        timestampFormat,
        routine.timeZone,
        null,
        messages,
        locale,
      )
    : routine.schedule.type;
  return (
    <li className="min-w-0">
      <span className="font-medium">{routine.title}</span>
      <span className="text-muted-foreground"> · {when}</span>
      {routine.taskId === undefined ? null : (
        <span className="text-muted-foreground">
          {" "}
          · <T>changes an existing routine</T>
        </span>
      )}
      <p className="line-clamp-2 text-muted-foreground text-xs">{routine.prompt}</p>
    </li>
  );
}
