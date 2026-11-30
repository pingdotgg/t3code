import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MessageSquareIcon, SearchIcon } from "lucide-react";
import { useState } from "react";

import type { EnvironmentBoardCard } from "../../state/board";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { matchDecisions } from "./boardTasks.logic";

/**
 * Why things were done the way they were: every decision in the cards' newest summaries, newest
 * first, searchable. A row opens its card; the thread that made it is one click away.
 */
export function BoardDecisionsView({
  cards,
  environmentIds,
  onOpenCard,
  onOpenThread,
}: {
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
  readonly onOpenThread: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pb-6">
      <InputGroup className="max-w-md">
        <InputGroupAddon>
          <SearchIcon />
        </InputGroupAddon>
        <InputGroupInput
          type="text"
          role="searchbox"
          size="sm"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={gt("Search decisions, reasons and cards")}
          aria-label={gt("Search decisions")}
        />
      </InputGroup>
      {environmentIds.map((environmentId) => (
        <EnvironmentDecisions
          key={environmentId}
          environmentId={environmentId}
          cards={cards.filter((card) => card.environmentId === environmentId)}
          query={query}
          onOpenCard={onOpenCard}
          onOpenThread={onOpenThread}
        />
      ))}
    </div>
  );
}

function EnvironmentDecisions({
  environmentId,
  cards,
  query,
  onOpenCard,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  readonly query: string;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
  readonly onOpenThread: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const result = useEnvironmentQuery(
    serverEnvironment.boardDecisions({ environmentId, input: {} }),
  );
  if (result.data === null) {
    return result.error === null ? (
      <p className="text-xs text-muted-foreground">{gt("Loading decisions…")}</p>
    ) : (
      <p className="text-xs text-destructive-foreground">{result.error}</p>
    );
  }
  const rows = matchDecisions(result.data.decisions, cards, query);
  if (rows.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        {query.trim().length > 0
          ? gt("No decision matches that.")
          : gt("No decisions yet. They come from the summaries cards get when they are finished.")}
      </p>
    );
  }
  return (
    <ul className="flex flex-col divide-y divide-border rounded-lg border border-border bg-card">
      {rows.map(({ entry, card, requirement }) => {
        const threadId = entry.threadId;
        return (
          <li
            key={`${entry.summaryId}\u0000${entry.decision}`}
            className="flex items-start gap-3 px-3 py-2"
          >
            <button
              type="button"
              onClick={() => onOpenCard(card)}
              className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <span className="text-sm font-medium">{entry.decision}</span>
              {entry.reason.trim().length > 0 ? (
                <span className="text-xs text-muted-foreground">{entry.reason}</span>
              ) : null}
              <span className="truncate text-2xs text-muted-foreground">
                {requirement === null ? card.title : `${requirement.title} › ${card.title}`}
                {" · "}
                {new Date(entry.createdAt).toLocaleDateString()}
              </span>
            </button>
            {threadId === null ? null : (
              <button
                type="button"
                onClick={() => onOpenThread({ environmentId, threadId })}
                aria-label={gt("Open the thread that decided this")}
                className="mt-0.5 shrink-0 cursor-pointer rounded p-1 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <MessageSquareIcon className="size-3.5" />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
