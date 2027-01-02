import type {
  PullRequestActor,
  PullRequestCapabilities,
  PullRequestFilterOptions,
  PullRequestListEntry,
  PullRequestReferenceCandidate,
  PullRequestReferenceSigil,
} from "@t3tools/contracts/pullRequest";

import { replaceTextRange } from "./composerTrigger.ts";
import { SCRIPT_PUNCTUATION } from "./markdownLinks.ts";
import { foldSearchText } from "./path.ts";

export type PullRequestComposerTrigger = {
  readonly query: string;
  readonly rangeStart: number;
  readonly rangeEnd: number;
} & (
  | { readonly kind: "mention"; readonly sigil: "@" }
  | { readonly kind: "reference"; readonly sigil: PullRequestReferenceSigil }
);

// Logins are ASCII, but queries also match display names and reference titles in any script.
// Combining marks (\p{M}) attach to the letter before them, so they cannot start a query.
// Only a mention may open parentheses: `(#12` is as likely a link's anchor as a reference.
const TOKEN =
  /^(?:(\(*)@([\p{L}\p{N}_][\p{L}\p{M}\p{N}_.-]*)?|([#!])([\p{L}\p{N}_-][\p{L}\p{M}\p{N}_-]*)?)$/u;

/** What a pull request's host can complete; absent fields complete nothing. */
export type PullRequestCompletionSupport = Pick<
  PullRequestCapabilities,
  "mentions" | "referenceSigils"
>;

function isTriggerBoundary(char: string): boolean {
  return /\s/.test(char) || SCRIPT_PUNCTUATION.test(char);
}

/**
 * The `@login`, `#123` or `!123` being typed at the caret, when the caret sits at its end and the
 * host completes that sigil. A mention may also sit in parentheses (`(@login)`, `(cc @login)`),
 * and full-width or script punctuation (`SCRIPT_PUNCTUATION`) bounds a trigger like whitespace.
 */
export function detectPullRequestComposerTrigger(
  text: string,
  cursor: number,
  support: PullRequestCompletionSupport,
): PullRequestComposerTrigger | null {
  const end = Math.max(0, Math.min(text.length, cursor));
  const next = text[end];
  const closesParenthesis = next === ")";
  if (next !== undefined && !isTriggerBoundary(next) && !closesParenthesis) return null;
  let start = end;
  while (start > 0 && !isTriggerBoundary(text[start - 1] ?? "")) start -= 1;
  const match = TOKEN.exec(text.slice(start, end));
  if (!match) return null;
  const sigil = match[3];
  if (sigil === "#" || sigil === "!") {
    return !closesParenthesis && support.referenceSigils?.includes(sigil)
      ? { kind: "reference", sigil, query: match[4] ?? "", rangeStart: start, rangeEnd: end }
      : null;
  }
  return support.mentions === true
    ? {
        kind: "mention",
        sigil: "@",
        query: match[2] ?? "",
        rangeStart: start + (match[1]?.length ?? 0),
        rangeEnd: end,
      }
    : null;
}

/**
 * Before `)` or `SCRIPT_PUNCTUATION` the caret stays where the trigger is detected again:
 * `stillTriggers` tells the caller to keep its suggestions closed until the text changes.
 * Apply `edit` natively where possible: setting the whole `text` can clear an input's undo history.
 */
export function insertPullRequestCompletion(
  text: string,
  trigger: PullRequestComposerTrigger,
  token: string,
): {
  text: string;
  cursor: number;
  stillTriggers: boolean;
  edit: { start: number; end: number; text: string };
} {
  const following = text[trigger.rangeEnd] ?? "";
  const stillTriggers = following === ")" || SCRIPT_PUNCTUATION.test(following);
  const followedBySpace = /[ \t]/.test(following);
  const inserted = replaceTextRange(
    text,
    trigger.rangeStart,
    trigger.rangeEnd,
    stillTriggers || followedBySpace ? token : `${token} `,
  );
  const cursor = followedBySpace ? inserted.cursor + 1 : inserted.cursor;
  return {
    text: inserted.text,
    cursor,
    stillTriggers,
    edit: {
      start: trigger.rangeStart,
      end: followedBySpace ? trigger.rangeEnd + 1 : trigger.rangeEnd,
      text: inserted.text.slice(trigger.rangeStart, cursor),
    },
  };
}

const MAX_COMPLETION_SEARCH_UNITS = 100;

/** The key a debounce delays: the trigger's sigil and its host search, or `null` with no trigger. */
export function pullRequestCompletionKey(
  trigger: Pick<PullRequestComposerTrigger, "sigil" | "query"> | null,
): string | null {
  if (trigger === null) return null;
  // Only an oversized query is composed: some hosts route on a short query's UTF-16 length.
  const query =
    trigger.query.length > MAX_COMPLETION_SEARCH_UNITS
      ? trigger.query.normalize("NFC")
      : trigger.query;
  let end = MAX_COMPLETION_SEARCH_UNITS;
  const before = query.charCodeAt(end - 1);
  const after = query.charCodeAt(end);
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end -= 1;
  return `${trigger.sigil}${query.slice(0, end)}`;
}

function canonicalReferenceQuery(query: string): string {
  return /^\d+$/u.test(query) ? query.replace(/^0+(?=\d)/u, "") : query;
}

/**
 * The search to send for `trigger` given a debounced key. Until a key for this sigil settles, the
 * host is asked for its unsearched list, which narrows locally, so a burst of typing sends one query.
 */
export function debouncedPullRequestCompletionSearch(
  trigger: Pick<PullRequestComposerTrigger, "sigil">,
  debouncedKey: string | null,
): string | undefined {
  if (!debouncedKey?.startsWith(trigger.sigil)) return undefined;
  const query = debouncedKey.slice(trigger.sigil.length);
  if (!query) return undefined;
  return trigger.sigil === "@" ? query : canonicalReferenceQuery(query);
}

/** Search folding plus final sigma "ς", which lowercases apart from "σ". */
export function foldPullRequestCompletionSearch(text: string): string {
  return foldSearchText(text).replace(/ς/g, "σ");
}

/** Whether a listed pull request matches free text, for a host that cannot search. */
export function matchesPullRequestQuery(entry: PullRequestListEntry, query: string): boolean {
  const normalizedQuery = foldPullRequestCompletionSearch(query.trim());
  if (normalizedQuery.length === 0) return true;
  const haystack = foldPullRequestCompletionSearch(
    `#${entry.number} ${entry.title} ${entry.repository} ${entry.headBranch} ${entry.author?.login ?? ""}`,
  );
  return normalizedQuery.split(/\s+/u).every((term) => haystack.includes(term));
}

export function narrowPullRequestMentions<A extends { login: string; name: string | null }>(
  users: ReadonlyArray<A>,
  typed: string,
  limit: number,
): A[] {
  const needle = foldPullRequestCompletionSearch(typed);
  return users
    .filter(
      (user) =>
        foldPullRequestCompletionSearch(user.login).includes(needle) ||
        (user.name !== null && foldPullRequestCompletionSearch(user.name).includes(needle)),
    )
    .slice(0, limit);
}

/** Candidates the typed sigil links, by number prefix or title. */
export function narrowPullRequestReferences<
  A extends { reference: string; number: number; title: string },
>(
  candidates: ReadonlyArray<A>,
  trigger: Pick<PullRequestComposerTrigger, "sigil" | "query">,
  limit: number,
): A[] {
  const needle = foldPullRequestCompletionSearch(trigger.query);
  const numberNeedle = canonicalReferenceQuery(needle);
  return candidates
    .filter(
      (candidate) =>
        candidate.reference.startsWith(trigger.sigil) &&
        (String(candidate.number).startsWith(numberNeedle) ||
          foldPullRequestCompletionSearch(candidate.title).includes(needle)),
    )
    .slice(0, limit);
}

export type PullRequestCompletion =
  | { readonly kind: "mention"; readonly token: string; readonly actor: PullRequestActor }
  | {
      readonly kind: "reference";
      readonly token: string;
      readonly candidate: PullRequestReferenceCandidate;
    };

/** The host's options for `trigger`, narrowed to what is typed now. */
export function pullRequestCompletions(
  trigger: PullRequestComposerTrigger | null,
  options: Pick<PullRequestFilterOptions, "authors" | "references"> | null,
  limit: number,
): ReadonlyArray<PullRequestCompletion> {
  if (trigger === null) return [];
  return trigger.kind === "mention"
    ? narrowPullRequestMentions(options?.authors ?? [], trigger.query, limit).map((actor) => ({
        kind: "mention",
        token: `@${actor.login}`,
        actor,
      }))
    : narrowPullRequestReferences(options?.references ?? [], trigger, limit).map((candidate) => ({
        kind: "reference",
        token: candidate.reference,
        candidate,
      }));
}
