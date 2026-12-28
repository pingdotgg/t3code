import type { BotTransferJob, BotTransferMode } from "@t3tools/contracts/botLifecycle";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, Var, msg, useGT, useMessages } from "gt-react";
import { CheckIcon, CircleAlertIcon, CloudIcon, ServerIcon, Undo2Icon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { SettingsSection } from "../settings/settingsLayout";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import {
  BOT_TRANSFER_PHASES,
  botTransferProgress,
  type BotTransferPhase,
} from "./botGuardrails.logic";

export function BotHostChoice({
  environmentIds,
  environmentId,
  labelById,
  onChange,
}: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly environmentId: EnvironmentId;
  readonly labelById: ReadonlyMap<EnvironmentId, string>;
  readonly onChange: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex items-center justify-end gap-2">
      <label htmlFor="bot-host" className="text-sm text-muted-foreground">
        <T>Runs on</T>
      </label>
      <Select value={environmentId} onValueChange={(id) => id && onChange(id)}>
        <SelectTrigger id="bot-host" aria-label={gt`Runs on`}>
          <SelectValue>{labelById.get(environmentId) ?? environmentId}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {environmentIds.map((id) => (
            <SelectItem key={id} value={id}>
              {labelById.get(id) ?? id}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

/** What the Hosting tab needs to run a Move; absent until the server offers always-on hosting. */
export interface BotTransferControls {
  readonly job: BotTransferJob | null;
  /** Resolves to an error message, or null once the job has started. */
  readonly start: (mode: BotTransferMode) => Promise<string | null>;
  readonly rollback: (jobId: string) => Promise<string | null>;
}

const PHASE_LABELS = {
  scan: msg("Scan for secrets and private notes"),
  stage: msg("Set up on TruSphere, not answering yet"),
  handoff: msg("Final sync, then hand off"),
  done: msg("Answering on TruSphere"),
} as const satisfies Record<BotTransferPhase, unknown>;

function TransferProgress({
  job,
  lastPhase,
  sourceLabel,
}: {
  readonly job: BotTransferJob;
  readonly lastPhase: number | null;
  readonly sourceLabel: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const progress = botTransferProgress(job.state, lastPhase);
  const stopped = progress.outcome === "failed" || progress.outcome === "rolledBack";
  return (
    <div className="space-y-3">
      <ol className="space-y-2" aria-label={gt`Move progress`}>
        {BOT_TRANSFER_PHASES.map((phase, index) => {
          const done = index < progress.phase || progress.outcome === "completed";
          const current = index === progress.phase && progress.outcome === "running";
          const failedHere = stopped && index === progress.phase;
          return (
            <li
              key={phase}
              aria-current={current ? "step" : undefined}
              className={cn(
                "flex items-center gap-2.5 text-sm",
                done || current || failedHere ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {done ? (
                <CheckIcon aria-hidden className="size-4 text-success-foreground" />
              ) : current ? (
                <Spinner aria-hidden="true" className="size-4" />
              ) : failedHere ? (
                <CircleAlertIcon aria-hidden className="size-4 text-destructive" />
              ) : (
                <span aria-hidden className="size-4 rounded-full border border-border" />
              )}
              {messages(PHASE_LABELS[phase])}
            </li>
          );
        })}
      </ol>
      {job.sensitiveFindings.length > 0 ? (
        <div className="rounded-lg border border-warning/40 bg-warning/8 px-3 py-2 text-xs">
          <p className="font-medium text-foreground">
            <T>Kept on this server</T>
          </p>
          <ul className="mt-1 space-y-0.5 text-muted-foreground">
            {job.sensitiveFindings.map((finding) => (
              <li key={finding.path}>
                <code>{finding.path}</code> · {finding.kind}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {progress.outcome === "completed" ? (
        <p role="status" className="text-sm text-foreground">
          {job.mode === "copy" ? (
            <T>The copy is on TruSphere, paused and disconnected until you turn it on.</T>
          ) : (
            <T>Moved. It now answers only on TruSphere Always-On.</T>
          )}
        </p>
      ) : stopped ? (
        <p role="alert" className="text-sm text-destructive">
          {progress.outcome === "rolledBack"
            ? gt`Rolled back. It still answers only on ${{ source: sourceLabel }}.`
            : gt`The move stopped. It still answers only on ${{ source: sourceLabel }}; nothing was handed off.`}
          {job.detail ? <span className="block text-muted-foreground">{job.detail}</span> : null}
        </p>
      ) : null}
    </div>
  );
}

/** The Move pre-flight and its progress; one dialog so a failure never hides the source host. */
function BotMoveDialog({
  open,
  onOpenChange,
  botName,
  sourceLabel,
  transfer,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly botName: string;
  readonly sourceLabel: string;
  readonly transfer: BotTransferControls;
}) {
  const gt = useGT();
  const [mode, setMode] = useState<BotTransferMode>("move");
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastPhase, setLastPhase] = useState<number | null>(null);
  const job = transfer.job;
  const progress = job === null ? null : botTransferProgress(job.state, lastPhase);
  if (progress !== null && progress.outcome === "running" && progress.phase !== lastPhase) {
    setLastPhase(progress.phase);
  }
  const running = progress?.outcome === "running";

  const start = async () => {
    setBusy(true);
    setError(null);
    setLastPhase(null);
    const failure = await transfer.start(mode);
    setBusy(false);
    setError(failure);
  };
  const rollback = async () => {
    if (job === null) return;
    setBusy(true);
    setError(await transfer.rollback(job.jobId));
    setBusy(false);
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && (busy || running)) return;
        onOpenChange(next);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {gt`Move ${{ name: botName }} to TruSphere Always-On`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              It keeps its identity, direct messages and channel mentions. It answers only on{" "}
              <Var>{sourceLabel}</Var> until the handoff, then only on TruSphere: never both.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-4 px-6 pb-2">
          {job !== null ? (
            <TransferProgress job={job} lastPhase={lastPhase} sourceLabel={sourceLabel} />
          ) : (
            <>
              <RadioGroup
                aria-label={gt`Move or copy`}
                value={mode}
                onValueChange={(value) => {
                  if (value === "move" || value === "copy") setMode(value);
                }}
              >
                <label className="flex cursor-pointer items-start gap-3">
                  <Radio value="move" className="mt-0.5" />
                  <span className="text-sm">
                    <span className="font-medium text-foreground">
                      <T>Move</T>
                    </span>
                    <span className="block text-xs font-normal text-muted-foreground">
                      <T>Same bot, new host. Secrets and private notes the scan finds stay here.</T>
                    </span>
                  </span>
                </label>
                <label className="flex cursor-pointer items-start gap-3">
                  <Radio value="copy" className="mt-0.5" />
                  <span className="text-sm">
                    <span className="font-medium text-foreground">
                      <T>Copy as a new bot</T>
                    </span>
                    <span className="block text-xs font-normal text-muted-foreground">
                      <T>This bot stays here. The copy starts paused and disconnected.</T>
                    </span>
                  </span>
                </label>
              </RadioGroup>
              {mode === "move" ? (
                <label className="flex cursor-pointer items-start gap-2.5 text-sm font-normal">
                  <Checkbox
                    checked={understood}
                    onCheckedChange={(checked) => setUnderstood(Boolean(checked))}
                    className="mt-0.5"
                  />
                  <span>
                    <T>
                      I understand it stops answering here once TruSphere takes over. If anything
                      fails first, it keeps running here.
                    </T>
                  </span>
                </label>
              ) : null}
            </>
          )}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </div>
        <AlertDialogFooter>
          {job === null ? (
            <>
              <AlertDialogClose render={<Button variant="outline" disabled={busy} />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                disabled={busy || (mode === "move" && !understood)}
                onClick={() => void start()}
              >
                {mode === "move" ? <T>Stage and move</T> : <T>Copy to TruSphere</T>}
              </Button>
            </>
          ) : running ? (
            <Button variant="outline" disabled={busy} onClick={() => void rollback()}>
              <Undo2Icon aria-hidden className="size-4" />
              <T>Roll back</T>
            </Button>
          ) : (
            <>
              {progress?.outcome === "failed" || progress?.outcome === "rolledBack" ? (
                <Button variant="outline" disabled={busy} onClick={() => void start()}>
                  <T>Try again</T>
                </Button>
              ) : null}
              <AlertDialogClose render={<Button disabled={busy} />}>
                <T>Done</T>
              </AlertDialogClose>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** Bot Hub's Hosting tab: where the bot answers and the one-action move to always-on hosting. */
export function BotHostingPanel({
  botName,
  sourceLabel,
  canOperate,
  transfer,
}: {
  readonly botName: string;
  readonly sourceLabel: string;
  readonly canOperate: boolean;
  readonly transfer?: BotTransferControls | undefined;
}) {
  const gt = useGT();
  const [moveOpen, setMoveOpen] = useState(false);
  const jobRunning =
    transfer?.job != null && botTransferProgress(transfer.job.state).outcome === "running";
  return (
    <div className="grid gap-8">
      <SettingsSection title={gt`Where it runs`}>
        <div className="flex items-center justify-between gap-3 px-3 py-3.5 sm:px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <ServerIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-foreground">{sourceLabel}</p>
              <p className="text-xs text-muted-foreground">
                <T>Answers while this server is on and connected.</T>
              </p>
            </div>
          </div>
          <Badge variant="outline">
            <T>Local</T>
          </Badge>
        </div>
      </SettingsSection>
      <SettingsSection
        title={gt`Always-on hosting`}
        description={gt`TruSphere keeps the bot answering, and its routines running, when this server is off.`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-3.5 sm:px-4">
          <p className="max-w-md text-xs text-muted-foreground">
            {transfer === undefined ? (
              <T>
                This server isn't connected to TruSphere hosting yet, so the bot can't move. Nothing
                about it changes until it can.
              </T>
            ) : jobRunning ? (
              <T>A move is in progress.</T>
            ) : (
              <T>
                One action: scan, set up on TruSphere without answering, sync, then hand off. If any
                step fails, the bot keeps running here.
              </T>
            )}
          </p>
          <Button
            size="sm"
            disabled={transfer === undefined || !canOperate}
            onClick={() => setMoveOpen(true)}
          >
            <CloudIcon aria-hidden className="size-4" />
            {jobRunning ? <T>Show progress</T> : <T>Move to TruSphere</T>}
          </Button>
        </div>
      </SettingsSection>
      {transfer !== undefined ? (
        <BotMoveDialog
          open={moveOpen}
          onOpenChange={setMoveOpen}
          botName={botName}
          sourceLabel={sourceLabel}
          transfer={transfer}
        />
      ) : null}
    </div>
  );
}
