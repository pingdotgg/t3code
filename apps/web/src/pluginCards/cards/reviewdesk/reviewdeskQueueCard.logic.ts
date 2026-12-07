import type { ReviewdeskQueueCardData, ReviewdeskQueueRow } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";
import { agoLabel } from "../shared/cardFormat.logic";

export function rowAgeIso(row: ReviewdeskQueueRow): string {
  return row.why?.at ?? row.ballSince;
}

export function hiddenRowCount(data: Pick<ReviewdeskQueueCardData, "total" | "rows">): number {
  return Math.max(0, data.total - data.rows.length);
}

export function rowTurn(row: ReviewdeskQueueRow): "you" | { waitingOn: string } | null {
  if (row.turn === null) return null;
  return row.turn.who === "you" ? "you" : { waitingOn: row.turn.name };
}

export function queueTitle(data: ReviewdeskQueueCardData, resolve: MessageResolver = m): string {
  if (data.status === "failed") return resolve(msg("Could not read reviewdesk"));
  if (data.rows.length === 0) return resolve(msg("Nothing waiting on you"));
  return `${resolve(msg("Your turn"))} · ${data.total}`;
}

function elapsedAge(iso: string, now: number): string {
  // The catalog supplies the surrounding words in each language.
  return agoLabel(iso, now).replace(/ ago$/, "");
}

export function readAgeLabel(iso: string, now: number, resolve: MessageResolver = m): string {
  const age = elapsedAge(iso, now);
  if (age === "") return "";
  if (age === "just now") return resolve(msg("read just now"));
  return resolve(msg("read {age} ago", { age }));
}

export function rowMeta(
  row: ReviewdeskQueueRow,
  now: number,
  resolve: MessageResolver = m,
): string {
  const meta = [row.ref];
  if (row.why !== null) meta.push(row.why.text);
  const turn = rowTurn(row);
  if (turn !== null && turn !== "you") {
    meta.push(resolve(msg("waiting on {name}", { name: turn.waitingOn })));
  }
  const age = elapsedAge(rowAgeIso(row), now);
  if (age === "just now") {
    meta.push(resolve(msg("just now")));
  } else if (age !== "") {
    meta.push(resolve(msg("{age} ago", { age })));
  }
  return meta.join(" · ");
}
