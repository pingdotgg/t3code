import { useAtomValue } from "@effect/atom-react";
import { isDeepWikiRepoName } from "@t3tools/client-runtime/devin-cloud";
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
import type {
  DevinCloudImportWikiResult,
  DevinCloudWikiImportStatus,
} from "@t3tools/contracts/devinCloud";
import type { SrpApplyOutcome, SrpKnowledgeSearchHit, SrpProposal } from "@t3tools/contracts/srp";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { cn } from "../lib/utils";
import { devinCloudEnvironment } from "../state/devinCloud";
import { useEnvironmentQuery } from "../state/query";
import { srpEnvironment } from "../state/srp";
import { useAtomCommand } from "../state/use-atom-command";
import { ThreadDetailsSection } from "./chat/ThreadDetailsSection";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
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
  const canImportWiki = useAtomValue(
    devinCloudEnvironment.importWiki.permissionAtom(props.environmentId),
  );
  const importWiki = useAtomCommand(devinCloudEnvironment.importWiki, {
    label: "srp import deepwiki",
  });
  const wikiStatusQuery = useEnvironmentQuery(
    devinCloudEnvironment.wikiImportStatus({
      environmentId: props.environmentId,
      input: { cwd: props.cwd },
    }),
    m,
  );
  const canCheckWikiUpdate = useAtomValue(
    devinCloudEnvironment.checkWikiUpdate.permissionAtom(props.environmentId),
  );
  const checkWikiUpdate = useAtomCommand(devinCloudEnvironment.checkWikiUpdate, {
    label: "srp check wiki update",
  });
  const canSearchKnowledge = useAtomValue(
    srpEnvironment.searchKnowledge.permissionAtom(props.environmentId),
  );
  const searchKnowledge = useAtomCommand(srpEnvironment.searchKnowledge, {
    label: "srp search knowledge",
  });
  const [proposal, setProposal] = useState<SrpProposal | null>(null);
  const [reviewed, setReviewed] = useState(false);
  const [outcome, setOutcome] = useState<SrpApplyOutcome | null>(null);
  const [busy, setBusy] = useState<"generate" | "apply" | "import" | "search" | "checkWiki" | null>(
    null,
  );
  const [repoName, setRepoName] = useState("");
  const [wikiImport, setWikiImport] = useState<DevinCloudImportWikiResult | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<ReadonlyArray<SrpKnowledgeSearchHit> | null>(
    null,
  );

  const state = outcome?.state ?? stateQuery.data;
  const badge = state === null ? null : srpBadge(state);
  const wikiStatus: DevinCloudWikiImportStatus | null = wikiStatusQuery.data;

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

  // DeepWiki documentation is generated and standardized, so it imports
  // directly into `.srp/` with declared provenance: no file-by-file
  // review, unlike the generator proposal and cloud diffs above.
  const importDeepWiki = async () => {
    if (busy !== null || !canImportWiki || !isDeepWikiRepoName(repoName)) return;
    setBusy("import");
    const result = await importWiki({
      environmentId: props.environmentId,
      input: { cwd: props.cwd, repoName: repoName.trim() },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(
          gt`Could not import DeepWiki documentation`,
          squashAtomCommandFailure(result),
        );
      }
      return;
    }
    setWikiImport(result.value);
    setOutcome(null);
    stateQuery.refresh();
    wikiStatusQuery.refresh();
  };

  const checkWikiNow = async () => {
    if (busy !== null || !canCheckWikiUpdate) return;
    setBusy("checkWiki");
    const result = await checkWikiUpdate({
      environmentId: props.environmentId,
      input: { cwd: props.cwd },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not check for DeepWiki updates`, squashAtomCommandFailure(result));
      }
      return;
    }
    wikiStatusQuery.refresh();
    stateQuery.refresh();
  };

  const searchImportedDocs = async () => {
    if (busy !== null || !canSearchKnowledge || searchQuery.trim().length === 0) return;
    setBusy("search");
    const result = await searchKnowledge({
      environmentId: props.environmentId,
      input: { cwd: props.cwd, query: searchQuery.trim() },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(
          gt`Could not search the imported documentation`,
          squashAtomCommandFailure(result),
        );
      }
      return;
    }
    setSearchResults(result.value.hits);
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

        <div className="space-y-2 border-t border-border/70 pt-2">
          <p className="text-xs font-medium">
            <T>Imported DeepWiki documentation</T>
          </p>
          <p className="text-xs text-muted-foreground">
            <T>
              Generated documentation imports directly into .srp/ with its provenance recorded. It
              is imported reference material, distinct from knowledge a person reviewed and
              approved; the generator proposal and cloud diffs still need approval.
            </T>
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Input
              size="sm"
              dir="ltr"
              className="min-w-40 flex-1"
              value={repoName}
              disabled={busy !== null}
              placeholder={gt`owner/repo`}
              aria-label={gt`DeepWiki repository, owner/repo`}
              onChange={(event) => setRepoName(event.target.value)}
              spellCheck={false}
            />
            <Button
              size="xs"
              variant="secondary"
              disabled={busy !== null || !canImportWiki || !isDeepWikiRepoName(repoName)}
              onClick={() => void importDeepWiki()}
            >
              {busy === "import" ? <T>Importing...</T> : <T>Import DeepWiki</T>}
            </Button>
          </div>
          {wikiImport !== null && (
            <div className="space-y-1 text-xs text-muted-foreground">
              <p dir="auto">
                {gt`Imported ${{ repoName: wikiImport.repoName }} at ${{ importedAt: wikiImport.importedAt }}.`}
              </p>
              {wikiImport.written.length > 0 && (
                <p dir="auto">{gt`Written: ${{ paths: wikiImport.written.join(", ") }}`}</p>
              )}
              {wikiImport.removed.length > 0 && (
                <p dir="auto">{gt`Removed: ${{ paths: wikiImport.removed.join(", ") }}`}</p>
              )}
            </div>
          )}
          <div className="space-y-1 text-xs text-muted-foreground">
            {wikiStatus?.repoName ? (
              <p dir="auto">{gt`Imported from ${{ repoName: wikiStatus.repoName }}.`}</p>
            ) : null}
            {wikiStatus ? (
              <p dir="auto">
                {wikiStatus.autoUpdate.enabled
                  ? gt`Auto-update on, every ${{ minutes: wikiStatus.autoUpdate.intervalMinutes }} minutes.`
                  : gt`Auto-update off.`}
              </p>
            ) : null}
            {wikiStatus?.lastCheckedAt ? (
              <p dir="auto">{gt`Last checked: ${{ checkedAt: wikiStatus.lastCheckedAt }}`}</p>
            ) : null}
            {wikiStatus?.lastImportedAt ? (
              <p dir="auto">{gt`Last imported: ${{ importedAt: wikiStatus.lastImportedAt }}`}</p>
            ) : null}
            {wikiStatus?.lastChange && wikiStatus.lastChange.added.length > 0 ? (
              <p dir="auto">
                {gt`Pages added: ${{ pages: wikiStatus.lastChange.added.join(", ") }}`}
              </p>
            ) : null}
            {wikiStatus?.lastChange && wikiStatus.lastChange.changed.length > 0 ? (
              <p dir="auto">
                {gt`Pages changed: ${{ pages: wikiStatus.lastChange.changed.join(", ") }}`}
              </p>
            ) : null}
            {wikiStatus?.lastChange && wikiStatus.lastChange.removed.length > 0 ? (
              <p dir="auto">
                {gt`Pages removed: ${{ pages: wikiStatus.lastChange.removed.join(", ") }}`}
              </p>
            ) : null}
            {wikiStatus?.lastError ? (
              <p className="text-destructive" dir="auto">
                {wikiStatus.lastError}
              </p>
            ) : wikiStatusQuery.error ? (
              <p dir="auto">{wikiStatusQuery.error}</p>
            ) : null}
            <Button
              size="xs"
              variant="secondary"
              disabled={busy !== null || !canCheckWikiUpdate}
              onClick={() => void checkWikiNow()}
            >
              {busy === "checkWiki" ? <T>Checking...</T> : <T>Check for wiki updates now</T>}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Input
              size="sm"
              className="min-w-40 flex-1"
              value={searchQuery}
              disabled={busy !== null}
              placeholder={gt`Search imported documentation...`}
              aria-label={gt`Search imported documentation`}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void searchImportedDocs();
              }}
            />
            <Button
              size="xs"
              variant="secondary"
              disabled={busy !== null || !canSearchKnowledge || searchQuery.trim().length === 0}
              onClick={() => void searchImportedDocs()}
            >
              {busy === "search" ? <T>Searching...</T> : <T>Search</T>}
            </Button>
          </div>
          {searchResults !== null &&
            (searchResults.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No imported documentation matches.</T>
              </p>
            ) : (
              <ul className="m-0 list-none space-y-2 p-0">
                {searchResults.map((result) => (
                  <li key={result.id} className="space-y-0.5">
                    <p className="text-xs font-medium" dir="auto">
                      {result.title}
                    </p>
                    <p className="font-mono text-2xs text-muted-foreground" dir="ltr">
                      {result.file}
                    </p>
                    <p className="text-xs break-words text-muted-foreground" dir="auto">
                      {result.excerpt}
                    </p>
                    {result.source || result.repository || result.importedAt ? (
                      <p className="text-2xs text-muted-foreground" dir="auto">
                        {gt`Provenance: ${{
                          provenance: [result.source, result.repository, result.importedAt]
                            .filter(Boolean)
                            .join(" · "),
                        }}`}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            ))}
        </div>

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
