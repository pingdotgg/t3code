import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  buildSrpGeneratorThreadPrompt,
  srpBadge,
  srpPanelSummaryLines,
} from "@t3tools/client-runtime/srp";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SrpApplyOutcome, SrpProposal } from "@t3tools/contracts/srp";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { cn } from "../lib/utils";
import { useEnvironmentQuery } from "../state/query";
import { srpEnvironment } from "../state/srp";
import { useAtomCommand } from "../state/use-atom-command";
import { ThreadDetailsSection } from "./chat/ThreadDetailsSection";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { stackedThreadToast, toastManager } from "./ui/toast";

/**
 * SRP state for the active project, in the thread details card where the
 * project's other state (branch, scripts, repositories) already lives.
 * Generating a proposal writes nothing; `.srp/` is written only when the
 * person reviews the proposal files and explicitly approves applying them.
 */
export function SrpProjectPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly cwd: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const startNewThread = useNewThreadHandler();
  const stateQuery = useEnvironmentQuery(
    srpEnvironment.projectState({
      environmentId: props.environmentId,
      input: { cwd: props.cwd },
    }),
    m,
  );
  const canApply = useAtomValue(srpEnvironment.applyProposal.permissionAtom(props.environmentId));
  const generateProposal = useAtomCommand(srpEnvironment.generateProposal, {
    label: "srp generate proposal",
  });
  const applyProposal = useAtomCommand(srpEnvironment.applyProposal, {
    label: "srp apply proposal",
  });
  const [proposal, setProposal] = useState<SrpProposal | null>(null);
  const [reviewed, setReviewed] = useState(false);
  const [outcome, setOutcome] = useState<SrpApplyOutcome | null>(null);
  const [busy, setBusy] = useState<"generate" | "apply" | null>(null);

  const state = outcome?.state ?? stateQuery.data;
  const badge = state === null ? null : srpBadge(state);

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  const generate = async () => {
    if (busy !== null) return;
    setBusy("generate");
    const result = await generateProposal({
      environmentId: props.environmentId,
      input: { cwd: props.cwd },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not generate the SRP proposal`, squashAtomCommandFailure(result));
      }
      return;
    }
    setProposal(result.value);
    setReviewed(false);
    setOutcome(null);
  };

  const apply = async () => {
    if (busy !== null || proposal === null || !reviewed || !canApply) return;
    setBusy("apply");
    const result = await applyProposal({
      environmentId: props.environmentId,
      input: { proposalId: proposal.proposalId, approved: true },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not apply the SRP proposal`, squashAtomCommandFailure(result));
      }
      return;
    }
    setOutcome(result.value);
    setProposal(null);
    setReviewed(false);
    stateQuery.refresh();
  };

  const startGeneratorThread = () => {
    void startNewThread(scopeProjectRef(props.environmentId, props.projectId), {
      prompt: buildSrpGeneratorThreadPrompt({
        cwd: props.cwd,
        proposalFilePaths: proposal?.files.map((file) => file.path) ?? [],
        unknowns: proposal?.unknowns ?? state?.unknowns ?? [],
      }),
    });
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-srp-heading"
      title={gt`SRP declaration`}
      data-srp-project-panel
    >
      <div className="space-y-2 px-2.5 pb-1">
        {badge === null ? (
          <p className="text-xs text-muted-foreground">
            {stateQuery.error ?? gt`Reading SRP state...`}
          </p>
        ) : (
          <>
            <Badge
              variant={
                badge.tone === "error" ? "error" : badge.tone === "declared" ? "info" : "secondary"
              }
            >
              {m(badge.label)}
            </Badge>
            {state !== null && (
              <ul className="m-0 list-none space-y-1 p-0">
                {srpPanelSummaryLines(state).map((line) => (
                  <li
                    key={m(line)}
                    className="text-xs break-words text-muted-foreground"
                    dir="auto"
                  >
                    {m(line)}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        {proposal !== null && (
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground">
              <T>
                Proposal for <Var>{proposal.repositoryId}</Var>. Nothing is written until you
                approve it.
              </T>
            </p>
            {proposal.files.map((file) => (
              <details key={file.path} className="rounded-md border border-border/70">
                <summary
                  className="cursor-pointer truncate px-2 py-1.5 font-mono text-xs"
                  dir="ltr"
                >
                  {file.path}
                </summary>
                <pre
                  className="max-h-64 overflow-auto border-t border-border/70 px-2 py-1.5 font-mono text-2xs whitespace-pre-wrap"
                  dir="ltr"
                >
                  {file.content}
                </pre>
              </details>
            ))}
            {proposal.unknowns.map((unknown) => (
              <p key={unknown.id} className="text-xs break-words text-muted-foreground" dir="auto">
                {gt`Unknown ${{ id: unknown.id }}: ${{ question: unknown.question }}`}
              </p>
            ))}
            <label className="flex items-start gap-2 text-xs">
              <Checkbox
                className="mt-0.5"
                checked={reviewed}
                disabled={busy !== null}
                onCheckedChange={(checked) => setReviewed(checked === true)}
              />
              <span>
                <T>I reviewed these proposal files.</T>
              </span>
            </label>
          </div>
        )}

        {outcome !== null && (
          <div className="space-y-1 text-xs text-muted-foreground">
            <p className={cn(outcome.validation.ok ? undefined : "text-destructive")}>
              {outcome.validation.ok
                ? gt`Applied. The .srp/ declaration validates.`
                : gt`Applied, but the .srp/ declaration does not validate.`}
            </p>
            {outcome.written.length > 0 && (
              <p dir="auto">{gt`Written: ${{ paths: outcome.written.join(", ") }}`}</p>
            )}
            {outcome.unchanged.length > 0 && (
              <p dir="auto">{gt`Unchanged: ${{ paths: outcome.unchanged.join(", ") }}`}</p>
            )}
            {outcome.conflicts.length > 0 && (
              <p className="text-destructive" dir="auto">
                {gt`Conflicts, not overwritten: ${{ paths: outcome.conflicts.join(", ") }}`}
              </p>
            )}
            {outcome.stale.length > 0 && (
              <p dir="auto">
                {gt`No longer generated, left in place: ${{ paths: outcome.stale.join(", ") }}`}
              </p>
            )}
            {[...outcome.validation.errors, ...outcome.validation.warnings].map((line) => (
              <p key={line} className="break-words" dir="auto">
                {line}
              </p>
            ))}
          </div>
        )}

        <div className="flex flex-wrap gap-1.5">
          <Button
            size="xs"
            variant="secondary"
            disabled={busy !== null || state === null}
            onClick={() => void generate()}
          >
            {busy === "generate" ? (
              <T>Generating...</T>
            ) : state?.status === "declared" ? (
              <T>Update SRP</T>
            ) : (
              <T>Generate SRP</T>
            )}
          </Button>
          {proposal !== null && (
            <>
              <Button
                size="xs"
                disabled={busy !== null || !reviewed || !canApply}
                onClick={() => void apply()}
              >
                {busy === "apply" ? <T>Applying...</T> : <T>Approve and apply</T>}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy !== null}
                onClick={() => {
                  setProposal(null);
                  setReviewed(false);
                }}
              >
                <T>Discard proposal</T>
              </Button>
            </>
          )}
          <Button size="xs" variant="ghost" disabled={busy !== null} onClick={startGeneratorThread}>
            <T>Start generator thread</T>
          </Button>
        </div>
      </div>
    </ThreadDetailsSection>
  );
}
