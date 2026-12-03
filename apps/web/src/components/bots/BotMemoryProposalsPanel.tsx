import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, type BotId, type BotMemoryProposal } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

const CATEGORY_LABELS: Record<BotMemoryProposal["category"], string> = {
  fact: "Fact",
  preference: "Preference",
  lesson: "Lesson",
};

function categoryLabel(category: BotMemoryProposal["category"]): string {
  return CATEGORY_LABELS[category];
}

export function BotMemoryProposalsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly proposals: ReadonlyArray<BotMemoryProposal>;
  readonly memoryByBotId?: Readonly<Record<string, string>> | undefined;
  readonly canOperate: boolean;
  readonly busyProposalId: BotMemoryProposal["id"] | null;
  readonly onAccept: (proposalId: BotMemoryProposal["id"]) => void;
  readonly onDelete: (proposalId: BotMemoryProposal["id"]) => void;
}) {
  const {
    environmentId,
    proposals,
    memoryByBotId,
    canOperate,
    busyProposalId,
    onAccept,
    onDelete,
  } = props;
  const gt = useGT();
  if (proposals.length === 0) return null;
  return (
    <section aria-label={gt("Memory proposals")} className="mb-4 rounded-xl border p-4">
      <h2 className="mb-3 text-sm font-semibold">
        <T>Memory proposals</T>
      </h2>
      <ul className="flex flex-col gap-3">
        {proposals.map((proposal) => {
          const busy = busyProposalId === proposal.id;
          return (
            <li key={proposal.id} className="rounded-lg border p-3">
              <div className="mb-1.5 flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium">
                  {categoryLabel(proposal.category)}
                </span>
                <span className="text-2xs text-muted-foreground">
                  {proposal.mode === "replace" ? <T>Replaces memory</T> : <T>Appends to memory</T>}
                </span>
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId, threadId: proposal.provenance.threadId }}
                  className="rounded-sm text-2xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {proposal.provenance.runId === undefined
                    ? gt("Source thread {threadId}", { threadId: proposal.provenance.threadId })
                    : gt("Source thread {threadId}, run {runId}", {
                        threadId: proposal.provenance.threadId,
                        runId: proposal.provenance.runId,
                      })}
                </Link>
              </div>
              {proposal.mode === "replace" && memoryByBotId?.[proposal.botId] !== undefined ? (
                <div className="mb-2 flex flex-col gap-1">
                  <span className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                    <T>Current memory (will be replaced)</T>
                  </span>
                  <pre className="max-h-40 overflow-y-auto rounded-md border bg-muted/40 p-2 text-xs whitespace-pre-wrap text-muted-foreground">
                    {memoryByBotId[proposal.botId] === ""
                      ? gt("(empty)")
                      : memoryByBotId[proposal.botId]}
                  </pre>
                </div>
              ) : null}
              <p className="mb-2 text-sm whitespace-pre-wrap">{proposal.text}</p>
              {proposal.provenance.fromUntrustedInput ? (
                <p className="mb-2 flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5 text-2xs">
                  <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
                  <T>
                    Source run read untrusted external input. Verify before accepting into
                    MEMORY.md.
                  </T>
                </p>
              ) : null}
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  disabled={!canOperate || busy}
                  onClick={() => onAccept(proposal.id)}
                >
                  <T>Accept</T>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!canOperate || busy}
                  aria-label={gt("Delete proposal")}
                  onClick={() => onDelete(proposal.id)}
                >
                  <Trash2Icon className="size-3.5" aria-hidden />
                  <T>Delete</T>
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="mt-3 text-2xs text-muted-foreground">
        <T>Accepted notes update MEMORY.md only. SOUL.md is never modified automatically.</T>
      </p>
    </section>
  );
}

function BotMemoryProposalsLoader(props: {
  readonly environmentId: EnvironmentId;
  readonly botId?: BotId;
}) {
  const { environmentId, botId } = props;
  const messages = useMessages();
  const proposalsQuery = useEnvironmentQuery(
    serverEnvironment.botMemoryProposalsLive({
      environmentId,
      input: botId === undefined ? {} : { botId },
    }),
    messages,
  );
  const acceptProposal = useAtomCommand(serverEnvironment.acceptBotMemoryProposal, {
    label: "accept bot memory proposal",
  });
  const deleteProposal = useAtomCommand(serverEnvironment.deleteBotMemoryProposal, {
    label: "delete bot memory proposal",
  });
  const canOperate = useAtomValue(
    serverEnvironment.acceptBotMemoryProposal.permissionAtom(environmentId),
  );
  const [busyProposalId, setBusyProposalId] = useState<BotMemoryProposal["id"] | null>(null);
  const proposals = proposalsQuery.data?.proposals ?? [];

  const run = async (
    command: (args: {
      environmentId: EnvironmentId;
      input: { proposalId: BotMemoryProposal["id"] };
    }) => Promise<unknown>,
    proposalId: BotMemoryProposal["id"],
  ) => {
    if (busyProposalId !== null) return;
    setBusyProposalId(proposalId);
    await command({ environmentId, input: { proposalId } });
    setBusyProposalId(null);
  };

  return (
    <BotMemoryProposalsPanel
      environmentId={environmentId}
      proposals={proposals}
      memoryByBotId={proposalsQuery.data?.memoryByBotId}
      canOperate={canOperate}
      busyProposalId={busyProposalId}
      onAccept={(proposalId) => void run(acceptProposal, proposalId)}
      onDelete={(proposalId) => void run(deleteProposal, proposalId)}
    />
  );
}

export function BotMemoryProposalsGate(props: {
  readonly environmentId: EnvironmentId;
  readonly botId?: BotId;
}) {
  const enabled = useEnvironmentSettings(
    props.environmentId,
    (settings) => settings.botMemoryProvenanceEnabled,
  );
  if (!enabled) return null;
  return <BotMemoryProposalsLoader {...props} />;
}
