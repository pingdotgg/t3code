import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type {
  ThreadPullRequestKey,
  ThreadPullRequestLink,
  ThreadPullRequestSnapshot,
  ThreadPullRequestStack,
} from "@t3tools/contracts/threadPullRequest";
import { canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-definitions/registry";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  threadPullRequestKeyOf,
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import {
  isChangeRequestCloseCommand,
  sourceControlDefinitions,
} from "../sourceControl/sourceControlDefinitions.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as GitManager from "../git/GitManager.ts";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isTerminalRunStatus } from "./ThreadManagementService.ts";

const SLOW_SYNC_INTERVAL_MS = 15 * 60 * 1_000;
// Every server polls every open linked pull request, and most of them sit untouched for days.
// One nobody has updated for QUIET_AFTER_MS is read on the quiet cadence instead of each sweep;
// requested refreshes, watches and a host CLI's merge command still read it at once.
export const QUIET_AFTER_MS = 30 * 60 * 1_000;
export const QUIET_SYNC_INTERVAL_MS = 5 * 60 * 1_000;
// A pull request closed this long ago is rarely reopened, so the sweep stops reading it, as it
// does merged ones. A reader that sees it open, or a requested refresh, still reads it at once.
const CLOSED_FINAL_AFTER_MS = 24 * 60 * 60 * 1_000;
// A link whose host read failed waits a sweep, then twice as long after each further failure.
const FAILED_READ_BACKOFF_MS = 60 * 1_000;

// The folder of a command run by its path, like `/opt/homebrew/bin/gh`.
const COMMAND_FOLDER = "(?:[^\\s=;&|(){}`'\"<>]*\\/)?";
// Where a shell starts a command, past `NAME=value` and wrappers like `timeout 60` or `env -u NAME`.
// Elsewhere, as in `echo "gh pr create"`, it is text. The lookahead leaves one way to match a value
// that starts with `$(...)`, or repeated assignments backtrack exponentially. Leading space stops at
// a newline, which starts a command itself, or blank lines are rescanned.
const COMMAND_START = `(?:^|[;&|({\`\\n]|\\b(?:do|then|else)\\s)[^\\S\\n]*(?:(?:\\w+=(?:\\$\\([^()\\n]*\\)|(?!\\$\\([^()\\n]*\\)))\\S*|${COMMAND_FOLDER}(?:env(?:[ \\t]+(?:-u[ \\t]*|--unset(?:=|[ \\t]+))[^\\s\\\\=;&|(){}\`'"<>]+)*|time|nohup|timeout\\s+\\S+))\\s+)*${COMMAND_FOLDER}`;
const CREATE_COMMANDS = sourceControlDefinitions.definitions.flatMap(
  ({ kind, changeRequestCreateCommand: command }) =>
    command === undefined
      ? []
      : // The subcommand must end its shell word: `gh pr create#x` runs another one.
        [
          {
            kind,
            command,
            run: new RegExp(`${COMMAND_START}${command.source}(?=$|[\\s;&|)])`, "gu"),
          },
        ],
);
const createCommandCount = (code: string) =>
  CREATE_COMMANDS.reduce((count, { run }) => count + [...code.matchAll(run)].length, 0);
// A push, directly or through a stack tool, that can start checks on a linked pull request.
const PUSH_COMMAND = new RegExp(
  `${COMMAND_START}(?:git(?:\\s+-[cC]\\s+\\S+)*\\s+push|gh\\s+stack\\s+(?:push|submit)|cafe\\s+stack\\s+submit|jj\\s+git\\s+push)(?=$|[\\s;&|)])`,
  "u",
);

// Codex runs each command as `/bin/zsh -lc <script>`, quoting the script in pieces such as
// `"a "'`b`'" c"`.
const SHELL_WRAPPER = /^\s*(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+(?=["'])([\s\S]*)$/u;
const SHELL_WORD_PIECE = /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|\\([\s\S])|(\S)/gu;
const HEREDOC_OPENER = /<<-?[ \t]*(['"]?)(\w+)\1/uy;
const COMMAND_SEPARATOR = /&&|\|\||[;|\n]/u;
const COMMAND_SEPARATORS = new RegExp(COMMAND_SEPARATOR, "gu");
// Commands that print other change requests' URLs, so output beside them proves nothing.
const LISTS_CHANGE_REQUESTS =
  /\b(?:gh\s+(?:pr\s+(?:list|status)|search\s+prs|api)|glab\s+(?:mr\s+list|api))\b/u;
// Reads of the signed-in account that cannot print a URL on a line of its own: just the login, or
// the unfiltered response where it opens the script. Later on, a capture or group around it could
// pass it to a filter that prints the profile's website.
const ACCOUNT_LOOKUP =
  /\bgh[ \t]+api[ \t]+\/?user(?:[ \t]+(?:-q|--jq)(?:[ \t]+|=)(["']?)\.login\1(?:[ \t]+2>(?:&1|\/dev\/null))?[ \t]*(?=$|[\n;&|)])|(?<=^\s*(?:[^\s=;&|(){}`'"<>]*\/)?gh[ \t]+api[ \t]+\/?user)(?:[ \t]+2>(?:&1|\/dev\/null))?[ \t]*(?=\n|;|&&|\|\|))/gu;
const URL_LINE = /^[ \t]*(https?:\/\/\S+)[ \t]*$/gmu;

/** The script a shell input runs, unwrapped from Codex's `sh -lc`. */
function shellScript(input: string): string {
  const [, wrapped] = SHELL_WRAPPER.exec(input) ?? [];
  return wrapped === undefined
    ? input
    : Array.from(
        wrapped.matchAll(SHELL_WORD_PIECE),
        ([, double, single, escaped, bare]) =>
          double?.replace(/\\(["\\$`])/gu, "$1") ?? single ?? escaped ?? bare,
      ).join("");
}

function heredocOpener(script: string, at: number) {
  HEREDOC_OPENER.lastIndex = at;
  const [, , tag] = HEREDOC_OPENER.exec(script) ?? [];
  return tag === undefined ? undefined : { end: HEREDOC_OPENER.lastIndex, tag };
}

/** Where a heredoc body starting after the newline at `lineStart` ends, or at EOF. */
function heredocBodyEnd(script: string, lineStart: number, tag: string): number {
  while (lineStart !== -1) {
    const lineEnd = script.indexOf("\n", lineStart + 1);
    const end = lineEnd === -1 ? script.length : lineEnd;
    if (script.slice(lineStart + 1, end).trim() === tag) return end;
    lineStart = lineEnd;
  }
  return script.length;
}

/** Where a heredoc opened at `at` ends: after its terminator line, or at the end of the script. */
function heredocEnd(script: string, at: number): number | undefined {
  const heredoc = heredocOpener(script, at);
  if (heredoc === undefined) return undefined;
  const lineStart = script.indexOf("\n", heredoc.end);
  return lineStart === -1 ? undefined : heredocBodyEnd(script, lineStart, heredoc.tag);
}

/** Where a double-quoted string opened at `at` ends. A heredoc that `$(` opens inside it is read first. */
function doubleQuoteEnd(script: string, at: number): number {
  let index = at + 1;
  while (index < script.length) {
    const char = script[index];
    if (char === '"') return index + 1;
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (script.startsWith("$(", index)) {
      let opener = index + 2;
      while (opener < script.length && !'"()'.includes(script[opener] ?? "")) {
        if (script.startsWith("<<", opener)) break;
        opener++;
      }
      const end = heredocEnd(script, opener);
      index = end ?? index + 2;
      continue;
    }
    index++;
  }
  return script.length;
}

type CarriedText = {
  readonly start: number;
  readonly end: number;
  readonly kind: "escape" | "text" | "heredoc";
  readonly opener?: number;
};

/**
 * The text a script carries rather than runs: escapes, quoted strings, comments and heredoc
 * bodies, read in one left-to-right scan as the shell does. A `#` opens a comment only where an
 * unquoted, unescaped separator comes before it. An unclosed quote carries the rest of the script.
 */
function carriedText(script: string): ReadonlyArray<CarriedText> {
  const pieces: Array<CarriedText> = [];
  const pending: Array<{ readonly opener: number; readonly tag: string }> = [];
  let wordStart = true;
  let index = 0;
  const carry = (end: number, kind: CarriedText["kind"]) => {
    pieces.push({ start: index, end: Math.min(end, script.length), kind });
    index = end;
    wordStart = false;
  };
  while (index < script.length) {
    const char = script[index] ?? "";
    if (char === "\n" && pending.length > 0) {
      for (const { opener, tag } of pending) {
        if (index >= script.length) break;
        const end = heredocBodyEnd(script, index, tag);
        pieces.push({ start: index, end, kind: "heredoc", opener });
        index = end;
      }
      pending.length = 0;
    } else if (char === "\\") carry(index + 2, "escape");
    else if (script.startsWith("$'", index)) {
      let end = index + 2;
      while (end < script.length && script[end] !== "'") end += script[end] === "\\" ? 2 : 1;
      carry(end + 1, "text");
    } else if (char === "'") {
      const close = script.indexOf("'", index + 1);
      carry(close === -1 ? script.length : close + 1, "text");
    } else if (char === '"') carry(doubleQuoteEnd(script, index), "text");
    else if (char === "#" && wordStart) {
      const lineEnd = script.indexOf("\n", index);
      carry(lineEnd === -1 ? script.length : lineEnd, "text");
    } else if (script.startsWith("<<<", index)) {
      // A here-string, not a heredoc whose tag starts after its second `<`.
      index += 3;
      wordStart = false;
    } else {
      const heredoc = char === "<" ? heredocOpener(script, index) : undefined;
      if (heredoc !== undefined) {
        pending.push({ opener: index, tag: heredoc.tag });
        index = heredoc.end;
        wordStart = false;
      } else {
        wordStart = /[\s;&|(]/u.test(char);
        index++;
      }
    }
  }
  return pieces;
}

/** The script with each piece of text it carries replaced. */
function replaceCarriedText(
  script: string,
  replace: (piece: CarriedText) => string,
  pieces = carriedText(script),
): string {
  let result = "";
  let index = 0;
  for (const piece of pieces) {
    result += script.slice(index, piece.start) + replace(piece);
    index = piece.end;
  }
  return result + script.slice(index);
}

/** The commands a script runs, without the text it carries. */
const shellCode = (script: string) =>
  replaceCarriedText(script, ({ start, end, kind }) =>
    kind === "escape" ? script.slice(start, end) : kind === "heredoc" ? "" : "''",
  );

/**
 * A script split at the command separators in its code, leaving carried text intact and keeping
 * each heredoc body with the segment that opened it.
 */
function shellSegments(script: string): ReadonlyArray<string> {
  const pieces = carriedText(script);
  const masked = replaceCarriedText(script, ({ start, end }) => "_".repeat(end - start), pieces);
  const heredocs = pieces.filter((piece) => piece.kind === "heredoc");
  let body = 0;
  let owner = 0;
  const slice = (from: number, to: number) => {
    let text = "";
    let pos = from;
    for (let h = heredocs[body]; h !== undefined && h.start < to; h = heredocs[++body]) {
      text += script.slice(pos, h.start);
      pos = h.end;
    }
    text += script.slice(pos, to);
    for (let h = heredocs[owner]; h?.opener !== undefined && h.opener < to; h = heredocs[++owner]) {
      text += script.slice(h.start, h.end);
    }
    return text;
  };
  const segments: Array<string> = [];
  let start = 0;
  for (const separator of masked.matchAll(COMMAND_SEPARATORS)) {
    segments.push(slice(start, separator.index));
    start = separator.index + separator[0].length;
  }
  segments.push(slice(start, script.length));
  return segments;
}

const isPushCommand = (input: string) => PUSH_COMMAND.test(shellCode(shellScript(input)));

type CommandExecution = Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>;

const CAPTURE_HEREDOC = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))/uy;
// What a quoted `$(...)` that runs a create must follow: an assignment or an `echo`, run
// unconditionally or after `&&`.
const CAPTURE_OPENER =
  /(?:^|&&|[;\n])[^\S\n]*(?:(?:export|local|readonly)[ \t]+)?(?:(\w+)=|echo[ \t]+)$/u;

/**
 * Where the one command a `$(` runs ends: the index of its `)`. Nested quotes, substitutions and
 * heredoc bodies are read as the shell reads them. Anything this does not read, or a second
 * command beside the first, gives no end.
 */
function capturedCommandEnd(script: string, from: number): number | undefined {
  const open: Array<'"' | "("> = ["("];
  const pending: Array<{ readonly tabs: boolean; readonly tag: string }> = [];
  let ended = false;
  let index = from;
  while (index < script.length) {
    const char = script[index] ?? "";
    if (char === "\n" && pending.length > 0) {
      for (const { tabs, tag } of pending) {
        for (;;) {
          const lineEnd = script.indexOf("\n", index + 1);
          if (lineEnd === -1) return undefined;
          const line = script.slice(index + 1, lineEnd);
          index = lineEnd;
          if ((tabs ? line.replace(/^\t+/u, "") : line) === tag) break;
        }
      }
      pending.length = 0;
      continue;
    }
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (open.at(-1) === '"') {
      if (char === '"') open.pop();
      else if (script.startsWith("$(", index)) {
        open.push("(");
        index++;
      }
      index++;
      continue;
    }
    const top = open.length === 1;
    if (top && ended && char !== ")" && !/\s/u.test(char)) return undefined;
    if (char === "`") return undefined;
    if (char === "'" || script.startsWith("$'", index)) {
      let close = index + (char === "'" ? 1 : 2);
      while (close < script.length && script[close] !== "'")
        close += char === "$" && script[close] === "\\" ? 2 : 1;
      if (close >= script.length) return undefined;
      index = close + 1;
    } else if (char === '"' || char === "(") {
      open.push(char);
      index++;
    } else if (char === ")") {
      open.pop();
      if (open.length === 0) return index;
      index++;
    } else if (char === "#" && /\s/u.test(script[index - 1] ?? "")) {
      const lineEnd = script.indexOf("\n", index);
      if (lineEnd === -1) return undefined;
      index = lineEnd;
    } else if (script.startsWith("<<<", index)) index += 3;
    else if (script.startsWith("<<", index)) {
      CAPTURE_HEREDOC.lastIndex = index;
      const [, dash, single, double, bare] = CAPTURE_HEREDOC.exec(script) ?? [];
      const tag = single ?? double ?? bare;
      if (tag === undefined) return undefined;
      pending.push({ tabs: dash === "-", tag });
      index = CAPTURE_HEREDOC.lastIndex;
    } else {
      const redirect = script[index - 1] === ">" || script[index + 1] === ">";
      if (top && (";|\n".includes(char) || (char === "&" && !redirect))) ended = true;
      index++;
    }
  }
  return undefined;
}

/**
 * The create a script runs alone in a quoted `$(...)`. Its URL goes into the string, so it counts
 * only where the script prints it: `echo "$(...)"`, or an assignment it later echoes. It must be
 * the first quoted `$(...)` with no heredoc before it: text further on is read less reliably.
 */
function capturedCreate(script: string) {
  const capture = carriedText(script).find(
    ({ start, end, kind }) =>
      kind === "text" && script[start] === '"' && script.slice(start, end).includes("$("),
  );
  if (capture === undefined || !script.startsWith('"$(', capture.start)) return undefined;
  const before = script.slice(0, capture.start);
  const opener = before.includes("<<") ? null : CAPTURE_OPENER.exec(before);
  if (opener === null) return undefined;
  const from = capture.start + 3 + (/^\s*/u.exec(script.slice(capture.start + 3))?.[0].length ?? 0);
  const close = capturedCommandEnd(script, from);
  if (close === undefined || script[close + 1] !== '"') return undefined;
  const after = script.slice(close + 2);
  if (!/^(?:$|[\s;&|)])/u.test(after)) return undefined;
  const command = script.slice(from, close);
  const creator = CREATE_COMMANDS.find(({ run }) => command.search(run) === 0);
  if (creator === undefined) return undefined;
  const [, name] = opener;
  const echoed =
    name === undefined ||
    new RegExp(
      `(?:^|&&|[;\\n])[^\\S\\n]*echo[ \\t]+(?:"\\$\\{?${name}\\}?"|\\$\\{?${name}\\}?)[^\\S\\n]*(?=$|\\n|;|&&)`,
      "u",
    ).test(after);
  if (!echoed) return undefined;
  const otherScript = `${before}\n${after}`;
  // Quoted text counts here: a listing named in any shape may have printed the URL instead.
  if (LISTS_CHANGE_REQUESTS.test(otherScript)) return undefined;
  return { creates: 1, creators: new Set([creator.kind]), otherScript };
}

/** The create commands a script runs, the hosts they open on, and the script around them. */
function createsRunBy(script: string) {
  const code = shellCode(script);
  const creates = createCommandCount(code);
  if (creates === 0) return capturedCreate(script);
  // Lookups go before quoted text does, which would hide what they filter by.
  const otherCommands = shellCode(script.replace(ACCOUNT_LOOKUP, ""))
    .split(COMMAND_SEPARATOR)
    .filter((part) => createCommandCount(part) === 0)
    .join("\n");
  if (LISTS_CHANGE_REQUESTS.test(otherCommands)) return undefined;
  const otherScript = shellSegments(script)
    .filter((segment) => createCommandCount(shellCode(segment)) === 0)
    .join("\n");
  const creators = new Set(
    CREATE_COMMANDS.filter(({ run }) => code.match(run) !== null).map(({ kind }) => kind),
  );
  return { creates, creators, otherScript };
}

/**
 * The change requests a shell command opened: URLs on lines of their own in the output of a
 * command that runs a host's create command. One the command also names, as `gh pr view 12`
 * does, existed before it ran. More URLs than create commands means something else printed
 * some, such as `gh pr list`, so none are taken.
 */
export function changeRequestsCreatedBy(input: string, output: string) {
  if (!CREATE_COMMANDS.some(({ command }) => command.test(input))) return [];
  const run = createsRunBy(shellScript(input));
  if (run === undefined) return [];
  const { creates, creators, otherScript } = run;
  const created = new Map<string, ThreadPullRequestKey & { readonly url: string }>();
  for (const [, url = ""] of output.matchAll(URL_LINE)) {
    const parsed = sourceControlDefinitions.parseChangeRequestUrl(url);
    // Only the host whose create command ran can have printed a new change request.
    if (parsed === null || !creators.has(parsed.definition.kind)) continue;
    const { link } = parsed;
    const named = new RegExp(`(?:^|(?<=[\\s#/=("']))${link.number}(?=$|[\\s);&|/"'])`, "u");
    // Quoted text in the other commands counts, as in `printf '.../pull/12'`.
    if (named.test(otherScript)) continue;
    const key = normalizeThreadPullRequestKey(link);
    created.set(threadPullRequestKeyOf(key), { ...key, url });
  }
  return created.size > creates ? [] : [...created.values()];
}

const isPullRequestProviderError = Schema.is(PullRequestProviderError);

type SnapshotFields = Omit<ThreadPullRequestSnapshot, "syncedAt">;

interface LinkEntry {
  readonly thread: ProjectionStore.ProjectionThreadPullRequests;
  readonly link: ThreadPullRequestLink;
}

const referenceOf = ({ thread, link }: LinkEntry) => ({
  projectId: thread.projectId,
  host: normalizeThreadPullRequestKey(link).host,
  repository: link.repository,
  number: link.number,
});

/** Pauses and batching both belong to a project's host. */
const pauseKeyOf = (entry: LinkEntry) => {
  const { projectId, host } = referenceOf(entry);
  return `${projectId}\0${host}`;
};

/** Another layer of the stack `url` belongs to, in its host's canonical shape. */
function siblingChangeRequestUrl(url: string, number: number): string | null {
  if (!Number.isSafeInteger(number) || number < 1) return null;
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(url);
  if (parsed === null) return null;
  const { definition, link } = parsed;
  return definition.changeRequestUrl({
    host: link.host,
    repository: link.repository,
    number,
    webUrl: link.repositoryUrl,
  });
}

/** The host's address for the pull request, when it differs from the one the link was given. */
function hostUrlFor(link: ThreadPullRequestLink, summary: PullRequestSummary): string | null {
  const url = canonicalizeGitCafePullRequestUrl(summary.url);
  if (url === link.url) return null;
  if (sourceControlDefinitions.parseChangeRequestUrl(url)?.link.number !== link.number) return null;
  // A link's key is read through its URL, so a URL that changes the key would make the saved
  // link unfindable. One under a subpath names another repository but leaves the key alone.
  const key = normalizeThreadPullRequestKey(link);
  return threadPullRequestKeysEqual({ ...key, url }, key) ? url : null;
}

function snapshotFieldsOf(summary: PullRequestSummary): SnapshotFields {
  return {
    state: summary.state,
    title: summary.title,
    headBranch: summary.headBranch,
    baseBranch: summary.baseBranch,
    isDraft: summary.isDraft ?? false,
    updatedAt: summary.updatedAt,
    closedAt: summary.closedAt ?? null,
    mergedAt: summary.mergedAt ?? null,
    ...(summary.author === undefined ? {} : { author: summary.author }),
    ...(summary.additions === undefined ? {} : { additions: summary.additions }),
    ...(summary.deletions === undefined ? {} : { deletions: summary.deletions }),
    ...(summary.changedFiles === undefined ? {} : { changedFiles: summary.changedFiles }),
    ...(summary.reviewDecision === undefined ? {} : { reviewDecision: summary.reviewDecision }),
    ...(summary.checksState === undefined ? {} : { checksState: summary.checksState }),
    ...(summary.mergeability === undefined ? {} : { mergeability: summary.mergeability }),
    ...(summary.rebaseRequired === undefined ? {} : { rebaseRequired: summary.rebaseRequired }),
  };
}

// GitHub briefly returns unknown after base pushes; other hosts may mean a lasting condition.
function withKnownMergeability(
  previous: ThreadPullRequestSnapshot | null,
  fields: SnapshotFields,
  provider: PullRequestSummary["provider"],
): SnapshotFields {
  if (
    provider !== "github" ||
    fields.state !== "open" ||
    fields.mergeability !== "unknown" ||
    previous?.updatedAt !== fields.updatedAt
  )
    return fields;
  const known = previous?.state === "open" ? previous.mergeability : undefined;
  return known === undefined || known === "unknown" ? fields : { ...fields, mergeability: known };
}

// Rotating ghe.com avatar tokens should not make otherwise identical snapshots differ.
function avatarIdentity(avatarUrl: string | null | undefined): string | null {
  if (avatarUrl === null || avatarUrl === undefined) return null;
  const url = URL.parse(avatarUrl);
  if (url === null || (url.hostname !== "ghe.com" && !url.hostname.endsWith(".ghe.com"))) {
    return avatarUrl;
  }
  url.searchParams.delete("token");
  return url.href;
}

function snapshotFieldsEqual(left: SnapshotFields, right: SnapshotFields): boolean {
  return (
    left.state === right.state &&
    left.title === right.title &&
    left.headBranch === right.headBranch &&
    left.baseBranch === right.baseBranch &&
    left.isDraft === right.isDraft &&
    left.updatedAt === right.updatedAt &&
    (left.closedAt ?? null) === (right.closedAt ?? null) &&
    (left.mergedAt ?? null) === (right.mergedAt ?? null) &&
    (left.author?.login ?? null) === (right.author?.login ?? null) &&
    avatarIdentity(left.author?.avatarUrl) === avatarIdentity(right.author?.avatarUrl) &&
    left.additions === right.additions &&
    left.deletions === right.deletions &&
    left.changedFiles === right.changedFiles &&
    (left.reviewDecision ?? null) === (right.reviewDecision ?? null) &&
    (left.checksState ?? null) === (right.checksState ?? null) &&
    left.mergeability === right.mergeability &&
    left.rebaseRequired === right.rebaseRequired
  );
}

function stacksEqual(
  left: ThreadPullRequestStack | null,
  right: ThreadPullRequestStack | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.kind === right.kind &&
    left.id === right.id &&
    left.number === right.number &&
    left.url === right.url &&
    left.base === right.base &&
    left.layers.length === right.layers.length &&
    left.layers.every((layer, index) => {
      const other = right.layers[index]!;
      return (
        layer.number === other.number &&
        layer.headBranch === other.headBranch &&
        layer.state === other.state
      );
    })
  );
}

/** Stack ids are unique only within a repository, e.g. GitHub's fallback to the stack number. */
function nativeStackKeyOf(link: ThreadPullRequestLink, stack: ThreadPullRequestStack): string {
  const key = normalizeThreadPullRequestKey(link);
  return `${key.host}/${key.repository}#stack:${stack.id}`;
}

function sameLayerNumbers(left: ThreadPullRequestStack, right: ThreadPullRequestStack): boolean {
  return (
    left.layers.length === right.layers.length &&
    left.layers.every((layer, index) => layer.number === right.layers[index]!.number)
  );
}

function skipReason(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
}

function rateLimitRetryAt(cause: Cause.Cause<unknown>): number | undefined {
  let error: unknown = Cause.squash(cause);
  while (error instanceof Error) {
    if (isPullRequestProviderError(error) && error.reason === "rate-limited") return error.retryAt;
    error = error.cause;
  }
  return undefined;
}

function isUnsettled(thread: ProjectionStore.ProjectionThreadPullRequests): boolean {
  return thread.settledOverride !== "settled" && thread.settledAt === null;
}

// A side chat's unwatched copy of its parent's link (same linkedAt) syncs only while the parent does.
function isActiveEntry(entry: LinkEntry, group: ReadonlyArray<LinkEntry>): boolean {
  if (!isUnsettled(entry.thread)) return false;
  const { lineage } = entry.thread;
  if (lineage.sideChat !== true || entry.link.watch !== undefined) return true;
  const parent = group.find(
    (candidate) =>
      candidate.thread.id === lineage.parentThreadId &&
      candidate.link.linkedAt === entry.link.linkedAt,
  );
  return parent === undefined || isActiveEntry(parent, group);
}

export class PullRequestSyncReactor extends Context.Service<
  PullRequestSyncReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
    /** Forces reread on the next sweep, including terminal snapshots; rate-limited hosts wait until the pause ends. */
    readonly requestSync: (key: ThreadPullRequestKey) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/PullRequestSyncReactor") {}

/** @public */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const git = yield* GitManager.GitManager;
  const random = yield* SecureRandom.SecureRandom;

  const lastSyncedAt = new Map<string, number>();
  const requested = new Set<string>();
  // Requests arriving during a host read wait for the next sweep.
  const pendingRequests = new Set<string>();
  // PR keys wait in `pendingRequests` for one queued sweep, so a burst of links (an agent
  // linking dozens of pull requests) is read together and shares the summary batches.
  let requestedSweepQueued = false;
  const retryStacks = new Set<string>();
  const failedReads = new Map<string, { readonly retryAtMs: number; readonly backoffMs: number }>();
  // Group keys the host answered not-found for, or this server cannot read (no CLI, signed out,
  // unsupported host); they are read on the slow cadence until a read succeeds.
  const missing = new Set<string>();
  // Pause per project and host because credentials are project-specific; leave paused PRs due until reset.
  const pausedUntil = new Map<string, number>();

  const isDue = (key: string, entries: ReadonlyArray<LinkEntry>, nowMs: number): boolean => {
    if ((failedReads.get(key)?.retryAtMs ?? 0) > nowMs) return false;
    if (requested.has(key)) return true;
    const active = entries.filter((entry) => isActiveEntry(entry, entries));
    if (active.length === 0) return false;
    const last = lastSyncedAt.get(key);
    const sinceLastMs = last === undefined ? Number.POSITIVE_INFINITY : nowMs - last;
    if (missing.has(key)) return sinceLastMs >= SLOW_SYNC_INTERVAL_MS;
    if (retryStacks.has(key) || active.some((entry) => entry.link.snapshot === null)) return true;
    // Merged snapshots without mergedAt cannot settle threads; reread slowly until supplied.
    const isFinal = ({ link: { snapshot } }: LinkEntry) =>
      snapshot?.state === "merged"
        ? snapshot.mergedAt != null
        : snapshot?.state === "closed" &&
          nowMs - Date.parse(snapshot.closedAt ?? "") >= CLOSED_FINAL_AFTER_MS;
    if (active.every(isFinal)) return false;
    const open = active.filter((entry) => entry.link.snapshot?.state === "open");
    if (open.length > 0) {
      const quiet = open.every((entry) => {
        const updatedAt = entry.link.snapshot?.updatedAt;
        return updatedAt != null && nowMs - Date.parse(updatedAt) >= QUIET_AFTER_MS;
      });
      return !quiet || sinceLastMs >= QUIET_SYNC_INTERVAL_MS;
    }
    return sinceLastMs >= SLOW_SYNC_INTERVAL_MS;
  };

  const logSkipped =
    (message: string, fields: Record<string, unknown>) =>
    <E>(cause: Cause.Cause<E>): Effect.Effect<void, E> =>
      Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.logWarning(message, fields);

  const sweep = Effect.fn("PullRequestSyncReactor.sweep")(function* (scope: "all" | "requested") {
    if (scope === "requested" && pendingRequests.size === 0 && requested.size === 0) return;
    const threads = yield* projections.getThreadsWithPullRequests();
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);

    const groups = new Map<string, Array<LinkEntry>>();
    const groupsByProjectStack = new Map<string, Set<string>>();
    const indexStackGroup = (projectId: string, stackKey: string, groupKey: string) => {
      const composite = `${projectId}\0${stackKey}`;
      let members = groupsByProjectStack.get(composite);
      if (members === undefined) {
        members = new Set();
        groupsByProjectStack.set(composite, members);
      }
      members.add(groupKey);
    };
    for (const thread of threads) {
      for (const link of visibleThreadPullRequests(thread.pullRequests ?? [])) {
        // Reads depend on the project's checkout and credentials, including their failures.
        const key = `${thread.projectId}\0${threadPullRequestKeyOf(link)}`;
        const entries = groups.get(key) ?? [];
        entries.push({ thread, link });
        groups.set(key, entries);
        if (link.stack !== null) {
          indexStackGroup(thread.projectId, nativeStackKeyOf(link, link.stack), key);
        }
      }
    }

    // A host-level refresh reaches every project, each retaining its own pending retry.
    for (const [key, entries] of groups) {
      if (!pendingRequests.has(threadPullRequestKeyOf(entries[0]!.link))) continue;
      requested.add(key);
      // A new request reads at once; a failure after it backs off further, not from the start.
      const failed = failedReads.get(key);
      if (failed !== undefined) failedReads.set(key, { ...failed, retryAtMs: nowMs });
    }
    pendingRequests.clear();

    for (const key of lastSyncedAt.keys()) if (!groups.has(key)) lastSyncedAt.delete(key);
    for (const key of retryStacks) if (!groups.has(key)) retryStacks.delete(key);
    for (const key of failedReads.keys()) if (!groups.has(key)) failedReads.delete(key);
    for (const key of missing) if (!groups.has(key)) missing.delete(key);
    for (const key of requested.keys()) if (!groups.has(key)) requested.delete(key);

    const linkedThisSweep = new Set<string>();
    // Fresh stack reads by group, so a member flagged by a sibling is compared against what the
    // host answered this sweep, not the saved layers that sibling is about to replace.
    const stacksReadThisSweep = new Map<string, ThreadPullRequestStack | null>();
    const persistence = yield* Semaphore.make(1);

    // Effect.fn's stack frames close over these sweep-scoped bodies and their arguments, and a
    // cache lookup forked inside keeps those frames, so a plain span leaves the sweep collectable.
    const syncEntry = Effect.fnUntraced(function* (
      entry: LinkEntry,
      hostFields: SnapshotFields,
      fetchedStack: { readonly stack: ThreadPullRequestStack | null } | null,
      summary: PullRequestSummary,
    ) {
      const { thread, link } = entry;
      const fields = withKnownMergeability(link.snapshot, hostFields, summary.provider);
      const nextStack = fetchedStack === null ? link.stack : fetchedStack.stack;
      const url = hostUrlFor(link, summary);
      const changed =
        url !== null ||
        link.snapshot === null ||
        !snapshotFieldsEqual(link.snapshot, fields) ||
        !stacksEqual(link.stack, nextStack);
      // Persist siblings before terminal snapshots trigger settlement; settled threads get snapshots without new links.
      for (const layer of isUnsettled(thread) ? (fetchedStack?.stack?.layers ?? []) : []) {
        const layerKey = {
          host: normalizeThreadPullRequestKey(link).host,
          repository: link.repository,
          number: layer.number,
        };
        const dedupeKey = `${thread.id}:${threadPullRequestKeyOf(layerKey)}`;
        if (linkedThisSweep.has(dedupeKey)) continue;
        // Tombstones count as present: a dismissed layer is never re-added.
        if (
          (thread.pullRequests ?? []).some((existing) =>
            threadPullRequestKeysEqual(existing, layerKey),
          )
        ) {
          continue;
        }
        const layerUrl = siblingChangeRequestUrl(url ?? link.url, layer.number);
        if (layerUrl === null) continue;
        const uuid = yield* random.uuidV4();
        yield* engine.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`server:pr-stack-link:${thread.id}:${uuid}`),
          threadId: thread.id,
          ...layerKey,
          url: layerUrl,
          source: "stack",
        });
        linkedThisSweep.add(dedupeKey);
      }
      if (changed) {
        const uuid = yield* random.uuidV4();
        yield* engine.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make(`server:pr-sync:${thread.id}:${uuid}`),
          threadId: thread.id,
          host: normalizeThreadPullRequestKey(link).host,
          repository: link.repository,
          number: link.number,
          ...(url !== null && { url }),
          snapshot: { ...fields, syncedAt: nowIso },
          stack: nextStack,
        });
      }
    }, Effect.withSpan("PullRequestSyncReactor.syncEntry"));

    const syncGroup = Effect.fnUntraced(function* (key: string, entries: ReadonlyArray<LinkEntry>) {
      const first = entries[0]!;
      const ref = referenceOf(first);
      const refreshRequested = requested.has(key);
      // A held merged summary is served without asking the host, so a snapshot still missing its
      // merge time has to drop it or the slow-cadence re-read would hand back the same gap.
      const missingMergedAt = entries.some(
        (entry) => entry.link.snapshot?.state === "merged" && entry.link.snapshot.mergedAt == null,
      );
      // A stack retry reads past the cache, or it could get back the layer list it is retrying.
      const invalidated = refreshRequested || missingMergedAt || retryStacks.has(key);
      if (invalidated) yield* pullRequests.invalidate({ reference: ref });
      const summary = yield* pullRequests.summary(ref, { recoverTransientFailure: false }).pipe(
        Effect.tapError((error) =>
          error.reason === "not-found" || error._tag === "PullRequestUnavailableError"
            ? Effect.sync(() => {
                // Not-found, or a host this server cannot read, won't change by asking again
                // next sweep: it consumes the refresh and starts the backoff.
                missing.add(key);
                lastSyncedAt.set(key, nowMs);
                requested.delete(key);
              })
            : Effect.void,
        ),
      );
      missing.delete(key);
      const fields = snapshotFieldsOf(summary);
      const needsStack =
        refreshRequested ||
        retryStacks.has(key) ||
        entries.some(
          (entry) =>
            entry.link.snapshot === null ||
            !snapshotFieldsEqual(
              entry.link.snapshot,
              withKnownMergeability(entry.link.snapshot, fields, summary.provider),
            ) ||
            (summary.stack !== undefined &&
              (entry.link.stack?.number ?? null) !== (summary.stack?.number ?? null)),
        );
      const knownUnstacked =
        summary.stack === null && entries.every((entry) => entry.link.stack === null);
      // A sibling can flag this group while its summary read is in flight.
      if (!invalidated && retryStacks.has(key) && !knownUnstacked) {
        yield* pullRequests.invalidate({ reference: ref });
      }
      // The retry this read answers is consumed before the read, not after it: a sibling may
      // flag this group again while the read is in flight, and that flag must survive to the
      // next sweep because the answer below may predate the sibling's layers.
      if (needsStack) retryStacks.delete(key);
      const fetchedStack = !needsStack
        ? null
        : knownUnstacked
          ? { stack: null }
          : yield* pullRequests.stack(ref, { includeDetails: false }).pipe(
              Effect.map((stack) => ({
                stack: stack === null ? null : ({ kind: "native", ...stack } as const),
              })),
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  rateLimitRetryAt(cause) !== undefined
                    ? Effect.sync(() => retryStacks.add(key)).pipe(
                        Effect.andThen(Effect.failCause(cause)),
                      )
                    : Effect.logWarning("pull request stack lookup failed", {
                        key,
                      }).pipe(Effect.as(null)),
              ),
            );
      if (needsStack) {
        if (fetchedStack === null) {
          retryStacks.add(key);
          return;
        }
        const fetched = fetchedStack.stack;
        stacksReadThisSweep.set(key, fetched);
        // New upper layers leave older members' fields unchanged; differing layer lists need a stack read.
        // Only flag siblings in the same project: different credentials can yield lists that never agree.
        if (fetched !== null) {
          const fetchedKey = nativeStackKeyOf(first.link, fetched);
          indexStackGroup(first.thread.projectId, fetchedKey, key);
          const siblingKeys = groupsByProjectStack.get(`${first.thread.projectId}\0${fetchedKey}`);
          if (siblingKeys !== undefined) {
            for (const siblingKey of siblingKeys) {
              if (siblingKey === key) continue;
              const siblingEntries = groups.get(siblingKey);
              if (siblingEntries === undefined) continue;
              const readThisSweep = stacksReadThisSweep.get(siblingKey);
              const stale = siblingEntries.some(({ link }) => {
                const stack = readThisSweep === undefined ? link.stack : readThisSweep;
                return (
                  stack !== null &&
                  nativeStackKeyOf(link, stack) === fetchedKey &&
                  !sameLayerNumbers(stack, fetched)
                );
              });
              if (stale) retryStacks.add(siblingKey);
            }
          }
        }
      }
      // The host answered, so the cadence clock ticks even if a dispatch below is rejected.
      lastSyncedAt.set(key, nowMs);
      failedReads.delete(key);
      requested.delete(key);
      yield* Effect.forEach(
        entries,
        (entry) =>
          syncEntry(entry, fields, fetchedStack, summary).pipe(
            persistence.withPermits(1),
            Effect.catchCause((cause) => {
              if (!Cause.hasInterruptsOnly(cause)) retryStacks.add(key);
              return logSkipped("pull request sync skipped", { threadId: entry.thread.id, key })(
                cause,
              );
            }),
          ),
        { discard: true },
      );
    }, Effect.withSpan("PullRequestSyncReactor.syncGroup"));

    const skips = new Map<string, { count: number; readonly key: string }>();
    const readGroup = (key: string, entries: ReadonlyArray<LinkEntry>, pauseKey: string) =>
      syncGroup(key, entries).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          const retryAt = rateLimitRetryAt(cause);
          if (retryAt !== undefined) {
            pausedUntil.set(pauseKey, Math.max(retryAt, pausedUntil.get(pauseKey) ?? 0));
          } else {
            const previous = failedReads.get(key);
            const backoffMs =
              previous === undefined
                ? FAILED_READ_BACKOFF_MS
                : Math.min(previous.backoffMs * 2, SLOW_SYNC_INTERVAL_MS);
            failedReads.set(key, { retryAtMs: nowMs + backoffMs, backoffMs });
          }
          const reason = skipReason(cause);
          const skip = skips.get(reason);
          if (skip === undefined) skips.set(reason, { count: 1, key });
          else skip.count += 1;
          return Effect.void;
        }),
      );
    const pools = {
      // Wider than one summary batch, so reads that finish their cache checks at different
      // times still share batches.
      batched: { width: 100, reads: yield* Semaphore.make(100) },
      // One read per pull request, often a CLI process, so these keep the narrower width.
      unbatched: { width: 25, reads: yield* Semaphore.make(25) },
    };
    const isPaused = (pauseKey: string, atMs: number) => (pausedUntil.get(pauseKey) ?? 0) > atMs;
    // Judged once a slot is free, so a stack retry a sibling flags meanwhile still counts, and
    // pauses set during the sweep apply at once.
    const readIfDue = (
      key: string,
      entries: ReadonlyArray<LinkEntry>,
      pauseKey: string,
      reads: Semaphore.Semaphore,
    ) =>
      reads.withPermits(1)(
        Effect.suspend(() =>
          isDue(key, entries, nowMs)
            ? Clock.currentTimeMillis.pipe(
                Effect.flatMap((startedAtMs) =>
                  isPaused(pauseKey, startedAtMs) ? Effect.void : readGroup(key, entries, pauseKey),
                ),
              )
            : Effect.void,
        ),
      );
    const groupsByHost = Map.groupBy(
      Array.from(groups).filter(([key]) => scope === "all" || requested.has(key)),
      ([, entries]) => pauseKeyOf(entries[0]!),
    );
    yield* Effect.forEach(
      groupsByHost,
      ([pauseKey, hostGroups]) => {
        // A host paused or with nothing due skips the lookup. Stack retries only flag groups on
        // the flagging group's own host, so nothing on it becomes due this sweep.
        if (
          isPaused(pauseKey, nowMs) ||
          !hostGroups.some(([key, entries]) => isDue(key, entries, nowMs))
        ) {
          return Effect.void;
        }
        return pullRequests.batchesReads(referenceOf(hostGroups[0]![1][0]!)).pipe(
          Effect.flatMap((batches) => {
            const { width, reads } = batches ? pools.batched : pools.unbatched;
            return Effect.forEach(
              hostGroups,
              ([key, entries]) => readIfDue(key, entries, pauseKey, reads),
              {
                concurrency: width,
                discard: true,
              },
            );
          }),
        );
      },
      { concurrency: "unbounded", discard: true },
    );
    for (const [reason, { count, key }] of skips) {
      yield* Effect.logWarning("pull request sync skipped", { count, key, reason });
    }
  });

  const worker = yield* makeDrainableWorker((scope: "all" | "requested") =>
    Effect.suspend(() => {
      if (scope === "requested") requestedSweepQueued = false;
      return pullRequests.withSharedProjectReads(sweep(scope));
    }).pipe(
      Effect.provideService(VcsProcess.Background, true),
      Effect.catchCause(logSkipped("pull request sync sweep failed", {})),
    ),
  );

  // Threads that ran a close command this run, with the commands already read for.
  const closeCommands = new Map<ThreadId, Set<string>>();
  const refreshUnmergedLinks = (threadId: ThreadId) =>
    projections.getThreadsWithPullRequests(threadId).pipe(
      Effect.flatMap((threads) =>
        Effect.forEach(
          threads.flatMap((thread) =>
            visibleThreadPullRequests(thread.pullRequests ?? []).filter(
              (link) => link.snapshot?.state === "open" || link.snapshot?.state === "closed",
            ),
          ),
          requestSync,
          { discard: true },
        ),
      ),
      Effect.catchCause(logSkipped("pull request refresh after run skipped", { threadId })),
    );

  // A thread's sibling syncs and relinks must not re-read a pull request its project's host
  // could not find; the slow cadence and explicit refreshes still do.
  const requestUnsyncedLinks = Effect.fnUntraced(
    function* (threadId: ThreadId, links: ReadonlyArray<ThreadPullRequestLink>) {
      const unsynced = links.filter((link) => link.snapshot === null);
      if (unsynced.length === 0) return;
      const [thread] =
        missing.size === 0 ? [] : yield* projections.getThreadsWithPullRequests(threadId);
      for (const link of unsynced) {
        if (
          thread !== undefined &&
          missing.has(`${thread.projectId}\0${threadPullRequestKeyOf(link)}`)
        ) {
          continue;
        }
        yield* requestSync(link);
      }
    },
    Effect.catchCause(logSkipped("pull request refresh after link update skipped", {})),
  );

  // An agent that opens a pull request from a shell gets it linked as link_pull_request would.
  const linkCreatedChangeRequests = Effect.fn("PullRequestSyncReactor.linkCreatedChangeRequests")(
    function* (threadId: ThreadId, item: CommandExecution) {
      if (isOrchestrationV2WorkActive(item.status)) return;
      yield* Effect.forEach(
        changeRequestsCreatedBy(item.input, item.output ?? ""),
        (created) =>
          engine
            .dispatch({
              type: "thread.pull-request.link",
              // Stable per command, so a repeated settlement cannot relink one the user unlinked.
              commandId: CommandId.make(
                `server:pr-created-link:${threadId}:${item.id}:${threadPullRequestKeyOf(created)}`,
              ),
              threadId,
              ...created,
              source: "created",
            })
            .pipe(
              Effect.catchCause(
                logSkipped("linking a pull request a command created failed", { threadId }),
              ),
            ),
        { discard: true },
      );
    },
  );

  // A push can start new checks, so the thread's watches forget whether checks were running and
  // hold the thread until they read the pull request again. The run is still going, so the
  // thread never shows as done in between.
  const reopenWatchedChecks = Effect.fn("PullRequestSyncReactor.reopenWatchedChecks")(
    function* (threadId: ThreadId, item: CommandExecution) {
      if (isOrchestrationV2WorkActive(item.status) || !isPushCommand(item.input)) return;
      const threads = yield* projections.getThreadsWithPullRequests(threadId);
      const watching = threads.some((thread) =>
        thread.pullRequests?.some((link) => link.watch !== undefined),
      );
      if (!watching) return;
      yield* engine.dispatch({
        type: "thread.pull-request-watch.checks-reopen",
        // Stable per command, so a repeated settlement clears an answer read since only once.
        commandId: CommandId.make(`server:pr-push-checks:${threadId}:${item.id}`),
        threadId,
        afterPush: true,
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause(
          logSkipped("reopening a watch's checks after a push failed", { threadId }),
        ),
      ),
  );

  const start: PullRequestSyncReactor["Service"]["start"] = Effect.fn(
    "PullRequestSyncReactor.start",
  )(function* () {
    const events = engine.streamReactorEvents("withTurnItems");
    // Linking and reopening dispatch under the thread's lock, so a busy thread delays only its
    // own reactions. Refreshes queue with them, so each thread's reactions keep event order.
    const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();
    const inThreadOrder = <E>(threadId: ThreadId, reaction: Effect.Effect<void, E>) =>
      threadReactions.run(
        threadId,
        // The reactions log their own failures, so this sees only defects and shutdown.
        Effect.catchCause(reaction, (cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("pull request sync reaction failed", { threadId, cause }),
        ),
      );
    const stateChanges = Stream.merge(
      yield* pullRequests.subscribeStateChanges,
      yield* git.subscribePullRequestStateChanges,
    );
    yield* forkParked(
      Stream.runForEach(stateChanges, requestSync).pipe(
        Effect.catchCause(logSkipped("pull request state change stream failed", {})),
      ),
    );
    yield* forkParked(
      Stream.runForEach(events, (event) => {
        switch (event.type) {
          case "thread.pull-request-link-updated":
            return requestUnsyncedLinks(event.threadId, [event.payload]);
          case "thread.created":
          case "thread.pull-request-synced":
            return requestUnsyncedLinks(
              event.threadId,
              visibleThreadPullRequests(event.payload.pullRequests ?? []),
            );
          // An agent can merge or close its pull request from a shell with its host's CLI, which
          // sends no merge notification. Read the thread's unmerged links fresh once that command
          // ends, while the agent usually still replies, so settlement can land before the run
          // ends. Read again when the run ends, since `merge --auto` returns before it merges.
          case "turn-item.updated": {
            const item = event.payload;
            if (item.type !== "command_execution") return Effect.void;
            let reaction = Effect.andThen(
              linkCreatedChangeRequests(event.threadId, item),
              reopenWatchedChecks(event.threadId, item),
            );
            const active = isOrchestrationV2WorkActive(item.status);
            if (isChangeRequestCloseCommand(item.input)) {
              const ended = closeCommands.get(event.threadId) ?? new Set<string>();
              closeCommands.set(event.threadId, ended);
              if (!active && !ended.has(item.id)) {
                ended.add(item.id);
                reaction = Effect.andThen(reaction, refreshUnmergedLinks(event.threadId));
              }
            }
            // Every reaction skips a running command, so only an ended one forks.
            return active ? Effect.void : inThreadOrder(event.threadId, reaction);
          }
          // Settled threads are not swept, so read their links once to settle with fresh status.
          case "thread.settled":
            return inThreadOrder(event.threadId, refreshUnmergedLinks(event.threadId));
          case "run.updated":
            return isTerminalRunStatus(event.payload.status) && closeCommands.delete(event.threadId)
              ? inThreadOrder(event.threadId, refreshUnmergedLinks(event.threadId))
              : Effect.void;
          default:
            return Effect.void;
        }
      }).pipe(Effect.catchCause(logSkipped("pull request sync event stream failed", {}))),
    );
    yield* forkParked(
      Effect.gen(function* () {
        yield* worker.enqueue("all");
        yield* worker.drain;
      }).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.asVoid),
    );
  });

  const requestSync: PullRequestSyncReactor["Service"]["requestSync"] = (key) =>
    Effect.suspend(() => {
      pendingRequests.add(threadPullRequestKeyOf(key));
      if (requestedSweepQueued) return Effect.void;
      requestedSweepQueued = true;
      return worker.enqueue("requested");
    });

  return { start, drain: worker.drain, requestSync } satisfies PullRequestSyncReactor["Service"];
});

export const layer = Layer.effect(PullRequestSyncReactor, make);
