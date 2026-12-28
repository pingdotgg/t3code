import {
  composerExactIssueRef,
  composerIssueItems,
  composerIssueListInput,
  isComposerIssueNotFound,
  mergeComposerForgeItems,
  type ComposerIssueMenuItem,
} from "@t3tools/client-runtime/composer-issue-matches";
import type { IssueDetail, IssueListResult } from "@t3tools/contracts/issue";
import {
  composerSearchQuery,
  settleComposerSearch,
} from "@t3tools/client-runtime/composer-editor/trigger-continuation";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { useAtomValue } from "@effect/atom-react";
import { appThreadOpens } from "@t3tools/client-runtime/state/thread-search";
import {
  type ComposerEnvironmentCandidate,
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
} from "@t3tools/client-runtime/composerThreadItems";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { threadPullRequestKeyOf } from "@t3tools/client-runtime/thread-pull-requests";
import {
  formatComposerModelMention,
  rankComposerModelMentions,
} from "@t3tools/client-runtime/composer-model-mentions";
import {
  dedupeProviderSkillsByName,
  dedupeSlashMenuItems,
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
  isProviderSkillUserInvocable,
  providerSkillHasFile,
  providerSkillSearchText,
  type ProviderSkillSourceKind,
  resolveProviderSkillSourceKind,
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ComposerContextRecord,
  PullRequestContextMetadata,
} from "@t3tools/contracts/composerContext";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectSearchEntriesResult } from "@t3tools/contracts/project";
import type { PullRequestListResult } from "@t3tools/contracts/pullRequest";
import {
  resolveEnvironmentMachineKind,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  composerPullRequestsFromLinks,
  filterComposerPullRequestMatches,
  withLinkedComposerPullRequestsFirst,
} from "@t3tools/shared/composerPullRequestMatches";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import {
  type ComposerTrigger,
  type ComposerTriggerKind,
  serializeComposerFileLink,
} from "@t3tools/shared/composerTrigger";
import { sanitizeComposerContextLabel } from "@t3tools/shared/composerContextReferences";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { foldSearchText } from "@t3tools/shared/path";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  scoreQueryMatch,
} from "@t3tools/shared/searchRanking";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { memo, useEffect, useLayoutEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { LiquidGlassView } from "nitro-ui-glass";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { openModelPicker, useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import type { ModelOption } from "../modelPicker/modelOptions.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { pullRequestStatus, toneColor } from "../pull-requests/pullRequestPresentation.ts";
import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import type { DetailRoutes } from "../../routes.ts";
import { randomUUID } from "../../platform/native.ts";
import { draftImportsPending, readDraftAttachments } from "../../state/composerAttachments.ts";
import {
  addComposerDraftRecord,
  composerDraftContext,
  readComposerDraft,
  setFreshSessionPending,
} from "../../state/composerDrafts.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { formatQueryError, issues, pullRequests } from "../../state/forge.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { providerWorkspaceSnapshotRefresh } from "../../state/providerWorkspace.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
} from "../../state/threads.ts";
import { fileIconName, Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { useComposerLocalCommands } from "./composerLocalCommands.ts";

// apps/mobile's useComposerPathSearch.
const PATH_SEARCH_DEBOUNCE_MS = 200;
const PATH_SEARCH_LIMIT = 20;
const PULL_REQUEST_SEARCH_DEBOUNCE_MS = 180;
const MAX_LIST_HEIGHT = 180;

type CommandItem =
  | ComposerIssueMenuItem
  | {
      readonly id: string;
      readonly type: "model-picker";
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      /** T3's own commands, which the composer runs rather than sends. */
      readonly type: "command";
      readonly command: "side" | "btw" | "clear" | "fork" | "usage" | "secret" | "wrapped";
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "provider-slash-command";
      readonly command: ServerProviderSlashCommand;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "skill";
      readonly skill: ServerProviderSkill;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "path";
      readonly path: string;
      readonly kind: "file" | "directory";
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "model";
      readonly option: ModelOption;
      readonly label: string;
      readonly description: string;
      readonly modelSearchText: string;
    }
  | {
      readonly id: string;
      readonly type: "thread";
      readonly thread: ScopedThreadRef;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "environment";
      readonly environmentId: EnvironmentId;
      readonly machine: EnvironmentMachineKind;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "pull-request";
      readonly pullRequest: PullRequestContextMetadata;
      readonly label: string;
      readonly description: string;
    };

/** Replaces the trigger's range of the draft with `replacement`. */
export type ComposerMenuEdit = (
  trigger: ComposerTrigger,
  replacement: string,
  expectedDraftKey?: string,
) => boolean;
/** Replaces the open trigger once its results settled, unless an edit came first. */
export type ComposerMenuSettle = (from: ComposerTrigger, to: ComposerTrigger | null) => void;
/** `:skill-name`: reads the local skill file and puts its instructions in place of the trigger. */
export type ComposerSkillExpand = (trigger: ComposerTrigger, skillPath: string) => void;

const NO_PROJECT = Atom.make(null);
const NO_WORKTREE = Atom.make<string | null>(null);
const NO_ENTRIES = Atom.make(AsyncResult.initial<ProjectSearchEntriesResult, never>(false));
const NO_ISSUES = Atom.make(AsyncResult.initial<IssueListResult, never>(false));
const NO_EXACT_ISSUE = Atom.make(AsyncResult.initial<IssueDetail, never>(false));
const NO_PULL_REQUESTS = Atom.make(AsyncResult.initial<PullRequestListResult, never>(false));
const NO_SHELLS = Atom.make([]);
const NO_PROJECTS = Atom.make([]);
const NO_PRESENTATIONS = Atom.make(new Map());
const NO_PEER_LINK_NAMES = Atom.make(
  AsyncResult.initial<{
    readonly links: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
    }>;
  }>(),
);

/** apps/mobile's composerSlashSkillSearch: lower is better, null when the skill does not match. */
function scoreSlashSkillQuery(skill: ServerProviderSkill, query: string): number | null {
  if (!skill.enabled) return null;
  const normalizedQuery = providerSkillSearchText(query);
  const skillQuery =
    normalizedQuery === "skill"
      ? ""
      : normalizedQuery.startsWith("skill:")
        ? normalizedQuery.slice("skill:".length)
        : normalizedQuery;
  if (!skillQuery) return 0;
  const scores = [
    scoreQueryMatch({
      value: providerSkillSearchText(skill.name),
      query: skillQuery,
      exactBase: 0,
      prefixBase: 2,
      boundaryBase: 4,
      includesBase: 6,
      fuzzyBase: 100,
      boundaryMarkers: ["-", "_", "/"],
    }),
    scoreQueryMatch({
      value: providerSkillSearchText(skill.displayName),
      query: skillQuery,
      exactBase: 1,
      prefixBase: 3,
      boundaryBase: 5,
      includesBase: 7,
      fuzzyBase: 110,
    }),
    scoreQueryMatch({
      value: providerSkillSearchText(skill.shortDescription),
      query: skillQuery,
      exactBase: 20,
      prefixBase: 22,
      boundaryBase: 24,
      includesBase: 26,
    }),
    scoreQueryMatch({
      value: providerSkillSearchText(skill.description),
      query: skillQuery,
      exactBase: 30,
      prefixBase: 32,
      boundaryBase: 34,
      includesBase: 36,
    }),
  ].filter((score): score is number => score !== null);
  return scores.length > 0 ? Math.min(...scores) : null;
}

function skillItem(skill: ServerProviderSkill, label: string): CommandItem {
  return {
    id: `skill:${skill.name}`,
    type: "skill",
    skill,
    label,
    description: skill.shortDescription ?? skill.description ?? "",
  };
}

type LocalCommands = ReturnType<typeof useComposerLocalCommands>;

const PULL_REQUEST_STATE_LABELS = {
  open: msg({ context: "pull request state" })`open`,
  closed: msg({ context: "pull request state" })`closed`,
  merged: msg({ context: "pull request state" })`merged`,
} as const;

/** `/`: apps/mobile's T3 and provider commands, then skills. */
function slashItems(input: {
  readonly trigger: ComposerTrigger;
  readonly atPromptStart: boolean;
  readonly provider: ServerProvider | null;
  readonly cwd: string | null;
  readonly hasThread: boolean;
  readonly local: LocalCommands;
  readonly offersSecret: boolean;
  readonly resolve: MessageResolver;
}): CommandItem[] {
  const { resolve } = input;
  const query = foldSearchText(input.trigger.query);
  const items: CommandItem[] = "model".includes(query)
    ? [
        {
          id: "cmd:model",
          type: "model-picker",
          label: "/model",
          description: resolve(msg("Switch model")),
        },
      ]
    : [];
  const skills = input.provider ? resolveProviderSkillsForCwd(input.provider, input.cwd) : [];
  const visibleSkills = getProviderSkillsForSlashMenu(skills, true);
  const local = (
    command: "side" | "btw" | "clear" | "fork" | "usage" | "secret" | "wrapped",
    description: string,
  ) => {
    if (command.includes(query)) {
      items.push({
        id: `cmd:${command}`,
        type: "command",
        command,
        label: `/${command}`,
        description,
      });
    }
  };
  // Like /model, /wrapped and /secret work anywhere in a message.
  local("wrapped", resolve(msg("Open your T3 Code Wrapped 2026")));
  if (input.offersSecret) local("secret", resolve(msg("Add a key or password, kept out of chat")));
  // Providers expand commands only at the start of a message, and T3's own run only there too.
  if (input.atPromptStart && input.local.sideChatUnavailableReason === null) {
    local("side", resolve(msg("Ask a side question in a new side chat")));
    local("btw", resolve(msg("Same as /side")));
  }
  if (input.atPromptStart && input.local.forkLatest) {
    local("fork", resolve(msg("Fork from the last response")));
  }
  if (input.atPromptStart && input.local.offersFreshSession) {
    local("clear", resolve(msg("Start a fresh session")));
  }
  if (input.atPromptStart && input.provider) {
    const commands = getProviderSlashCommandsForSlashMenu(
      resolveProviderSlashCommandsForCwd(input.provider, input.cwd),
      visibleSkills,
      input.provider.driver,
    );
    for (const command of commands) {
      if (!foldSearchText(command.name).includes(query)) continue;
      if (command.name.toLowerCase() === "fork") continue;
      if (command.name === "clear" && input.local.offersFreshSession) continue;
      // Opens the Usage tab; sent as text, the provider would not know it.
      if (command.name === USAGE_LIMITS_COMMAND.name) {
        if (input.local.offersUsageLimits) local("usage", command.description ?? "");
        continue;
      }
      if (command.name === "compact" && !input.local.hasCompactableConversation) continue;
      if (!input.hasThread && input.provider.driver === "codex" && command.name === "feedback") {
        continue;
      }
      items.push({
        id: `pcmd:${command.name}`,
        type: "provider-slash-command",
        command,
        label: `/${command.name}`,
        description: command.description ?? "",
      });
    }
  }
  const ranked = visibleSkills
    .flatMap((skill) => {
      const score = scoreSlashSkillQuery(skill, input.trigger.query);
      return score === null ? [] : [{ skill, score }];
    })
    .sort((left, right) => left.score - right.score)
    .map(({ skill }) => skillItem(skill, `skill:${skill.name}`));
  return dedupeSlashMenuItems([...items, ...ranked]);
}

/** `$`: apps/mobile's skill ranking, 20 at most. */
function skillItems(
  trigger: ComposerTrigger,
  provider: ServerProvider | null,
  cwd: string | null,
  expandsSkillText: boolean,
) {
  const skills = dedupeProviderSkillsByName(
    (provider ? resolveProviderSkillsForCwd(provider, cwd) : []).filter(
      isProviderSkillUserInvocable,
    ),
  ).filter((skill) => !expandsSkillText || providerSkillHasFile(skill));
  const query = providerSkillSearchText(
    normalizeSearchQuery(trigger.query, { trimLeadingPattern: /^\p{Sc}+/u }),
  );
  if (!query) {
    return skills.slice(0, 20).map((skill) => skillItem(skill, skill.displayName ?? skill.name));
  }
  const ranked: Array<{ item: ServerProviderSkill; score: number; tieBreaker: string }> = [];
  for (const skill of skills) {
    const displayLabel = providerSkillSearchText(skill.displayName ?? skill.name);
    const scores = [
      scoreQueryMatch({
        value: providerSkillSearchText(skill.name),
        query,
        exactBase: 0,
        prefixBase: 2,
        boundaryBase: 4,
        includesBase: 6,
        fuzzyBase: 100,
        boundaryMarkers: ["-", "_", "/"],
      }),
      scoreQueryMatch({
        value: displayLabel,
        query,
        exactBase: 1,
        prefixBase: 3,
        boundaryBase: 5,
        includesBase: 7,
        fuzzyBase: 110,
      }),
      scoreQueryMatch({
        value: providerSkillSearchText(skill.shortDescription),
        query,
        exactBase: 20,
        prefixBase: 22,
        boundaryBase: 24,
        includesBase: 26,
      }),
      scoreQueryMatch({
        value: providerSkillSearchText(skill.description),
        query,
        exactBase: 30,
        prefixBase: 32,
        boundaryBase: 34,
        includesBase: 36,
      }),
    ].filter((score): score is number => score !== null);
    if (scores.length > 0) {
      insertRankedSearchResult(
        ranked,
        {
          item: skill,
          score: Math.min(...scores),
          tieBreaker: `${displayLabel}\u0000${skill.name}`,
        },
        20,
      );
    }
  }
  return ranked.map(({ item }) => skillItem(item, item.displayName ?? item.name));
}

/** `@` models: any ready provider's, as apps/mobile mentions them. */
function modelItems(
  options: ReadonlyArray<ModelOption>,
  providers: ReadonlyArray<ServerProvider>,
  query: string,
): CommandItem[] {
  const ready = new Set(
    providers
      .filter(
        (provider) =>
          provider.installed &&
          provider.status === "ready" &&
          provider.auth.status !== "unauthenticated" &&
          provider.availability !== "unavailable",
      )
      .map((provider) => provider.instanceId),
  );
  return rankComposerModelMentions(
    options.filter((option) => ready.has(option.selection.instanceId) && !option.isLegacy),
    query,
    (option) => ({
      name: option.label,
      slug: option.selection.model,
      driverKind: option.driver,
      providerDisplayName: option.providerLabel,
    }),
  ).map(({ candidate: option, searchText }) => ({
    id: `model:${option.key}`,
    type: "model",
    option,
    label: option.label,
    description: option.providerLabel,
    modelSearchText: searchText,
  }));
}

function replacementFor(item: CommandItem): string {
  switch (item.type) {
    case "command":
      return item.command === "side" || item.command === "btw" ? `/${item.command} ` : "";
    case "thread":
    case "environment":
    case "pull-request":
      return "";
    case "issue":
      return `${item.issue.url} `;
    case "path":
      return `${serializeComposerFileLink(item.path)} `;
    case "skill":
      return `$${item.skill.name} `;
    case "provider-slash-command":
      return `/${item.command.name} `;
    case "model":
      return `${formatComposerModelMention(item.option.selection.instanceId, item.option.selection.model)} `;
    case "model-picker":
      return "";
  }
}

/** The project's files matching an `@` query, debounced and only where the session reads files. */
function usePathSearch(environmentId: EnvironmentId, cwd: string | null, query: string | null) {
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const target = cwd === null || query === null ? null : `${cwd}\u0000${query.trim()}`;
  const [settled, setSettled] = useState(target);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(target), PATH_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [target]);
  const [settledCwd, settledQuery] = settled?.split("\u0000") ?? [];
  const result = useAtomValue(
    canReadFiles && settledCwd !== undefined && settledQuery !== undefined
      ? projectEnvironment.searchEntries({
          environmentId,
          input: {
            cwd: settledCwd,
            query: settledQuery.slice(0, 256).replace(/[\uD800-\uDBFF]$/, ""),
            limit: PATH_SEARCH_LIMIT,
          },
        })
      : NO_ENTRIES,
  );
  const entries = AsyncResult.getOrElse(result, () => null)?.entries ?? null;
  // A new query keeps showing the last entries from the same checkout until its answer arrives.
  const [answered, setAnswered] = useState<{
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly entries: NonNullable<typeof entries>;
  } | null>(null);
  if (entries !== null && settledCwd !== undefined && answered?.entries !== entries) {
    setAnswered({ environmentId, cwd: settledCwd, entries });
  }
  const isPending =
    canReadFiles &&
    target !== null &&
    (settled !== target || result.waiting || (entries === null && !AsyncResult.isFailure(result)));
  if (!canReadFiles || settledCwd !== cwd) return { entries: [], isPending };
  if (entries !== null) return { entries, isPending };
  return {
    entries:
      !AsyncResult.isFailure(result) &&
      answered?.environmentId === environmentId &&
      answered.cwd === cwd
        ? answered.entries
        : [],
    isPending,
  };
}

/**
 * apps/mobile's useComposerPullRequestSearch for `#`: the thread's linked pull requests first, then
 * the project's from its host, by number or by words of their title and branches.
 */
function usePullRequestSearch(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly repository: string | null;
  readonly links: ReadonlyArray<ThreadPullRequestLink>;
  readonly query: string | null;
  readonly resolve: MessageResolver;
}) {
  const [settled, setSettled] = useState(input.query);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(input.query), PULL_REQUEST_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [input.query]);
  const ready =
    settled === input.query &&
    settled !== null &&
    input.projectId !== null &&
    input.repository !== null;
  const numeric = settled !== null && /^\d*$/.test(settled);
  const result = useAtomValue(
    ready
      ? pullRequests.list({
          environmentId: input.environmentId,
          input: {
            projectId: input.projectId!,
            state: "all",
            limit: 200,
            ...(!numeric && settled ? { query: settled.slice(0, 200) } : {}),
          },
        })
      : NO_PULL_REQUESTS,
  );
  if (input.query === null || input.projectId === null || input.repository === null) {
    return { entries: [], pending: false, error: null };
  }
  const repository = input.repository.toLowerCase();
  const linked = composerPullRequestsFromLinks(input.links, input.projectId);
  const list = ready ? AsyncResult.getOrElse(result, () => null) : null;
  const listed = list?.entries ?? [];
  const error =
    ready && AsyncResult.isFailure(result)
      ? formatQueryError(result.cause, input.resolve)
      : (list?.errors[0]?.message ?? null);
  const pending = !ready || AsyncResult.isInitial(result) || result.waiting;
  if (/^\d*$/.test(input.query)) {
    return {
      entries: filterComposerPullRequestMatches({
        keyOf: threadPullRequestKeyOf,
        entries: listed,
        linked,
        projectId: input.projectId,
        repository: input.repository,
        query: input.query,
        limit: 20,
      }),
      pending,
      error,
    };
  }
  const words = foldPullRequestCompletionSearch(input.query).split(/\s+/).filter(Boolean);
  const unique = new Map<string, (typeof listed)[number]>();
  for (const entry of listed) {
    if (
      entry.projectId === input.projectId &&
      entry.repository.toLowerCase() === repository &&
      words.every((word) =>
        foldPullRequestCompletionSearch(
          `${entry.title} ${entry.headBranch} ${entry.baseBranch}`,
        ).includes(word),
      )
    ) {
      const key = threadPullRequestKeyOf(entry);
      if (!unique.has(key)) unique.set(key, entry);
    }
  }
  return {
    entries: withLinkedComposerPullRequestsFirst({
      keyOf: threadPullRequestKeyOf,
      matches: [...unique.values()].sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt),
      ),
      linked,
      query: input.query,
      limit: 20,
    }),
    pending,
    error,
  };
}

function useIssueSearch(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly repository: string | null;
  readonly query: string | null;
  readonly resolve: MessageResolver;
}) {
  const supportsIssues = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) => configs.get(input.environmentId)?.environment.capabilities.issues === true,
  );
  const [settled, setSettled] = useState(input.query);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(input.query), PULL_REQUEST_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [input.query]);
  const ready =
    supportsIssues &&
    settled === input.query &&
    settled !== null &&
    input.projectId !== null &&
    input.repository !== null;
  const result = useAtomValue(
    ready
      ? issues.list({
          environmentId: input.environmentId,
          input: composerIssueListInput(input.projectId!, settled!),
        })
      : NO_ISSUES,
  );
  const list = ready ? AsyncResult.getOrElse(result, () => null) : null;
  const ref = ready
    ? composerExactIssueRef(list, input.projectId!, input.repository!, settled!)
    : null;
  const exact = useAtomValue(
    ref ? issues.detail({ environmentId: input.environmentId, input: ref }) : NO_EXACT_ISSUE,
  );
  return {
    items: ready
      ? composerIssueItems({
          entries: list?.entries ?? [],
          exact: AsyncResult.getOrElse(exact, () => null),
          projectId: input.projectId!,
          repository: input.repository!,
          query: settled!,
          issueLabel: input.resolve(msg("Issue")),
        })
      : [],
    pending:
      supportsIssues &&
      input.query !== null &&
      (settled !== input.query || result.waiting || exact.waiting),
    error:
      ready && AsyncResult.isFailure(result)
        ? formatQueryError(result.cause, input.resolve)
        : (list?.errors[0]?.message ??
          (ref &&
          AsyncResult.isFailure(exact) &&
          !isComposerIssueNotFound(Cause.squash(exact.cause))
            ? formatQueryError(exact.cause, input.resolve)
            : null)),
  };
}

const SKILL_SOURCE_SYMBOL: Record<ProviderSkillSourceKind, string> = {
  app: "square.grid.2x2",
  repo: "folder",
  project: "folder",
  personal: "person.crop.circle",
  system: "gearshape",
  other: "cube",
};

function ItemIcon(props: { readonly item: CommandItem; readonly theme: Theme }) {
  const { item, theme } = props;
  if (item.type === "model") {
    return (
      <ProviderIcon driver={item.option.driver} iconUrl={item.option.providerIconUrl} size={16} />
    );
  }
  if (item.type === "pull-request") {
    const status = pullRequestStatus(item.pullRequest);
    return <Icon name={status.icon} size={14} color={toneColor(theme, status.tone)} />;
  }
  if (item.type === "issue") return <Icon name="git.issue" size={14} color={theme.iconSubtle} />;
  if (item.type === "thread") return <Icon name="text.bubble" size={14} color={theme.iconSubtle} />;
  if (item.type === "environment") {
    return <Icon name={MACHINE_SYMBOLS[item.machine]} size={14} color={theme.iconSubtle} />;
  }
  const name =
    item.type === "path"
      ? item.kind === "directory"
        ? "folder"
        : fileIconName(item.path)
      : item.type === "skill"
        ? SKILL_SOURCE_SYMBOL[resolveProviderSkillSourceKind(item.skill)]
        : "terminal";
  return <Icon name={name} size={item.type === "path" ? 16 : 14} color={theme.iconSubtle} />;
}

function groupLabel(
  kind: ComposerTriggerKind,
  items: ReadonlyArray<CommandItem>,
  resolve: MessageResolver,
): string | null {
  switch (kind) {
    case "slash-command":
      return resolve(msg("Commands"));
    case "skill":
      return resolve(msg("Skills"));
    case "path":
      return items.every((item) => item.type === "path")
        ? resolve(msg("Files"))
        : resolve(msg("Mentions"));
    case "pull-request":
      return resolve(msg("Issues and pull requests"));
  }
}

function Row(props: {
  readonly item: CommandItem;
  readonly slashSkill: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const { item } = props;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <ItemIcon item={item} theme={theme} />
      {props.slashSkill && item.type === "skill" ? (
        <View layout={{ flexDirection: "row", flexShrink: 0 }}>
          <Text
            fontSize={16}
            fontWeight="medium"
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
          >
            skill:
          </Text>
          <Text
            fontSize={16}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
          >
            {formatProviderSkillDisplayName(item.skill)}
          </Text>
        </View>
      ) : (
        <Text
          fontSize={16}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
          layout={{ flexShrink: item.type === "thread" ? 1 : 0 }}
        >
          {item.label}
        </Text>
      )}
      {item.description === "" ? null : (
        <Text
          fontSize={13}
          color={theme.muted}
          numberOfLines={1}
          iosRenderer="core-text"
          ellipsizeMode="tail"
          layout={{ flex: 1, minWidth: 0 }}
        >
          {item.description}
        </Text>
      )}
    </Pressable>
  );
}

function MenuPopover(props: {
  readonly threadRef: ScopedThreadRef;
  readonly draftKey: string;
  readonly trigger: ComposerTrigger;
  readonly atPromptStart: boolean;
  readonly provider: ServerProvider | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly options: ReadonlyArray<ModelOption>;
  readonly cwd: string | null;
  readonly hasThread: boolean;
  readonly local: LocalCommands;
  readonly mentionsEnvironments: boolean;
  readonly projectId: ProjectId | null;
  readonly repository: string | null;
  readonly expandsSkillText: boolean;
  readonly onEdit: ComposerMenuEdit;
  readonly onSettle: ComposerMenuSettle;
  readonly onExpandSkill: ComposerSkillExpand;
  readonly onAddSecret: (() => void) | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { trigger } = props;
  const environmentId = props.threadRef.environmentId;
  const pathQuery = trigger.kind === "path" ? composerSearchQuery(trigger) : "";
  const pathSearch = usePathSearch(
    environmentId,
    trigger.kind === "path" ? props.cwd : null,
    trigger.kind === "path" ? pathQuery : null,
  );
  const threadShell = useAtomValue(
    trigger.kind === "pull-request"
      ? environmentThreadShells.threadShellAtom(props.threadRef)
      : NO_SHELL,
  );
  const pullRequestSearch = usePullRequestSearch({
    environmentId,
    projectId: props.projectId,
    repository: props.repository,
    links: threadShell?.pullRequests ?? [],
    query: trigger.kind === "pull-request" ? trigger.query : null,
    resolve: m,
  });
  const issueSearch = useIssueSearch({
    environmentId,
    projectId: props.projectId,
    repository: props.repository,
    query: trigger.kind === "pull-request" ? trigger.query : null,
    resolve: m,
  });
  // Thread mentions rank by recency as of when the menu opened.
  const [now] = useState(() => Date.now());
  const shells = useAtomValue(
    trigger.kind === "path" && trigger.query.trim() !== ""
      ? environmentThreadShells.threadShellsAtom
      : NO_SHELLS,
  );
  const projects = useAtomValue(
    trigger.kind === "path" && trigger.query.trim() !== ""
      ? environmentProjects.projectsAtom
      : NO_PROJECTS,
  );
  const presentations = useAtomValue(
    trigger.kind === "path" && props.mentionsEnvironments
      ? environmentPresentations.presentationsAtom
      : NO_PRESENTATIONS,
  );
  const environments: ComposerEnvironmentCandidate[] = [...presentations].map(
    ([candidateId, presentation]) => ({
      environmentId: candidateId,
      label: presentation.entry.target.label,
      machine: resolveEnvironmentMachineKind(presentation.serverConfig),
    }),
  );
  const peerLinkNamesResult = useAtomValue(
    trigger.kind === "path" && props.mentionsEnvironments
      ? peerLinkEnvironment.names({ environmentId, input: {} })
      : NO_PEER_LINK_NAMES,
  );
  const linkedEnvironments = new Map<EnvironmentId, string>(
    (AsyncResult.getOrElse(peerLinkNamesResult, () => null)?.links ?? []).map((link) => [
      link.environmentId,
      link.label,
    ]),
  );
  const results: CommandItem[] =
    trigger.kind === "slash-command"
      ? slashItems({
          trigger,
          atPromptStart: props.atPromptStart,
          provider: props.provider,
          cwd: props.cwd,
          hasThread: props.hasThread,
          local: props.local,
          offersSecret: props.onAddSecret !== null,
          resolve: m,
        })
      : trigger.kind === "skill"
        ? skillItems(trigger, props.provider, props.cwd, props.expandsSkillText)
        : trigger.kind === "pull-request"
          ? mergeComposerForgeItems(
              pullRequestSearch.entries.map((entry): CommandItem => ({
                id: `pr:${entry.projectId}:${threadPullRequestKeyOf(entry)}`,
                type: "pull-request",
                pullRequest: {
                  number: entry.number,
                  title: entry.title,
                  url: entry.url,
                  headBranch: entry.headBranch,
                  baseBranch: entry.baseBranch,
                  state: entry.state,
                  isDraft: entry.isDraft,
                },
                label: `#${entry.number}`,
                description: `${entry.isDraft ? m(msg({ context: "pull request state" })`Draft`) : m(PULL_REQUEST_STATE_LABELS[entry.state])} · ${
                  entry.repository.toLowerCase() === props.repository?.toLowerCase()
                    ? ""
                    : `${entry.repository} · `
                }${entry.title}`,
              })),
              issueSearch.items,
              trigger.query,
            )
          : [
              ...matchComposerThreadItems(
                {
                  shells,
                  environmentId,
                  linkedEnvironments,
                  excludeThreadId: props.hasThread ? props.threadRef.threadId : null,
                  threadOpens: appThreadOpens,
                  query: pathQuery,
                  now,
                },
                m,
              ),
              ...matchComposerEnvironmentItems(
                {
                  environments,
                  linkedEnvironments,
                  environmentId,
                  query: pathQuery,
                },
                m,
              ),
              ...modelItems(props.options, props.providers, pathQuery),
              ...matchComposerProjectItems({
                projects,
                environmentId,
                query: pathQuery,
              }).map((item): CommandItem => ({ ...item, kind: "directory" })),
              ...pathSearch.entries.map((entry): CommandItem => {
                const parts = entry.path.normalize("NFC").split("/");
                return {
                  id: `path:${entry.path}`,
                  type: "path",
                  path: projectPanelPath(entry.path),
                  kind: entry.kind,
                  label: parts[parts.length - 1] ?? entry.path,
                  description: parts.length > 1 ? parts.slice(0, -1).join("/") : "",
                };
              }),
            ];
  const { items, trigger: settledTrigger } = settleComposerSearch({
    trigger,
    results,
    isPending: pathSearch.isPending,
  });
  const { onSettle } = props;
  // Search results from the server decide whether text typed past a space is still a name.
  useLayoutEffect(() => {
    if (settledTrigger !== trigger) onSettle(trigger, settledTrigger);
  });
  const pullRequestNotice =
    trigger.kind !== "pull-request" || items.length > 0
      ? null
      : props.projectId === null || props.repository === null
        ? m(msg("Issues and pull requests are unavailable for this project."))
        : pullRequestSearch.pending || issueSearch.pending
          ? m(msg("Loading…"))
          : (pullRequestSearch.error ??
            issueSearch.error ??
            m(msg("No matching issues or pull requests.")));
  if (items.length === 0 && pullRequestNotice === null) return null;
  const label = groupLabel(trigger.kind, items, m)?.toUpperCase() ?? null;
  // Mentions put their chip in the text and the record it names in the draft's context.
  const attach = (record: ComposerContextRecord) => {
    if (!addComposerDraftRecord(props.draftKey, record)) {
      void showAlert(
        m(msg("Too many context items")),
        m(msg("Remove some context from the draft and try again.")),
      );
      return;
    }
    props.onEdit(trigger, `${formatComposerContextReference(record)} `);
  };
  const select = (item: CommandItem) => {
    switch (item.type) {
      case "thread": {
        const shell = shells.find(
          (candidate) =>
            candidate.environmentId === item.thread.environmentId &&
            candidate.id === item.thread.threadId,
        );
        if (shell) attach(threadContextRecord(item.thread, shell.title));
        return;
      }
      case "environment":
        attach({
          version: 1,
          kind: "environment",
          contextId: `environment_${item.environmentId}` as ComposerContextRecord["contextId"],
          label: sanitizeComposerContextLabel(item.label, "environment"),
          environmentId: item.environmentId,
        });
        return;
      case "pull-request":
        attach(pullRequestComposerContext(item.pullRequest, randomUUID()));
        return;
      case "skill":
        if (props.expandsSkillText) {
          props.onExpandSkill(trigger, item.skill.path);
          return;
        }
        break;
      default:
        break;
    }
    if (item.type === "command" && item.command === "fork") {
      // Sending /fork refuses a draft with attachments or context; the menu matches it.
      const draftKey = props.draftKey;
      void props.local.forkLatest?.(
        () =>
          readDraftAttachments(draftKey).length === 0 &&
          !draftImportsPending(draftKey) &&
          composerDraftContext(draftKey, readComposerDraft(draftKey).text).length === 0 &&
          props.onEdit(trigger, "", draftKey),
      );
      return;
    }
    if (item.type === "command" && item.command === "secret") {
      if (props.onEdit(trigger, "")) props.onAddSecret?.();
      return;
    }
    props.onEdit(trigger, replacementFor(item));
    if (item.type === "model-picker") openModelPicker(props.threadRef);
    if (item.type === "command" && item.command === "clear") {
      setFreshSessionPending(props.draftKey, true);
    }
    if (item.type === "command" && item.command === "usage") openAppLink({ kind: "usage" });
    if (item.type === "command" && item.command === "wrapped") navigation.navigate("Wrapped");
  };
  return (
    <View
      style={{
        cornerRadius: 16,
        ...(Platform.OS === "android"
          ? { background: theme.glassFallback, borderWidth: 1, borderColor: theme.border }
          : {}),
      }}
      layout={{ overflow: "hidden" }}
    >
      {Platform.OS === "android" ? null : (
        <LiquidGlassView
          effect="clear"
          tintColor={theme.glassSurface}
          interactive={false}
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        />
      )}
      {label === null ? null : (
        <Text
          fontSize={11}
          fontWeight="bold"
          color={theme.muted}
          layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 4 }}
        >
          {label}
        </Text>
      )}
      {pullRequestNotice === null ? (
        <ScrollView layout={{ flex: undefined, maxHeight: MAX_LIST_HEIGHT }}>
          <ScrollViewContent>
            {items.map((item, index) => (
              <View key={item.id}>
                {index === 0 ? null : (
                  <View layout={{ height: 1 }} style={{ background: theme.border }} />
                )}
                <Row
                  item={item}
                  slashSkill={trigger.kind === "slash-command" && item.type === "skill"}
                  onPress={() => select(item)}
                />
              </View>
            ))}
          </ScrollViewContent>
        </ScrollView>
      ) : (
        <Text
          fontSize={12}
          color={theme.tertiary}
          layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 10 }}
        >
          {pullRequestNotice}
        </Text>
      )}
    </View>
  );
}

const NO_SHELL = Atom.make(null);

const WORKSPACE_REFRESH_DEFER_MS = 500;

/** The project a composer's thread belongs to and the checkout its files and skills come from. */
export function useComposerWorkspace(
  threadRef: ScopedThreadRef,
  hasThread: boolean,
  picks: ReturnType<typeof useThreadPicks>,
) {
  const environmentId = threadRef.environmentId;
  const project = useAtomValue(
    picks.projectId
      ? environmentProjects.projectAtom({ environmentId, projectId: picks.projectId })
      : NO_PROJECT,
  );
  const worktree = useAtomValue(
    hasThread ? environmentThreadDetails.worktreePathAtom(threadRef) : NO_WORKTREE,
  );
  return { project, cwd: worktree ?? (project?.workspaceRoot || null) };
}

/**
 * apps/mobile's composer command menu: `/` commands and skills, `$` skills, `@` threads, machines,
 * models and files, `#` pull requests, in a glass popover above the composer. Mounted with the
 * composer so the provider's skills for this checkout are scanned before the first `/`; it
 * re-renders only when the trigger changes.
 */
export const ComposerCommandMenu = memo(
  function ComposerCommandMenu(props: {
    readonly threadRef: ScopedThreadRef;
    /** The composer's draft, which mention records join. */
    readonly draftKey: string;
    /** Null hides the popover. */
    readonly trigger: ComposerTrigger | null;
    /** Whether only whitespace comes before the trigger in the draft. */
    readonly atPromptStart: boolean;
    /** Whether the trigger is `:skill-name`, which inserts a skill's text instead of invoking it. */
    readonly expandsSkillText: boolean;
    /** Whether the composer is an existing thread's rather than a new-thread draft's. */
    readonly hasThread: boolean;
    readonly picks: ReturnType<typeof useThreadPicks>;
    readonly local: LocalCommands;
    readonly project: ReturnType<typeof useComposerWorkspace>["project"];
    readonly cwd: string | null;
    /** Must keep its identity across renders. */
    readonly onEdit: ComposerMenuEdit;
    /** Must keep its identity across renders. */
    readonly onSettle: ComposerMenuSettle;
    /** Must keep its identity across renders. */
    readonly onExpandSkill: ComposerSkillExpand;
    /** Null where `/secret` is unavailable; otherwise must keep its identity across renders. */
    readonly onAddSecret: (() => void) | null;
  }) {
    const { picks, local, project, cwd } = props;
    const environmentId = props.threadRef.environmentId;
    const providers = picks.config?.providers ?? [];
    const provider =
      providers.find((candidate) => candidate.instanceId === picks.selection?.instanceId) ?? null;
    const instanceId = provider?.instanceId ?? null;
    const open = props.trigger !== null;
    // Defer pre-scanning checkout skills past the thread-open transition unless the menu is open.
    useEffect(() => {
      if (!cwd || !instanceId) return;
      let unmount: (() => void) | null = null;
      const refreshAtom = providerWorkspaceSnapshotRefresh({ environmentId, instanceId, cwd });
      const start = () => {
        unmount = appAtomRegistry.mount(refreshAtom);
      };
      if (open) {
        start();
        // A mount reuses the atom's last plan; opening the menu is the check that renews it.
        appAtomRegistry.refresh(refreshAtom);
        return () => unmount?.();
      }
      const timer = setTimeout(start, WORKSPACE_REFRESH_DEFER_MS);
      return () => {
        clearTimeout(timer);
        unmount?.();
      };
    }, [environmentId, instanceId, cwd, open]);
    if (props.trigger === null) return null;
    return (
      <MenuPopover
        threadRef={props.threadRef}
        draftKey={props.draftKey}
        trigger={props.trigger}
        atPromptStart={props.atPromptStart}
        provider={provider}
        providers={providers}
        options={picks.options}
        cwd={cwd}
        hasThread={props.hasThread}
        local={local}
        mentionsEnvironments={offersLinkedEnvironments(picks.config)}
        projectId={picks.config && project ? project.id : null}
        repository={project?.repositoryIdentity?.displayName ?? null}
        expandsSkillText={props.expandsSkillText}
        onEdit={props.onEdit}
        onSettle={props.onSettle}
        onExpandSkill={props.onExpandSkill}
        onAddSecret={props.onAddSecret}
      />
    );
  },
  (previous, next) => {
    if (previous.trigger === null && next.trigger === null) {
      return (
        previous.cwd === next.cwd &&
        previous.picks.selection?.instanceId === next.picks.selection?.instanceId &&
        previous.threadRef.environmentId === next.threadRef.environmentId &&
        previous.threadRef.threadId === next.threadRef.threadId
      );
    }
    return (
      previous.trigger === next.trigger &&
      previous.atPromptStart === next.atPromptStart &&
      previous.expandsSkillText === next.expandsSkillText &&
      previous.hasThread === next.hasThread &&
      previous.onEdit === next.onEdit &&
      previous.onSettle === next.onSettle &&
      previous.onExpandSkill === next.onExpandSkill &&
      previous.onAddSecret === next.onAddSecret &&
      previous.draftKey === next.draftKey &&
      previous.picks === next.picks &&
      previous.local === next.local &&
      previous.project === next.project &&
      previous.cwd === next.cwd &&
      previous.threadRef.environmentId === next.threadRef.environmentId &&
      previous.threadRef.threadId === next.threadRef.threadId
    );
  },
);
