import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, PluginBoardState } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ArchiveIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";
import { usePrimarySettings } from "~/hooks/useSettings";
import { runsAtoms } from "~/rpc/runs";
import { formatDateTimeTimestamp, formatRelativeTimeLabel } from "~/timestampFormat";

import { boardCardActions, reviewCards, reviewCloseKind } from "./board.logic";
import { suggestedOutcome, type BoardCard } from "./boardList.logic";

function ReviewRow({
  card,
  board,
  environmentLabel,
  nowMs,
  onClose,
}: {
  readonly card: BoardCard;
  readonly board: PluginBoardState | undefined;
  readonly environmentLabel: string;
  readonly nowMs: number;
  readonly onClose: (card: BoardCard, kind: "done" | "dropped") => void;
}) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const canClose =
    useAtomValue(runsAtoms.closeInitiative.permissionAtom(card.environmentId)) === true;
  const { close } = boardCardActions({ card, board, canMove: false, canClose });
  const suggestion = suggestedOutcome(card);
  const kind = reviewCloseKind(card);

  return (
    <TableRow>
      <TableCell className="max-w-64">
        <Link
          to="/board"
          search={{ environmentId: card.environmentId, slug: card.slug }}
          className="block truncate rounded-sm text-foreground/90 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {card.title}
        </Link>
      </TableCell>
      <TableCell>
        <span className="text-muted-foreground">{environmentLabel}</span>
      </TableCell>
      <TableCell>
        {card.activityAt === null ? (
          <span className="text-muted-foreground">
            {gt("Unknown", { $context: "an activity time that cannot be read" })}
          </span>
        ) : (
          <span className="tabular-nums text-muted-foreground">
            <span className="text-foreground/90">
              {formatRelativeTimeLabel(card.activityAt, nowMs)}
            </span>{" "}
            {formatDateTimeTimestamp(card.activityAt, timestampFormat)}
          </span>
        )}
      </TableCell>
      <TableCell>
        <span className="tabular-nums text-muted-foreground">
          {gt("{merged} of {total} parts merged", {
            merged: card.partsMerged,
            total: card.partsTotal,
          })}
        </span>
      </TableCell>
      <TableCell>
        {suggestion === "unverified" ? (
          gt("Unverified")
        ) : suggestion === "dropped" ? (
          gt("Dropped", { $context: "initiative outcome" })
        ) : null}
      </TableCell>
      <TableCell className="w-px">
        <Button
          size="xs"
          variant="outline"
          disabled={!close}
          aria-label={
            kind === "dropped"
              ? gt("Drop {title}…", { title: card.title })
              : gt("Close {title}…", { title: card.title })
          }
          onClick={() => onClose(card, kind)}
        >
          {kind === "dropped" ? gt("Drop…") : gt("Close…")}
        </Button>
      </TableCell>
    </TableRow>
  );
}

export function BoardCleanupTable({
  cards,
  boards,
  environmentLabels,
  nowMs,
  onClose,
}: {
  readonly cards: ReadonlyArray<BoardCard>;
  readonly boards: ReadonlyMap<EnvironmentId, PluginBoardState | undefined>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly nowMs: number;
  readonly onClose: (card: BoardCard, kind: "done" | "dropped") => void;
}) {
  const gt = useGT();
  const open = reviewCards(cards);
  if (open.length === 0) {
    return (
      <Empty>
        <EmptyMedia variant="icon">
          <ArchiveIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>{gt("Nothing open")}</EmptyTitle>
          <EmptyDescription>{gt("Every initiative is closed.")}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{gt("Initiative", { $context: "a multi-part plan an agent runs" })}</TableHead>
          <TableHead>{gt("Environment")}</TableHead>
          <TableHead>{gt("Last activity")}</TableHead>
          <TableHead>{gt("Parts")}</TableHead>
          <TableHead>{gt("Suggested")}</TableHead>
          <TableHead>
            <span className="sr-only">{gt("Actions")}</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {open.map((card) => (
          <ReviewRow
            key={card.key}
            card={card}
            board={boards.get(card.environmentId)}
            environmentLabel={environmentLabels.get(card.environmentId) ?? card.environmentId}
            nowMs={nowMs}
            onClose={onClose}
          />
        ))}
      </TableBody>
    </Table>
  );
}
