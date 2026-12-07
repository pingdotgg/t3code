import {
  parseIter8OpenCardKey,
  type GittyPushCardData,
  type Iter8RoundCardData,
  type PluginCard,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

type Note = Iter8RoundCardData["notes"][number];
type MergeRequest = NonNullable<GittyPushCardData["mergeRequest"]>;
type Pipeline = MergeRequest["pipeline"];

export function noteMeta(
  note: Pick<Note, "id" | "author" | "anchor">,
  resolve: MessageResolver = m,
): ReadonlyArray<string> {
  return [
    resolve(msg("Note {id}", { id: note.id })),
    ...(note.author ? [note.author] : []),
    ...(note.anchor ? [note.anchor] : []),
  ];
}

export function pageLabel(page: string, pagePath: string | null): string {
  if (pagePath !== null && pagePath !== "" && pagePath !== "/") return pagePath;
  try {
    return new URL(page).host;
  } catch {
    return page;
  }
}

export function isOpenablePage(page: string): boolean {
  return /^https?:\/\//i.test(page);
}

export function pageUrl(page: string, pagePath: string | null): string {
  const origin = page.replace(/\/+$/, "");
  if (pagePath === null || pagePath === "") return `${origin}/`;
  return pagePath.startsWith("/") ? `${origin}${pagePath}` : `${origin}/${pagePath}`;
}

const ROUND_CARD_ID_PREFIX = "iter8.round:";
const PAGE_OPEN_FRESH_MS = 120_000;
const autoOpenedCardIds = new Set<string>();

/** A card an `iter8 open` command produced: it follows the page, not a round. */
export function isPageOpenedCard(card: Pick<PluginCard, "id" | "kind">): boolean {
  return (
    card.kind === "iter8.round" &&
    card.id.startsWith(ROUND_CARD_ID_PREFIX) &&
    parseIter8OpenCardKey(card.id.slice(ROUND_CARD_ID_PREFIX.length)) !== null
  );
}

/**
 * True once per card id per page load, and only for a page-opened card whose timeline row is under
 * two minutes old, so reloading a thread never reopens its history. `updatedAt` is no stand-in: the
 * server stamps it in memory, so a restart makes every old card look new.
 */
export function claimPageAutoOpen(
  card: Pick<PluginCard, "id" | "kind">,
  createdAt: string | undefined,
  now: number,
): boolean {
  if (!isPageOpenedCard(card) || autoOpenedCardIds.has(card.id)) return false;
  const age = now - Date.parse(createdAt ?? "");
  if (!(age >= 0 && age < PAGE_OPEN_FRESH_MS)) return false;
  autoOpenedCardIds.add(card.id);
  return true;
}

export function resetPageAutoOpenForTests(): void {
  autoOpenedCardIds.clear();
}

export function pushSummary(
  card: Pick<GittyPushCardData, "batches">,
  resolve: MessageResolver = m,
): {
  readonly done: number;
  readonly total: number;
  readonly verb: string;
  readonly label: string;
} {
  const total = card.batches.length;
  const done = card.batches.filter((batch) => batch.state === "done").length;
  const pushing = card.batches.some(
    (batch) => batch.state === "running" || batch.state === "pending",
  );
  return {
    done,
    total,
    verb:
      total === 0
        ? resolve(msg("Push", { $context: "title of a branch push that has not started" }))
        : pushing
          ? resolve(msg("Pushing", { $context: "title of a branch push under way" }))
          : resolve(msg("Pushed", { $context: "title of a finished branch push" })),
    label:
      total === 0
        ? resolve(msg("Nothing to push yet"))
        : resolve(
            msg("{done} of {total, plural, one {{total} batch} other {{total} batches}}", {
              done,
              total,
            }),
          ),
  };
}

/** Folder and file name of a path, so a long folder can be cut while the file name stays. */
export function splitPath(path: string): { readonly folder: string; readonly name: string } {
  const slash = path.lastIndexOf("/");
  return { folder: path.slice(0, slash + 1), name: path.slice(slash + 1) };
}

/** GitLab numbers merge requests with `!`, GitHub numbers pull requests with `#`. */
export function mergeRequestLabel(mr: Pick<MergeRequest, "url" | "number">): string | null {
  if (mr.number === null) return null;
  return `${mr.url?.includes("merge_requests") ? "!" : "#"}${mr.number}`;
}

export function pipelineLabel(state: Pipeline, resolve: MessageResolver = m): string | null {
  switch (state) {
    case "none":
      return null;
    case "running":
      return resolve(msg("Pipeline running"));
    case "passed":
      return resolve(msg("Pipeline passed"));
    case "failed":
      return resolve(msg("Pipeline failed"));
  }
}
