import {
  PULL_REQUEST_CHANGE_BATCH_LIMIT,
  PULL_REQUEST_FILTER_QUERY_LIMIT,
  pullRequestLabelKey,
  type EnvironmentId,
  type ProjectId,
  type PullRequestLabel,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { repositoryLabelCandidates } from "@t3tools/client-runtime/pull-request-editing";
import { CheckIcon, TagIcon, XIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState, type KeyboardEvent } from "react";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import type { ChangeRequestTerminology } from "@t3tools/client-runtime/source-control-clients";

import { changeRequestTermKind } from "./pullRequest/changeRequestTerm";
import { PullRequestLabelChip } from "./pullRequest/pullRequestPresentation";
import { pullRequestLabelColor } from "./pullRequest/pullRequestList.logic";
import { PullRequestPeopleGhost } from "./pullRequest/PullRequestGhosts";

export type CreatePullRequestDialogAction = "create_pr" | "commit_push_pr";

function handleLabelListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
  const { key, target } = event;
  if (
    (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") ||
    !(target instanceof HTMLButtonElement) ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey
  ) {
    return;
  }
  const options = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="option"]:enabled'),
  );
  const currentIndex = options.indexOf(target);
  if (currentIndex < 0) return;

  event.preventDefault();
  const lastIndex = options.length - 1;
  switch (key) {
    case "ArrowDown":
      options[Math.min(currentIndex + 1, lastIndex)]?.focus();
      break;
    case "ArrowUp":
      options[Math.max(currentIndex - 1, 0)]?.focus();
      break;
    case "Home":
      options[0]?.focus();
      break;
    case "End":
      options[lastIndex]?.focus();
      break;
  }
}

export function CreatePullRequestDialog({
  open,
  onOpenChange,
  action,
  environmentId,
  projectId,
  repositoryCwd,
  folderName,
  gitStatus,
  terminology,
  supportsLabels,
  canSubmit,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  action: CreatePullRequestDialogAction;
  environmentId: EnvironmentId | null;
  projectId: ProjectId | null;
  repositoryCwd: string;
  folderName: string | undefined;
  gitStatus: VcsStatusResult | null;
  terminology: ChangeRequestTerminology;
  supportsLabels: boolean;
  canSubmit: boolean;
  onSubmit: (labels: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [query, setQuery] = useState("");
  const [selectedLabels, setSelectedLabels] = useState<ReadonlyArray<PullRequestLabel>>([]);
  const [focusedLabelKey, setFocusedLabelKey] = useState<string | null>(null);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) {
      setQuery("");
      setSelectedLabels([]);
      setFocusedLabelKey(null);
    }
  }

  const term = changeRequestTermKind(terminology);
  const canPickLabels = supportsLabels && environmentId !== null && projectId !== null;
  const trimmedQuery = query.trim();
  const provider = gitStatus?.sourceControlProvider?.kind;
  const labelKey = (name: string) => pullRequestLabelKey(name, provider);

  const initialLabelsQuery = useEnvironmentQuery(
    open && canPickLabels
      ? pullRequestEnvironment.filterOptions({
          environmentId,
          input: { kind: "labels", projectId, repositoryCwd },
        })
      : null,
    messages,
  );
  const needsRemoteSearch =
    initialLabelsQuery.data?.repositoryScoped === true &&
    initialLabelsQuery.data.truncated &&
    trimmedQuery.length > 0;
  const searchLabelsQuery = useEnvironmentQuery(
    open && canPickLabels && needsRemoteSearch
      ? pullRequestEnvironment.filterOptions({
          environmentId,
          input: { kind: "labels", projectId, repositoryCwd, query: trimmedQuery },
        })
      : null,
    messages,
  );

  const activeQuery = needsRemoteSearch ? searchLabelsQuery : initialLabelsQuery;
  const availableLabels = repositoryLabelCandidates(
    initialLabelsQuery.data,
    needsRemoteSearch ? searchLabelsQuery.data : null,
    trimmedQuery,
    provider,
  );
  const labelsPending = activeQuery.isPending && activeQuery.data === null;
  const labelsFailed =
    activeQuery.error !== null ||
    (activeQuery.data !== null && activeQuery.data.repositoryScoped !== true);
  const labelsTruncated = activeQuery.data?.repositoryScoped === true && activeQuery.data.truncated;
  const selectedKeys = new Set(selectedLabels.map((label) => labelKey(label.name)));
  const atLabelLimit = selectedLabels.length >= PULL_REQUEST_CHANGE_BATCH_LIMIT;
  const focusableLabels = atLabelLimit
    ? availableLabels.filter((label) => selectedKeys.has(labelKey(label.name)))
    : availableLabels;
  const tabStop =
    focusableLabels.find((label) => labelKey(label.name) === focusedLabelKey) ?? focusableLabels[0];

  const isDefaultRef = gitStatus?.isDefaultRef ?? false;
  const changedFiles = gitStatus?.workingTree.files ?? [];
  const needsPush =
    action === "commit_push_pr" || !gitStatus?.hasUpstream || (gitStatus?.aheadCount ?? 0) > 0;

  const toggleLabel = (label: PullRequestLabel) => {
    const key = labelKey(label.name);
    setSelectedLabels((current) => {
      if (current.some((entry) => labelKey(entry.name) === key)) {
        return current.filter((entry) => labelKey(entry.name) !== key);
      }
      if (current.length >= PULL_REQUEST_CHANGE_BATCH_LIMIT) return current;
      return [...current, label];
    });
  };

  const handleSubmit = () => {
    const labels = selectedLabels.map((label) => label.name);
    onOpenChange(false);
    onSubmit(labels);
  };

  const title = gt(
    "Create {term, select, mr {merge request} cr {change request} other {pull request}}",
    { term },
  );
  const description =
    action === "commit_push_pr"
      ? gt(
          "Commit changes, push, and open a {term, select, mr {merge request} cr {change request} other {pull request}} with a generated title and description.",
          { term },
        )
      : needsPush
        ? gt(
            "Push local commits and open a {term, select, mr {merge request} cr {change request} other {pull request}} with a generated title and description.",
            { term },
          )
        : gt(
            "Open a {term, select, mr {merge request} cr {change request} other {pull request}} with a generated title and description.",
            { term },
          );
  const submitLabel =
    action === "commit_push_pr"
      ? gt("Commit, push & {term, select, mr {MR} cr {change request} other {PR}}", { term })
      : needsPush
        ? gt("Push & create {term, select, mr {MR} cr {change request} other {PR}}", { term })
        : gt("Create {term, select, mr {MR} cr {change request} other {PR}}", { term });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3 rounded-xl bg-zinc-25 p-3 text-sm ring-1 ring-black/5 dark:bg-white/[0.035] dark:ring-white/5">
            <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1">
              <span className="text-muted-foreground">
                <T context="the folder Git actions run in">Folder</T>
              </span>
              <span className="min-w-0 truncate font-medium">{folderName}</span>
              <span className="text-muted-foreground">
                <T context="git branch">Branch</T>
              </span>
              <span className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate font-medium">
                  {gitStatus?.refName ?? gt("(detached HEAD)")}
                </span>
                {isDefaultRef ? (
                  <span className="shrink-0 text-right text-warning">
                    <T>Default branch</T>
                  </span>
                ) : null}
              </span>
              {action === "commit_push_pr" && changedFiles.length > 0 ? (
                <>
                  <span className="text-muted-foreground">
                    <T>Changes</T>
                  </span>
                  <span className="flex items-center justify-between gap-2">
                    <span className="font-medium">
                      {gt("{count, plural, one {{count} file} other {{count} files}}", {
                        count: changedFiles.length,
                      })}
                    </span>
                    <span className="font-mono text-xs tabular-nums">
                      <span className="text-diff-addition">
                        +{formatDiffCount(gitStatus?.workingTree.insertions ?? 0)}
                      </span>
                      <span className="text-muted-foreground"> / </span>
                      <span className="text-diff-deletion">
                        -{formatDiffCount(gitStatus?.workingTree.deletions ?? 0)}
                      </span>
                    </span>
                  </span>
                </>
              ) : (gitStatus?.aheadCount ?? 0) > 0 ? (
                <>
                  <span className="text-muted-foreground">
                    <T>Commits</T>
                  </span>
                  <span className="font-medium">
                    {gt(
                      "{count, plural, one {{count} commit to push} other {{count} commits to push}}",
                      { count: gitStatus?.aheadCount ?? 0 },
                    )}
                  </span>
                </>
              ) : null}
            </div>
          </div>

          {canPickLabels ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-sm font-medium">
                  <TagIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  <T>Labels (optional)</T>
                </span>
                {selectedLabels.length > 0 ? (
                  <Button variant="ghost" size="xs" onClick={() => setSelectedLabels([])}>
                    <T context="verb, clears selected labels">Clear</T>
                  </Button>
                ) : null}
              </div>

              {selectedLabels.length > 0 ? (
                <div
                  role="list"
                  aria-label={gt("Selected labels")}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {selectedLabels.map((label) => (
                    <span key={label.name} role="listitem">
                      <PullRequestLabelChip label={label} size="default" className="max-w-48">
                        <button
                          type="button"
                          aria-label={gt("Remove {name}", { name: label.name })}
                          className="inline-flex shrink-0 cursor-pointer items-center rounded-sm opacity-70 transition-opacity hover:opacity-100"
                          onClick={() => toggleLabel(label)}
                        >
                          <XIcon aria-hidden="true" className="size-3" />
                        </button>
                      </PullRequestLabelChip>
                    </span>
                  ))}
                </div>
              ) : null}

              <Input
                size="sm"
                aria-label={gt("Search labels")}
                placeholder={gt("Search labels")}
                maxLength={PULL_REQUEST_FILTER_QUERY_LIMIT}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />

              <div className="h-44 rounded-lg bg-card ring-1 ring-black/5 dark:bg-white/[0.025] dark:ring-white/5">
                <ScrollArea>
                  <div className="space-y-0.5 p-1">
                    {labelsPending ? (
                      <PullRequestPeopleGhost rows={4} />
                    ) : labelsFailed ? (
                      <p className="p-2 text-xs text-muted-foreground">
                        {gt("The labels could not be read.")} {activeQuery.error}
                      </p>
                    ) : null}
                    {availableLabels.length === 0 ? (
                      labelsPending || labelsFailed || labelsTruncated ? null : (
                        <p className="p-2 text-xs text-muted-foreground">
                          {trimmedQuery.length > 0
                            ? gt("No label matches that.")
                            : gt("This repository has no labels.")}
                        </p>
                      )
                    ) : (
                      <div
                        className="space-y-0.5"
                        role="listbox"
                        aria-label={gt("Repository labels")}
                        aria-multiselectable="true"
                        onKeyDown={handleLabelListKeyDown}
                      >
                        {availableLabels.map((label) => {
                          const selected = selectedKeys.has(labelKey(label.name));
                          const disabled = !selected && atLabelLimit;
                          const dot = pullRequestLabelColor(label.color);
                          return (
                            <button
                              key={label.name}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              disabled={disabled}
                              tabIndex={label === tabStop ? 0 : -1}
                              className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                              onFocus={() => setFocusedLabelKey(labelKey(label.name))}
                              onClick={() => toggleLabel(label)}
                            >
                              <span
                                aria-hidden="true"
                                className="size-2 shrink-0 rounded-full bg-muted-foreground"
                                {...(dot ? { style: { backgroundColor: dot } } : {})}
                              />
                              <span className="min-w-0 flex-1 truncate">{label.name}</span>
                              {selected ? (
                                <CheckIcon
                                  aria-hidden="true"
                                  className="size-3.5 shrink-0 text-foreground"
                                />
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    {labelsTruncated ? (
                      <p className="px-2 py-1.5 text-xs text-muted-foreground">
                        {trimmedQuery.length === 0 ? (
                          <T>Type to search more labels on the host.</T>
                        ) : (
                          gt(
                            "This repository has more labels than are listed here. Apply the rest on the host.",
                          )
                        )}
                      </p>
                    ) : null}
                  </div>
                </ScrollArea>
              </div>
              {atLabelLimit ? (
                <p className="text-xs text-muted-foreground">
                  {gt("Up to {limit} labels can be added at creation.", {
                    limit: PULL_REQUEST_CHANGE_BATCH_LIMIT,
                  })}
                </p>
              ) : null}
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button size="sm" disabled={!canSubmit} onClick={handleSubmit}>
            {submitLabel}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
