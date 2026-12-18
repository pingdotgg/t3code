import type {
  ModelSelection,
  OrchestrationV2TurnItemStatus,
  OrchestrationV2ThreadShell,
  OrchestrationProjectShell,
  ServerProvider,
} from "@t3tools/contracts";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { fileDisplayName } from "@t3tools/shared/path";
import { graphemeCutIndex, trimCutPrefix } from "@t3tools/shared/String";
import { resolveModelShortName } from "../providerClients.ts";
import { isTerminalSubagentStatus } from "./subagentRuntime.ts";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

export function subagentGroupSummary(
  members: ReadonlyArray<{ readonly status: OrchestrationV2TurnItemStatus }>,
  resolve: M = mSource,
) {
  const active = members.some(
    ({ status }) => status === "pending" || status === "running" || status === "waiting",
  );
  return {
    label: active
      ? resolve(
          msg`${plural(
            { count: members.length },
            {
              one: part`Kicked off ${{ count: members.length }} subagent`,
              other: part`Kicked off ${{ count: members.length }} subagents`,
            },
          )}`,
        )
      : resolve(
          msg`${plural(
            { count: members.length },
            {
              one: part`Ran ${{ count: members.length }} subagent`,
              other: part`Ran ${{ count: members.length }} subagents`,
            },
          )}`,
        ),
    active,
    failed: members.some(({ status }) => status === "failed"),
  };
}

const SUBAGENT_STATUS_COUNTS = {
  working: ({ count }: { count: number }) => msg`${{ count }} working`,
  done: ({ count }: { count: number }) => msg`${{ count }} done`,
  failed: ({ count }: { count: number }) => msg`${{ count }} failed`,
  stopped: ({ count }: { count: number }) => msg`${{ count }} stopped`,
  idle: ({ count }: { count: number }) => msg`${{ count }} idle`,
};

export function summarizeSubagentStatuses(
  statuses: ReadonlyArray<OrchestrationV2TurnItemStatus>,
  resolve: M = mSource,
): string {
  const counts = { working: 0, done: 0, failed: 0, stopped: 0, idle: 0 };
  for (const status of statuses) {
    if (status === "pending" || status === "running" || status === "waiting") counts.working += 1;
    else if (status === "completed") counts.done += 1;
    else if (status === "failed") counts.failed += 1;
    else if (status === "idle") counts.idle += 1;
    else counts.stopped += 1;
  }
  return (Object.keys(counts) as Array<keyof typeof counts>)
    .filter((key) => counts[key] > 0)
    .map((key) => resolve(SUBAGENT_STATUS_COUNTS[key]({ count: counts[key] })))
    .join(" · ");
}

export function formatSubagentDisplayTitle(title: string): string {
  const displayTitle = title.replace(/^Subagent:\s*/i, "");
  const path = /^\/root\/(?:[^/]+\/)*([^/]+)\/?$/u.exec(displayTitle);
  if (path === null) return displayTitle;

  const name = path[1]!.replace(/[_\s]+/gu, " ").trim();
  return name.replace(/(^|\s)\S/gu, (letter) => letter.toUpperCase()) || displayTitle;
}

export function resolveSubagentMetadata(
  input: {
    readonly model: string | null;
    readonly modelSelection?: Pick<ModelSelection, "model"> | undefined;
    readonly provider?: Pick<ServerProvider, "driver" | "models"> | null | undefined;
    readonly parentThread?:
      | Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath">
      | null
      | undefined;
    readonly childThread?:
      | Pick<OrchestrationV2ThreadShell, "branch" | "worktreePath">
      | null
      | undefined;
    readonly parentProject?: Pick<OrchestrationProjectShell, "workspaceRoot"> | null | undefined;
    readonly childProject?:
      | Pick<OrchestrationProjectShell, "id" | "title" | "workspaceRoot">
      | null
      | undefined;
  },
  resolve: M = mSource,
) {
  const model = input.model?.trim() || input.modelSelection?.model.trim();
  const slug = input.provider
    ? resolveSelectableModel(input.provider.driver, model, input.provider.models)
    : model;
  const catalogModel = input.provider?.models.find((candidate) => candidate.slug === slug);
  const reportedLabel = catalogModel
    ? (resolveModelShortName(catalogModel, input.provider?.driver) ?? catalogModel.name)
    : model
      ? formatModelSlugName(model)
      : resolve(msg("Not reported"));
  const qualifier = catalogModel?.subProvider?.trim();
  const modelLabel = qualifier
    ? reportedLabel
        .replace(
          new RegExp(
            `^${qualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*[.:/-]\\s*|\\s+)`,
            "iu",
          ),
          "",
        )
        .trim() || reportedLabel
    : reportedLabel;
  const parentWorkspace = input.parentThread?.worktreePath ?? input.parentProject?.workspaceRoot;
  const childWorkspace = input.childThread?.worktreePath ?? input.childProject?.workspaceRoot;
  const workspace = [
    ...(input.parentThread &&
    input.childProject &&
    input.childProject.id !== input.parentThread.projectId
      ? [
          {
            label: resolve(msg({ context: "field label" })`Project`),
            value: input.childProject.title,
          },
        ]
      : []),
    ...(parentWorkspace && childWorkspace && parentWorkspace !== childWorkspace
      ? [
          {
            label: input.childThread?.branch
              ? resolve(msg({ context: "field label" })`Branch`)
              : input.childThread?.worktreePath
                ? resolve(msg({ context: "field label" })`Worktree`)
                : resolve(msg({ context: "field label" })`Workspace`),
            value: input.childThread?.branch ?? fileDisplayName(childWorkspace),
          },
        ]
      : []),
  ];
  return { modelLabel, modelSlug: slug ?? model ?? null, workspace };
}

export function subagentDetailPreview(input: {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly result?: string | null | undefined;
  readonly progress?: string | null | undefined;
}): string | null {
  const terminal = isTerminalSubagentStatus(input.status);
  const preferred = terminal ? input.result : input.progress;
  const fallback = terminal ? input.progress : input.result;
  const detail = preferred?.trimStart() || fallback?.trimStart() || "";
  if (detail.length <= 280) return detail.trimEnd().replace(/\s+/gu, " ") || null;
  const whitespace = /\s+/uy;
  const characters: string[] = [];
  let units = 0;
  for (let index = 0; index < detail.length;) {
    whitespace.lastIndex = index;
    const gap = whitespace.exec(detail);
    if (gap) {
      index += gap[0].length;
      if (index === detail.length) break;
      if (characters.length > 0) {
        if (units + 1 > 280) {
          return `${trimCutPrefix(characters.join(""), " ")}…`;
        }
        characters.push(" ");
        units += 1;
      }
    }
    const character = String.fromCodePoint(detail.codePointAt(index) ?? 0);
    index += character.length;
    if (units + character.length > 280) {
      const end = characters.length;
      characters.push(character);
      const cut = graphemeCutIndex(characters, end);
      return `${trimCutPrefix(characters.slice(0, cut).join(""), characters[cut] ?? "")}…`;
    }
    characters.push(character);
    units += character.length;
  }
  return characters.join("") || null;
}

const CHILD_TASK_ENDED = /^Child task ended with status\b/i;

/**
 * Markdown as the text it stands for, lines kept. Headings and bullets are read per line, so this
 * runs before anything joins the lines: after that a `#` in a sentence looks like a heading.
 */
function markdownText(markdown: string): string {
  if (!/[[#*`_-]/.test(markdown)) return markdown;
  return (
    markdown
      .replace(/!?\[([^\]]+)\]\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\)/g, "$1")
      .replace(/^[ \t]*[-*][ \t]+/gm, "")
      .replace(/^[ \t]{0,3}#{1,6}[ \t]+(?=\S)/gm, "")
      // Odd parts are code spans, where `*` and `_` are literal.
      .split(/(`[^`\n]+`)/)
      .map((part, index) =>
        index % 2 === 1
          ? part.slice(1, -1)
          : part
              .replace(/`/g, "")
              // Delimiters must hug words, which leaves globs, products and snake_case alone.
              .replace(/(?<![\w*\\/])(\*{2,3})(?=[^\s*/])([^\n]+?)(?<=[^\s*/])\1(?![\w*/])/g, "$2")
              .replace(
                /(?<![\w*\\/])([*_])(?=[\p{L}\p{N}"'(])([^*_\n]+?)(?<=[^\s*_/])\1(?![\w*/])/gu,
                "$2",
              ),
      )
      .join("")
  );
}

export function subagentCardDetail(detail: string | null | undefined): string | null {
  if (!detail || CHILD_TASK_ENDED.test(detail)) return null;
  return markdownText(detail).replace(/\s+/g, " ").trim() || null;
}

const MARKDOWN_PREVIEW_PREFIX_LIMIT = 4096;
const MARKDOWN_PREVIEW_MAX_PREFIX_LIMIT = 8192;

function findBalancedLinkClose(text: string, start: number, maxEnd: number): number {
  let depth = 0;
  for (let i = start; i < maxEnd; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return -1;
}

function boundMarkdownPrefix(trimmed: string): string {
  if (trimmed.length <= MARKDOWN_PREVIEW_PREFIX_LIMIT) return trimmed;
  let end = MARKDOWN_PREVIEW_PREFIX_LIMIT;
  const maxEnd = Math.min(trimmed.length, MARKDOWN_PREVIEW_MAX_PREFIX_LIMIT);

  const lastCode = trimmed.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && end < trimmed.length) {
    end += 1;
  }

  const lastOpenBracket = trimmed.lastIndexOf("[", end - 1);
  if (lastOpenBracket !== -1) {
    const closeBracket = trimmed.indexOf("]", lastOpenBracket + 1);
    if (closeBracket === -1) {
      const nextCloseBracket = trimmed.indexOf("]", end);
      if (
        nextCloseBracket !== -1 &&
        nextCloseBracket + 1 < maxEnd &&
        trimmed[nextCloseBracket + 1] === "("
      ) {
        const linkEnd = findBalancedLinkClose(trimmed, nextCloseBracket + 2, maxEnd);
        if (linkEnd !== -1) end = linkEnd + 1;
      }
    } else if (
      closeBracket + 1 >= end &&
      closeBracket + 1 < maxEnd &&
      trimmed[closeBracket + 1] === "("
    ) {
      const linkEnd = findBalancedLinkClose(trimmed, closeBracket + 2, maxEnd);
      if (linkEnd !== -1) end = linkEnd + 1;
    } else if (closeBracket < end && trimmed[closeBracket + 1] === "(") {
      const linkEnd = findBalancedLinkClose(trimmed, closeBracket + 2, maxEnd);
      if (linkEnd !== -1 && linkEnd >= end) end = linkEnd + 1;
    }
  }

  return trimmed.slice(0, end);
}

function cardPreviewCandidate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trimStart();
  if (!trimmed) return null;
  return markdownText(boundMarkdownPrefix(trimmed)).trimStart() || null;
}

/** The one-line preview of a subagent's progress or result, as plain text. */
export function subagentCardPreview(input: {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly result?: string | null | undefined;
  readonly progress?: string | null | undefined;
}): string | null {
  const terminal = isTerminalSubagentStatus(input.status);
  const preferred = terminal ? input.result : input.progress;
  const fallback = terminal ? input.progress : input.result;
  const text = cardPreviewCandidate(preferred) ?? cardPreviewCandidate(fallback);
  if (text === null) return null;
  const preview = subagentDetailPreview({
    status: "running",
    progress: text,
  });
  return preview === null || CHILD_TASK_ENDED.test(preview) ? null : preview;
}
