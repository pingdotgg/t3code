import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  listContinuationForEnter,
  listIndentForTab,
  listOutdentForTab,
} from "@t3tools/client-runtime/composer-editor/list-continuation";
import { leadingBoundary } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  dedupeProviderSkillsByName,
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
  isProviderSkillUserInvocable,
  providerSkillSearchText,
  type ProviderSkillSourceKind,
  resolveProviderSkillSourceKind,
} from "@t3tools/client-runtime/providerSkills";
import {
  resolveComposerDispatchMode,
  type ComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type {
  FileContextRecord,
  ImageContextRecord,
  ResponseContextRecord,
} from "@t3tools/contracts/composerContext";
import type {
  ServerProviderSkill,
  ServerProvider,
  ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  parseComposerContextHref,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  collectAssistantCitations,
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import {
  continueComposerTrigger,
  resolveActiveComposerTrigger,
  sameComposerTrigger,
} from "@t3tools/client-runtime/composer-editor/trigger-continuation";
import { detectComposerTrigger, type ComposerTrigger } from "@t3tools/shared/composerTrigger";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { foldSearchText } from "@t3tools/shared/path";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  scoreQueryMatch,
} from "@t3tools/shared/searchRanking";

import { rankComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import type { ComposerEnvironmentItem } from "@t3tools/client-runtime/composerThreadItems";

import { mSource, msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M } from "gt-i18n";

import type { ProjectFileEntry, ProviderModelOption, UploadedAttachment } from "../../model.ts";
import type {
  ComposerCatalogProvider,
  ComposerSettings,
  ComposerSkill,
  DispatchModeValue,
  ProjectMention,
  PullRequestMention,
  RuntimeModeValue,
  ThreadSearchResult,
} from "./composerSchemas.ts";

export const DEFAULT_COMPOSER_PLACEHOLDER = msg("Ask anything. @ files, $ skills, / commands");

export const RUNTIME_MODE_CONFIG: Record<
  RuntimeModeValue,
  { readonly label: Marked; readonly description: string }
> = {
  "approval-required": {
    label: msg({ context: "permission mode, agent asks before acting" })`Supervised`,
    description: msg("Ask before commands and file changes."),
  },
  "auto-accept-edits": {
    label: msg("Auto-accept edits"),
    description: msg("Auto-approve edits, ask before other actions."),
  },
  auto: {
    label: msg({ context: "permission mode, provider approves routine actions" })`Auto`,
    description: msg("Supported providers approve routine actions; others still ask."),
  },
  "full-access": {
    label: msg("Full access"),
    description: msg("Allow commands and edits without prompts."),
  },
};

const RUNTIME_MODES = Object.keys(RUNTIME_MODE_CONFIG) as ReadonlyArray<RuntimeModeValue>;

export const isRuntimeModeValue = (value: string): value is RuntimeModeValue =>
  (RUNTIME_MODES as ReadonlyArray<string>).includes(value);

/** A provider that reports no modes supports them all. */
export function compatibleRuntimeModes(
  supported: ReadonlyArray<RuntimeModeValue> | undefined,
): ReadonlyArray<RuntimeModeValue> {
  return supported && supported.length > 0
    ? RUNTIME_MODES.filter((mode) => supported.includes(mode))
    : RUNTIME_MODES;
}

export type ComposerMenuItem =
  | {
      readonly kind: "path";
      readonly id: string;
      readonly label: string;
      readonly description: string;
      readonly path: string;
      readonly pathKind: string;
    }
  | {
      readonly kind: "builtin";
      readonly id: string;
      readonly label: string;
      readonly description: string;
      readonly command: "model" | "secret" | "clear" | "side" | "btw" | "fork" | "wrapped";
    }
  | {
      readonly kind: "thread";
      readonly id: string;
      readonly label: string;
      readonly description: string;
      readonly threadId: ThreadId;
    }
  | {
      readonly kind: "environment";
      readonly id: string;
      readonly label: string;
      readonly description: string;
      readonly environmentId: EnvironmentId;
      readonly machine: EnvironmentMachineKind;
    }
  | {
      readonly kind: "model";
      readonly id: string;
      readonly label: string;
      readonly description: string;
      readonly provider: ProviderInstanceId;
      readonly model: string;
      /** `searchText` from `rankComposerModelMentions`, which finds it past a space. */
      readonly modelSearchText: string;
    }
  | {
      readonly kind: "pull-request";
      readonly id: string;
      readonly label: string;
      readonly description: string;
      readonly pullRequest: PullRequestMention;
    }
  | {
      readonly kind: "provider-command";
      readonly id: string;
      readonly label: string;
      readonly description: string;
      readonly name: string;
    }
  | {
      readonly kind: "skill";
      readonly id: string;
      readonly label: string;
      readonly description: string;
      readonly name: string;
      /** The skill file, which a `:skill` pick reads its instructions from. */
      readonly path: string;
      /** Where the skill comes from, badged as apps/web does. */
      readonly source: ProviderSkillSourceKind;
      /** `$` rows badge "Repo Skill"; `/skill:` rows badge "Repo". */
      readonly sourceSuffix: boolean;
    };

const basename = (path: string) => {
  const trimmed = path.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index === -1 ? trimmed : trimmed.slice(index + 1);
};

const dirname = (path: string) => {
  const trimmed = path.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index === -1 ? "" : trimmed.slice(0, index);
};

const asServerSkill = (skill: ComposerSkill) => skill as unknown as ServerProviderSkill;

function scoreSkill(skill: ComposerSkill, rawQuery: string): number | null {
  const query = providerSkillSearchText(rawQuery);
  const fields: ReadonlyArray<readonly [string, number, number | undefined]> = [
    [providerSkillSearchText(skill.name), 0, 100],
    [providerSkillSearchText(formatProviderSkillDisplayName(skill)), 1, 110],
    [providerSkillSearchText(skill.shortDescription), 20, undefined],
    [providerSkillSearchText(skill.description), 30, undefined],
    [providerSkillSearchText(skill.scope), 40, undefined],
  ];
  const scores = fields
    .map(([value, base, fuzzyBase]) =>
      scoreQueryMatch({
        value,
        query,
        exactBase: base,
        prefixBase: base + 2,
        boundaryBase: base + 4,
        includesBase: base + 6,
        ...(fuzzyBase === undefined ? {} : { fuzzyBase }),
        boundaryMarkers: ["-", "_", "/"],
      }),
    )
    .filter((score): score is number => score !== null);
  return scores.length === 0 ? null : Math.min(...scores);
}

function searchSkills(
  skills: ReadonlyArray<ComposerSkill>,
  query: string,
): ReadonlyArray<ComposerSkill> {
  const enabled = dedupeProviderSkillsByName(
    skills.map(asServerSkill).filter(isProviderSkillUserInvocable),
  ) as unknown as ReadonlyArray<ComposerSkill>;
  const normalized = normalizeSearchQuery(query, { trimLeadingPattern: /^\p{Sc}+/u });
  if (!normalized) return enabled;
  const ranked: Array<{ item: ComposerSkill; score: number; tieBreaker: string }> = [];
  for (const skill of enabled) {
    const score = scoreSkill(skill, normalized);
    if (score === null) continue;
    insertRankedSearchResult(
      ranked,
      {
        item: skill,
        score,
        tieBreaker: `${formatProviderSkillDisplayName(skill)}\u0000${skill.name}`,
      },
      Number.POSITIVE_INFINITY,
    );
  }
  return ranked.map((entry) => entry.item);
}

function scoreSlashItem(item: ComposerMenuItem, query: string): number | null {
  if (item.kind === "skill") {
    if (query === "skill") return 0;
    const skillQuery = query.startsWith("skill:") ? query.slice("skill:".length) : query;
    const score = scoreQueryMatch({
      value: item.name.toLowerCase(),
      query: skillQuery,
      exactBase: 0,
      prefixBase: 2,
      boundaryBase: 4,
      includesBase: 6,
      fuzzyBase: 100,
      boundaryMarkers: ["-", "_", "/"],
    });
    if (score !== null) return score;
    return "skill".startsWith(query) ? Number.MAX_SAFE_INTEGER : null;
  }
  const name = item.label.replace(/^\//, "");
  const isExactName = name.normalize("NFC").toLowerCase() === query.normalize("NFC");
  const commandQuery = foldSearchText(query);
  const scores = [
    scoreQueryMatch({
      value: foldSearchText(name),
      query: commandQuery,
      // "/résumé" typed in full must rank above "/resume".
      exactBase: isExactName ? 0 : 1,
      prefixBase: 2,
      boundaryBase: 4,
      includesBase: 6,
      fuzzyBase: 100,
      boundaryMarkers: ["-", "_", "/"],
    }),
    scoreQueryMatch({
      value: foldSearchText(item.description),
      query: commandQuery,
      exactBase: 20,
      prefixBase: 22,
      boundaryBase: 24,
      includesBase: 26,
    }),
  ].filter((score): score is number => score !== null);
  return scores.length === 0 ? null : Math.min(...scores);
}

function searchSlashItems(
  items: ReadonlyArray<ComposerMenuItem>,
  query: string,
): ReadonlyArray<ComposerMenuItem> {
  const normalized = normalizeSearchQuery(query, { trimLeadingPattern: /^\/+/ });
  if (!normalized) return items;
  const ranked: Array<{ item: ComposerMenuItem; score: number; tieBreaker: string }> = [];
  items.forEach((item, index) => {
    const score = scoreSlashItem(item, normalized);
    if (score === null) return;
    insertRankedSearchResult(
      ranked,
      { item, score, tieBreaker: `${String(index).padStart(4, "0")}\u0000${item.label}` },
      Number.POSITIVE_INFINITY,
    );
  });
  return ranked.map((entry) => entry.item);
}

interface MenuContext {
  readonly fileResults: ReadonlyArray<ProjectFileEntry>;
  readonly threadResults: ReadonlyArray<ThreadSearchResult>;
  readonly projectResults: ReadonlyArray<ProjectMention>;
  /** The machines the `@` query matches (client-runtime's matchComposerEnvironmentItems). */
  readonly environmentResults: ReadonlyArray<ComposerEnvironmentItem>;
  readonly pullRequestResults: ReadonlyArray<PullRequestMention>;
  readonly modelOptions: ReadonlyArray<ProviderModelOption>;
  readonly currentThreadId: ThreadId | undefined;
  readonly sideChatAvailable: boolean;
  /** Keeps the `/side` rows, described with why they cannot start one (apps/web). */
  readonly sideChatDisabledReason: string | null;
  readonly provider: ComposerCatalogProvider | undefined;
  readonly settings: ComposerSettings;
  readonly freshContextAvailable: boolean;
  /** `/fork` can fork the thread's last completed reply. */
  readonly forkAvailable: boolean;
  /** `/secret` can add a key kept out of chat, anywhere in the message (apps/web). */
  readonly secretAvailable?: boolean | undefined;
  /** The provider's `/compact` can run: an idle thread and a prompt with only the command. */
  readonly compactAvailable: boolean;
  /** shared isTriggerAtPromptStart: sending trims, so a `/` after only whitespace starts it. */
  readonly slashCommandAtPromptStart: boolean;
}

export function buildMenuItems(
  trigger: ComposerTrigger | null,
  context: MenuContext,
  resolve: M = mSource,
): ReadonlyArray<ComposerMenuItem> {
  if (!trigger) return [];
  if (trigger.kind === "pull-request") {
    return context.pullRequestResults.map((pullRequest) => ({
      kind: "pull-request" as const,
      id: `pull-request:${pullRequest.repository}:${pullRequest.number}`,
      label: `#${pullRequest.number}`,
      description: pullRequest.title,
      pullRequest,
    }));
  }
  if (trigger.kind === "path") {
    const threads = context.threadResults
      .filter((thread) => thread.threadId !== context.currentThreadId)
      .map((thread) => ({
        kind: "thread" as const,
        id: `thread:${thread.threadId}`,
        label: thread.title,
        description:
          thread.sideChat === true
            ? resolve(msg("Side chat"))
            : resolve(msg({ context: "noun, search result type" })`Thread`),
        threadId: thread.threadId,
        matchedByTypo: thread.matchedByTypo === true,
      }));
    // The picker hides older models by default, so they don't fill the mention list's cap. A
    // model Settings hides stays listed only for the thread already on it, as apps/web.
    const mentionable = context.modelOptions.filter(
      (option) => option.isLegacy !== true && option.isHidden !== true,
    );
    const models = rankComposerModelMentions(mentionable, trigger.query, (option) => ({
      driverKind: option.provider,
      providerDisplayName: option.providerLabel,
      name: option.modelLabel,
      slug: option.model,
    })).map(({ candidate: option, searchText }) => ({
      kind: "model" as const,
      id: `model:${option.provider}:${option.model}`,
      label: option.modelLabel,
      description: option.providerLabel,
      provider: option.provider,
      model: option.model,
      modelSearchText: searchText,
    }));
    // apps/web's project rows: another project's folder, by its full path.
    const projects = context.projectResults.map((project) => ({
      kind: "path" as const,
      id: project.id,
      label: project.title,
      description: project.path,
      path: project.path,
      pathKind: "directory",
    }));
    const files = context.fileResults.map((entry) => ({
      kind: "path" as const,
      id: `path:${entry.kind}:${entry.path}`,
      label: basename(entry.path),
      description: dirname(entry.path),
      // The server reads a leading `~/` as home, so an entry in a folder named `~` stays relative.
      path: projectPanelPath(entry.path),
      pathKind: entry.kind,
    }));
    const environments = context.environmentResults.map(({ type: _, ...item }) => ({
      kind: "environment" as const,
      ...item,
    }));
    return [...threads, ...environments, ...models, ...projects, ...files];
  }
  const skills = context.provider?.skills ?? [];
  if (trigger.kind === "skill") {
    return searchSkills(skills, trigger.query).map((skill) => ({
      kind: "skill" as const,
      id: `skill:${skill.name}`,
      label: formatProviderSkillDisplayName(skill),
      description:
        skill.shortDescription ??
        skill.description ??
        (skill.scope
          ? resolve(msg`${{ scope: skill.scope }} skill`)
          : resolve(msg("Run provider skill"))),
      name: skill.name,
      path: skill.path,
      source: resolveProviderSkillSourceKind(skill),
      sourceSuffix: true,
    }));
  }
  if (trigger.kind !== "slash-command") return [];
  const atStart = context.slashCommandAtPromptStart;
  const builtins: Array<ComposerMenuItem> = [
    {
      kind: "builtin",
      id: "slash:model",
      label: "/model",
      description: resolve(msg("Switch response model for this thread")),
      command: "model",
    },
    {
      kind: "builtin",
      id: "slash:wrapped",
      label: "/wrapped",
      description: resolve(msg("Open your T3 Code Wrapped 2026")),
      command: "wrapped",
    },
    ...(context.secretAvailable === true
      ? [
          {
            kind: "builtin" as const,
            id: "slash:secret",
            label: "/secret",
            description: resolve(msg("Add a key or password, kept out of chat")),
            command: "secret" as const,
          },
        ]
      : []),
    ...(context.sideChatAvailable && atStart
      ? [
          {
            kind: "builtin" as const,
            id: "slash:side",
            label: "/side",
            description:
              context.sideChatDisabledReason ??
              resolve(msg("Ask a side question in a new side chat")),
            command: "side" as const,
          },
          {
            kind: "builtin" as const,
            id: "slash:btw",
            label: "/btw",
            description: context.sideChatDisabledReason ?? resolve(msg("Same as /side")),
            command: "btw" as const,
          },
        ]
      : []),
    ...(context.forkAvailable && atStart
      ? [
          {
            kind: "builtin" as const,
            id: "slash:fork",
            label: "/fork",
            description: resolve(msg("Fork from the last response")),
            command: "fork" as const,
          },
        ]
      : []),
    ...(context.freshContextAvailable && atStart
      ? [
          {
            kind: "builtin" as const,
            id: "slash:clear",
            label: "/clear",
            description: resolve(msg("Start a fresh session; earlier messages stay visible")),
            command: "clear" as const,
          },
        ]
      : []),
  ];
  const slashSkills = getProviderSkillsForSlashMenu(
    skills.map(asServerSkill),
    context.settings.showSkillsInSlashMenu,
  );
  const providerCommands = atStart
    ? getProviderSlashCommandsForSlashMenu(
        (context.provider?.slashCommands ??
          []) as unknown as ReadonlyArray<ServerProviderSlashCommand>,
        skills.map(asServerSkill),
        (context.provider?.driver ?? "") as ServerProvider["driver"],
        context.settings.showSkillsInSlashMenu,
      )
        // T3's `/clear` replaces the provider's, which would clear a session T3 still treats as live.
        .filter(
          (command) =>
            command.name !== "fork" &&
            (command.name !== "clear" || !context.freshContextAvailable) &&
            (command.name !== "compact" || context.compactAvailable),
        )
        .map((command) => ({
          kind: "provider-command" as const,
          id: `provider-command:${command.name}`,
          label: `/${command.name}`,
          description:
            command.description ?? command.input?.hint ?? resolve(msg("Run provider command")),
          name: command.name,
        }))
    : [];
  // A provider command that runs natively wins over its same-named skill.
  const commandNames = new Set(
    providerCommands.map((command) => command.name.trim().toLowerCase()),
  );
  const skillItems = slashSkills
    .filter((skill) => !commandNames.has(skill.name.trim().toLowerCase()))
    .map((skill) => ({
      kind: "skill" as const,
      id: `skill:${skill.name}`,
      label: `/skill:${formatProviderSkillDisplayName(skill)}`,
      description:
        skill.shortDescription ??
        skill.description ??
        (skill.scope ? resolve(msg`${{ scope: skill.scope }} skill`) : ""),
      name: skill.name,
      path: skill.path,
      source: resolveProviderSkillSourceKind(skill),
      sourceSuffix: false,
    }));
  return searchSlashItems([...builtins, ...providerCommands, ...skillItems], trigger.query);
}

/** Why the `#` list has nothing to offer beyond no match: no project, or its list failed. */
export type PullRequestListProblem = "unavailable" | "failed" | null;

export const menuEmptyState = (
  trigger: ComposerTrigger | null,
  resolve: M = mSource,
  pullRequestProblem: PullRequestListProblem = null,
): string =>
  trigger?.kind === "skill"
    ? resolve(msg("No skills found. Try / to browse provider commands."))
    : trigger?.kind === "path"
      ? resolve(msg("No matching files or folders."))
      : trigger?.kind === "pull-request"
        ? pullRequestProblem === "unavailable"
          ? resolve(msg("Pull requests are not available for this project."))
          : pullRequestProblem === "failed"
            ? resolve(msg("Pull requests could not be read for this project."))
            : trigger.query
              ? resolve(msg`No pull request matches ${{ query: trigger.query }}.`)
              : resolve(msg("No pull requests found in this repository."))
        : resolve(msg("No matching command."));

/**
 * The trigger at the caret whose menu is open: neither dismissed nor only reached by the caret.
 * `continued` is an `@` search an edit kept open past a space, which the text alone can't show.
 */
export function activeTrigger(
  text: string,
  cursor: number | null,
  dismissedKey: string | null,
  caretClosedKey: string | null = null,
  continued: ComposerTrigger | null = null,
): ComposerTrigger | null {
  const at = cursor ?? text.length;
  const trigger =
    (continued === null ? null : resolveActiveComposerTrigger(continued, text, at)) ??
    detectComposerTrigger(text, at);
  if (!trigger) return null;
  const key = triggerKey(trigger);
  return key === dismissedKey || key === caretClosedKey ? null : trigger;
}

/** apps/web's isSameTrigger: one trigger as its query grows, so Escape keeps it closed. */
export const triggerKey = (trigger: ComposerTrigger) => `${trigger.kind}:${trigger.rangeStart}`;

/**
 * apps/web's useComposerTriggerState after a caret move: the caret only closes menus, so a
 * trigger it lands in stays shut until the next edit, and leaving a dismissed one forgets it.
 */
export function triggerStateAfterCaretMove(
  text: string,
  from: number | null,
  to: number,
  state: {
    readonly dismissedTrigger: string | null;
    readonly caretClosedTrigger: string | null;
    readonly continuedTrigger: ComposerTrigger | null;
  },
) {
  const open = activeTrigger(
    text,
    from,
    state.dismissedTrigger,
    state.caretClosedTrigger,
    state.continuedTrigger,
  );
  const continued =
    state.continuedTrigger === null
      ? null
      : resolveActiveComposerTrigger(state.continuedTrigger, text, to);
  const candidate = continued ?? detectComposerTrigger(text, to);
  const key = candidate === null ? null : triggerKey(candidate);
  return {
    continuedTrigger: keptContinuation(continued, text, to),
    dismissedTrigger:
      key !== null && key === state.dismissedTrigger ? state.dismissedTrigger : null,
    caretClosedTrigger: key === null || (open !== null && triggerKey(open) === key) ? null : key,
  };
}

/** A continued trigger worth remembering: one the text alone no longer shows. */
const keptContinuation = (trigger: ComposerTrigger | null, text: string, cursor: number) =>
  trigger !== null && !sameComposerTrigger(trigger, detectComposerTrigger(text, cursor))
    ? trigger
    : null;

/** apps/web's editTrigger: the `@` search open before an edit stays open across a space. */
export function continuedTriggerAfterEdit(
  before: {
    readonly draft: string;
    readonly cursor: number | null;
    readonly dismissedTrigger: string | null;
    readonly caretClosedTrigger: string | null;
    readonly continuedTrigger: ComposerTrigger | null;
  },
  text: string,
  cursor: number,
): ComposerTrigger | null {
  const previousCursor = before.cursor ?? before.draft.length;
  const open = activeTrigger(
    before.draft,
    previousCursor,
    before.dismissedTrigger,
    before.caretClosedTrigger,
    before.continuedTrigger,
  );
  return keptContinuation(
    continueComposerTrigger({
      previous: { text: before.draft, cursor: previousCursor, trigger: open },
      text,
      cursor,
    }),
    text,
    cursor,
  );
}

/** apps/web's setTrigger after an edit: edits open menus, except the one Escape dismissed. */
export function triggerStateAfterEdit(
  text: string,
  cursor: number,
  dismissedTrigger: string | null,
  continuedTrigger: ComposerTrigger | null = null,
) {
  const candidate = continuedTrigger ?? detectComposerTrigger(text, cursor);
  return {
    dismissedTrigger:
      candidate !== null && triggerKey(candidate) === dismissedTrigger ? dismissedTrigger : null,
    caretClosedTrigger: null,
  };
}

/** Inserting `@file ` before text swallows one space already after the range. */
export function replaceRange(
  text: string,
  rangeStart: number,
  rangeEnd: number,
  replacement: string,
): { readonly text: string; readonly cursor: number } {
  const end = replacement.endsWith(" ") && text[rangeEnd] === " " ? rangeEnd + 1 : rangeEnd;
  const start = Math.max(0, Math.min(text.length, rangeStart));
  const safeEnd = Math.max(start, Math.min(text.length, end));
  return {
    text: `${text.slice(0, start)}${replacement}${text.slice(safeEnd)}`,
    cursor: start + replacement.length,
  };
}

interface PromptEdit {
  readonly text: string;
  readonly cursor: number;
}

const lineBounds = (text: string, index: number) => {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  const nextBreak = text.indexOf("\n", index);
  return { start, end: nextBreak === -1 ? text.length : nextBreak };
};

/**
 * Enter inside a list item continues the list; Enter on an empty item ends it. Enter after an
 * opening code fence adds the closing fence.
 */
export function editForEnter(text: string, selStart: number, selEnd: number): PromptEdit | null {
  if (selStart !== selEnd) return null;
  const { start, end } = lineBounds(text, selStart);
  const line = text.slice(start, end);
  const fence = /^([ \t]*)(```+|~~~+)([\w+-]*)\s*$/.exec(line);
  if (fence && selStart === end) {
    const fencesBefore = (text.slice(0, start).match(/^[ \t]*(```|~~~)/gm) ?? []).length;
    if (fencesBefore % 2 === 0) {
      const indent = fence[1] ?? "";
      const insert = `\n${indent}\n${indent}${fence[2] ?? "```"}`;
      return {
        text: `${text.slice(0, selStart)}${insert}${text.slice(selEnd)}`,
        cursor: selStart + 1 + indent.length,
      };
    }
    return null;
  }
  // apps/web's listContinuationForEnter: continues the list, or lifts an empty item out of it
  // and renumbers what follows.
  const edit = listContinuationForEnter(text, selStart);
  return edit === null
    ? null
    : {
        text: text.slice(0, edit.start) + edit.replacement + text.slice(edit.end),
        cursor: edit.cursorAfter,
      };
}

/**
 * Tab and Shift+Tab indent and outdent the list item under the caret, or every selected one, as
 * apps/web's composer does: renumbered siblings keep their nested items under them.
 */
export function editForTab(
  text: string,
  selStart: number,
  selEnd: number,
  outdent: boolean,
): PromptEdit | null {
  const edit = (outdent ? listOutdentForTab : listIndentForTab)(text, selStart, selEnd);
  return edit === null
    ? null
    : {
        text: text.slice(0, edit.start) + edit.replacement + text.slice(edit.end),
        cursor: edit.cursorAfter,
      };
}

type SendIntent = "foreground" | "alternate";

export function composerRequiresModifier(
  sendShortcut: ComposerSettings["sendShortcut"],
  text: string,
): boolean {
  return (
    sendShortcut === "mod-enter" || (sendShortcut === "mod-enter-multiline" && /[\r\n]/.test(text))
  );
}

/**
 * A software keyboard's Enter has no physical key behind it, so its `code` is empty; it inserts a
 * newline. Android resizes both viewports for the keyboard, so a viewport check cannot see it.
 * Dictation and macro tools on a computer inject Enter with an empty `code` too, and theirs sends,
 * so callers only ask this where the client has a software keyboard.
 */
export const isSoftwareKeyboardEnter = (key: {
  readonly key: string;
  readonly code: string;
  readonly meta: boolean;
  readonly ctrl: boolean;
}) => key.key === "Enter" && key.code === "" && !key.meta && !key.ctrl;

/** What Enter does: send, send with the alternate active-turn action, or nothing. */
export function sendIntentForKey(input: {
  readonly key: string;
  readonly shift: boolean;
  readonly alt: boolean;
  readonly mod: boolean;
  readonly running: boolean;
  readonly sendShortcut: ComposerSettings["sendShortcut"];
  readonly text: string;
}): SendIntent | null {
  if (input.key !== "Enter" || input.shift || input.alt) return null;
  if (input.mod && input.running) return "alternate";
  if (composerRequiresModifier(input.sendShortcut, input.text)) {
    return input.mod ? "foreground" : null;
  }
  return "foreground";
}

export function dispatchModeFor(input: {
  readonly running: boolean;
  readonly alternate: boolean;
  readonly followUpBehavior: ComposerSettings["followUpBehavior"];
}): DispatchModeValue {
  const mode: ComposerDispatchMode = resolveComposerDispatchMode({
    running: input.running,
    alternateModifier: input.alternate,
    activeTurnDefault: input.followUpBehavior,
  });
  return mode === "restart" ? "steer" : mode;
}

export const modelKey = (provider: string, model: string) => `${provider}::${model}`;

const MARKDOWN_LINK = /!?\[[^\]\n]*\]\(([^)\s]*)\)/g;

/** A markdown link to a pull request, which agents and the timeline read as one. */
export const pullRequestLink = (pullRequest: PullRequestMention) =>
  `[#${pullRequest.number} ${pullRequest.title.replace(/[[\]]/g, "")}](${pullRequest.url})`;

type AttachmentRef = Pick<UploadedAttachment, "type" | "id" | "name" | "mimeType" | "sizeBytes">;

/**
 * apps/web's clearStaleFileUploadMetadata: the uploads another machine holds, which a draft moved
 * off that machine can't send. One without a machine is older than the stamp and stays.
 */
export const uploadsOnOtherMachine = <A extends Pick<UploadedAttachment, "environmentId">>(
  attachments: ReadonlyArray<A>,
  environmentId: EnvironmentId,
) =>
  attachments.filter(
    (attachment) =>
      attachment.environmentId !== undefined && attachment.environmentId !== environmentId,
  );

export const attachmentContextId = (attachment: AttachmentRef) =>
  toKindScopedComposerContextId(attachment.type, attachment.id);

/**
 * apps/web's imageContextReference / fileContextReference as prompt text: `![name](t3-context://…)`.
 * A voice recording reads "Voice" in the app language.
 */
export const attachmentReference = (attachment: AttachmentRef) =>
  formatComposerContextReference({
    kind: attachment.type,
    contextId: attachmentContextId(attachment),
    label:
      attachment.type === "file" && voiceMessageDuration(attachment) !== null
        ? mSource(msg("Voice"))
        : attachment.name,
  });

/**
 * apps/web's attachment insertion: the references at the caret, after a space when the caret
 * sits against a word, with one trailing space.
 */
export function insertAttachmentReferences(
  text: string,
  cursor: number,
  attachments: ReadonlyArray<AttachmentRef>,
): { readonly text: string; readonly cursor: number } {
  const at = Math.max(0, Math.min(text.length, cursor));
  return replaceRange(
    text,
    at,
    at,
    `${leadingBoundary(text, at)}${attachments.map(attachmentReference).join(" ")} `,
  );
}

/**
 * apps/web's insertInlineContextReference: the reference at the caret, after a space when the
 * caret sits against a word, with one trailing space that absorbs a space already there.
 */
export function insertContextReference(
  text: string,
  cursor: number,
  reference: Parameters<typeof formatComposerContextReference>[0],
): { readonly text: string; readonly cursor: number } {
  const start = Math.max(0, Math.min(text.length, Math.floor(cursor)));
  const end = text[start] === " " ? start + 1 : start;
  const inserted = `${leadingBoundary(text, start)}${formatComposerContextReference(reference)} `;
  return {
    text: `${text.slice(0, start)}${inserted}${text.slice(end)}`,
    cursor: start + inserted.length,
  };
}

/** The references apps/web draws as one chip node: terminal excerpts and response quotes. */
const atomicReferenceKind = (href: string) =>
  href.startsWith("t3-citation:")
    ? ("citation" as const)
    : parseComposerContextHref(href)?.kind === "terminal"
      ? ("terminal" as const)
      : null;

/**
 * apps/web's terminal and citation chips are atomic: Backspace after one, or Delete before it,
 * removes the whole reference. Null when the caret is not against one.
 */
export function atomicReferenceDeletion(
  text: string,
  caret: number,
  key: "Backspace" | "Delete",
): { readonly text: string; readonly cursor: number } | null {
  for (const match of text.matchAll(MARKDOWN_LINK)) {
    if (atomicReferenceKind(match[1] ?? "") === null) continue;
    const start = match.index;
    const end = start + match[0].length;
    if (key === "Backspace" ? caret > start && caret <= end : caret >= start && caret < end) {
      return { text: text.slice(0, start) + text.slice(end), cursor: start };
    }
  }
  return null;
}

/** Removes an attachment's reference and the space after it. */
/**
 * The text without `attachment`'s chip (and the space after it), with `caret` moved along so it
 * never points inside what is left.
 */
export function removeAttachmentReferenceWithCaret(
  text: string,
  caret: number,
  attachment: AttachmentRef,
): { readonly text: string; readonly caret: number } {
  const contextId = attachmentContextId(attachment);
  const occurrence = collectComposerContextReferences(text).find(
    (reference) => reference.contextId === contextId,
  );
  if (!occurrence) return { text, caret: Math.min(caret, text.length) };
  const end = text[occurrence.end] === " " ? occurrence.end + 1 : occurrence.end;
  const next = text.slice(0, occurrence.start) + text.slice(end);
  return {
    text: next,
    caret:
      caret >= end
        ? caret - (end - occurrence.start)
        : caret > occurrence.start
          ? occurrence.start
          : caret,
  };
}

/** A desktop capture's source, which only an image carries. */
export const snapShotSourceOf = (attachment: Pick<UploadedAttachment, "source">) =>
  attachment.source === undefined || "_tag" in attachment.source ? undefined : attachment.source;

/** A long paste attached as a file. */
export const isPastedTextAttachment = (attachment: Pick<UploadedAttachment, "source">) =>
  attachment.source !== undefined && "_tag" in attachment.source;

/** apps/web's attachmentContextRecord for each attachment the text still references. */
export function attachmentContextRecords(
  text: string,
  attachments: ReadonlyArray<AttachmentRef & Pick<UploadedAttachment, "source">>,
  /** Context ids linked from elsewhere, such as an annotation's screenshot. */
  alsoLinked: ReadonlyArray<string> = [],
): ReadonlyArray<ImageContextRecord | FileContextRecord> {
  if (attachments.length === 0) return [];
  const linked = new Set([
    ...collectComposerContextReferences(text).map((ref) => ref.contextId),
    ...alsoLinked,
  ]);
  return attachments.flatMap((attachment) => {
    const contextId = attachmentContextId(attachment);
    if (!linked.has(contextId)) return [];
    const base = {
      version: 1 as const,
      contextId,
      label: sanitizeComposerContextLabel(attachment.name, attachment.type),
      attachmentId: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    };
    return [
      attachment.type === "image"
        ? {
            ...base,
            kind: "image" as const,
            ...(snapShotSourceOf(attachment) === undefined
              ? {}
              : { source: snapShotSourceOf(attachment) }),
          }
        : { ...base, kind: "file" as const },
    ];
  });
}

/**
 * apps/web's citeAssistantText: the quote at the caret, after a space when the caret sits against
 * text, with one trailing space that absorbs a space already there. `start` is where the quote
 * landed, and `spaces` the spaces it added.
 */
export function insertCitation(text: string, cursor: number, citation: AssistantCitation) {
  const at = Math.max(0, Math.min(text.length, Math.floor(cursor)));
  const before = at > 0 && !/\s/.test(text[at - 1] ?? "");
  const end = text[at] === " " ? at + 1 : at;
  const inserted = `${before ? " " : ""}${serializeAssistantCitation(citation)} `;
  return {
    text: `${text.slice(0, at)}${inserted}${text.slice(end)}`,
    cursor: at + inserted.length,
    start: at + (before ? 1 : 0),
    spaces: { before, after: end === at },
  };
}

/** apps/web's formatAssistantCitationForComposer: a draft of just the quote and one space. */
export const formatAssistantCitationForComposer = (citation: AssistantCitation, comment = "") =>
  `${serializeAssistantCitation(withAssistantCitationComment(citation, comment))} `;

/** The quote whose link starts at `start` in the draft. */
export const citationAt = (text: string, start: number) =>
  collectAssistantCitations(text).find((match) => match.start === start) ?? null;

/** Where the caret goes after a quote: past the space that follows it, as apps/web's chip. */
const afterCitation = (text: string, end: number) => (text[end] === " " ? end + 1 : end);

/** The draft with the quote at `start` carrying `comment`; null when no quote is there. */
export function withCitationComment(text: string, start: number, comment: string) {
  const match = citationAt(text, start);
  if (match === null) return null;
  const source = serializeAssistantCitation(withAssistantCitationComment(match.citation, comment));
  const next = `${text.slice(0, match.start)}${source}${text.slice(match.end)}`;
  return { text: next, cursor: afterCitation(next, match.start + source.length) };
}

/** The draft without the quote at `start` and the spaces a fresh Cite added around it. */
export function withoutCitation(
  text: string,
  start: number,
  spaces: { readonly before: boolean; readonly after: boolean },
) {
  const match = citationAt(text, start);
  if (match === null) return null;
  const from = spaces.before && text[match.start - 1] === " " ? match.start - 1 : match.start;
  const to = spaces.after && text[match.end] === " " ? match.end + 1 : match.end;
  return { text: `${text.slice(0, from)}${text.slice(to)}`, cursor: from };
}

/**
 * apps/web's resolveAssistantCitationCommentDismissal for a press outside the editor: an
 * unchanged comment just closes, a changed one is saved, and one too long keeps it open.
 */
/** Whether a comment draft differs from the saved comment; whitespace at either end does not count. */
export function citationCommentChanged(draft: string, savedComment: string | undefined) {
  return draft.trim() !== (savedComment ?? "").trim();
}

export function citationCommentDismissal(
  draft: string,
  savedComment: string | undefined,
): "close" | "commit" | "keep-open" {
  if (!citationCommentChanged(draft, savedComment)) return "close";
  if (draft.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) return "keep-open";
  return "commit";
}

const RESPONSE_LABEL_MAX_CHARS = 64;

/** apps/web's responseContextRecord: one record per response, so a second reply reuses it. */
export function responseContextRecord(
  input: Pick<ResponseContextRecord, "citation" | "itemId"> & {
    readonly subagents: ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly title: string;
      readonly environmentId?: EnvironmentId | undefined;
    }>;
  },
): ResponseContextRecord {
  const text = input.citation.text;
  const last = text.charCodeAt(RESPONSE_LABEL_MAX_CHARS - 1);
  const end =
    last >= 0xd800 && last <= 0xdbff ? RESPONSE_LABEL_MAX_CHARS - 1 : RESPONSE_LABEL_MAX_CHARS;
  return {
    version: 1,
    kind: "response",
    contextId: toKindScopedComposerContextId("response", input.citation.messageId),
    label: sanitizeComposerContextLabel(text.slice(0, end), "response"),
    citation: input.citation,
    itemId: input.itemId,
    ...(input.subagents.length > 0
      ? {
          subagents: input.subagents.slice(0, 20).map(({ title, environmentId, threadId }) => ({
            threadId,
            title: sanitizeComposerContextLabel(title, "response"),
            ...(environmentId === undefined ? {} : { environmentId }),
          })),
        }
      : {}),
  };
}
