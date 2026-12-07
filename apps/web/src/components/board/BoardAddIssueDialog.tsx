import {
  threadIssueKeysEqual,
  type Board,
  type EnvironmentId,
  type IssueListEntry,
  type ProjectId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { SearchIcon } from "lucide-react";
import { useState } from "react";

import { issueListTargets } from "~/components/issue/issuesSearch.logic";
import { issueTrackerPresentation } from "~/components/issue/issuePresentation";
import { PullRequestListGhost } from "~/components/pullRequest/PullRequestGhosts";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { issueEntryKey } from "@t3tools/client-runtime/state/issues";
import { useIssueList } from "~/state/issues";
import { useDebouncedValue } from "~/state/queries";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { reportBoardFailure } from "./boardFailure";

export function BoardAddIssueDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly board: Board;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const openTrackerSettings = () => {
    props.onClose();
    void navigate({ to: "/settings/source-control" });
  };
  const { environmentId, projectId } = props;
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebouncedValue(query.trim(), 300);
  const list = useIssueList(
    issueListTargets([environmentId], [], undefined, {
      state: "open",
      projectId,
      limit: 50,
      ...(debouncedQuery ? { query: debouncedQuery } : {}),
    }),
  );
  const entries = list.answers
    .flatMap(([, result]) => result.entries)
    .filter(
      (entry) =>
        entry.projectId === projectId &&
        !props.board.cards.some((card) => threadIssueKeysEqual(card, entry)),
    );
  const projectErrors = list.answers
    .flatMap(([, result]) => result.errors)
    .filter((error) => error.projectId === projectId)
    .map((error) => error.message);
  const failures = [
    ...new Set(list.error === null ? projectErrors : [list.error, ...projectErrors]),
  ];
  const addCard = useAtomCommand(serverEnvironment.boardAddCard, { label: "board add card" });
  const add = async (entry: IssueListEntry) => {
    const result = await addCard({
      environmentId,
      input: {
        projectId,
        tracker: entry.tracker,
        host: entry.host,
        scope: entry.scope,
        key: entry.key,
        displayKey: entry.displayKey,
        title: entry.title,
        url: entry.url,
      },
    });
    reportBoardFailure(result, gt`Could not add the issue`);
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Add issues to the board</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              autoFocus
              value={query}
              aria-label={gt`Search issues`}
              placeholder={gt`Search issues`}
              onChange={(event) => setQuery(event.target.value)}
            />
          </InputGroup>
          {failures.length > 0 ? (
            <div className="flex items-start justify-between gap-3">
              <div className="grid gap-1">
                {failures.map((message) => (
                  <p key={message} className="text-destructive text-xs">
                    {message}
                  </p>
                ))}
              </div>
              <div className="flex shrink-0 gap-2">
                <Button size="xs" variant="outline" onClick={openTrackerSettings}>
                  {gt`Open settings`}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={list.refresh}
                  disabled={list.isPending}
                >
                  <T>Retry</T>
                </Button>
              </div>
            </div>
          ) : null}
          {entries.length === 0 ? (
            list.isPending ? (
              <PullRequestListGhost rows={5} caption={gt`Loading issues...`} />
            ) : failures.length === 0 ? (
              <p className="py-6 text-center text-muted-foreground text-sm">
                <T>No open issues to add.</T>
              </p>
            ) : null
          ) : (
            <ul className="grid gap-px">
              {entries.map((entry) => {
                const TrackerIcon = issueTrackerPresentation(entry.tracker).Icon;
                return (
                  <li key={issueEntryKey(entry)}>
                    <button
                      type="button"
                      onClick={() => void add(entry)}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm hover:bg-accent"
                    >
                      <TrackerIcon
                        aria-hidden
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span className="shrink-0 font-mono text-muted-foreground text-xs">
                        {entry.displayKey}
                      </span>
                      <span className="truncate">{entry.title}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
