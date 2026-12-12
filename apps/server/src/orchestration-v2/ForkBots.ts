import {
  ForkBotId,
  OrchestratorMcpFailure,
  type ForkBot,
  type ForkBotLane,
  type ForkBotsListResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { parse as parseYamlDocument } from "yaml";

import { expandHomePath } from "../os-jank.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import * as ServerSettings from "../serverSettings.ts";

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const FENCE_OPEN_PATTERN = /^\s*(`{3,}|~{3,})(.*)$/;
const isForkBotId = Schema.is(ForkBotId);

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function isRelativeLinkTarget(target: string): boolean {
  if (target === "" || target.startsWith("#") || target.startsWith("?")) return false;
  if (target.startsWith("/") || target.startsWith("\\")) return false;
  if (target === "~" || target.startsWith("~/") || target.startsWith("~\\")) return false;
  return !URI_SCHEME_PATTERN.test(target);
}

function decodePathPart(pathPart: string): string {
  try {
    return decodeURI(pathPart);
  } catch {
    return pathPart;
  }
}

function findInlineCodeClose(line: string, start: number, tickCount: number): number {
  let i = start;
  while (i < line.length) {
    if (line[i] === "`") {
      let end = i;
      while (end < line.length && line[end] === "`") end += 1;
      if (end - i === tickCount) return end;
      i = end;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findLinkEnd(
  line: string,
  start: number,
): { readonly tail: string; readonly end: number } | null {
  let i = start;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  if (line[i] === ")") {
    return { tail: line.slice(start, i), end: i + 1 };
  }
  if (i === start) return null;
  const opener = line[i];
  const closer = opener === '"' ? '"' : opener === "'" ? "'" : opener === "(" ? ")" : null;
  if (closer === null) return null;
  i += 1;
  while (i < line.length) {
    const char = line[i];
    if (char === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (char === closer) {
      i += 1;
      while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
      if (line[i] === ")") {
        return { tail: line.slice(start, i), end: i + 1 };
      }
      return null;
    }
    if (opener === "(" && char === "(") return null;
    i += 1;
  }
  return null;
}

interface ParsedLinkDestination {
  readonly leadingWs: string;
  readonly rawDest: string;
  readonly tail: string;
  readonly end: number;
}

function parseLinkDestination(line: string, start: number): ParsedLinkDestination | null {
  let i = start + 2;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  const leadingWs = line.slice(start + 2, i);
  if (i >= line.length) return null;

  if (line[i] === "<") {
    const destStart = i + 1;
    let j = destStart;
    while (j < line.length) {
      const char = line[j];
      if (char === "\\" && j + 1 < line.length) {
        j += 2;
        continue;
      }
      if (char === "<") return null;
      if (char === ">") {
        const closed = findLinkEnd(line, j + 1);
        if (closed === null) return null;
        return {
          leadingWs,
          rawDest: line.slice(destStart, j),
          tail: closed.tail,
          end: closed.end,
        };
      }
      j += 1;
    }
    return null;
  }

  const destStart = i;
  let j = destStart;
  let parenDepth = 0;
  while (j < line.length) {
    const char = line[j];
    if (char === "\\" && j + 1 < line.length) {
      j += 2;
      continue;
    }
    if (char === "(") {
      parenDepth += 1;
      j += 1;
      continue;
    }
    if (char === ")") {
      if (parenDepth === 0) {
        return {
          leadingWs,
          rawDest: line.slice(destStart, j),
          tail: "",
          end: j + 1,
        };
      }
      parenDepth -= 1;
      j += 1;
      continue;
    }
    if (char === " " || char === "\t") {
      if (parenDepth !== 0) return null;
      const closed = findLinkEnd(line, j);
      if (closed === null) return null;
      return {
        leadingWs,
        rawDest: line.slice(destStart, j),
        tail: closed.tail,
        end: closed.end,
      };
    }
    j += 1;
  }
  return null;
}

function resolveLinkTarget(
  rawDest: string,
  baseDir: string,
  path: Pick<Path.Path, "resolve">,
): string | null {
  if (!isRelativeLinkTarget(rawDest)) return null;
  const suffixIndex = rawDest.search(/[?#]/);
  const pathPart = suffixIndex === -1 ? rawDest : rawDest.slice(0, suffixIndex);
  if (pathPart === "") return null;
  const suffix = suffixIndex === -1 ? "" : rawDest.slice(suffixIndex);
  const decodedPath = decodePathPart(pathPart);
  const resolved = path.resolve(baseDir, decodedPath);
  const trailingSlash =
    (decodedPath.endsWith("/") || decodedPath.endsWith("\\")) &&
    !resolved.endsWith("/") &&
    !resolved.endsWith("\\")
      ? "/"
      : "";
  const target = `${resolved}${trailingSlash}${suffix}`;
  if (/[\s()<>]/.test(target)) {
    return `<${target.replace(/</g, "%3C").replace(/>/g, "%3E")}>`;
  }
  return target;
}

function resolveLineMarkdownLinks(
  line: string,
  baseDir: string,
  path: Pick<Path.Path, "resolve">,
): string {
  if (!line.includes("](")) return line;
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`" && !isEscaped(line, i)) {
      let tickEnd = i;
      while (tickEnd < line.length && line[tickEnd] === "`") tickEnd += 1;
      const closeEnd = findInlineCodeClose(line, tickEnd, tickEnd - i);
      if (closeEnd !== -1) {
        out += line.slice(i, closeEnd);
        i = closeEnd;
        continue;
      }
      out += line.slice(i, tickEnd);
      i = tickEnd;
      continue;
    }
    if (line[i] === "]" && line[i + 1] === "(" && !isEscaped(line, i)) {
      const parsed = parseLinkDestination(line, i);
      if (parsed !== null) {
        const resolved = resolveLinkTarget(parsed.rawDest, baseDir, path);
        if (resolved !== null) {
          out += `](${parsed.leadingWs}${resolved}${parsed.tail})`;
          i = parsed.end;
          continue;
        }
        out += line.slice(i, parsed.end);
        i = parsed.end;
        continue;
      }
    }
    out += line[i]!;
    i += 1;
  }
  return out;
}

/**
 * Resolves relative Markdown link targets against `baseDir` so injected briefs and charters
 * keep valid filesystem paths regardless of a thread's working directory.
 */
export function resolveRelativeMarkdownLinks(
  markdown: string,
  baseDir: string,
  path: Pick<Path.Path, "resolve">,
): string {
  if (!markdown.includes("](")) return markdown;
  const lines = markdown.split("\n");
  let fence: { readonly char: "`" | "~"; readonly length: number } | null = null;
  let changed = false;
  const out = lines.map((line) => {
    if (fence !== null) {
      const trimmed = line.trim();
      if (trimmed.length >= fence.length && [...trimmed].every((char) => char === fence!.char)) {
        fence = null;
      }
      return line;
    }
    const open = FENCE_OPEN_PATTERN.exec(line);
    if (open) {
      const marker = open[1]!;
      const info = open[2]!;
      const char = marker[0] as "`" | "~";
      if (!(char === "`" && info.includes("`"))) {
        fence = { char, length: marker.length };
        return line;
      }
    }
    const next = resolveLineMarkdownLinks(line, baseDir, path);
    if (next !== line) changed = true;
    return next;
  });
  return changed ? out.join("\n") : markdown;
}

export interface ParsedBotFile {
  readonly name?: string;
  readonly icon?: string;
  readonly color?: string;
  readonly group?: string;
  readonly lead?: boolean;
  readonly brief: string;
}

export function parseBotFile(contents: string): ParsedBotFile {
  const match = FRONTMATTER_PATTERN.exec(contents);
  if (!match) return { brief: contents.trim() };
  const brief = contents.slice(match[0].length).trim();
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(match[1] ?? "");
  } catch {
    return { brief };
  }
  if (typeof parsed !== "object" || parsed === null) return { brief };
  const record = parsed as Record<string, unknown>;
  const field = (key: string) => {
    const value = record[key];
    return typeof value === "string" && value.trim() ? { [key]: value.trim() } : {};
  };
  return {
    ...field("name"),
    ...field("icon"),
    ...field("color"),
    ...field("group"),
    ...(record.lead === true ? { lead: true } : {}),
    brief,
  };
}

/**
 * The bots a brief links to: each `<folder>/<id>.md` naming another bot file in the same folder,
 * whether the path around it is absolute, `~`-rooted, or relative.
 */
export function forkBotLinks(
  brief: string,
  input: { readonly folder: string; readonly self: string; readonly ids: ReadonlySet<string> },
): string[] {
  const folder = input.folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(?:^|[^A-Za-z0-9._-])${folder}/([A-Za-z0-9][A-Za-z0-9._-]*)\\.md`,
    "g",
  );
  const links = new Set<string>();
  for (const match of brief.matchAll(pattern)) {
    const id = match[1]!;
    if (id !== input.self && input.ids.has(id)) links.add(id);
  }
  return [...links].toSorted();
}

const LANE_HEADING_PATTERN = /^##\s+.*(?:lanes|handoff).*$/i;
const NEXT_H2_PATTERN = /^##\s+/;
const TABLE_SEPARATOR_PATTERN = /^\s*\|?[\s:-]+\|[\s|:-]*$/;
const PARTNER_HEADER_PATTERN = /\b(?:owner|partner|bot|thread|recipient|who)\b/i;
const TOPIC_HEADER_PATTERN = /\b(?:topic|area|event|work|what|owns|scope|interaction)\b/i;
const RULE_HEADER_PATTERN = /\b(?:rule|delivery|direction|interaction)\b/i;
const INBOUND_BULLET_PATTERN = /^\s*(?:\*\*|__)?(?:intake|inbound)(?:\*\*|__)?\s*[:—-]\s*/i;
const FROM_HEAD_PATTERN = /^\s*(?:\*\*|__)?(?:from|inbound|intake)\b/i;
const INBOUND_HINT_PATTERN = /\b(?:inbound|intake)\b/i;
const OUTBOUND_HINT_PATTERN =
  /\b(?:outbound|send|sends|forward|forwards|hand\s*off|hands\s*off|route|routes|escalate|escalates)\b/i;
const BOTH_HINT_PATTERN = /\b(?:both\s+ways|either\s+way|bidirectional)\b/i;
const LANE_TOPIC_MAX_LENGTH = 120;
const LANE_MERGED_TOPIC_MAX_LENGTH = 140;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateLaneText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1).trimEnd()}…`;
}

function cleanLaneText(raw: string, maxLength = LANE_TOPIC_MAX_LENGTH): string {
  const cleaned = raw
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/(^|\s)\*([^*]+)\*(?=\s|[.,;:!?)]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned === "") return "";
  return truncateLaneText(cleaned, maxLength);
}

function detectLaneDirection(text: string): "outbound" | "inbound" | "both" {
  const hasInbound = INBOUND_HINT_PATTERN.test(text);
  const hasOutbound = OUTBOUND_HINT_PATTERN.test(text);
  if (BOTH_HINT_PATTERN.test(text) || (hasInbound && hasOutbound)) return "both";
  if (hasInbound) return "inbound";
  return "outbound";
}

function extractLaneSectionLines(brief: string): string[] {
  const lines = brief.split(/\r?\n/);
  const result: string[] = [];
  let fence: { readonly char: "`" | "~"; readonly length: number } | null = null;
  let inSection = false;
  for (const line of lines) {
    if (fence !== null) {
      const trimmed = line.trim();
      if (trimmed.length >= fence.length && [...trimmed].every((char) => char === fence!.char)) {
        fence = null;
      }
      continue;
    }
    const open = FENCE_OPEN_PATTERN.exec(line);
    if (open) {
      const marker = open[1]!;
      const info = open[2]!;
      const char = marker[0] as "`" | "~";
      if (!(char === "`" && info.includes("`"))) {
        fence = { char, length: marker.length };
        continue;
      }
    }
    if (NEXT_H2_PATTERN.test(line)) {
      inSection = LANE_HEADING_PATTERN.test(line);
      continue;
    }
    if (inSection) result.push(line);
  }
  return result;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !isEscaped(trimmed, trimmed.length - 1)) {
    trimmed = trimmed.slice(0, -1);
  }
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "|" && !isEscaped(trimmed, i)) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += trimmed[i]!;
  }
  cells.push(current.trim());
  return cells;
}

function findBulletColonIndex(text: string): number {
  let inCode = false;
  let parenDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (char === "`" && !isEscaped(text, i)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (char === "(") {
      parenDepth += 1;
      continue;
    }
    if (char === ")" && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (char !== ":" || parenDepth > 0) continue;
    const after = text.slice(i + 1);
    if (after.startsWith("//")) continue;
    const before = text.slice(0, i);
    if (/(?:^|[\s(])(?:mcp|https?|mailto|t3-thread)$/i.test(before)) continue;
    return i;
  }
  return -1;
}

interface BotLaneMatcher {
  readonly botId: string;
  readonly pattern: RegExp;
}

function buildLaneMatchers(
  self: string,
  bots: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  threadToBotId?: ReadonlyMap<string, string>,
): {
  readonly threads: ReadonlyArray<BotLaneMatcher>;
  readonly names: ReadonlyArray<BotLaneMatcher>;
} {
  const knownIds = new Set(bots.map((bot) => bot.id));
  const threads: Array<{ readonly len: number; readonly matcher: BotLaneMatcher }> = [];
  if (threadToBotId !== undefined) {
    for (const [threadId, botId] of threadToBotId) {
      if (botId === self || !knownIds.has(botId) || threadId.trim() === "") continue;
      threads.push({
        len: threadId.length,
        matcher: {
          botId,
          pattern: new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(threadId)}(?![A-Za-z0-9])`, "g"),
        },
      });
    }
  }
  threads.sort((left, right) => right.len - left.len);

  const names: Array<{ readonly len: number; readonly matcher: BotLaneMatcher }> = [];
  for (const bot of bots) {
    if (bot.id === self) continue;
    const trimmedName = bot.name.trim();
    if (trimmedName.length >= 3) {
      names.push({
        len: trimmedName.length,
        matcher: {
          botId: bot.id,
          pattern: new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(trimmedName)}(?![A-Za-z0-9])`, "gi"),
        },
      });
    } else if (trimmedName.length === 2 && trimmedName === trimmedName.toUpperCase()) {
      names.push({
        len: trimmedName.length,
        matcher: {
          botId: bot.id,
          pattern: new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(trimmedName)}(?![A-Za-z0-9])`, "g"),
        },
      });
    }
    if (bot.id.length >= 3 && bot.id.toLowerCase() !== trimmedName.toLowerCase()) {
      names.push({
        len: bot.id.length,
        matcher: {
          botId: bot.id,
          pattern: new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(bot.id)}(?![A-Za-z0-9_-])`, "gi"),
        },
      });
    }
  }
  names.sort((left, right) => right.len - left.len);
  return {
    threads: threads.map((entry) => entry.matcher),
    names: names.map((entry) => entry.matcher),
  };
}

function matchBotTargets(text: string, matchers: ReturnType<typeof buildLaneMatchers>): string[] {
  if (text.trim() === "") return [];
  const found = new Set<string>();
  let masked = text;
  const apply = (list: ReadonlyArray<BotLaneMatcher>) => {
    for (const { botId, pattern } of list) {
      pattern.lastIndex = 0;
      let matched = false;
      masked = masked.replace(pattern, (segment) => {
        matched = true;
        return " ".repeat(segment.length);
      });
      if (matched) found.add(botId);
    }
  };
  apply(matchers.threads);
  apply(matchers.names);
  return [...found];
}

/**
 * Declared handoffs from a bot brief's `Lanes and handoffs` section (tables and bullets),
 * matching partner bots by thread id, display name, or bot id.
 */
export function forkBotLanes(
  brief: string,
  input: {
    readonly self: string;
    readonly bots: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    readonly threadToBotId?: ReadonlyMap<string, string> | undefined;
  },
): ForkBotLane[] {
  const sectionLines = extractLaneSectionLines(brief);
  if (sectionLines.length === 0) return [];

  const matchers = buildLaneMatchers(input.self, input.bots, input.threadToBotId);
  const byTarget = new Map<
    string,
    { direction: "outbound" | "inbound" | "both"; topics: string[] }
  >();

  const record = (targetId: string, direction: "outbound" | "inbound" | "both", topic: string) => {
    const existing = byTarget.get(targetId);
    if (existing === undefined) {
      byTarget.set(targetId, { direction, topics: topic ? [topic] : [] });
      return;
    }
    if (existing.direction !== direction) existing.direction = "both";
    if (topic && existing.topics.length < 2 && !existing.topics.includes(topic)) {
      existing.topics.push(topic);
    }
  };

  for (let i = 0; i < sectionLines.length; i += 1) {
    const line = sectionLines[i]!;
    const nextLine = sectionLines[i + 1];
    if (line.includes("|") && nextLine !== undefined && TABLE_SEPARATOR_PATTERN.test(nextLine)) {
      const headers = splitTableRow(line);
      const partnerIndices = headers
        .map((header, index) => (PARTNER_HEADER_PATTERN.test(header) ? index : -1))
        .filter((index) => index !== -1);
      if (partnerIndices.length === 0 && headers.length >= 2) partnerIndices.push(1);
      const partnerSet = new Set(partnerIndices);
      let topicIndex = headers.findIndex(
        (header, index) => !partnerSet.has(index) && TOPIC_HEADER_PATTERN.test(header),
      );
      if (topicIndex === -1) {
        topicIndex = headers.findIndex((_, index) => !partnerSet.has(index));
      }
      const ruleIndices = headers
        .map((header, index) =>
          (!partnerSet.has(index) && index !== topicIndex) ||
          (!partnerSet.has(index) && RULE_HEADER_PATTERN.test(header))
            ? index
            : -1,
        )
        .filter((index) => index !== -1);

      i += 2;
      while (i < sectionLines.length) {
        const rowLine = sectionLines[i]!;
        if (!rowLine.includes("|") || rowLine.trim() === "") {
          i -= 1;
          break;
        }
        const cells = splitTableRow(rowLine);
        const partnerText = partnerIndices.map((index) => cells[index] ?? "").join(" ");
        let targets = matchBotTargets(partnerText, matchers);
        if (targets.length === 0) {
          targets = matchBotTargets(cells.join(" "), matchers);
        }
        if (targets.length > 0) {
          const topic = topicIndex >= 0 ? cleanLaneText(cells[topicIndex] ?? "") : "";
          const ruleText = ruleIndices
            .map((index) => cells[index] ?? "")
            .join(" ")
            .trim();
          const direction =
            ruleText !== ""
              ? detectLaneDirection(ruleText)
              : INBOUND_HINT_PATTERN.test(partnerText) || OUTBOUND_HINT_PATTERN.test(partnerText)
                ? detectLaneDirection(partnerText)
                : "outbound";
          for (const targetId of targets) record(targetId, direction, topic);
        }
        i += 1;
      }
      continue;
    }

    const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
    if (!bullet) continue;
    const body = bullet[1]!.trim();
    if (INBOUND_BULLET_PATTERN.test(body)) {
      const remainder = body.replace(INBOUND_BULLET_PATTERN, "");
      const targets = matchBotTargets(remainder, matchers);
      const cleaned = cleanLaneText(remainder);
      const topic = targets.length === 1 || cleaned.length <= 80 ? cleaned : "";
      for (const targetId of targets) record(targetId, "inbound", topic);
      continue;
    }

    const colonIndex = findBulletColonIndex(body);
    if (colonIndex !== -1) {
      const head = body.slice(0, colonIndex);
      const tail = body.slice(colonIndex + 1);
      const headTargets = matchBotTargets(head, matchers);
      if (headTargets.length > 0) {
        const direction = FROM_HEAD_PATTERN.test(head) ? "inbound" : detectLaneDirection(tail);
        const topic = cleanLaneText(tail);
        for (const targetId of headTargets) record(targetId, direction, topic);
        continue;
      }
    }

    const targets = matchBotTargets(body, matchers);
    if (targets.length > 0) {
      const direction = detectLaneDirection(body);
      const topic = cleanLaneText(body);
      for (const targetId of targets) record(targetId, direction, topic);
    }
  }

  return [...byTarget.entries()]
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([targetId, { direction, topics }]): ForkBotLane => {
      const mergedTopic =
        topics.length === 0
          ? undefined
          : truncateLaneText(topics.join(" · "), LANE_MERGED_TOPIC_MAX_LENGTH);
      return {
        targetId,
        ...(mergedTopic === undefined ? {} : { topic: mergedTopic }),
        direction,
      };
    });
}

export interface ForkBotsShape {
  readonly list: Effect.Effect<ForkBotsListResult>;
  /** The bot file's body, or undefined when bots are off, the file is missing, or the body is empty. */
  readonly readBrief: (botId: string) => Effect.Effect<string | undefined>;
  /** The fleet charter every bot works under, `_fleet/charter.md` in the bots folder, if present. */
  readonly readCharter: Effect.Effect<string | undefined>;
}

/** Fork: bot briefs in the `forkBotsDirectory` folder, read fresh on every call. Off unless provided. */
export class ForkBots extends Context.Reference<ForkBotsShape>("t3/orchestration-v2/ForkBots", {
  defaultValue: () => ({
    list: Effect.succeed({ directory: null, bots: [] }),
    readBrief: () => Effect.undefined,
    readCharter: Effect.undefined,
  }),
}) {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));

  const directory = serverSettings.getSettings.pipe(
    Effect.flatMap((settings) =>
      settings.forkBotsDirectory === ""
        ? Effect.succeed(null)
        : expandHomePath(settings.forkBotsDirectory).pipe(
            Effect.map((dir) => path.resolve(dir)),
            Effect.provideService(Path.Path, path),
          ),
    ),
    Effect.catch((cause) =>
      Effect.logWarning("bots: settings read failed", { cause }).pipe(Effect.as(null)),
    ),
  );

  const loadThreadToBotId =
    sql === undefined
      ? Effect.succeed(new Map<string, string>())
      : sql<{ readonly threadId: string; readonly botId: string }>`
          SELECT
            thread_id AS "threadId",
            json_extract(payload_json, '$.botId') AS "botId"
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND json_extract(payload_json, '$.botId') IS NOT NULL
        `.pipe(
          Effect.map((rows) => new Map(rows.map((row) => [row.threadId, row.botId]))),
          Effect.catchCause((cause) =>
            Effect.logWarning("bots: thread map read failed", { cause }).pipe(
              Effect.as(new Map<string, string>()),
            ),
          ),
        );

  const botPath = (dir: string, botId: string) => {
    const file = path.resolve(dir, `${botId}.md`);
    return path.dirname(file) === dir ? file : null;
  };

  const list: ForkBotsShape["list"] = Effect.gen(function* () {
    const dir = yield* directory;
    if (dir === null) return { directory: null, bots: [] };
    const entries = yield* fileSystem
      .readDirectory(dir)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("bots: directory unreadable", { path: dir, cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
    if (entries === null) return { directory: null, bots: [] };
    const files: Array<{ id: string; file: string; parsed: ParsedBotFile }> = [];
    for (const entry of entries.toSorted()) {
      if (!entry.endsWith(".md")) continue;
      const id = entry.slice(0, -".md".length);
      if (!isForkBotId(id)) continue;
      const file = path.join(dir, entry);
      const contents = yield* fileSystem.readFileString(file).pipe(Effect.option);
      if (contents._tag === "None") continue;
      files.push({ id, file, parsed: parseBotFile(contents.value) });
    }
    const ids = new Set(files.map(({ id }) => id));
    const folder = path.basename(dir);
    const botIndex = files.map(({ id, parsed }) => ({ id, name: parsed.name ?? id }));
    const threadToBotId = yield* loadThreadToBotId;
    const bots = files.map(({ id, file, parsed }): ForkBot => {
      const { name, icon, color, group, lead, brief } = parsed;
      const links = forkBotLinks(resolveRelativeMarkdownLinks(brief, dir, path), {
        folder,
        self: id,
        ids,
      });
      const lanes = forkBotLanes(brief, { self: id, bots: botIndex, threadToBotId });
      return {
        id,
        name: name ?? id,
        ...(icon ? { icon } : {}),
        ...(color ? { color } : {}),
        ...(group ? { group } : {}),
        ...(lead ? { lead } : {}),
        ...(links.length > 0 ? { links } : {}),
        ...(lanes.length > 0 ? { lanes } : {}),
        path: file,
      };
    });
    return { directory: dir, bots };
  });

  const readBrief: ForkBotsShape["readBrief"] = Effect.fn("ForkBots.readBrief")(function* (
    botId: string,
  ) {
    const dir = yield* directory;
    if (dir === null) return undefined;
    const file = isForkBotId(botId) ? botPath(dir, botId) : null;
    if (file === null) {
      yield* Effect.logWarning("bots: invalid bot id", { botId, path: dir });
      return undefined;
    }
    const contents = yield* fileSystem.readFileString(file).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("bots: bot file missing or unreadable", {
          botId,
          path: file,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    );
    const brief = contents === undefined ? "" : parseBotFile(contents).brief;
    return brief === "" ? undefined : resolveRelativeMarkdownLinks(brief, dir, path);
  });

  const readCharter: ForkBotsShape["readCharter"] = Effect.gen(function* () {
    const dir = yield* directory;
    if (dir === null) return undefined;
    const charterFile = path.join(dir, FORK_BOT_CHARTER_PATH);
    const contents = yield* fileSystem.readFileString(charterFile).pipe(Effect.option);
    const charter = contents._tag === "None" ? "" : parseBotFile(contents.value).brief;
    return charter === ""
      ? undefined
      : resolveRelativeMarkdownLinks(charter, path.dirname(charterFile), path);
  });

  return ForkBots.of({ list, readBrief, readCharter });
});

export const layer = Layer.effect(ForkBots, make);

/** The bot `t3_thread_organize` sets, once its file is confirmed to exist. */
export const forkBotToSet = Effect.fn("ForkBots.botToSet")(function* (input: {
  readonly botId?: ForkBotId | undefined;
}) {
  const { directory, bots } = yield* (yield* ForkBots).list;
  const invalid = (message: string) =>
    new OrchestratorMcpFailure({ code: "invalid_request", message });
  if (directory === null) {
    return yield* invalid("No bots directory is set. Set it in Settings before assigning a bot.");
  }
  const available = `Available bots: ${bots.map((bot) => bot.id).join(", ") || "none"}.`;
  if (input.botId === undefined) return yield* invalid(`set_bot requires botId. ${available}`);
  if (!bots.some((bot) => bot.id === input.botId)) {
    return yield* invalid(`No bot file ${input.botId}.md in ${directory}. ${available}`);
  }
  return input.botId;
});

// A folder, not a `.md` file at the top level, so it never lists as a bot.
const FORK_BOT_CHARTER_PATH = "_fleet/charter.md";

/** The `<bot>` block a bot thread's agent gets at session start, or undefined when it has no brief. */
export const forkBotInstructions = Effect.fn("ForkBots.instructions")(function* (
  bots: ForkBotsShape,
  botId: string | null | undefined,
) {
  if (!botId) return undefined;
  const brief = yield* bots.readBrief(botId);
  if (brief === undefined) return undefined;
  const charter = yield* bots.readCharter;
  const header =
    "This thread holds a standing bot. End every run with `t3_bot_status`: your open asks for the user and a one-line status.";
  const body =
    charter === undefined
      ? `${header} Its brief, from ${botId}.md:\n\n${brief}`
      : `${header} Every bot works under the fleet charter, from ${FORK_BOT_CHARTER_PATH}:\n\n${charter}\n\nThis bot's brief, from ${botId}.md:\n\n${brief}`;
  return `<bot id="${botId}">\n${body}\n</bot>`;
});

/** Codex `turn/start` entries for the bot block, split at line breaks to fit the per-entry cap. */
export function forkBotCodexContext(botInstructions: string | undefined) {
  if (!botInstructions) return undefined;
  const chunks: Array<string> = [];
  let current = "";
  let bytes = 0;
  for (const char of botInstructions) {
    const size = Buffer.byteLength(char);
    // A cut can leave a remainder that the next character still overflows.
    while (bytes + size > CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
      const cut = current.lastIndexOf("\n");
      chunks.push(cut > 0 ? current.slice(0, cut) : current);
      current = cut > 0 ? current.slice(cut + 1) : "";
      bytes = Buffer.byteLength(current);
    }
    current += char;
    bytes += size;
  }
  chunks.push(current);
  return Object.fromEntries(
    chunks.map((value, index) => [
      `t3_code_bot_${String(index + 1).padStart(2, "0")}`,
      { kind: "application" as const, value },
    ]),
  );
}
