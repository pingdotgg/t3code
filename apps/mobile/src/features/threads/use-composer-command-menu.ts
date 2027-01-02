import { threadPullRequestKeyOf } from "@t3tools/client-runtime/thread-pull-requests";
import {
  composerSearchQuery,
  type ComposerTriggerSnapshot,
  continueComposerTrigger,
  isInlineComposerCommand,
  sameComposerTrigger,
  settleComposerSearch,
} from "@t3tools/client-runtime/composer-editor/trigger-continuation";
import * as Dialog from "../../components/ui/Dialog";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { COMPOSER_CONTEXT_MAX_RECORDS } from "@t3tools/contracts/composerContext";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { PullRequestReferenceSigil } from "@t3tools/contracts/pullRequest";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  type ComposerEnvironmentCandidate,
  type ComposerProjectCandidate,
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
} from "@t3tools/client-runtime/composerThreadItems";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import {
  changeRequestSigil,
  changeRequestSigilForHost,
} from "@t3tools/client-runtime/source-control-clients";
import type { ForkLatest } from "@t3tools/client-runtime/state/composer-dispatch";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

const EMPTY_THREAD_SHELLS: ReadonlyArray<EnvironmentThreadShell> = [];
const EMPTY_ENVIRONMENTS: ReadonlyArray<ComposerEnvironmentCandidate> = [];
const EMPTY_PROJECTS: ReadonlyArray<ComposerProjectCandidate> = [];
const NO_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();
import {
  formatComposerContextReference,
  isInsideMarkdownCode,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import {
  assistantCitationDraftWithinLimit,
  environmentComposerContext,
} from "../../lib/composerContext";
import { uuidv4 } from "../../lib/uuid";
import {
  type ComposerDraftInsertion,
  getComposerDraftSnapshot,
  composerContextImportsAtom,
  setComposerContextImporting,
  setComposerDraftContext,
  useComposerDraftSelection,
} from "../../state/use-composer-drafts";
import { foldSearchText } from "@t3tools/shared/path";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import {
  detectComposerTrigger,
  isTriggerAtPromptStart,
  replaceTextRange,
  serializeComposerFileLink,
  type ComposerTrigger,
} from "@t3tools/shared/composerTrigger";
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  scoreQueryMatch,
} from "@t3tools/shared/searchRanking";
import {
  providerSkillHasFile,
  providerSkillInstructions,
  dedupeProviderSkillsByName,
  dedupeSlashMenuItems,
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
  isProviderSkillUserInvocable,
  providerSkillSearchText,
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import {
  formatComposerModelMention,
  rankComposerModelMentions,
} from "@t3tools/client-runtime/composer-model-mentions";
import { useAtomRefresh } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { providerWorkspaceSnapshotRefresh } from "../../state/provider-workspace-snapshot-refresh";
import {
  useComposerPathSearch,
  useComposerPullRequestSearch,
  useThreadSearch,
} from "../../state/queries";
import { threadOpens } from "../../state/threadOpens";
import type { ModelOption } from "../../lib/modelOptions";
import type { MessageResolver } from "../../i18n/messages";
import type { ComposerCommandItem } from "./ComposerCommandPopover";
import { scoreSlashSkillQuery } from "./composerSlashSkillSearch";
import { awaitAtomResult, settleAsyncResult } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";
import { useStableCallback } from "../../lib/useStableCallback";
import { startComposerDraftOperation } from "../../state/composerDraftOperations";

const idleWorkspaceSnapshotRefreshAtom: Atom.Atom<unknown> = Atom.make<void>(undefined).pipe(
  Atom.withLabel("mobile:provider-workspace-snapshot-refresh:idle"),
);

function composerSelectionAtEnd(draftMessage: string): ComposerEditorSelection {
  return { start: draftMessage.length, end: draftMessage.length };
}

/**
 * A caret placed by an insertion (chips, pasted context) wins while the draft
 * still has the text it was placed in. Otherwise the composer's own caret is
 * clamped to the draft, and a caret from another owner starts at the end.
 */
export function detectComposerMenuTrigger(
  text: string,
  cursor: number,
  pullRequestSigil: PullRequestReferenceSigil,
  previous?: ComposerTriggerSnapshot | null,
) {
  const trigger =
    previous === undefined
      ? detectComposerTrigger(text, cursor, undefined, pullRequestSigil)
      : continueComposerTrigger({ previous, text, cursor, pullRequestSigil });
  return trigger && !isInsideMarkdownCode(text, cursor) ? trigger : null;
}

export function resolveComposerMenuSelection(input: {
  readonly draftMessage: string;
  readonly ownerKey: string | null;
  readonly inserted: ComposerEditorSelection | null;
  readonly local: {
    readonly ownerKey: string | null;
    readonly start: number;
    readonly end: number;
  };
}): ComposerEditorSelection {
  if (input.inserted) return input.inserted;
  if (input.local.ownerKey !== input.ownerKey) return composerSelectionAtEnd(input.draftMessage);
  const length = input.draftMessage.length;
  return { start: Math.min(input.local.start, length), end: Math.min(input.local.end, length) };
}

const PULL_REQUEST_STATE_LABELS = {
  open: msg({ context: "pull request state" })`open`,
  closed: msg({ context: "pull request state" })`closed`,
  merged: msg({ context: "pull request state" })`merged`,
} as const;

export function buildComposerSlashCommandItems(
  input: {
    readonly query: string;
    readonly atMessageStart: boolean;
    readonly hasThread: boolean;
    readonly hasCompactableConversation?: boolean;
    readonly offersUsageLimits?: boolean;
    /** T3's `/clear` replaces the provider's, which would clear a session T3 still treats as live. */
    readonly offersFreshSession?: boolean;
    readonly offersCaptain?: boolean;
    readonly offersFork?: boolean;
    readonly offersSideChat?: boolean;
    readonly offersSecret?: boolean;
    readonly offersWrapped?: boolean;
    readonly selectedProviderStatus: Pick<ServerProvider, "driver" | "slashCommands"> | null;
  },
  resolve: MessageResolver = mSource,
): ComposerCommandItem[] {
  const query = foldSearchText(input.query);
  const items: ComposerCommandItem[] = "model".includes(query)
    ? [
        {
          id: "cmd:model",
          type: "slash-command",
          command: "model",
          label: "/model",
          description: resolve(msg("Switch model")),
        },
      ]
    : [];

  if (input.offersWrapped && "wrapped".includes(query)) {
    items.push({
      id: "cmd:wrapped",
      type: "slash-command",
      command: "wrapped",
      label: "/wrapped",
      description: resolve(msg("Open your T3 Code Wrapped 2026")),
    });
  }

  if (input.offersSecret && "secret".includes(query)) {
    items.push({
      id: "cmd:secret",
      type: "slash-command",
      command: "secret",
      label: "/secret",
      description: resolve(msg("Add a key or password, kept out of chat")),
    });
  }

  // The commands below work only at the start of a message (see `isInlineComposerCommand`).
  if (!input.atMessageStart) return items;
  if (input.offersSideChat) {
    for (const [command, description] of [
      ["side", resolve(msg("Ask a side question in a new side chat"))],
      ["btw", resolve(msg("Same as /side"))],
    ] as const) {
      if (!command.includes(query)) continue;
      items.push({
        id: `cmd:${command}`,
        type: "slash-command",
        command,
        label: `/${command}`,
        description,
      });
    }
  }
  if (input.offersFork && "fork".includes(query)) {
    items.push({
      id: "cmd:fork",
      type: "slash-command",
      command: "fork",
      label: "/fork",
      description: resolve(msg("Fork from the last response")),
    });
  }
  if (input.offersFreshSession && "clear".includes(query)) {
    items.push({
      id: "cmd:clear",
      type: "slash-command",
      command: "clear",
      label: "/clear",
      description: resolve(msg("Start a fresh session")),
    });
  }
  if (input.offersCaptain && "captain".includes(query)) {
    items.push({
      id: "cmd:captain",
      type: "slash-command",
      command: "captain",
      label: "/captain",
      description: resolve(msg("Make this thread a captain that runs other threads")),
    });
  }
  for (const command of input.selectedProviderStatus?.slashCommands ?? []) {
    if (!foldSearchText(command.name).includes(query)) continue;
    if (command.name.toLowerCase() === "fork") continue;
    if (command.name === "clear" && input.offersFreshSession) continue;
    if (command.name === "compact" && !input.hasCompactableConversation) continue;
    if (command.name === USAGE_LIMITS_COMMAND.name && input.offersUsageLimits && !input.hasThread) {
      continue;
    }
    if (
      !input.hasThread &&
      input.selectedProviderStatus?.driver === "codex" &&
      command.name === "feedback"
    ) {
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
  return items;
}

export function buildComposerModelItems(
  modelOptions: ReadonlyArray<ModelOption>,
  query: string,
  providers: ReadonlyArray<ServerProvider>,
): ComposerCommandItem[] {
  // The picker retains saved selections even when their provider is no longer usable.
  const readyProviderIds = new Set(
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
    modelOptions.filter(
      (option) =>
        readyProviderIds.has(option.selection.instanceId) &&
        !option.isUnavailable &&
        !option.isHidden &&
        !option.isLegacy,
    ),
    query,
    (option) => ({
      name: option.label,
      slug: option.slug,
      ...(option.subtitle ? { subProvider: option.subtitle } : {}),
      driverKind: option.providerDriver,
      providerDisplayName: option.providerLabel,
    }),
  ).map(({ candidate: option, searchText }) => ({
    id: `model:${option.key}`,
    type: "model",
    option,
    label: option.label,
    description: option.subtitle
      ? `${option.providerLabel} · ${option.subtitle}`
      : option.providerLabel,
    modelSearchText: searchText,
  }));
}

export function resolveComposerCommandSelection(input: {
  readonly draftMessage: string;
  readonly trigger: Pick<ComposerTrigger, "rangeStart" | "rangeEnd">;
  readonly item: ComposerCommandItem;
}): { readonly text: string; readonly cursor: number } {
  const { draftMessage, trigger, item } = input;
  let replacement = "";
  if (item.type === "path") {
    replacement = `${serializeComposerFileLink(item.path)} `;
  } else if (item.type === "skill") {
    replacement = `$${item.skill.name} `;
  } else if (item.type === "slash-command") {
    replacement = `/${item.command} `;
  } else if (item.type === "provider-slash-command") {
    replacement = `/${item.command.name} `;
  } else if (item.type === "model") {
    replacement = `${formatComposerModelMention(item.option.selection.instanceId, item.option.selection.model)} `;
  }
  return replaceTextRange(draftMessage, trigger.rangeStart, trigger.rangeEnd, replacement);
}

export function useComposerCommandMenu({
  draftMessage,
  ownerKey,
  environmentId,
  threadShells = EMPTY_THREAD_SHELLS,
  projects = EMPTY_PROJECTS,
  environments = EMPTY_ENVIRONMENTS,
  linkedEnvironments = NO_LINKED_ENVIRONMENTS,
  currentThreadId = null,
  projectCwd,
  pullRequestProjectId = null,
  pullRequestRepositoryIdentity,
  threadPullRequests,
  selectedProviderStatus,
  hasThread,
  hasCompactableConversation,
  offersUsageLimits = false,
  enabled = true,
  onChangeDraftMessage,
  onUsageLimits,
  onOpenModelPicker,
  onOpenWrapped,
  modelOptions,
  modelProviders,
  onFreshSession,
  onBecomeCaptain,
  onForkLatest,
  offersSideChat = false,
  onAddSecret,
}: {
  readonly draftMessage: string;
  readonly ownerKey: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly threadShells?: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects?: ReadonlyArray<ComposerProjectCandidate>;
  readonly environments?: ReadonlyArray<ComposerEnvironmentCandidate>;
  /** The machines `environmentId` links to, by name, whose threads the picker also offers. */
  readonly linkedEnvironments?: ReadonlyMap<EnvironmentId, string>;
  readonly currentThreadId?: ThreadId | null;
  readonly projectCwd: string | null;
  readonly pullRequestProjectId?: ProjectId | null;
  readonly pullRequestRepositoryIdentity?: RepositoryIdentity | null;
  readonly threadPullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  readonly selectedProviderStatus: ServerProvider | null;
  readonly hasThread: boolean;
  readonly hasCompactableConversation: boolean;
  readonly offersUsageLimits?: boolean;
  readonly enabled?: boolean;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onUsageLimits?: () => void;
  /** `/model` opens this picker instead of inserting text. */
  readonly onOpenModelPicker: () => void;
  /** `/wrapped` opens the Wrapped story instead of inserting text. */
  readonly onOpenWrapped?: () => void;
  readonly modelOptions?: ReadonlyArray<ModelOption>;
  readonly modelProviders?: ReadonlyArray<ServerProvider>;
  /** Arms a fresh session for the next message; absent where `/clear` is unavailable. */
  readonly onFreshSession?: () => void;
  /** Makes this thread or draft a captain; absent where `/captain` is unavailable. */
  readonly onBecomeCaptain?: (() => void) | undefined;
  readonly onForkLatest?: ForkLatest | undefined;
  readonly offersSideChat?: boolean;
  /** `/secret` opens the add-secret sheet, which inserts where the command was typed. */
  readonly onAddSecret?: (target: ComposerDraftInsertion) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [localSelection, setLocalSelection] = useState(() => ({
    ownerKey,
    ...composerSelectionAtEnd(draftMessage),
  }));
  // Thread mentions rank by recency as of when the composer mounted.
  const [now] = useState(() => Date.now());
  const insertedSelection = useComposerDraftSelection(ownerKey, draftMessage);
  const selection = resolveComposerMenuSelection({
    draftMessage,
    ownerKey,
    inserted: insertedSelection,
    local: localSelection,
  });
  const setSelection = (next: ComposerEditorSelection) =>
    setLocalSelection({ ownerKey, start: next.start, end: next.end });

  const skills = selectedProviderStatus
    ? resolveProviderSkillsForCwd(selectedProviderStatus, projectCwd)
    : [];
  const selectedProviderInstanceId = selectedProviderStatus?.instanceId;
  const refreshWorkspaceSnapshot = useAtomRefresh(
    environmentId && projectCwd && selectedProviderInstanceId
      ? providerWorkspaceSnapshotRefresh({
          environmentId,
          instanceId: selectedProviderInstanceId,
          cwd: projectCwd,
        })
      : idleWorkspaceSnapshotRefreshAtom,
  );
  // Every draft change rechecks a stale snapshot, including drafts written by
  // another surface (a prompt link) that never move the editor selection.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes the provider workspace snapshot atom whenever the draft text changes from any surface
  useEffect(() => {
    refreshWorkspaceSnapshot();
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Draft changes are the recheck signal.
    draftMessage,
    refreshWorkspaceSnapshot,
  ]);
  const onSelectionChange = (nextSelection: ComposerEditorSelection) => {
    setSelection(nextSelection);
  };

  // Held only while an `@` search is open, so other typing never renders again to store it.
  const [previousMenu, setPreviousMenu] = useState<{
    readonly ownerKey: string | null;
    readonly selectionEnd: number;
    readonly snapshot: ComposerTriggerSnapshot;
  } | null>(null);
  const previous = previousMenu?.ownerKey === ownerKey ? previousMenu : null;
  // React Native reports `onChangeText` before `onSelectionChange`; move the caret with edits made
  // at it and hold it until selection catches up, so a typed space keeps `@` open.
  const triggerCursor = (() => {
    if (previous === null || selection.end !== previous.selectionEnd) return selection.end;
    const { text, cursor, trigger: active } = previous.snapshot;
    if (text === draftMessage) return cursor;
    return text !== null && active !== null && draftMessage.endsWith(text.slice(cursor))
      ? cursor + draftMessage.length - text.length
      : selection.end;
  })();
  const pullRequestRepository = pullRequestRepositoryIdentity?.displayName ?? null;
  const pullRequestSigil = changeRequestSigil(pullRequestRepositoryIdentity?.provider);
  const detectedTrigger =
    !enabled || selection.start !== selection.end
      ? null
      : detectComposerMenuTrigger(
          draftMessage,
          triggerCursor,
          pullRequestSigil,
          previous?.snapshot ?? null,
        );
  const trigger =
    previous !== null && sameComposerTrigger(previous.snapshot.trigger, detectedTrigger)
      ? previous.snapshot.trigger
      : detectedTrigger;
  if (trigger?.kind !== "path") {
    if (previousMenu !== null) setPreviousMenu(null);
  } else if (
    previous === null ||
    previous.selectionEnd !== selection.end ||
    previous.snapshot.text !== draftMessage ||
    previous.snapshot.cursor !== triggerCursor ||
    previous.snapshot.trigger !== trigger
  ) {
    setPreviousMenu({
      ownerKey,
      selectionEnd: selection.end,
      snapshot: { text: draftMessage, cursor: triggerCursor, trigger },
    });
  }
  const pathQuery = trigger?.kind === "path" ? composerSearchQuery(trigger) : "";
  const pathSearch = useComposerPathSearch({
    environmentId,
    cwd: trigger?.kind === "path" ? projectCwd : null,
    query: trigger?.kind === "path" ? pathQuery : null,
  });
  // Mounts older settled threads matching the mention, here and on linked machines, which shells
  // may leave out.
  const threadSearch = useThreadSearch(
    trigger?.kind === "path" && environmentId ? [environmentId, ...linkedEnvironments.keys()] : [],
    pathQuery,
    { titlesOnly: true },
  );
  const pullRequestSearch = useComposerPullRequestSearch({
    environmentId,
    projectId: pullRequestProjectId,
    repository: pullRequestRepository,
    threadPullRequests,
    query: trigger?.kind === "pull-request" ? trigger.query : null,
  });

  const results = ((): ComposerCommandItem[] => {
    if (!trigger) return [];

    if (trigger.kind === "pull-request") {
      return pullRequestSearch.entries.map((entry) => ({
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
        label: `${changeRequestSigilForHost(entry.host, pullRequestSigil)}${entry.number}`,
        description: `${entry.isDraft ? gt({ context: "pull request state" })`Draft` : messages(PULL_REQUEST_STATE_LABELS[entry.state])} · ${
          entry.repository.toLowerCase() === pullRequestRepository?.toLowerCase()
            ? ""
            : `${entry.repository} · `
        }${entry.title}`,
      }));
    }

    if (trigger.kind === "slash-command") {
      const q = trigger.query.toLowerCase();
      const visibleSkills = getProviderSkillsForSlashMenu(skills, true);
      const commandItems = buildComposerSlashCommandItems(
        {
          query: q,
          atMessageStart: isTriggerAtPromptStart(draftMessage, trigger),
          hasThread,
          hasCompactableConversation,
          offersUsageLimits,
          offersFork: onForkLatest !== undefined,
          offersFreshSession: onFreshSession !== undefined,
          offersCaptain: onBecomeCaptain !== undefined,
          offersSideChat,
          offersSecret: onAddSecret !== undefined,
          offersWrapped: onOpenWrapped !== undefined,
          selectedProviderStatus: selectedProviderStatus
            ? {
                ...selectedProviderStatus,
                slashCommands: getProviderSlashCommandsForSlashMenu(
                  resolveProviderSlashCommandsForCwd(selectedProviderStatus, projectCwd),
                  visibleSkills,
                  selectedProviderStatus.driver,
                ),
              }
            : null,
        },
        messages,
      );

      const skillItems = visibleSkills
        .flatMap((skill) => {
          const score = scoreSlashSkillQuery(skill, q);
          return score === null ? [] : [{ skill, score }];
        })
        .sort((left, right) => left.score - right.score)
        .map(({ skill }) => ({
          id: `skill:${skill.name}`,
          type: "skill" as const,
          skill,
          label: `skill:${skill.name}`,
          description: skill.shortDescription ?? skill.description ?? "",
        }));

      return dedupeSlashMenuItems([...commandItems, ...skillItems]);
    }

    if (trigger.kind === "skill") {
      const enabledSkills = dedupeProviderSkillsByName(
        skills.filter(isProviderSkillUserInvocable),
      ).filter((skill) => draftMessage[trigger.rangeStart] !== ":" || providerSkillHasFile(skill));
      const normalizedQuery = providerSkillSearchText(
        normalizeSearchQuery(trigger.query, { trimLeadingPattern: /^\p{Sc}+/u }),
      );

      if (!normalizedQuery) {
        return enabledSkills.slice(0, 20).map((skill) => ({
          id: `skill:${skill.name}`,
          type: "skill" as const,
          skill,
          label: skill.displayName ?? skill.name,
          description: skill.shortDescription ?? skill.description ?? "",
        }));
      }

      const ranked: Array<{
        item: (typeof enabledSkills)[number];
        score: number;
        tieBreaker: string;
      }> = [];
      for (const skill of enabledSkills) {
        const displayLabel = providerSkillSearchText(skill.displayName ?? skill.name);
        const scores = [
          scoreQueryMatch({
            value: providerSkillSearchText(skill.name),
            query: normalizedQuery,
            exactBase: 0,
            prefixBase: 2,
            boundaryBase: 4,
            includesBase: 6,
            fuzzyBase: 100,
            boundaryMarkers: ["-", "_", "/"],
          }),
          scoreQueryMatch({
            value: displayLabel,
            query: normalizedQuery,
            exactBase: 1,
            prefixBase: 3,
            boundaryBase: 5,
            includesBase: 7,
            fuzzyBase: 110,
          }),
          scoreQueryMatch({
            value: providerSkillSearchText(skill.shortDescription),
            query: normalizedQuery,
            exactBase: 20,
            prefixBase: 22,
            boundaryBase: 24,
            includesBase: 26,
          }),
          scoreQueryMatch({
            value: providerSkillSearchText(skill.description),
            query: normalizedQuery,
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

      return ranked.map(({ item: skill }) => ({
        id: `skill:${skill.name}`,
        type: "skill" as const,
        skill,
        label: skill.displayName ?? skill.name,
        description: skill.shortDescription ?? skill.description ?? "",
      }));
    }

    if (trigger.kind === "path") {
      const threadItems = environmentId
        ? matchComposerThreadItems(
            {
              shells: threadShells,
              environmentId,
              linkedEnvironments,
              excludeThreadId: currentThreadId,
              query: pathQuery,
              now,
              threadOpens,
            },
            messages,
          )
        : [];
      const environmentItems = environmentId
        ? matchComposerEnvironmentItems(
            { environments, linkedEnvironments, environmentId, query: pathQuery },
            messages,
          )
        : [];
      const modelItems =
        modelOptions && modelProviders
          ? buildComposerModelItems(modelOptions, pathQuery, modelProviders)
          : [];
      return [
        ...threadItems,
        ...environmentItems,
        ...modelItems,
        ...(environmentId
          ? matchComposerProjectItems({ projects, environmentId, query: pathQuery }).map(
              (item) => ({ ...item, kind: "directory" as const }),
            )
          : []),
        ...pathSearch.entries.map((entry) => {
          const parts = entry.path.normalize("NFC").split("/");
          return {
            id: `path:${entry.path}`,
            type: "path" as const,
            path: projectPanelPath(entry.path),
            kind: entry.kind,
            label: parts[parts.length - 1] ?? entry.path,
            description: parts.length > 1 ? parts.slice(0, -1).join("/") : "",
          };
        }),
      ];
    }

    return [];
  })();
  const { items, trigger: settledTrigger } = settleComposerSearch({
    trigger,
    results,
    // Found threads reach `threadShells` only by the time their search has settled.
    isPending:
      pathSearch.isPending ||
      threadSearch.isPending ||
      (threadSearch.query !== "" && !threadSearch.isSettled),
  });
  if (settledTrigger !== trigger) {
    setPreviousMenu(
      settledTrigger && {
        ownerKey,
        selectionEnd: selection.end,
        snapshot: { text: draftMessage, cursor: triggerCursor, trigger: settledTrigger },
      },
    );
  }

  const insertSkillText = useStableCallback(
    (input: {
      ownerKey: string;
      workspaceKey: string;
      prompt: string;
      trigger: ComposerTrigger;
      instructions: string | null;
    }) => {
      if (
        ownerKey !== input.ownerKey ||
        input.workspaceKey !== `${environmentId}:${projectCwd}` ||
        draftMessage !== input.prompt ||
        getComposerDraftSnapshot(input.ownerKey).text !== input.prompt ||
        selection.start !== input.trigger.rangeEnd ||
        selection.end !== input.trigger.rangeEnd
      )
        return;
      if (input.instructions === null) {
        Dialog.alert(
          gt`Couldn't insert skill instructions. Choose a complete, readable local skill file.`,
        );
        return;
      }
      const next = replaceTextRange(
        input.prompt,
        input.trigger.rangeStart,
        input.trigger.rangeEnd,
        `${input.instructions}\n`,
      );
      if (!assistantCitationDraftWithinLimit(next.text)) {
        Dialog.alert(
          gt`These skill instructions would make the message too long to send. Shorten the draft or choose a shorter skill.`,
        );
        return;
      }
      setSelection({ start: next.cursor, end: next.cursor });
      onChangeDraftMessage(next.text);
    },
  );
  const onSelect = (item: ComposerCommandItem, live?: ComposerDraftInsertion) => {
    if (!trigger) return;
    const text = live?.text ?? draftMessage;
    let active = trigger;
    if (live && text !== draftMessage) {
      // A native flush can move the caret to another command. Follow the original token only.
      const { rangeStart, rangeEnd } = trigger;
      const prefix = text.startsWith(draftMessage.slice(0, rangeEnd));
      const suffix = text.endsWith(draftMessage.slice(rangeStart));
      // Repeated text can leave two plausible copies. Don't run a command on a guess.
      if (prefix === suffix) return;
      const offset = prefix ? 0 : text.length - draftMessage.length;
      const end = rangeEnd + offset;
      const extended = /\S/u.test(text[end] ?? "") && text[end] !== draftMessage[rangeEnd];
      if (extended && live.end <= end) return;
      const mapped = detectComposerMenuTrigger(text, extended ? live.end : end, pullRequestSigil, {
        text: null,
        cursor: end,
        trigger: { ...trigger, rangeStart: rangeStart + offset, rangeEnd: end },
      });
      if (!mapped || mapped.kind !== trigger.kind || mapped.rangeStart !== rangeStart + offset)
        return;
      active = mapped;
      if (
        (item.type === "provider-slash-command" ||
          (item.type === "slash-command" && !isInlineComposerCommand(item.command))) &&
        !isTriggerAtPromptStart(text, active)
      )
        return;
    }
    if (item.type === "skill" && text[active.rangeStart] === ":") {
      if (!environmentId || !projectCwd || !ownerKey) return;
      if (appAtomRegistry.get(composerContextImportsAtom)[ownerKey]) return;
      const operation = startComposerDraftOperation(ownerKey);
      const skillTrigger = active;
      setComposerContextImporting(ownerKey, true);
      void settleAsyncResult(() =>
        Effect.runPromiseExit(
          awaitAtomResult(
            appAtomRegistry,
            projectEnvironment.readFile({
              environmentId,
              input: { cwd: projectCwd, relativePath: item.skill.path },
            }),
            { refresh: true },
          ).pipe(Effect.timeout("15 seconds")),
          { signal: operation.signal },
        ),
      )
        .then((result) => {
          if (operation.signal.aborted) return;
          insertSkillText({
            ownerKey,
            workspaceKey: `${environmentId}:${projectCwd}`,
            prompt: text,
            trigger: skillTrigger,
            instructions:
              result._tag === "Success" ? providerSkillInstructions(result.value) : null,
          });
        })
        .finally(() => {
          operation.finish();
          setComposerContextImporting(ownerKey, false);
        });
      return;
    }
    if (item.type === "environment") {
      if (!ownerKey || active.kind !== "path") return;
      const record = environmentComposerContext(item.environmentId, item.label);
      const existing = getComposerDraftSnapshot(ownerKey).context?.records ?? [];
      const alreadyAttached = existing.some((entry) => entry.contextId === record.contextId);
      if (!alreadyAttached && existing.length >= COMPOSER_CONTEXT_MAX_RECORDS) {
        Dialog.alert(
          gt`Too many context items`,
          gt`Remove some context from the draft and try again.`,
        );
        return;
      }
      const result = replaceTextRange(
        text,
        active.rangeStart,
        active.rangeEnd,
        `${formatComposerContextReference(record)} `,
      );
      onChangeDraftMessage(result.text);
      if (!alreadyAttached) {
        const draft = getComposerDraftSnapshot(ownerKey);
        setComposerDraftContext(ownerKey, {
          version: 1,
          records: [...(draft.context?.records ?? []), record],
        });
      }
      setSelection({ start: result.cursor, end: result.cursor });
      return;
    }
    if (item.type === "thread") {
      if (!ownerKey || active.kind !== "path") return;
      const shell = threadShells.find(
        (candidate) =>
          candidate.environmentId === item.thread.environmentId &&
          candidate.id === item.thread.threadId,
      );
      if (!shell) return;
      const record = threadContextRecord(item.thread, shell.title);
      const existing = getComposerDraftSnapshot(ownerKey).context?.records ?? [];
      const alreadyAttached = existing.some((entry) => entry.contextId === record.contextId);
      if (!alreadyAttached && existing.length >= COMPOSER_CONTEXT_MAX_RECORDS) {
        Dialog.alert(
          gt`Too many context items`,
          gt`Remove some context from the draft and try again.`,
        );
        return;
      }
      const result = replaceTextRange(
        text,
        active.rangeStart,
        active.rangeEnd,
        `${formatComposerContextReference(record)} `,
      );
      onChangeDraftMessage(result.text);
      if (!alreadyAttached) {
        const draft = getComposerDraftSnapshot(ownerKey);
        setComposerDraftContext(ownerKey, {
          version: 1,
          records: [...(draft.context?.records ?? []), record],
        });
      }
      setSelection({ start: result.cursor, end: result.cursor });
      return;
    }
    if (item.type === "pull-request") {
      if (
        !ownerKey ||
        active.kind !== "pull-request" ||
        !items.some((candidate) => candidate.id === item.id)
      )
        return;
      const record = {
        ...pullRequestComposerContext(item.pullRequest, uuidv4()),
        label: item.label,
      };
      if (
        (getComposerDraftSnapshot(ownerKey).context?.records.length ?? 0) >=
        COMPOSER_CONTEXT_MAX_RECORDS
      ) {
        Dialog.alert(
          gt`Too many context items`,
          gt`Remove some context from the draft and try again.`,
        );
        return;
      }
      const result = replaceTextRange(
        text,
        active.rangeStart,
        active.rangeEnd,
        `${formatComposerContextReference(record)} `,
      );
      onChangeDraftMessage(result.text);
      const draft = getComposerDraftSnapshot(ownerKey);
      setComposerDraftContext(ownerKey, {
        version: 1,
        records: [...(draft.context?.records ?? []), record],
      });
      setSelection({ start: result.cursor, end: result.cursor });
      return;
    }

    const clearTrigger = () => {
      const cleared = replaceTextRange(text, active.rangeStart, active.rangeEnd, "");
      setSelection({ start: cleared.cursor, end: cleared.cursor });
      onChangeDraftMessage(cleared.text);
      return true;
    };
    if (item.type === "slash-command" && item.command === "model") {
      clearTrigger();
      onOpenModelPicker();
      return;
    }
    if (item.type === "slash-command" && item.command === "wrapped" && onOpenWrapped) {
      clearTrigger();
      onOpenWrapped();
      return;
    }
    if (item.type === "slash-command" && item.command === "secret" && onAddSecret) {
      const cleared = replaceTextRange(text, active.rangeStart, active.rangeEnd, "");
      setSelection({ start: cleared.cursor, end: cleared.cursor });
      onChangeDraftMessage(cleared.text);
      onAddSecret({ text: cleared.text, start: cleared.cursor, end: cleared.cursor });
      return;
    }
    if (item.type === "slash-command" && item.command === "fork" && onForkLatest) {
      // Sending /fork refuses a draft with attachments or context; the menu matches it.
      void onForkLatest(() => {
        if (!ownerKey) return false;
        const draft = getComposerDraftSnapshot(ownerKey);
        return (
          draft.text === text &&
          draft.attachments.length === 0 &&
          draft.context === undefined &&
          !appAtomRegistry.get(composerContextImportsAtom)[ownerKey] &&
          clearTrigger()
        );
      });
      return;
    }
    if (item.type === "slash-command" && item.command === "clear" && onFreshSession) {
      clearTrigger();
      onFreshSession();
      return;
    }
    if (item.type === "slash-command" && item.command === "captain" && onBecomeCaptain) {
      clearTrigger();
      onBecomeCaptain();
      return;
    }
    if (
      item.type === "provider-slash-command" &&
      item.command.name === USAGE_LIMITS_COMMAND.name &&
      onUsageLimits
    ) {
      clearTrigger();
      onUsageLimits();
      return;
    }

    const result = resolveComposerCommandSelection({ draftMessage: text, trigger: active, item });
    setSelection({ start: result.cursor, end: result.cursor });
    onChangeDraftMessage(result.text);
  };

  return {
    selection,
    onSelectionChange,
    trigger,
    items,
    skills,
    isLoading:
      trigger?.kind === "pull-request" ? pullRequestSearch.isPending : pathSearch.isPending,
    error:
      trigger?.kind === "pull-request"
        ? pullRequestProjectId === null || pullRequestRepository === null
          ? gt`Pull requests are unavailable for this project.`
          : pullRequestSearch.error
        : null,
    onSelect,
  };
}
