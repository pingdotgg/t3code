import type { EnvironmentId, ProjectId, PullRequestLabel } from "@t3tools/contracts";
import { CheckIcon, TagIcon } from "lucide-react";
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

import { PullRequestCandidatePicker } from "./pullRequest/PullRequestCandidatePicker";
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
  const [pickerOpen, setPickerOpen] = useState(false);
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
          <div className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
            <span className="mr-1 inline-flex items-center gap-1.5 text-muted-foreground">
              <TagIcon aria-hidden className="size-3.5" />
              <T>Labels</T>
            </span>
            {selected.map((label) => (
              <PullRequestLabelChip key={label.name} label={label} size="default" />
            ))}
            <PullRequestCandidatePicker
              icon={<TagIcon className="size-3.5" />}
              label={gt("Change labels")}
              allowed
              disabledReason=""
              open={pickerOpen}
              onOpenChange={setPickerOpen}
              query={query}
              onQueryChange={setQuery}
              searchLabel={gt("Search labels")}
              isPending={labelsQuery.isPending && labelsQuery.data === null}
              error={labelsQuery.data === null ? labelsQuery.error : null}
              candidates={candidates}
              emptyLabel={gt("This repository has no labels.")}
              noMatchLabel={gt("No label matches that.")}
              errorLabel={gt("The labels could not be read.")}
              truncated={labelsQuery.data?.truncated === true}
              truncatedLabel={gt(
                "This repository has more labels than are listed here. Apply the rest on the host.",
              )}
              candidateKey={(label) => label.name}
              onSelect={(label) =>
                setSelected((current) =>
                  isSelected(label.name)
                    ? current.filter((entry) => entry.name !== label.name)
                    : [...current, label],
                )
              }
            >
              {(label) => {
                const dot = pullRequestLabelColor(label.color);
                return (
                  <>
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
                  </>
                );
              }}
            </PullRequestCandidatePicker>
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
