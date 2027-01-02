import { useAtomCommand } from "~/state/use-atom-command";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestLabelCandidate, PullRequestRef } from "@t3tools/contracts/pullRequest";
import { CheckIcon, TagIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useDebouncedValue } from "~/state/queries";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  emptySelection,
  isSelected,
  changeBatches,
  hostLabelQuery,
  labelSearchView,
  selectionChanges,
  toggleSelection,
} from "@t3tools/client-runtime/pull-request-selection";

import { textDirection } from "~/textDirection";
import { toastManager } from "../ui/toast";
import { PullRequestCandidatePicker } from "./PullRequestCandidatePicker";
import { readableFailure } from "./pullRequestDetail.logic";
import { pullRequestLabelColor } from "./pullRequestList.logic";

export function PullRequestLabelPicker({
  environmentId,
  reference,
  allowed,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  allowed: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState(emptySelection<PullRequestLabelCandidate>);

  const candidatesQuery = useEnvironmentQuery(
    open ? pullRequestEnvironment.labelCandidates({ environmentId, input: reference }) : null,
    useMessages(),
  );
  const setLabels = useAtomCommand(pullRequestEnvironment.setLabels, {
    reportFailure: false,
  });

  const debouncedQuery = useDebouncedValue(query.trim(), 250);
  const searchable = candidatesQuery.data?.searchable;
  const hostQuery = open ? hostLabelQuery(searchable, debouncedQuery) : null;
  const search = useEnvironmentQuery(
    hostQuery === null
      ? null
      : pullRequestEnvironment.labelSearch({
          environmentId,
          input: { ...reference, query: hostQuery },
        }),
    m,
  );
  const view = labelSearchView({
    loaded: candidatesQuery.data?.candidates,
    searchable,
    query,
    debouncedQuery,
    searched: search.data?.candidates,
    search,
  });

  const send = async (labels: ReadonlyArray<PullRequestLabelCandidate>, applied: boolean) => {
    for (const batch of changeBatches(labels)) await sendBatch(batch, applied);
  };
  const sendBatch = async (labels: ReadonlyArray<PullRequestLabelCandidate>, applied: boolean) => {
    const names = labels.map((label) => label.name);
    const result = await setLabels({
      environmentId,
      input: { ...reference, labels: names, applied },
    });
    if (result._tag === "Success") return;
    toastManager.add({
      type: "error",
      title: applied
        ? m(msg`Could not put ${{ names: names.join(", ") }} on`)
        : m(msg`Could not take ${{ names: names.join(", ") }} off`),
      description: readableFailure(
        squashAtomCommandFailure(result),
        m(msg("The host refused it. Check that you have triage access on this repository.")),
      ),
    });
  };

  const onOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) return;
    const latest = candidatesQuery.data?.candidates ?? [];
    const { add, remove } = selectionChanges(
      draft,
      (name, label) => latest.find((entry) => entry.name === name)?.isApplied ?? label.isApplied,
    );
    setDraft(emptySelection());
    // Adding first keeps the Labels row from showing empty between the two writes.
    void send(add, true).then(() => send(remove, false));
  };

  return (
    <PullRequestCandidatePicker
      icon={<TagIcon className="size-3.5" />}
      label={gt`Change labels`}
      allowed={allowed}
      disabledReason={gt`Changing labels needs triage access on this repository`}
      open={open}
      onOpenChange={onOpenChange}
      query={query}
      onQueryChange={setQuery}
      searchLabel={gt`Search labels`}
      isPending={(candidatesQuery.isPending && candidatesQuery.data === null) || view.pending}
      error={candidatesQuery.data === null ? candidatesQuery.error : view.error}
      candidates={view.candidates}
      emptyLabel={gt`This repository has no labels.`}
      noMatchLabel={gt`No label matches that.`}
      errorLabel={gt`The labels could not be read.`}
      truncated={candidatesQuery.data?.truncated === true}
      truncatedLabel={
        searchable
          ? gt`More labels exist than are listed here.`
          : gt`This repository has more labels than are listed here. Apply the rest on the host.`
      }
      candidateKey={(candidate) => candidate.name}
      onSelect={(candidate) =>
        setDraft((current) =>
          toggleSelection(current, candidate.name, candidate, candidate.isApplied),
        )
      }
    >
      {(candidate) => {
        const dot = pullRequestLabelColor(candidate.color);
        return (
          <>
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-full bg-muted-foreground"
              {...(dot ? { style: { backgroundColor: dot } } : {})}
            />
            <span dir="auto" className="min-w-0 flex-1 truncate">
              {candidate.name}
              {candidate.description ? (
                <span className="text-muted-foreground">
                  {" "}
                  · <bdi dir={textDirection(candidate.description)}>{candidate.description}</bdi>
                </span>
              ) : null}
            </span>
            {isSelected(draft, candidate.name, candidate.isApplied) ? (
              <CheckIcon
                aria-label={gt({ context: "label is applied" })`Applied`}
                className="size-3.5 shrink-0"
              />
            ) : null}
          </>
        );
      }}
    </PullRequestCandidatePicker>
  );
}
