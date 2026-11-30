import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CalendarDaysIcon, MessageSquareIcon, SearchIcon, SignpostIcon, XIcon } from "lucide-react";
import { useState } from "react";

import type { EnvironmentBoardCard } from "../../state/board";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { dayKey } from "./board.logic";
import { groupDecisions, matchDecisions } from "./boardTasks.logic";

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
      {/* Stays at the top while the list scrolls, so the next search is one click away. */}
      <div className="sticky top-0 z-10 bg-background pb-1">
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
          {query.length > 0 ? (
            <InputGroupAddon align="inline-end">
              <button
                type="button"
                aria-label={gt("Clear the search")}
                onClick={() => setQuery("")}
                className="cursor-pointer rounded p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <XIcon className="size-3.5" />
              </button>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
      </div>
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
  // By day, then by the card each was made on: a card that decided several things is named once.
  const groups = groupDecisions(rows, (iso) => dayKey(new Date(iso)));
  return (
    <div className="flex flex-col gap-4">
      {groups.map((group) => (
        <section key={group.day} className="flex flex-col gap-1.5">
          <h3 className="flex items-center gap-1.5 px-0.5 text-xs font-medium text-muted-foreground">
            <CalendarDaysIcon aria-hidden className="size-3.5" />
            {new Date(`${group.day}T12:00:00`).toLocaleDateString()}
          </h3>
          <div className="flex flex-col divide-y divide-border rounded-lg border border-border bg-card">
            {group.sources.map(({ card, requirement, rows: made }) => {
              const threadId =
                made.find((row) => row.entry.threadId !== null)?.entry.threadId ?? null;
              return (
                <div
                  key={`${card.id}\u0000${made[0]?.entry.summaryId}`}
                  className="flex flex-col gap-1.5 px-3 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onOpenCard(card)}
                      className="min-w-0 flex-1 cursor-pointer truncate text-left text-2xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:underline"
                    >
                      {requirement === null ? card.title : `${requirement.title} › ${card.title}`}
                    </button>
                    {threadId === null ? null : (
                      <button
                        type="button"
                        onClick={() => onOpenThread({ environmentId, threadId })}
                        aria-label={gt("Open the thread that decided this")}
                        className="shrink-0 cursor-pointer rounded p-1 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      >
                        <MessageSquareIcon className="size-3.5" />
                      </button>
                    )}
                  </div>
                  <ul className="flex flex-col gap-1.5">
                    {made.map(({ entry }) => (
                      <li
                        key={`${entry.summaryId}\u0000${entry.decision}`}
                        className="flex items-start gap-2"
                      >
                        <SignpostIcon
                          aria-hidden
                          className="mt-0.5 size-3.5 shrink-0 text-primary"
                        />
                        <span className="min-w-0">
                          <span className="block text-sm font-medium">{entry.decision}</span>
                          {entry.reason.trim().length > 0 ? (
                            <span className="block text-xs text-muted-foreground">
                              {entry.reason}
                            </span>
                          ) : null}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
