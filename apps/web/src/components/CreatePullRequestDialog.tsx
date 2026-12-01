import {
  PULL_REQUEST_CHANGE_BATCH_LIMIT,
  type EnvironmentId,
  type ProjectId,
  type PullRequestLabel,
} from "@t3tools/contracts";
import { CheckIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";

import { Command, CommandInput, CommandItem, CommandList } from "./ui/command";
import { PullRequestPeopleGhost } from "./pullRequest/PullRequestGhosts";
import { PullRequestLabelChip } from "./pullRequest/pullRequestPresentation";
import { pullRequestLabelColor } from "./pullRequest/pullRequestList.logic";

export function CreatePullRequestDialog({
  open,
  onOpenChange,
  title,
  submitLabel,
  environmentId,
  projectId,
  repositoryCwd,
  canSubmit,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  submitLabel: string;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  repositoryCwd: string;
  canSubmit: boolean;
  onSubmit: (labels: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ReadonlyArray<PullRequestLabel>>([]);

  const labelsQuery = useEnvironmentQuery(
    open
      ? pullRequestEnvironment.filterOptions({
          environmentId,
          input: { kind: "labels", projectId, repositoryCwd },
        })
      : null,
    useMessages(),
  );
  const needle = query.trim().toLowerCase();
  const candidates = (labelsQuery.data?.labels ?? []).filter((label) =>
    `${label.name} ${label.description ?? ""}`.toLowerCase().includes(needle),
  );
  const isSelected = (name: string) => selected.some((label) => label.name === name);
  const atLimit = selected.length >= PULL_REQUEST_CHANGE_BATCH_LIMIT;
  const toggle = (label: PullRequestLabel) =>
    setSelected((current) =>
      isSelected(label.name)
        ? current.filter((entry) => entry.name !== label.name)
        : [...current, label],
    );

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (nextOpen) return;
    setQuery("");
    setSelected([]);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {selected.length > 0 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              {selected.map((label) => (
                <PullRequestLabelChip key={label.name} label={label} size="default" />
              ))}
            </div>
          ) : null}
          <div className="rounded-xl ring-1 ring-black/5 dark:ring-white/5">
            <Command mode="none" value={query} onValueChange={setQuery} aria-label={gt("Labels")}>
              <CommandInput placeholder={gt("Search labels")} />
              <CommandList className="max-h-60 overflow-y-auto">
                {labelsQuery.isPending && labelsQuery.data === null ? (
                  <PullRequestPeopleGhost rows={4} />
                ) : labelsQuery.data === null && labelsQuery.error !== null ? (
                  <p className="p-2 text-xs text-muted-foreground">
                    {gt("The labels could not be read.")} {labelsQuery.error}
                  </p>
                ) : candidates.length === 0 ? (
                  <p className="p-2 text-xs text-muted-foreground">
                    {needle ? gt("No label matches that.") : gt("This repository has no labels.")}
                  </p>
                ) : (
                  candidates.map((label) => {
                    const dot = pullRequestLabelColor(label.color);
                    return (
                      <CommandItem
                        key={label.name}
                        value={label.name}
                        disabled={atLimit && !isSelected(label.name)}
                        onClick={() => toggle(label)}
                      >
                        <span
                          aria-hidden
                          className="size-2 shrink-0 rounded-full bg-muted-foreground"
                          {...(dot ? { style: { backgroundColor: dot } } : {})}
                        />
                        <span className="min-w-0 flex-1 truncate">{label.name}</span>
                        {isSelected(label.name) ? (
                          <CheckIcon
                            aria-label={gt("Applied", { $context: "label is applied" })}
                            className="size-3.5 shrink-0"
                          />
                        ) : null}
                      </CommandItem>
                    );
                  })
                )}
                {labelsQuery.data?.truncated ? (
                  <p className="px-2 py-1.5 text-xs text-muted-foreground">
                    {gt(
                      "This repository has more labels than are listed here. Apply the rest on the host.",
                    )}
                  </p>
                ) : null}
              </CommandList>
            </Command>
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" size="sm" onClick={() => handleOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            disabled={!canSubmit}
            onClick={() => {
              const labels = selected.map((label) => label.name);
              handleOpenChange(false);
              onSubmit(labels);
            }}
          >
            {submitLabel}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
