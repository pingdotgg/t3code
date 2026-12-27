import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { msg, useGT, useMessages } from "gt-react";
import {
  legacyThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  formatComposerThreadDescription,
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
} from "@t3tools/client-runtime/composerThreadItems";
import {
  composerSearchQuery,
  settleComposerSearch,
} from "@t3tools/client-runtime/composer-editor/trigger-continuation";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { EnvironmentId, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestListInput } from "@t3tools/contracts/pullRequest";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  composerPullRequestsFromLinks,
  filterComposerPullRequestMatches,
  withLinkedComposerPullRequestsFirst,
} from "@t3tools/shared/composerPullRequestMatches";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { matchesPullRequestQuery } from "@t3tools/shared/pullRequestComposerTrigger";

import type { ComposerTrigger } from "../../composer-logic";
import type { DraftId } from "../../composerDraftStore";
import { basenameOfPath } from "../../pierre-icons";
import {
  dedupeSlashMenuItems,
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
} from "@t3tools/client-runtime/providerSkills";
import { searchProviderSkills } from "../../providerSkillSearch";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import {
  useEnvironmentIdentities,
  useEnvironmentMachines,
  useEnvironments,
} from "~/state/environments";
import { offersLinkedEnvironmentsAtom } from "~/state/peerLinks";
import { sandboxEnvironment, useSandboxHostEnvironmentId } from "~/state/sandbox";
import { selectSandboxControlPlaneUrl } from "~/state/sandboxControlPlane";
import { environmentPresentations } from "~/state/presentation";
import { useClientSettings } from "~/hooks/useSettings";
import { SBX_SESSION_ENVIRONMENT_PREFIX } from "../../lib/sharedThreadContextBridge.logic";
import {
  pullRequestEnvironment,
  usePullRequestList,
  type EnvironmentQueryTarget,
} from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useComposerPathSearch, useDebouncedValue, useThreadSearch } from "~/state/queries";
import { rankPullRequestMatches } from "../pullRequest/pullRequestList.logic";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { matchComposerModelItems } from "./composerModelMentions";
import type { ModelEsque } from "./providerIconUtils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  searchSlashCommandItems,
  slashCommandItemsForPromptPosition,
} from "./composerSlashCommandSearch";
import { threadOpens } from "~/state/threadOpens";

const COMPOSER_PULL_REQUEST_LIST_LIMIT = 99;
const COMPOSER_PULL_REQUEST_RESULT_LIMIT = 12;
// React Compiler will not cache `items` around inline gt`` calls, which re-rendered every row per keypress.
const MODEL_COMMAND_DESCRIPTION = msg("Switch response model for this thread");
const SECRET_COMMAND_DESCRIPTION = msg("Add a key or password, kept out of chat");
const SIDE_COMMAND_DESCRIPTION = msg("Ask a side question in a new side chat");
const BTW_COMMAND_DESCRIPTION = msg("Same as /side");
const FORK_COMMAND_DESCRIPTION = msg("Fork from the last response");
const CLEAR_COMMAND_DESCRIPTION = msg("Start a fresh session; earlier messages stay visible");
const WRAPPED_COMMAND_DESCRIPTION = msg("Open your S3 Code Wrapped 2026");
const EMPTY_PULL_REQUEST_LIST_TARGETS: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>> =
  [];

/** Builds the @, /, $ and # suggestion lists, running the searches each trigger needs. */
export function useComposerMenuItems({
  composerTrigger,
  environmentId,
  linkedEnvironments,
  threadReferenceEnvironments,
  gitCwd,
  activeThreadId,
  pullRequestProjectId,
  pullRequestRepository,
  threadPullRequests,
  sideChatAvailable,
  sideChatDisabledReason,
  freshSessionAvailable,
  deleteThreadAvailable,
  forkAvailable,
  secretAvailable,
  compactSlashCommandAvailable,
  slashCommandAtPromptStart,
  selectedProvider,
  selectedProviderSkills,
  selectedProviderSlashCommands,
  showSkillsInSlashMenu,
  workspaceSkillsScanning,
  questionAttachmentTarget,
  modelMentions,
}: {
  readonly composerTrigger: ComposerTrigger | null;
  readonly environmentId: EnvironmentId;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly threadReferenceEnvironments?: ReadonlyMap<EnvironmentId, string>;
  readonly gitCwd: string | null;
  readonly activeThreadId: ThreadId | null;
  readonly pullRequestProjectId: ProjectId | null;
  readonly pullRequestRepository: string | null;
  readonly threadPullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly sideChatAvailable: boolean;
  readonly sideChatDisabledReason: string | null;
  readonly freshSessionAvailable: boolean;
  readonly deleteThreadAvailable: boolean;
  readonly forkAvailable: boolean;
  readonly secretAvailable: boolean;
  readonly compactSlashCommandAvailable: boolean;
  readonly slashCommandAtPromptStart: boolean;
  readonly selectedProvider: ProviderDriverKind;
  readonly selectedProviderSkills: ServerProvider["skills"];
  readonly selectedProviderSlashCommands: ServerProvider["slashCommands"];
  readonly showSkillsInSlashMenu: boolean;
  readonly workspaceSkillsScanning: boolean;
  readonly questionAttachmentTarget: DraftId | null;
  readonly modelMentions: {
    readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
    readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  };
}) {
  const gt = useGT();
  const messages = useMessages();
  // Thread mentions rank by recency as of when the composer mounted.
  const [now] = useState(() => Date.now());
  const composerTriggerKind = composerTrigger?.kind ?? null;
  const pathTriggerQuery =
    composerTrigger?.kind === "path" ? composerSearchQuery(composerTrigger) : "";
  const pullRequestTriggerQuery =
    composerTrigger?.kind === "pull-request" ? composerTrigger.query : "";
  const pullRequestTextQuery =
    composerTriggerKind === "pull-request" &&
    pullRequestTriggerQuery.length > 0 &&
    !/^\d+$/u.test(pullRequestTriggerQuery)
      ? pullRequestTriggerQuery
      : null;
  const debouncedPullRequestTextQuery = useDebouncedValue(pullRequestTextQuery, 180);
  const settledPullRequestTextQuery =
    pullRequestTextQuery === debouncedPullRequestTextQuery ? pullRequestTextQuery : null;
  const isPathTrigger = composerTriggerKind === "path";
  const environmentThreadShells = useVisibleThreadShells(isPathTrigger);
  const projects = useProjects();
  const { environments: liveEnvironments } = useEnvironments();
  const effectiveThreadReferenceEnvironments = threadReferenceEnvironments ?? linkedEnvironments;
  const connectedEnvironmentIds = new Set(
    liveEnvironments
      .filter((env) => env.connection.phase === "connected")
      .map((env) => env.environmentId),
  );
  // Searches titles and message bodies across this environment and connected peers.
  const threadSearch = useThreadSearch(
    isPathTrigger
      ? [environmentId, ...effectiveThreadReferenceEnvironments.keys()].filter(
          (id) => id === environmentId || connectedEnvironmentIds.has(id),
        )
      : [],
    pathTriggerQuery,
  );
  const serverConfigs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const sandboxHostEnvironmentId = useSandboxHostEnvironmentId();
  const sandboxControlPlaneUrl = useClientSettings((settings) =>
    selectSandboxControlPlaneUrl(settings),
  );
  const sbxSessionsQueryEnvId = (() => {
    if (!isPathTrigger) return null;
    if (
      connectedEnvironmentIds.has(environmentId) &&
      serverConfigs.get(environmentId)?.sharedSessions?.enabled === true
    ) {
      return environmentId;
    }
    for (const env of liveEnvironments) {
      if (
        env.connection.phase === "connected" &&
        env.serverConfig?.sharedSessions?.enabled === true
      ) {
        return env.environmentId;
      }
    }
    if (sandboxControlPlaneUrl.length > 0) {
      if (
        sandboxHostEnvironmentId !== null &&
        connectedEnvironmentIds.has(sandboxHostEnvironmentId)
      ) {
        return sandboxHostEnvironmentId;
      }
      if (connectedEnvironmentIds.has(environmentId)) {
        return environmentId;
      }
    }
    return null;
  })();
  const trimmedPathQuery = pathTriggerQuery.trim();
  const debouncedSbxSessionQuery = useDebouncedValue(
    isPathTrigger && trimmedPathQuery.length > 0 ? trimmedPathQuery : null,
    200,
  );
  const sbxSessionSearch = useEnvironmentQuery(
    sbxSessionsQueryEnvId !== null && debouncedSbxSessionQuery !== null
      ? sandboxEnvironment.searchSessions({
          environmentId: sbxSessionsQueryEnvId,
          input: {
            query: debouncedSbxSessionQuery,
            limit: 10,
            harness: "t3",
            ...(sbxSessionsQueryEnvId === environmentId && gitCwd ? { projectCwd: gitCwd } : {}),
          },
        })
      : null,
  );
  // The user's machines feed `@` machine matches; the catalog summary is cheap and stable.
  const environmentIdentities = useEnvironmentIdentities();
  const environmentMachines = useEnvironmentMachines();
  const offersMachines = useAtomValue(offersLinkedEnvironmentsAtom(environmentId));
  const workspaceEntries = useComposerPathSearch(
    {
      environmentId,
      cwd: isPathTrigger ? gitCwd : null,
      query: isPathTrigger ? pathTriggerQuery : null,
    },
    messages,
  );

  const pullRequestListTargets =
    composerTriggerKind !== "pull-request" ||
    pullRequestProjectId === null ||
    (pullRequestTextQuery !== null && settledPullRequestTextQuery === null)
      ? EMPTY_PULL_REQUEST_LIST_TARGETS
      : [
          {
            environmentId,
            input: {
              state: "all" as const,
              projectId: pullRequestProjectId,
              limit: COMPOSER_PULL_REQUEST_LIST_LIMIT,
              ...(settledPullRequestTextQuery === null
                ? {}
                : { query: settledPullRequestTextQuery }),
            },
          },
        ];
  const pullRequestLookup = usePullRequestList(pullRequestListTargets);
  const pullRequestTriggerNumber = (() => {
    if (composerTrigger?.kind !== "pull-request" || composerTrigger.query.length === 0) {
      return null;
    }
    const number = Number(composerTrigger.query);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  })();
  const debouncedPullRequestNumber = useDebouncedValue(pullRequestTriggerNumber, 180);
  const settledPullRequestNumber =
    pullRequestTriggerNumber === debouncedPullRequestNumber ? pullRequestTriggerNumber : null;
  const recentHasExactPullRequest =
    settledPullRequestNumber !== null &&
    pullRequestLookup.data?.entries.some(
      (entry) =>
        entry.projectId === pullRequestProjectId &&
        entry.repository.trim().toLowerCase() === pullRequestRepository?.trim().toLowerCase() &&
        entry.number === settledPullRequestNumber,
    ) === true;
  const exactPullRequestLookup = useEnvironmentQuery(
    settledPullRequestNumber === null ||
      pullRequestProjectId === null ||
      pullRequestRepository === null ||
      recentHasExactPullRequest
      ? null
      : pullRequestEnvironment.detail({
          environmentId,
          input: {
            projectId: pullRequestProjectId,
            repository: pullRequestRepository,
            number: settledPullRequestNumber,
          },
        }),
  );

  const linkedPullRequests =
    pullRequestProjectId === null
      ? []
      : composerPullRequestsFromLinks(threadPullRequests ?? [], pullRequestProjectId);

  const mentionableEnvironments = environmentIdentities.map((identity) => ({
    ...identity,
    machine: environmentMachines.get(identity.environmentId) ?? ("server" as const),
  }));

  const results = ((): ComposerCommandItem[] => {
    if (!composerTrigger) return [];
    if (composerTrigger.kind === "path") {
      const titleThreadItems = matchComposerThreadItems(
        {
          shells: environmentThreadShells,
          environmentId,
          linkedEnvironments: effectiveThreadReferenceEnvironments,
          excludeThreadId: activeThreadId,
          query: pathTriggerQuery,
          now,
          threadOpens,
        },
        messages,
      );
      const seenThreadKeys = new Set(
        titleThreadItems.map((item) => `${item.thread.environmentId}:${item.thread.threadId}`),
      );
      const seenThreadIds = new Set(titleThreadItems.map((item) => item.thread.threadId));
      const shellByKey = new Map<string, (typeof environmentThreadShells)[number]>(
        environmentThreadShells.map((shell) => [`${shell.environmentId}:${shell.id}`, shell]),
      );
      const contentThreadItems: Array<Extract<ComposerCommandItem, { type: "thread" }>> = [];
      if (trimmedPathQuery.length > 0 && threadSearch.matches.length > 0) {
        for (const match of threadSearch.matches) {
          const key = `${match.environmentId}:${match.threadId}`;
          if (seenThreadKeys.has(key)) continue;
          const shell = shellByKey.get(key);
          if (!shell) continue;
          if (shell.environmentId === environmentId && shell.id === activeThreadId) continue;
          if (shell.archivedAt !== null) continue;
          const isOwnSideChat =
            shell.lineage.sideChat === true &&
            shell.environmentId === environmentId &&
            shell.lineage.parentThreadId === activeThreadId &&
            shell.latestUserMessageAt !== null;
          if (!isListedThreadLineage(shell.lineage) && !isOwnSideChat) continue;
          seenThreadKeys.add(key);
          seenThreadIds.add(shell.id);
          const machine =
            shell.environmentId === environmentId
              ? undefined
              : effectiveThreadReferenceEnvironments.get(shell.environmentId);
          const baseLabel = formatComposerThreadDescription({ isOwnSideChat, machine }, messages);
          const snippet = match.snippet.replace(/\s+/g, " ").trim();
          contentThreadItems.push({
            id: `thread:${shell.environmentId}:${shell.id}`,
            type: "thread",
            thread: { environmentId: shell.environmentId, threadId: shell.id },
            label: shell.title,
            description: snippet ? `${baseLabel} · ${snippet}` : baseLabel,
          });
          if (contentThreadItems.length >= 8) break;
        }
      }
      const shellByThreadId = new Map<ThreadId, (typeof environmentThreadShells)[number]>();
      for (const shell of environmentThreadShells) {
        if (shell.archivedAt !== null) continue;
        if (!shellByThreadId.has(shell.id)) {
          shellByThreadId.set(shell.id, shell);
        }
      }
      const storedSessionItems: Array<Extract<ComposerCommandItem, { type: "thread" }>> = [];
      if (trimmedPathQuery.length > 0 && sbxSessionSearch.data?.enabled === true) {
        for (const session of sbxSessionSearch.data.sessions) {
          const threadId = ThreadId.make(session.id);
          if (activeThreadId !== null && threadId === activeThreadId) continue;
          if (seenThreadIds.has(threadId)) continue;
          seenThreadIds.add(threadId);
          const matchedShell = shellByThreadId.get(threadId);
          const usableShell =
            matchedShell &&
            (matchedShell.environmentId === environmentId ||
              effectiveThreadReferenceEnvironments.has(matchedShell.environmentId))
              ? matchedShell
              : undefined;
          const targetEnvironmentId = usableShell
            ? usableShell.environmentId
            : EnvironmentId.make(`${SBX_SESSION_ENVIRONMENT_PREFIX}${session.sandbox || "store"}`);
          const machine = usableShell
            ? usableShell.environmentId === environmentId
              ? undefined
              : effectiveThreadReferenceEnvironments.get(usableShell.environmentId)
            : undefined;
          const baseLabel = usableShell
            ? formatComposerThreadDescription(
                {
                  isOwnSideChat:
                    usableShell.lineage.sideChat === true &&
                    usableShell.environmentId === environmentId &&
                    usableShell.lineage.parentThreadId === activeThreadId &&
                    usableShell.latestUserMessageAt !== null,
                  machine,
                },
                messages,
              )
            : session.harness && session.harness !== "t3"
              ? `${session.harness} session`
              : "Stored session";
          const details = [
            baseLabel,
            !usableShell && session.sandbox ? session.sandbox : null,
            session.snippet ? session.snippet.replace(/\s+/g, " ").trim() : null,
          ].filter((part): part is string => Boolean(part));
          storedSessionItems.push({
            id: `sbx-session:${session.sandbox}:${session.harness}:${session.id}`,
            type: "thread",
            thread: { environmentId: targetEnvironmentId, threadId },
            label: usableShell?.title ?? session.title,
            description: details.join(" · "),
          });
        }
      }
      return [
        ...titleThreadItems,
        ...contentThreadItems,
        ...storedSessionItems,
        // An answer to an agent's question carries thread links, not machines.
        ...(questionAttachmentTarget === null && offersMachines
          ? matchComposerEnvironmentItems(
              {
                environments: mentionableEnvironments,
                linkedEnvironments,
                environmentId,
                query: pathTriggerQuery,
              },
              messages,
            )
          : []),
        ...matchComposerModelItems({
          instanceEntries: modelMentions.instanceEntries,
          modelOptionsByInstance: modelMentions.modelOptionsByInstance,
          query: pathTriggerQuery,
        }),
        ...matchComposerProjectItems({
          projects,
          environmentId,
          query: pathTriggerQuery,
        }).map((item) => ({
          ...item,
          pathKind: "directory" as const,
          searchTarget: { environmentId, cwd: gitCwd, query: pathTriggerQuery.trim() },
        })),
        ...workspaceEntries.entries.map((entry) => ({
          id: `path:${entry.kind}:${entry.path}`,
          type: "path" as const,
          path: projectPanelPath(entry.path),
          pathKind: entry.kind,
          searchTarget: workspaceEntries.searchedTarget,
          label: basenameOfPath(entry.path).normalize("NFC"),
          description: entry.path
            .slice(0, Math.max(0, entry.path.lastIndexOf("/")))
            .normalize("NFC"),
        })),
      ];
    }
    if (composerTrigger.kind === "slash-command") {
      const builtInSlashCommandItems = [
        {
          id: "slash:model",
          type: "slash-command",
          command: "model",
          label: "/model",
          description: messages(MODEL_COMMAND_DESCRIPTION),
        },
        {
          id: "slash:wrapped",
          type: "slash-command",
          command: "wrapped",
          label: "/wrapped",
          description: messages(WRAPPED_COMMAND_DESCRIPTION),
        },
        ...(secretAvailable
          ? ([
              {
                id: "slash:secret",
                type: "slash-command",
                command: "secret",
                label: "/secret",
                description: messages(SECRET_COMMAND_DESCRIPTION),
              },
            ] as const)
          : []),
        ...(sideChatAvailable
          ? ([
              {
                id: "slash:side",
                type: "slash-command",
                command: "side",
                label: "/side",
                description: sideChatDisabledReason ?? messages(SIDE_COMMAND_DESCRIPTION),
              },
              {
                id: "slash:btw",
                type: "slash-command",
                command: "btw",
                label: "/btw",
                description: sideChatDisabledReason ?? messages(BTW_COMMAND_DESCRIPTION),
              },
            ] as const)
          : []),
        ...(forkAvailable
          ? ([
              {
                id: "slash:fork",
                type: "slash-command",
                command: "fork",
                label: "/fork",
                description: messages(FORK_COMMAND_DESCRIPTION),
              },
            ] as const)
          : []),
        ...(freshSessionAvailable
          ? ([
              {
                id: "slash:clear",
                type: "slash-command",
                command: "clear",
                label: "/clear",
                description: messages(CLEAR_COMMAND_DESCRIPTION),
              },
            ] as const)
          : []),
        ...(deleteThreadAvailable
          ? ([
              {
                id: "slash:seppuku",
                type: "slash-command",
                command: "seppuku",
                label: "/seppuku",
                description: gt`Delete this thread`,
              },
            ] as const)
          : []),
      ] satisfies ReadonlyArray<Extract<ComposerCommandItem, { type: "slash-command" }>>;
      const slashMenuSkills = getProviderSkillsForSlashMenu(
        selectedProviderSkills,
        showSkillsInSlashMenu,
      );
      const providerSlashCommandItems = getProviderSlashCommandsForSlashMenu(
        selectedProviderSlashCommands,
        selectedProviderSkills,
        selectedProvider,
        showSkillsInSlashMenu,
      ).map((command) => ({
        id: `provider-slash-command:${selectedProvider}:${command.name}`,
        type: "provider-slash-command" as const,
        provider: selectedProvider,
        command,
        label: `/${command.name}`,
        description: command.description ?? command.input?.hint ?? gt`Run provider command`,
      }));
      const query = composerTrigger.query.trim().toLowerCase();
      const skillItems = slashMenuSkills.map((skill) => ({
        id: `skill:${selectedProvider}:${skill.name}`,
        type: "skill" as const,
        provider: selectedProvider,
        skill,
        label: `/skill:${skill.name}`,
        description:
          skill.shortDescription ??
          skill.description ??
          (skill.scope ? gt`${{ scope: skill.scope }} skill` : ""),
      }));
      // T3's `/clear` replaces the provider's, which would clear a session T3 still treats as live.
      const visibleProviderSlashCommandItems = providerSlashCommandItems.filter(
        (item) =>
          (item.command.name !== "compact" || compactSlashCommandAvailable) &&
          item.command.name !== "fork" &&
          (item.command.name !== "clear" || !freshSessionAvailable) &&
          (item.command.name !== "seppuku" || !deleteThreadAvailable),
      );
      const slashCommandItems = slashCommandItemsForPromptPosition(
        [...builtInSlashCommandItems, ...visibleProviderSlashCommandItems, ...skillItems],
        slashCommandAtPromptStart,
      );
      return dedupeSlashMenuItems(searchSlashCommandItems(slashCommandItems, query));
    }
    if (composerTrigger.kind === "skill") {
      return searchProviderSkills(selectedProviderSkills, composerTrigger.query).map((skill) => ({
        id: `skill:${selectedProvider}:${skill.name}`,
        type: "skill" as const,
        provider: selectedProvider,
        skill,
        label: formatProviderSkillDisplayName(skill),
        description:
          skill.shortDescription ??
          skill.description ??
          (skill.scope ? gt`${{ scope: skill.scope }} skill` : gt`Run provider skill`),
      }));
    }
    if (
      composerTrigger.kind === "pull-request" &&
      pullRequestProjectId !== null &&
      pullRequestRepository !== null
    ) {
      const exactPullRequest =
        exactPullRequestLookup.data?.number === pullRequestTriggerNumber
          ? [
              {
                ...exactPullRequestLookup.data,
                // Only the host: the URL's full repository path would not match the project's selector.
                host: legacyThreadPullRequestKey(exactPullRequestLookup.data).host,
              },
            ]
          : [];
      const matches = /^\d*$/u.test(composerTrigger.query)
        ? filterComposerPullRequestMatches({
            keyOf: threadPullRequestKeyOf,
            entries: [...exactPullRequest, ...(pullRequestLookup.data?.entries ?? [])],
            linked: linkedPullRequests,
            projectId: pullRequestProjectId,
            repository: pullRequestRepository,
            query: composerTrigger.query,
            limit: COMPOSER_PULL_REQUEST_RESULT_LIMIT,
          })
        : withLinkedComposerPullRequestsFirst({
            keyOf: threadPullRequestKeyOf,
            matches: rankPullRequestMatches(
              (pullRequestLookup.data?.entries ?? []).filter((entry) => {
                if (
                  entry.projectId !== pullRequestProjectId ||
                  entry.repository.trim().toLowerCase() !==
                    pullRequestRepository.trim().toLowerCase()
                ) {
                  return false;
                }
                const provider = pullRequestLookup.data?.providers.find(
                  (candidate) => candidate.host === entry.host,
                );
                return (
                  provider?.searchesOnHost === true ||
                  matchesPullRequestQuery(entry, composerTrigger.query)
                );
              }),
              composerTrigger.query,
            ),
            linked: linkedPullRequests,
            query: composerTrigger.query,
            limit: COMPOSER_PULL_REQUEST_RESULT_LIMIT,
          });
      return matches.map((pullRequest) => ({
        id: `pull-request:${pullRequest.projectId}:${threadPullRequestKeyOf(pullRequest)}`,
        type: "pull-request",
        pullRequest: {
          number: pullRequest.number,
          title: pullRequest.title,
          url: pullRequest.url,
          headBranch: pullRequest.headBranch,
          baseBranch: pullRequest.baseBranch,
          state: pullRequest.state,
          isDraft: pullRequest.isDraft,
        },
        label: `#${pullRequest.number}`,
        description:
          pullRequest.repository.trim().toLowerCase() === pullRequestRepository.trim().toLowerCase()
            ? pullRequest.title
            : `${pullRequest.repository} · ${pullRequest.title}`,
      }));
    }
    return [];
  })();
  const { items, trigger: settledTrigger } = settleComposerSearch({
    trigger: composerTrigger,
    results,
    isPending: workspaceEntries.isPending || threadSearch.isPending,
  });
  const isLoading =
    (composerTriggerKind === "path" &&
      (workspaceEntries.isPending || threadSearch.isPending || sbxSessionSearch.isPending)) ||
    ((composerTriggerKind === "skill" || composerTriggerKind === "slash-command") &&
      workspaceSkillsScanning) ||
    (composerTriggerKind === "pull-request" &&
      pullRequestProjectId !== null &&
      pullRequestRepository !== null &&
      (pullRequestLookup.isPending ||
        pullRequestTextQuery !== debouncedPullRequestTextQuery ||
        pullRequestTriggerNumber !== debouncedPullRequestNumber ||
        exactPullRequestLookup.isPending));
  const emptyState = (() => {
    if (composerTriggerKind === "skill") {
      return gt`No skills found. Try / to browse provider commands.`;
    }
    if (composerTriggerKind === "pull-request") {
      if (pullRequestProjectId === null || pullRequestRepository === null) {
        return gt`Pull requests are not available for this project.`;
      }
      if (
        pullRequestLookup.error !== null ||
        pullRequestLookup.data?.errors.some((error) => error.projectId === pullRequestProjectId)
      ) {
        return gt`Pull requests could not be read for this project.`;
      }
      return composerTrigger?.query
        ? gt`No pull request matches ${{ query: composerTrigger.query }}.`
        : gt`No pull requests found in this repository.`;
    }
    return composerTriggerKind === "path"
      ? gt`No matching files or folders.`
      : gt`No matching command.`;
  })();

  return { items, settledTrigger, isLoading, emptyState };
}
