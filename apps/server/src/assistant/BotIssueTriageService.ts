/**
 * Read-only pre-triage for newly opened or assigned tracker issues: a watermark snapshot that never
 * back-fills, plus three summary lines and four local actions. It writes no tracker, code, or PR.
 *
 * @module assistant/BotIssueTriageService
 */
import {
  CommandId,
  IsoDateTime,
  MessageId,
  type BotRouterActOnTriageResult,
  type BotRouterInboxItem,
  BotRouterInboxTriagePayload,
  type BotRouterTriageAction,
  type BotRouterTriageMatchedThread,
  type BotRouterTriageProjectCandidate,
  type IssueListEntry,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ServerSettings,
  type ThreadId,
  type WorkItemId,
  TrimmedNonEmptyString,
  parseBranchIssueUrl,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import type * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { fileBasename } from "@t3tools/shared/path";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as WorkItemService from "../work-items/WorkItemService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isMainWorktreeBase, worktreeMainBranchError } from "../git/worktreeBranchPolicy.ts";
import { resolveBotModelSelection, resolveRuntimeModeForProvider } from "./BotService.ts";
import { BOT_FOLDER } from "./botCharter.ts";
import {
  canonicalizeIssueUrl,
  matchActiveThreadForIssue,
  reusableActiveThreads,
  reusableThreadRejectionReason,
  type ReusableThreadRejectionReason,
} from "./botIssueTriageMatch.ts";

export { canonicalizeIssueUrl } from "./botIssueTriageMatch.ts";

const STATE_VERSION = 1;
const MAX_SEEN_URLS = 500;
const MAX_IGNORED_URLS = 1_000;
const MAX_PENDING_PROPOSALS = 20;
const MAX_TRIAGE_PER_SWEEP = 3;
const LIST_LIMIT = 30;
const BASELINE_PAGE_LIMIT = 100;
const BASELINE_MAX_PAGES = 2;
const MAX_SCAN_PATHS = 60;
const MAX_SCAN_ENTRIES = 400;
const MAX_SCAN_DEPTH = 2;
const ISSUE_BODY_PROMPT_MAX_CHARS = 4_000;
const TRIAGE_TIMEOUT = "15 seconds";

const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".t3",
  ".repos",
  "target",
]);

const PersistedTriageProposal = Schema.Struct({
  id: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  projectId: Schema.String,
  projectTitle: TrimmedNonEmptyString,
  tracker: Schema.String,
  host: TrimmedNonEmptyString,
  scope: TrimmedNonEmptyString,
  issueKey: TrimmedNonEmptyString,
  displayKey: TrimmedNonEmptyString,
  issueUrl: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  problemSummary: Schema.String,
  suspectedFiles: Schema.Array(Schema.String),
  missingInfo: Schema.String,
  clarificationPrompt: Schema.String,
  candidateProjects: Schema.optional(
    Schema.Array(
      Schema.Struct({
        projectId: Schema.String,
        projectTitle: TrimmedNonEmptyString,
      }),
    ).check(Schema.isMaxLength(16)),
  ),
  matchedThread: Schema.optional(
    Schema.Struct({
      threadId: Schema.String,
      projectId: Schema.String,
      projectTitle: TrimmedNonEmptyString,
      title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
      branch: Schema.NullOr(TrimmedNonEmptyString),
      reason: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
    }),
  ),
});
type PersistedTriageProposal = typeof PersistedTriageProposal.Type;

const TriageState = Schema.Struct({
  version: Schema.Literal(STATE_VERSION),
  watermarkIso: Schema.NullOr(Schema.String),
  baselineComplete: Schema.Boolean,
  seenUrls: Schema.Record(Schema.String, Schema.String),
  ignoredUrls: Schema.Record(Schema.String, Schema.String),
  pendingProposals: Schema.Array(PersistedTriageProposal),
});
type TriageState = typeof TriageState.Type;

const decodeTriageState = Schema.decodeUnknownOption(Schema.fromJsonString(TriageState));
const decodeInboxTriagePayload = Schema.decodeUnknownOption(BotRouterInboxTriagePayload);
const encodeTriageState = Schema.encodeSync(fromJsonStringPretty(TriageState));

const TriageReply = Schema.Struct({
  problemSummary: Schema.String,
  suspectedFiles: Schema.Array(Schema.String),
  missingInfo: Schema.String,
  clarificationPrompt: Schema.String,
  recommendedProjectId: Schema.optional(Schema.NullOr(Schema.String)),
  matchedThreadId: Schema.optional(Schema.NullOr(Schema.String)),
  matchedThreadReason: Schema.optional(Schema.NullOr(Schema.String)),
});

export class BotIssueTriageService extends Context.Service<
  BotIssueTriageService,
  {
    /** Reset or start the watermark whenever the relevant settings change. */
    readonly syncSettings: (settings: ServerSettings) => Effect.Effect<void>;
    /** Analyze at most a few new issues and add three-line proposals to the Router inbox. Returns count added. */
    readonly sweepNewIssues: () => Effect.Effect<number>;
    /** Pending proposals, minus any issue an active work item already tracks. */
    readonly listPendingInboxItems: (
      trackedDeliveryUrls: ReadonlySet<string>,
    ) => Effect.Effect<ReadonlyArray<BotRouterInboxItem>>;
    /** The `X` on a card is a permanent ignore, not a transient dismissal. */
    readonly ignoreProposal: (itemId: string) => Effect.Effect<{ readonly ok: boolean }>;
    readonly actOnProposal: (
      itemId: string,
      action: BotRouterTriageAction,
      options?: { readonly projectId?: ProjectId; readonly threadId?: ThreadId },
    ) => Effect.Effect<BotRouterActOnTriageResult>;
  }
>()("t3/assistant/BotIssueTriageService") {}

const THREAD_REJECTION_MESSAGES: Readonly<Record<ReusableThreadRejectionReason, string>> = {
  deleted: "The matching thread no longer exists.",
  archived: "The matching thread is archived and cannot be continued.",
  settled: "The matching thread is already settled; start a new thread instead.",
  bot_thread: "The Bot coordination thread cannot be reused for this issue.",
  not_top_level: "The matching thread is not a regular top-level thread.",
  bot_project: "The matching thread's project cannot be reused for this issue.",
  project_out_of_scope: "The matching thread's project is outside this issue's scope.",
};

/** Only `http:` and `https:` links may become a clickable issue URL anywhere in the UI. */
function isSafeHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const failure = (action: BotRouterTriageAction, message: string): BotRouterActOnTriageResult => ({
  ok: false,
  action,
  threadId: null,
  laneThreadId: null,
  workItemId: null,
  clarificationPrompt: null,
  message,
});

function truncate(value: string, max: number): string {
  const normalized = value.trim().replace(/\s+/gu, " ");
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

/** Caps a multi-line value without collapsing its line breaks. */
function capText(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function firstMeaningfulLine(value: string): string {
  for (const line of value.split(/\r?\n/u)) {
    const stripped = line
      .replace(/^#{1,6}\s*/u, "")
      .replace(/^[-*+]\s+/u, "")
      .replace(/^>\s?/u, "")
      .trim();
    if (stripped.length > 0) return stripped;
  }
  return "";
}

function projectAliases(project: OrchestrationProjectShell): ReadonlyArray<string> {
  const aliases = new Set<string>();
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed === undefined || trimmed.length < 2) return;
    aliases.add(trimmed.toLowerCase());
  };
  add(project.title);
  add(project.repositoryIdentity?.displayName);
  add(fileBasename(project.workspaceRoot));
  for (const folder of project.trackedFolders ?? []) {
    add(folder.name);
    add(fileBasename(folder.path));
  }
  for (const root of project.workspaceConfig?.roots ?? []) {
    add(root.alias);
    add(fileBasename(root.sourcePath));
  }
  return [...aliases];
}

function pickProjectForIssue(
  text: string,
  projects: ReadonlyArray<OrchestrationProjectShell>,
): OrchestrationProjectShell | undefined {
  if (projects.length <= 1) return projects[0];
  const lower = text.toLowerCase();
  const matches = projects.filter((project) =>
    projectAliases(project).some((alias) => lower.includes(alias)),
  );
  return matches.length === 1 ? matches[0] : projects[0];
}

function workspaceScanRoots(project: OrchestrationProjectShell): ReadonlyArray<string> {
  const roots = new Set<string>([project.workspaceRoot]);
  for (const folder of project.trackedFolders ?? []) roots.add(folder.path);
  for (const root of project.workspaceConfig?.roots ?? []) roots.add(root.sourcePath);
  return [...roots];
}

const emptyState = (): TriageState => ({
  version: STATE_VERSION,
  watermarkIso: null,
  baselineComplete: false,
  seenUrls: {},
  ignoredUrls: {},
  pendingProposals: [],
});

/** Keeps the newest entries in an insertion-ordered URL record. */
function trimRecord(record: Record<string, string>, max: number): Record<string, string> {
  const keys = Object.keys(record);
  if (keys.length <= max) return record;
  const kept = keys.slice(keys.length - max);
  const next: Record<string, string> = {};
  for (const key of kept) next[key] = record[key]!;
  return next;
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const projects = yield* ProjectService.ProjectService;
  const trackerIssues = yield* Effect.serviceOption(IssueService.IssueService);
  const workItems = yield* Effect.serviceOption(WorkItemService.WorkItemService);
  const threadLaunch = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
  const threadIssues = yield* Effect.serviceOption(ThreadIssueService.ThreadIssueService);
  const threadManagement = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const textGenerators = yield* Effect.serviceOption(TextGenerators.TextGenerators);
  const git = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const stateMutex = yield* Semaphore.make(1);
  const sweepLock = yield* Semaphore.make(1);
  /** Items whose one-click action is running, so a double click cannot launch twice. */
  const inFlightItems = new Set<string>();

  let state: TriageState | null = null;

  const nowIso = Effect.fnUntraced(function* () {
    return IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
  });

  const botWorkspaceDir = Effect.fnUntraced(function* () {
    const scratchRoot = yield* managedFolders.scratchRoot;
    return Option.isSome(scratchRoot)
      ? path.join(scratchRoot.value, BOT_FOLDER)
      : path.resolve(config.baseDir, BOT_FOLDER);
  });

  const statePath = Effect.fnUntraced(function* () {
    return path.join(yield* botWorkspaceDir(), "triage-state.json");
  });

  const loadState = Effect.fnUntraced(function* () {
    if (state !== null) return state;
    const filePath = yield* statePath();
    const contents = yield* fileSystem
      .readFileString(filePath)
      .pipe(Effect.orElseSucceed(() => null));
    if (contents === null) {
      state = emptyState();
      return state;
    }
    const decoded = Option.getOrElse(decodeTriageState(contents), emptyState);
    // A persisted card with a non-HTTP link must never reach the UI as a clickable target.
    state = {
      ...decoded,
      pendingProposals: decoded.pendingProposals.filter((proposal) =>
        isSafeHttpUrl(proposal.issueUrl),
      ),
    };
    return state;
  });

  const persist = Effect.fnUntraced(function* (next: TriageState) {
    const filePath = yield* statePath();
    yield* writeFileStringAtomically({
      filePath,
      contents: `${encodeTriageState(next)}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot triage state write failed", { filePath, cause }),
      ),
    );
  });

  const botWorkspaceProjectIds = Effect.fnUntraced(function* () {
    const root = path.resolve(yield* botWorkspaceDir());
    const shells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
    return new Set(
      shells.filter((shell) => path.resolve(shell.workspaceRoot) === root).map((shell) => shell.id),
    );
  });

  const seenKey = (entry: IssueListEntry) => canonicalizeIssueUrl(entry.url);

  /** Records a snapshot of the open assigned backlog without proposing anything. */
  const initializeWatermark = Effect.fnUntraced(function* () {
    if (Option.isNone(trackerIssues)) return;
    const started = yield* stateMutex.withPermit(
      Effect.gen(function* () {
        const current = yield* loadState();
        if (current.watermarkIso !== null) return null;
        const watermarkIso = DateTime.formatIso(yield* DateTime.now);
        const next: TriageState = { ...current, watermarkIso, baselineComplete: false };
        state = next;
        yield* persist(next);
        return watermarkIso;
      }),
    );
    if (started === null) return;

    const excludeProjectIds = yield* botWorkspaceProjectIds();
    let cursors: Readonly<Record<string, string>> | undefined;
    let baselineComplete = true;
    const seen: Record<string, string> = {};

    for (let page = 0; page < BASELINE_MAX_PAGES; page += 1) {
      const result = yield* trackerIssues.value
        .list({
          state: "open",
          involvement: "assigned",
          sort: "updated",
          limit: BASELINE_PAGE_LIMIT,
          ...(excludeProjectIds.size > 0 ? { excludeProjectIds: [...excludeProjectIds] } : {}),
          ...(cursors === undefined ? {} : { cursors }),
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (result === null) {
        baselineComplete = false;
        break;
      }
      for (const entry of result.entries) {
        const key = seenKey(entry);
        if (key.length > 0) seen[key] = entry.updatedAt;
      }
      if (result.errors.length > 0) baselineComplete = false;
      const next = result.nextCursors;
      if (Object.keys(next).length === 0) break;
      cursors = next;
      if (page === BASELINE_MAX_PAGES - 1) baselineComplete = false;
    }

    yield* stateMutex.withPermit(
      Effect.gen(function* () {
        const current = yield* loadState();
        if (current.watermarkIso !== started) return;
        const mergedSeen = { ...current.seenUrls, ...seen };
        // Once the snapshot outgrows the cap, eviction can hide old issues from deduplication, so
        // "newly assigned" detection must fall back to the conservative created-at comparison.
        const evicted = Object.keys(mergedSeen).length > MAX_SEEN_URLS;
        const next: TriageState = {
          ...current,
          baselineComplete: baselineComplete && !evicted,
          seenUrls: trimRecord(mergedSeen, MAX_SEEN_URLS),
        };
        state = next;
        yield* persist(next);
      }),
    );
  });

  const syncSettings: BotIssueTriageService["Service"]["syncSettings"] = Effect.fnUntraced(
    function* (settings) {
      if (!settings.botAutoTriageNewIssues || !settings.botEnabled) {
        yield* stateMutex.withPermit(
          Effect.gen(function* () {
            const current = yield* loadState();
            if (current.watermarkIso === null && !current.baselineComplete) return;
            // Keep ignores and pending cards: only the watermark is invalidated, so turning the
            // switch back on starts from that moment instead of replaying the backlog. Turning the
            // whole Bot off runs the same reset, so a long pause cannot backfill those issues.
            const next: TriageState = {
              ...current,
              watermarkIso: null,
              baselineComplete: false,
            };
            state = next;
            yield* persist(next);
          }),
        );
        return;
      }
      yield* initializeWatermark();
    },
  );

  /** Reads only shallow directory names and file paths, never file contents. */
  const scanWorkspacePaths = Effect.fn("BotIssueTriageService.scanWorkspacePaths")(function* (
    workspaceRoot: string,
    roots: ReadonlyArray<string>,
    text: string,
  ) {
    const tokens = new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9_./-]+/u)
        .filter((token) => token.length >= 3),
    );
    const found: Array<{ readonly relative: string; readonly score: number }> = [];
    let visited = 0;

    const walk: (directory: string, depth: number) => Effect.Effect<void> = Effect.fn(
      "BotIssueTriageService.scanWorkspacePaths.walk",
    )(function* (directory: string, depth: number) {
      if (depth > MAX_SCAN_DEPTH || found.length >= MAX_SCAN_PATHS || visited >= MAX_SCAN_ENTRIES)
        return;
      const names = yield* fileSystem
        .readDirectory(directory)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const name of names) {
        if (found.length >= MAX_SCAN_PATHS || visited >= MAX_SCAN_ENTRIES) return;
        if (name.startsWith(".") && name !== ".github") continue;
        if (SKIPPED_DIRECTORIES.has(name)) continue;
        const absolute = path.join(directory, name);
        // `lstat` never follows a link, so a symlink cannot pull paths from outside the workspace
        // into a proposal.
        const info = yield* fileSystem.lstat(absolute).pipe(Effect.orElseSucceed(() => null));
        if (info === null) continue;
        visited += 1;
        if (info.type === "SymbolicLink") continue;
        if (info.type === "Directory") {
          yield* walk(absolute, depth + 1);
          continue;
        }
        if (info.type !== "File") continue;
        const relative = path.relative(workspaceRoot, absolute);
        const base = name.toLowerCase().replace(/\.[^.]+$/u, "");
        let score = 0;
        if (tokens.has(base)) score += 3;
        for (const token of tokens) {
          if (token.length >= 4 && base.includes(token)) score += 1;
        }
        if (score > 0) found.push({ relative, score });
      }
    });

    for (const root of roots) {
      if (found.length >= MAX_SCAN_PATHS || visited >= MAX_SCAN_ENTRIES) break;
      const info = yield* fileSystem.lstat(root).pipe(Effect.orElseSucceed(() => null));
      if (info === null || info.type !== "Directory") continue;
      yield* walk(root, 1);
    }
    return found
      .toSorted(
        (left, right) => right.score - left.score || left.relative.localeCompare(right.relative),
      )
      .slice(0, 5)
      .map((entry) => entry.relative);
  });

  const fallbackSummary = (
    entry: IssueListEntry,
    body: string,
    files: ReadonlyArray<string>,
    project: Pick<OrchestrationProjectShell, "id" | "title">,
  ): BotRouterInboxTriagePayload => {
    const problem = firstMeaningfulLine(body);
    const hasDetail = body.trim().length >= 120;
    // Trackers occasionally return a blank title; the display key is a stable, useful fallback.
    const title = entry.title.trim().length > 0 ? entry.title : entry.displayKey;
    return {
      projectId: project.id,
      projectTitle: project.title,
      tracker: entry.tracker,
      host: entry.host,
      scope: entry.scope,
      issueKey: entry.key,
      displayKey: entry.displayKey,
      issueUrl: entry.url,
      title: truncate(title, 300),
      problemSummary: truncate(problem.length > 0 ? problem : title, 320),
      suspectedFiles: files
        .map((file) => truncate(file, 200))
        .filter((file) => file.length > 0)
        .slice(0, 8),
      missingInfo: truncate(
        hasDetail
          ? "Confirm which surfaces are in scope and how the fix should be verified."
          : "The issue has little or no detail, so reproduction, expected behavior, and scope are unclear.",
        320,
      ),
      clarificationPrompt: capText(
        [
          `Before starting on ${entry.displayKey} "${truncate(title, 200)}" (${entry.url}), please clarify:`,
          hasDetail
            ? "- Which surfaces are in scope, and how should the fix be verified?"
            : "- What is the reproduction, expected behavior, and scope?",
        ].join("\n"),
        1_200,
      ),
    };
  };

  const analyzeEntry = Effect.fnUntraced(function* (
    entry: IssueListEntry,
    settings: ServerSettings,
    context: {
      readonly shell: OrchestrationProjectShell;
      readonly candidateProjects: ReadonlyArray<OrchestrationProjectShell>;
      readonly botProjectIds: ReadonlySet<ProjectId>;
    },
  ) {
    const detail = Option.isSome(trackerIssues)
      ? yield* trackerIssues.value
          .detail({
            projectId: entry.projectId,
            tracker: entry.tracker,
            host: entry.host,
            scope: entry.scope,
            key: entry.key,
            url: entry.url,
          })
          .pipe(Effect.orElseSucceed(() => null))
      : null;
    const body = detail?.body ?? "";
    const candidateProjects =
      context.candidateProjects.length > 0 ? context.candidateProjects : [context.shell];
    let chosenProject =
      pickProjectForIssue(`${entry.title}\n${body}`, candidateProjects) ?? context.shell;
    const candidateProjectIds = new Set(candidateProjects.map((project) => project.id));

    let activeThreads: ReadonlyArray<OrchestrationV2ThreadShell> = [];
    if (Option.isSome(threadManagement)) {
      const snapshot = yield* threadManagement.value
        .getShellSnapshot({ location: "active", unsettledOnly: true })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
          ),
        );
      if (snapshot !== null) {
        activeThreads = reusableActiveThreads(
          snapshot.threads,
          settings,
          candidateProjectIds,
          context.botProjectIds,
        );
      }
    }

    const ruleMatch = matchActiveThreadForIssue(
      {
        title: entry.title,
        body,
        url: entry.url,
        key: entry.key,
        displayKey: entry.displayKey,
        tracker: entry.tracker,
        host: entry.host,
        scope: entry.scope,
      },
      activeThreads,
    );
    let matchedThread: OrchestrationV2ThreadShell | null = ruleMatch?.thread ?? null;
    let matchedReason: string | null = ruleMatch?.reason ?? null;
    const alignProjectToMatch = () => {
      if (matchedThread === null) return;
      const matchedProject = candidateProjects.find(
        (project) => project.id === matchedThread!.projectId,
      );
      if (matchedProject !== undefined) chosenProject = matchedProject;
    };
    alignProjectToMatch();

    const scanFor = (project: OrchestrationProjectShell) =>
      scanWorkspacePaths(
        project.workspaceRoot,
        workspaceScanRoots(project),
        `${entry.title}\n${body}`,
      ).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    let filesProjectId = chosenProject.id;
    let files = yield* scanFor(chosenProject);
    const initialProjectId = chosenProject.id;

    let finalReply: typeof TriageReply.Type | null = null;
    const selection = settings.textGenerationModelSelection;
    const generator = textGeneratorForSelection(settings, selection.instanceId);
    if (generator !== undefined && generator.enabled && Option.isSome(textGenerators)) {
      const runner = yield* textGenerators.value
        .runner(selection.instanceId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (runner !== undefined) {
        const candidateLines = candidateProjects
          .slice(0, 16)
          .map((project) => `- ${String(project.id)}: ${project.title}`)
          .join("\n");
        const projectTitleById = new Map(
          candidateProjects.map((project) => [String(project.id), project.title]),
        );
        // The model must see the rule-matched thread even when it falls past the prompt slice,
        // otherwise a no-match reply would clear a match the rules already found.
        const llmThreads = activeThreads.slice(0, 10);
        if (ruleMatch !== null && !llmThreads.some((thread) => thread.id === ruleMatch.thread.id)) {
          const ruleThread = activeThreads.find((thread) => thread.id === ruleMatch.thread.id);
          if (ruleThread !== undefined) llmThreads.push(ruleThread);
        }
        const threadLines = llmThreads
          .map((thread) => {
            const linked = (thread.issues ?? [])
              .map((issue) => `${issue.displayKey || issue.key} ${issue.title}`)
              .join("; ");
            const projectTitle =
              projectTitleById.get(String(thread.projectId)) ?? String(thread.projectId);
            return `- threadId=${String(thread.id)} projectId=${String(thread.projectId)} projectTitle="${truncate(projectTitle, 80)}" title="${truncate(thread.title, 120)}" branch=${thread.branch ?? "(none)"} issues=${linked.length > 0 ? truncate(linked, 200) : "(none)"}`;
          })
          .join("\n");
        const prompt = [
          "You pre-triage one newly assigned tracker issue in read-only mode.",
          "Never change code, run repository commands, comment on the tracker, or open a pull request.",
          "",
          `Issue: ${entry.displayKey}: ${entry.title}`,
          `Project: ${chosenProject.title}`,
          `URL: ${entry.url}`,
          "",
          "Project candidates (choose recommendedProjectId from these ids only):",
          candidateLines,
          "",
          "Active unsettled threads in these projects (choose matchedThreadId from these ids only):",
          threadLines.length > 0 ? threadLines : "(none)",
          "",
          "Issue body:",
          body.length === 0
            ? "(no body)"
            : Array.from(body).slice(0, ISSUE_BODY_PROMPT_MAX_CHARS).join(""),
          "",
          "Shallow workspace file hints (only use these paths; never invent files):",
          files.length === 0 ? "(none inferred)" : files.map((file) => `- ${file}`).join("\n"),
          "",
          "Return only JSON with these exact fields:",
          '{"problemSummary":string,"suspectedFiles":string[],"missingInfo":string,"clarificationPrompt":string,"recommendedProjectId":string|null,"matchedThreadId":string|null,"matchedThreadReason":string|null}',
          "",
          "Rules:",
          "- problemSummary: one concise line describing the problem and its impact.",
          "- suspectedFiles: at most 5 paths from the hints above; an empty array when nothing fits.",
          "- missingInfo: one concise line naming what is missing or must be clarified.",
          "- clarificationPrompt: a short question the user can send to the coding agent, naming the issue.",
          "- recommendedProjectId: one project id from the candidates that best fits the issue, or the first candidate when unsure.",
          "- matchedThreadId: one active thread id only when the issue clearly continues the same work already in that thread (same module, linked issue, title topic, or branch); otherwise null. Never invent ids.",
          "- matchedThreadReason: one short line explaining matchedThreadId, or null.",
        ].join("\n");

        const request: TextGenerationOperations.Request<typeof TriageReply> = {
          operation: "generateReviewGuide",
          cwd: config.baseDir,
          prompt,
          outputSchema: TriageReply,
          modelSelection: selection,
          responseTimeout: TRIAGE_TIMEOUT,
        };

        const reply = yield* runner(request).pipe(
          Effect.timeoutOption(TRIAGE_TIMEOUT),
          Effect.map(Option.getOrElse(() => null)),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot issue triage generation failed", {
                  issueUrl: entry.url,
                  cause,
                }).pipe(Effect.as(null)),
          ),
        );
        if (reply !== null) {
          finalReply = reply;
          const recommendedProjectId = reply.recommendedProjectId?.trim();
          if (recommendedProjectId !== undefined && recommendedProjectId.length > 0) {
            const recommended = candidateProjects.find(
              (project) => String(project.id) === recommendedProjectId,
            );
            if (recommended !== undefined) chosenProject = recommended;
          }
          const suggestedThreadId = reply.matchedThreadId;
          if (suggestedThreadId !== undefined) {
            if (suggestedThreadId !== null && suggestedThreadId.trim().length > 0) {
              const suggested = activeThreads.find(
                (thread) => String(thread.id) === suggestedThreadId.trim(),
              );
              if (suggested !== undefined) {
                matchedThread = suggested;
                matchedReason = reply.matchedThreadReason?.trim() || "Recommended by triage model";
              }
            } else if (ruleMatch?.strongIssueRefMatch !== true) {
              matchedThread = null;
              matchedReason = null;
            }
          }
          alignProjectToMatch();
          if (chosenProject.id !== filesProjectId) {
            files = yield* scanFor(chosenProject);
            filesProjectId = chosenProject.id;
          }
        }
      }
    }

    const fallback = fallbackSummary(entry, body, files, chosenProject);
    const preferable = (candidate: string, fallbackValue: string) =>
      candidate.trim().length > 0 ? candidate : fallbackValue;
    const candidatePayloads: BotRouterTriageProjectCandidate[] = candidateProjects
      .slice(0, 16)
      .map((project) => ({ projectId: project.id, projectTitle: project.title }));
    const matchedProject =
      matchedThread === null
        ? chosenProject
        : (candidateProjects.find((project) => project.id === matchedThread!.projectId) ??
          chosenProject);
    const matchedPayload: BotRouterTriageMatchedThread | null =
      matchedThread === null
        ? null
        : {
            threadId: matchedThread.id,
            projectId: matchedProject.id,
            projectTitle: matchedProject.title,
            title: truncate(matchedThread.title.trim() || "Existing thread", 200),
            branch:
              matchedThread.branch !== null && matchedThread.branch.trim().length > 0
                ? matchedThread.branch.trim()
                : null,
            ...(matchedReason !== null && matchedReason.trim().length > 0
              ? { reason: truncate(matchedReason, 200) }
              : {}),
          };
    return {
      ...fallback,
      projectId: chosenProject.id,
      projectTitle: chosenProject.title,
      ...(finalReply === null
        ? {}
        : {
            // A blank model field is a failed generation, not a valid empty answer; keep the
            // useful deterministic line instead of overwriting it with an empty string.
            problemSummary: truncate(
              preferable(finalReply.problemSummary, fallback.problemSummary),
              320,
            ),
            suspectedFiles:
              chosenProject.id !== initialProjectId
                ? fallback.suspectedFiles
                : finalReply.suspectedFiles
                    .map((file) => truncate(file, 200))
                    .filter((file) => file.length > 0)
                    .slice(0, 8),
            missingInfo: truncate(preferable(finalReply.missingInfo, fallback.missingInfo), 320),
            clarificationPrompt: capText(
              preferable(finalReply.clarificationPrompt, fallback.clarificationPrompt),
              1_200,
            ),
          }),
      ...(candidateProjects.length > 1 ? { candidateProjects: candidatePayloads } : {}),
      ...(matchedPayload === null ? {} : { matchedThread: matchedPayload }),
    } satisfies BotRouterInboxTriagePayload;
  });

  const trackedDeliveryUrls = Effect.fnUntraced(function* () {
    if (Option.isNone(workItems)) return new Set<string>();
    const items = yield* workItems.value.listActiveFull(200).pipe(Effect.orElseSucceed(() => []));
    const urls = new Set<string>();
    for (const item of items) {
      const url = item.delivery?.issue.url;
      if (url !== undefined) urls.add(canonicalizeIssueUrl(url));
    }
    return urls;
  });

  /**
   * Re-reads the live switch and watermark before analyzing one candidate, so a settings change
   * during a slow sweep never produces a card from the previous snapshot.
   */
  const sweepCandidateStillCurrent = Effect.fnUntraced(function* (
    snapshot: TriageState,
    key: string,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botEnabled || !settings.botAutoTriageNewIssues) return false;
    return yield* stateMutex.withPermit(
      Effect.gen(function* () {
        const live = yield* loadState();
        return (
          live.watermarkIso === snapshot.watermarkIso &&
          live.ignoredUrls[key] === undefined &&
          live.seenUrls[key] === undefined
        );
      }),
    );
  });

  const sweepNewIssues: BotIssueTriageService["Service"]["sweepNewIssues"] = Effect.fnUntraced(
    function* () {
      if (Option.isNone(trackerIssues)) return 0;
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (settings === null) return 0;
      if (!settings.botEnabled || !settings.botAutoTriageNewIssues || settings.botThreadId === null)
        return 0;
      const shouldRun = yield* backgroundPolicy.shouldRunHostWork.pipe(
        Effect.orElseSucceed(() => false),
      );
      if (!shouldRun) return 0;

      return yield* sweepLock.withPermit(
        Effect.gen(function* () {
          const current = yield* stateMutex.withPermit(loadState());
          if (current.watermarkIso === null) {
            yield* initializeWatermark();
            return 0;
          }
          if (current.pendingProposals.length >= MAX_PENDING_PROPOSALS) return 0;
          const watermarkMs = Date.parse(current.watermarkIso);
          if (Number.isNaN(watermarkMs)) return 0;

          const excludeProjectIds = yield* botWorkspaceProjectIds();
          const result = yield* trackerIssues.value
            .list({
              state: "open",
              involvement: "assigned",
              sort: "updated",
              limit: LIST_LIMIT,
              ...(excludeProjectIds.size > 0 ? { excludeProjectIds: [...excludeProjectIds] } : {}),
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (result === null) return 0;

          const tracked = yield* trackedDeliveryUrls();
          const excludedProposalKeys = new Set(
            current.pendingProposals.map((proposal) => canonicalizeIssueUrl(proposal.issueUrl)),
          );
          const candidatesInBatch = new Set<string>();
          const candidates = result.entries
            .filter((entry) => !excludeProjectIds.has(entry.projectId))
            .filter((entry) => {
              const key = seenKey(entry);
              if (key.length === 0) return false;
              if (!isSafeHttpUrl(entry.url)) return false;
              if (candidatesInBatch.has(key)) return false;
              if (current.seenUrls[key] !== undefined) return false;
              if (current.ignoredUrls[key] !== undefined) return false;
              if (excludedProposalKeys.has(key)) return false;
              if (tracked.has(key)) return false;
              const createdMs = Date.parse(entry.createdAt);
              const updatedMs = Date.parse(entry.updatedAt);
              const newlyCreated = !Number.isNaN(createdMs) && createdMs >= watermarkMs;
              const newlyAssigned =
                current.baselineComplete && !Number.isNaN(updatedMs) && updatedMs >= watermarkMs;
              if (!newlyCreated && !newlyAssigned) return false;
              candidatesInBatch.add(key);
              return true;
            })
            .toSorted(
              (left, right) =>
                Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
                left.key.localeCompare(right.key),
            )
            .slice(0, MAX_TRIAGE_PER_SWEEP);

          if (candidates.length === 0) return 0;

          const shells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
          const shellById = new Map(shells.map((shell) => [String(shell.id), shell]));
          let added = 0;

          yield* Effect.forEach(
            candidates,
            (entry) =>
              Effect.gen(function* () {
                const shell = shellById.get(String(entry.projectId));
                if (shell === undefined) return;
                const key = seenKey(entry);
                // Generating a summary can take seconds. If the switch flipped off or the
                // watermark moved while it ran, this card would belong to a stale snapshot.
                const stillCurrent = yield* sweepCandidateStillCurrent(current, key);
                if (!stillCurrent) return;
                const candidateProjects = yield* trackerIssues.value
                  .projectsForScope({
                    tracker: entry.tracker,
                    host: entry.host,
                    scope: entry.scope,
                    ...(excludeProjectIds.size > 0
                      ? { excludeProjectIds: [...excludeProjectIds] }
                      : {}),
                  })
                  .pipe(
                    Effect.map((projects) => (projects.length > 0 ? projects : [shell])),
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed([shell]),
                    ),
                  );
                const payload = yield* analyzeEntry(entry, settings, {
                  shell,
                  candidateProjects,
                  botProjectIds: excludeProjectIds,
                });
                const id = `triage:${yield* random
                  .uuidV4()
                  .pipe(Effect.orElseSucceed(() => `${entry.key}-${candidatesInBatch.size}`))}`;
                yield* stateMutex.withPermit(
                  Effect.gen(function* () {
                    const liveSettings = yield* serverSettings.getSettings.pipe(
                      Effect.orElseSucceed(() => null),
                    );
                    if (
                      liveSettings === null ||
                      !liveSettings.botEnabled ||
                      !liveSettings.botAutoTriageNewIssues
                    )
                      return;
                    const live = yield* loadState();
                    if (live.watermarkIso !== current.watermarkIso) return;
                    if (live.ignoredUrls[key] !== undefined) return;
                    if (live.seenUrls[key] !== undefined) return;
                    if (live.pendingProposals.length >= MAX_PENDING_PROPOSALS) return;
                    if (
                      live.pendingProposals.some(
                        (proposal) => canonicalizeIssueUrl(proposal.issueUrl) === key,
                      )
                    )
                      return;
                    const proposal: PersistedTriageProposal = {
                      id,
                      createdAt: yield* nowIso(),
                      ...payload,
                    };
                    const pendingProposals = [...live.pendingProposals, proposal].slice(
                      -MAX_PENDING_PROPOSALS,
                    );
                    const mergedSeen = { ...live.seenUrls, [key]: entry.updatedAt };
                    // Evicting a seen URL makes an old issue look new; drop "newly assigned"
                    // detection so the trimmed snapshot can never re-propose the backlog.
                    const evicted = Object.keys(mergedSeen).length > MAX_SEEN_URLS;
                    const next: TriageState = {
                      ...live,
                      baselineComplete: live.baselineComplete && !evicted,
                      seenUrls: trimRecord(mergedSeen, MAX_SEEN_URLS),
                      pendingProposals,
                    };
                    state = next;
                    yield* persist(next);
                    added += 1;
                  }),
                );
              }),
            { concurrency: 1, discard: true },
          );
          return added;
        }),
      );
    },
  );

  const proposalAllowedProjectIds = (
    triage: BotRouterInboxTriagePayload,
  ): ReadonlySet<ProjectId> => {
    const ids = new Set<ProjectId>([triage.projectId]);
    for (const candidate of triage.candidateProjects ?? []) ids.add(candidate.projectId);
    return ids;
  };

  const isAllowedProposalProject = Effect.fnUntraced(function* (
    projectId: ProjectId,
    triage: BotRouterInboxTriagePayload,
  ) {
    if (proposalAllowedProjectIds(triage).has(projectId)) return true;
    if (Option.isNone(trackerIssues)) return false;
    return yield* trackerIssues.value
      .projectsForScope({
        tracker: triage.tracker,
        host: triage.host,
        scope: triage.scope,
      })
      .pipe(
        Effect.map((scopeProjects) => scopeProjects.some((project) => project.id === projectId)),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(false),
        ),
      );
  });

  const listPendingInboxItems: BotIssueTriageService["Service"]["listPendingInboxItems"] =
    Effect.fnUntraced(function* (trackedDeliveryUrls) {
      const current = yield* stateMutex.withPermit(loadState());
      const items: Array<BotRouterInboxItem> = [];
      const threadCache = new Map<string, OrchestrationV2ThreadShell | null>();
      const projectCache = new Map<string, OrchestrationProjectShell | null>();
      let settingsLoaded = false;
      let cachedBotThreadId: ThreadId | null = null;
      let botRootLoaded = false;
      let cachedBotRoot: string | null = null;

      const loadThread = Effect.fnUntraced(function* (threadId: ThreadId) {
        const key = String(threadId);
        if (threadCache.has(key)) return threadCache.get(key) ?? null;
        if (Option.isNone(threadManagement)) {
          threadCache.set(key, null);
          return null;
        }
        const shell = yield* threadManagement.value.getThreadShell(threadId).pipe(
          Effect.map((value) => value ?? null),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
          ),
        );
        threadCache.set(key, shell);
        return shell;
      });

      const loadProject = Effect.fnUntraced(function* (projectId: ProjectId) {
        const key = String(projectId);
        if (projectCache.has(key)) return projectCache.get(key) ?? null;
        const shell = yield* projects.getShell(projectId).pipe(
          Effect.map((option) => (Option.isSome(option) ? option.value : null)),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
          ),
        );
        projectCache.set(key, shell);
        return shell;
      });

      const loadBotThreadId = Effect.fnUntraced(function* () {
        if (settingsLoaded) return cachedBotThreadId;
        settingsLoaded = true;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        cachedBotThreadId = settings?.botThreadId ?? null;
        return cachedBotThreadId;
      });

      const loadBotRoot = Effect.fnUntraced(function* () {
        if (botRootLoaded && cachedBotRoot !== null) return cachedBotRoot;
        botRootLoaded = true;
        const root = path.resolve(yield* botWorkspaceDir());
        cachedBotRoot = root;
        return root;
      });

      for (const proposal of current.pendingProposals) {
        if (trackedDeliveryUrls.has(canonicalizeIssueUrl(proposal.issueUrl))) continue;
        // Validate every persisted card against the wire contract: one malformed legacy entry must
        // be skipped, never fail the whole `bot.router.getOverview` RPC. Decode the raw persisted
        // fields (never `ProjectId.make`, which throws on blank input) so a dirty entry is a `None`.
        const decoded = decodeInboxTriagePayload(proposal);
        if (Option.isNone(decoded)) continue;
        let triage = decoded.value;
        if (!isSafeHttpUrl(triage.issueUrl)) continue;
        if (triage.matchedThread !== undefined) {
          const expected = triage.matchedThread;
          const live = yield* loadThread(expected.threadId);
          let reusable = live !== null && live.projectId === expected.projectId;
          if (reusable && live !== null) {
            const botThreadId = yield* loadBotThreadId();
            reusable =
              reusableThreadRejectionReason(
                live,
                { botThreadId },
                { candidateProjectIds: proposalAllowedProjectIds(triage) },
              ) === null;
            if (reusable) {
              const projectShell = yield* loadProject(expected.projectId);
              if (projectShell === null || projectShell.archivedAt != null) {
                reusable = false;
              } else {
                const botRoot = yield* loadBotRoot();
                if (path.resolve(projectShell.workspaceRoot) === botRoot) reusable = false;
              }
            }
          }
          if (!reusable) {
            const rest = { ...triage };
            delete rest.matchedThread;
            triage = rest;
          }
        }
        items.push({
          id: proposal.id,
          kind: "triage_proposal",
          targetThreadId: null,
          targetTitle: triage.title,
          laneThreadId: null,
          summary:
            triage.problemSummary.trim() !== ""
              ? triage.problemSummary
              : `${triage.displayKey} · ${triage.title}`,
          detail: null,
          requestId: null,
          createdAt: proposal.createdAt,
          resolvedAt: null,
          triage,
        });
      }
      return items;
    });

  const ignoreProposal: BotIssueTriageService["Service"]["ignoreProposal"] = Effect.fnUntraced(
    function* (itemId) {
      return yield* stateMutex.withPermit(
        Effect.gen(function* () {
          const current = yield* loadState();
          const proposal = current.pendingProposals.find((entry) => entry.id === itemId);
          if (proposal === undefined) return { ok: false };
          const key = canonicalizeIssueUrl(proposal.issueUrl);
          const next: TriageState = {
            ...current,
            ignoredUrls: trimRecord(
              { ...current.ignoredUrls, [key]: DateTime.formatIso(yield* DateTime.now) },
              MAX_IGNORED_URLS,
            ),
            pendingProposals: current.pendingProposals.filter((entry) => entry.id !== itemId),
          };
          state = next;
          yield* persist(next);
          return { ok: true };
        }),
      );
    },
  );

  /** Removing a card and saving must finish even if the caller is interrupted. */
  const removeProposalUninterruptibly = (itemId: string) =>
    Effect.uninterruptible(
      stateMutex.withPermit(
        Effect.gen(function* () {
          const current = yield* loadState();
          const pendingProposals = current.pendingProposals.filter((entry) => entry.id !== itemId);
          if (pendingProposals.length === current.pendingProposals.length) return;
          const next: TriageState = { ...current, pendingProposals };
          state = next;
          yield* persist(next);
        }),
      ),
    );

  const triageText = (
    proposal: PersistedTriageProposal,
    projectTitle: string = proposal.projectTitle,
  ) =>
    [
      `Work on tracker issue ${proposal.displayKey}: ${proposal.title}`,
      `Issue URL: ${proposal.issueUrl}`,
      `Project: ${projectTitle}`,
      "",
      "Read-only pre-triage:",
      `- Problem: ${proposal.problemSummary}`,
      `- Suspected files: ${
        proposal.suspectedFiles.length === 0
          ? "no files inferred yet"
          : proposal.suspectedFiles.join(", ")
      }`,
      `- Missing info: ${proposal.missingInfo}`,
      "",
      "This triage is a starting point only. Confirm the real scope before editing.",
    ].join("\n");

  const resolveTargetProject = Effect.fnUntraced(function* (
    projectId: ProjectId,
    missingMessage: string,
  ) {
    const shell = yield* projects
      .getShell(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(shell)) return { ok: false as const, message: missingMessage };
    if (shell.value.archivedAt != null)
      return { ok: false as const, message: "The target project is archived." };
    const botRoot = path.resolve(yield* botWorkspaceDir());
    if (path.resolve(shell.value.workspaceRoot) === botRoot)
      return {
        ok: false as const,
        message: "The Bot coordination workspace is not a development target.",
      };
    return { ok: true as const, shell: shell.value };
  });

  const associateIssueAndLink = Effect.fnUntraced(function* (
    proposal: PersistedTriageProposal,
    triage: BotRouterInboxTriagePayload,
    projectId: ProjectId,
    threadId: ThreadId,
  ) {
    let workItemId: WorkItemId | null = null;
    const issue = parseBranchIssueUrl(proposal.issueUrl);
    if (issue !== null && Option.isSome(workItems)) {
      const linked = yield* workItems.value
        .associateIssue({
          projectId,
          threadId,
          issue,
          title: proposal.title,
          automatic: true,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot triage issue association failed", {
                  threadId,
                  cause,
                }).pipe(Effect.as(null)),
          ),
        );
      workItemId = linked?.id ?? null;
    }
    // The thread issue link takes the tracker identity from the proposal itself, so it works
    // for Linear, GitLab, and GitHub Enterprise URLs that `parseBranchIssueUrl` does not parse.
    if (Option.isSome(threadIssues)) {
      yield* threadIssues.value
        .link({
          threadId,
          ref: {
            projectId,
            tracker: triage.tracker,
            host: proposal.host,
            scope: proposal.scope,
            key: proposal.issueKey,
          },
          url: proposal.issueUrl,
          displayKey: proposal.displayKey,
          title: proposal.title,
          source: "agent",
        })
        .pipe(Effect.ignore);
    }
    return workItemId;
  });

  const watchThreadForSupervision = Effect.fnUntraced(function* (threadId: ThreadId) {
    // Re-read settings after the action: a concurrent settings change must not be clobbered by
    // the snapshot taken before the thread existed.
    const latestSettings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (latestSettings === null || latestSettings.botGlobalSupervision) return;
    const watched = latestSettings.botWatchedThreadIds;
    if (watched.includes(threadId)) return;
    yield* serverSettings
      .updateSettings({ botWatchedThreadIds: [...watched, threadId] })
      .pipe(Effect.ignore);
  });

  const resolveDefaultWorktreeBaseRef = Effect.fnUntraced(function* (
    gitService: GitVcsDriver.GitVcsDriver["Service"],
    cwd: string,
    projectSettings: {
      readonly newWorktreesStartFromOrigin: boolean;
      readonly newWorktreesMainBranchOnly: boolean;
    },
  ) {
    const nullable = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.map((value): A | null => value),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
        ),
      );
    const remoteName =
      typeof gitService.resolvePrimaryRemoteName === "function"
        ? yield* nullable(gitService.resolvePrimaryRemoteName(cwd))
        : null;
    const remoteDefault =
      remoteName !== null && typeof gitService.resolveDefaultBranchName === "function"
        ? yield* nullable(gitService.resolveDefaultBranchName(cwd, remoteName))
        : null;
    const branches: string[] = [];
    const pushBranch = (branch: string | null) => {
      const trimmed = branch?.trim() ?? "";
      if (trimmed.length > 0 && !branches.includes(trimmed)) branches.push(trimmed);
    };
    if (
      projectSettings.newWorktreesMainBranchOnly &&
      remoteDefault !== null &&
      remoteDefault !== "main" &&
      remoteDefault !== "master"
    ) {
      pushBranch("main");
      pushBranch("master");
      pushBranch(remoteDefault);
    } else {
      pushBranch(remoteDefault);
      pushBranch("main");
      pushBranch("master");
    }
    const refExists = (revision: string) =>
      typeof gitService.resolveCommit === "function"
        ? gitService.resolveCommit({ cwd, revision }).pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(false),
            ),
          )
        : Effect.succeed(false);
    for (const branch of branches) {
      const remoteRef = remoteName === null ? null : `refs/remotes/${remoteName}/${branch}`;
      const remoteBaseRef = remoteName === null ? null : `${remoteName}/${branch}`;
      if (projectSettings.newWorktreesStartFromOrigin) {
        if (remoteRef !== null && remoteBaseRef !== null && (yield* refExists(remoteRef))) {
          return remoteBaseRef;
        }
        if (yield* refExists(`refs/heads/${branch}`)) return branch;
      } else {
        if (yield* refExists(`refs/heads/${branch}`)) return branch;
        if (remoteRef !== null && remoteBaseRef !== null && (yield* refExists(remoteRef))) {
          return remoteBaseRef;
        }
      }
    }
    return null;
  });

  const resolveLaunchWorkspaceStrategy = Effect.fnUntraced(function* (
    projectShell: OrchestrationProjectShell,
    projectSettings: {
      readonly newWorktreesStartFromOrigin: boolean;
      readonly newWorktreesMainBranchOnly: boolean;
    },
    nonGit: boolean,
  ) {
    const startFromOrigin = projectSettings.newWorktreesStartFromOrigin;
    if (projectShell.workspaceConfig !== undefined) {
      const config = projectShell.workspaceConfig;
      const primaryRoot =
        config.roots.find((root) => root.id === config.primaryRootId) ?? config.roots[0];
      const configuredBaseRef = primaryRoot?.defaultBaseRef?.trim();
      let baseRef = configuredBaseRef;
      if (baseRef === undefined || baseRef.length === 0) {
        const resolved =
          primaryRoot !== undefined && Option.isSome(git)
            ? yield* resolveDefaultWorktreeBaseRef(
                git.value,
                primaryRoot.sourcePath,
                projectSettings,
              )
            : null;
        baseRef = resolved ?? "HEAD";
      }
      return {
        workspaceStrategy: {
          type: "worktree",
          baseRef,
          startFromOrigin,
        } satisfies ThreadLaunchService.ThreadLaunchWorkspaceStrategy,
        mainBranchCheck:
          primaryRoot === undefined ? null : { cwd: primaryRoot.sourcePath, baseRef },
      };
    }
    if (nonGit) {
      if (Option.isSome(threadLaunch)) {
        const requested: ThreadLaunchService.ThreadLaunchWorkspaceStrategy = {
          type: "worktree",
          baseRef: "HEAD",
          startFromOrigin,
        };
        const resolved = yield* threadLaunch.value
          .resolveClientWorkspaceStrategy({
            projectId: projectShell.id,
            workspaceStrategy: requested,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
            ),
          );
        if (resolved !== null) {
          return {
            workspaceStrategy: resolved,
            mainBranchCheck: null,
          };
        }
      }
      return {
        workspaceStrategy: { type: "root" } as const,
        mainBranchCheck: null,
      };
    }
    if (Option.isNone(git)) {
      return {
        workspaceStrategy: { type: "root" } as const,
        mainBranchCheck: null,
      };
    }
    const gitService = git.value;
    const cwd = projectShell.workspaceRoot;
    const worktreeStrategy = (baseRef: string) =>
      ({
        type: "worktree",
        baseRef,
        startFromOrigin,
      }) satisfies ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
    const resolvedBaseRef = yield* resolveDefaultWorktreeBaseRef(gitService, cwd, projectSettings);
    if (resolvedBaseRef !== null) {
      return {
        workspaceStrategy: worktreeStrategy(resolvedBaseRef),
        mainBranchCheck: { cwd, baseRef: resolvedBaseRef },
      };
    }
    const currentBranch =
      typeof gitService.readCurrentBranch === "function"
        ? yield* gitService.readCurrentBranch(cwd).pipe(
            Effect.map((value): string | null => value),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
            ),
          )
        : null;
    if (currentBranch !== null && currentBranch.length > 0) {
      return {
        workspaceStrategy: worktreeStrategy(currentBranch),
        mainBranchCheck: { cwd, baseRef: currentBranch },
      };
    }
    return {
      workspaceStrategy: { type: "root" } as const,
      mainBranchCheck: null,
    };
  });

  const actOnProposal: BotIssueTriageService["Service"]["actOnProposal"] = Effect.fnUntraced(
    function* (itemId, action, options) {
      const claimed = yield* stateMutex.withPermit(
        Effect.gen(function* () {
          const current = yield* loadState();
          const proposal = current.pendingProposals.find((entry) => entry.id === itemId);
          if (proposal === undefined) return { tag: "missing" as const };
          // A malformed persisted entry has no valid card, so it can never be acted on. Reject it
          // here as missing instead of letting a later `ProjectId.make` throw a defect.
          const triage = decodeInboxTriagePayload(proposal);
          if (Option.isNone(triage)) return { tag: "missing" as const };
          if (inFlightItems.has(itemId)) return { tag: "busy" as const };
          inFlightItems.add(itemId);
          return { tag: "claimed" as const, proposal, triage: triage.value };
        }),
      );
      if (claimed.tag !== "claimed")
        return failure(
          action,
          claimed.tag === "busy"
            ? "This proposal is already being handled."
            : "This proposal is no longer pending.",
        );

      return yield* Effect.gen(function* () {
        const proposal = claimed.proposal;
        const triage = claimed.triage;

        if (action === "ignore") {
          const result = yield* ignoreProposal(itemId);
          return result.ok
            ? ({
                ok: true,
                action,
                threadId: null,
                laneThreadId: null,
                workItemId: null,
                clarificationPrompt: null,
                message: "Ignored. This issue will not be proposed again.",
              } satisfies BotRouterActOnTriageResult)
            : failure(action, "This proposal is no longer pending.");
        }

        if (action === "clarify") {
          yield* removeProposalUninterruptibly(itemId);
          const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
          return {
            ok: true,
            action,
            threadId: settings?.botThreadId ?? null,
            laneThreadId: null,
            workItemId: null,
            clarificationPrompt: proposal.clarificationPrompt,
            message: null,
          } satisfies BotRouterActOnTriageResult;
        }

        if (action === "continue_thread") {
          if (Option.isNone(threadManagement))
            return failure(action, "Thread management is unavailable in this environment.");
          const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
          if (settings === null) return failure(action, "Server settings are unavailable.");
          if (triage.matchedThread === undefined)
            return failure(action, "No matching thread is recorded for this issue.");
          const targetThreadId = options?.threadId ?? triage.matchedThread.threadId;
          if (targetThreadId !== triage.matchedThread.threadId)
            return failure(
              action,
              "The selected thread is not the matching thread for this issue.",
            );
          const targetShell = yield* threadManagement.value
            .getThreadShell(targetThreadId)
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
              ),
            );
          if (targetShell === null) return failure(action, "The matching thread no longer exists.");
          const rejection = reusableThreadRejectionReason(targetShell, {
            botThreadId: settings.botThreadId,
          });
          if (rejection !== null) return failure(action, THREAD_REJECTION_MESSAGES[rejection]);
          if (!(yield* isAllowedProposalProject(targetShell.projectId, triage)))
            return failure(action, THREAD_REJECTION_MESSAGES.project_out_of_scope);
          const targetProject = yield* resolveTargetProject(
            targetShell.projectId,
            "The matching thread's project no longer exists.",
          );
          if (!targetProject.ok) return failure(action, targetProject.message);
          const sendResult = yield* threadManagement.value
            .sendToThread({
              projectId: targetShell.projectId,
              commandId: CommandId.make(`bot-triage-continue:${itemId}`),
              threadId: targetShell.id,
              messageId: MessageId.make(`bot-triage-continue-msg:${itemId}`),
              text: triageText(proposal, targetProject.shell.title),
              attachments: [],
              mode: "auto",
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.as({ ok: true as const }),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Bot triage continue thread failed", {
                      itemId,
                      threadId: targetShell.id,
                      cause,
                    }).pipe(Effect.as({ ok: false as const })),
              ),
            );
          if (!sendResult.ok)
            return failure(action, "Could not send the issue to the existing thread.");
          yield* removeProposalUninterruptibly(itemId);
          const workItemId = yield* associateIssueAndLink(
            proposal,
            triage,
            targetShell.projectId,
            targetShell.id,
          );
          yield* watchThreadForSupervision(targetShell.id);
          return {
            ok: true,
            action,
            threadId: targetShell.id,
            laneThreadId: null,
            workItemId,
            clarificationPrompt: null,
            message: "Sent issue to the existing thread.",
          } satisfies BotRouterActOnTriageResult;
        }

        if (action === "add_todo") {
          if (Option.isNone(workItems))
            return failure(action, "Work items are unavailable in this environment.");
          if (
            options?.projectId !== undefined &&
            !(yield* isAllowedProposalProject(options.projectId, triage))
          )
            return failure(action, "The selected project is outside this issue's scope.");
          const selected = yield* resolveTargetProject(
            options?.projectId ?? triage.projectId,
            options?.projectId !== undefined
              ? "The selected project no longer exists."
              : "The project no longer exists.",
          );
          if (!selected.ok) return failure(action, selected.message);
          const targetProjectId = selected.shell.id;
          const targetProjectTitle = selected.shell.title;
          const created = yield* workItems.value
            .mutate({
              type: "create",
              commandId: CommandId.make(`bot-triage-todo:${itemId}`),
              projectId: targetProjectId,
              title: TrimmedNonEmptyString.make(proposal.title),
              description: triageText(proposal, targetProjectTitle),
              constraints: [],
              acceptanceCriteria: [],
              priority: "P3",
              sources: [],
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Bot triage Todo creation failed", {
                      itemId,
                      cause,
                    }).pipe(Effect.as(null)),
              ),
            );
          if (created === null)
            return failure(action, "Could not add this issue to the Todo list.");
          yield* removeProposalUninterruptibly(itemId);
          return {
            ok: true,
            action,
            threadId: null,
            laneThreadId: null,
            workItemId: created.item.id,
            clarificationPrompt: null,
            message: "Added to the Todo list.",
          } satisfies BotRouterActOnTriageResult;
        }

        // start_lane: launch one visible top-level thread and let the caller bind its lane.
        if (Option.isNone(threadLaunch) || Option.isNone(providerRegistry))
          return failure(action, "Thread launching is unavailable in this environment.");
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (settings === null) return failure(action, "Server settings are unavailable.");
        if (
          options?.projectId !== undefined &&
          !(yield* isAllowedProposalProject(options.projectId, triage))
        )
          return failure(action, "The selected project is outside this issue's scope.");
        const targetProject = yield* resolveTargetProject(
          options?.projectId ?? triage.projectId,
          options?.projectId !== undefined
            ? "The selected project no longer exists."
            : "The project no longer exists.",
        );
        if (!targetProject.ok) return failure(action, targetProject.message);
        const projectShell = targetProject.shell;

        const providers = yield* providerRegistry.value.getProviders.pipe(
          Effect.orElseSucceed(() => []),
        );
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const modelSelection = resolveBotModelSelection({
          settings,
          providers,
          projectId: projectShell.id,
          now,
        });
        if (modelSelection === null)
          return failure(action, "No enabled provider or model is available for a new thread.");
        const { settings: projectSettings } = resolveProjectSettings(settings, projectShell.id);
        const runtimeMode = resolveRuntimeModeForProvider(
          projectSettings.defaultRuntimeMode,
          providers,
          modelSelection,
        );

        const nonGit = yield* threadLaunch.value
          .isNonGitProject(projectShell.id)
          .pipe(Effect.orElseSucceed(() => true));
        const { workspaceStrategy, mainBranchCheck } = yield* resolveLaunchWorkspaceStrategy(
          projectShell,
          projectSettings,
          nonGit,
        );
        if (workspaceStrategy.type === "worktree") {
          if (
            projectSettings.newWorktreesMainBranchOnly &&
            Option.isSome(git) &&
            typeof git.value.execute === "function" &&
            mainBranchCheck !== null
          ) {
            const mainBase = yield* isMainWorktreeBase(
              git.value,
              mainBranchCheck.cwd,
              mainBranchCheck.baseRef,
            ).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
              ),
            );
            if (mainBase === false) return failure(action, worktreeMainBranchError(false));
          }
          if (typeof threadLaunch.value.checkWorktreeBase === "function") {
            const checkFailure = yield* threadLaunch.value
              .checkWorktreeBase({
                projectId: projectShell.id,
                workspaceStrategy,
              })
              .pipe(
                Effect.as(null),
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.succeed(Cause.squash(cause)),
                ),
              );
            if (checkFailure !== null) {
              const message =
                checkFailure instanceof Error ? checkFailure.message : String(checkFailure);
              return failure(
                action,
                message.length > 0 ? message : "Could not start a worktree for this project.",
              );
            }
          }
        }

        const commandId = CommandId.make(`bot-triage-launch:${itemId}`);
        const launched = yield* threadLaunch.value
          .launch({
            commandId,
            projectId: projectShell.id,
            title: proposal.title,
            titleRenamed: true,
            modelSelection,
            runtimeMode,
            interactionMode: "default",
            workspaceStrategy,
            initialMessage: {
              messageId: MessageId.make(`bot-triage-init:${itemId}`),
              text: triageText(proposal, projectShell.title),
              attachments: [],
            },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot triage thread launch failed", {
                    itemId,
                    issueUrl: proposal.issueUrl,
                    cause,
                  }).pipe(Effect.as(null)),
            ),
          );
        if (launched === null) return failure(action, "Could not start a thread for this issue.");

        // The thread exists now, so removing the card must survive an interrupt; otherwise a retry
        // would launch a second thread for the same proposal.
        yield* removeProposalUninterruptibly(itemId);

        const workItemId = yield* associateIssueAndLink(
          proposal,
          triage,
          projectShell.id,
          launched.threadId,
        );
        yield* watchThreadForSupervision(launched.threadId);

        return {
          ok: true,
          action,
          threadId: launched.threadId,
          laneThreadId: null,
          workItemId,
          clarificationPrompt: null,
          message: "Started a thread for this issue.",
        } satisfies BotRouterActOnTriageResult;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inFlightItems.delete(itemId);
          }),
        ),
      );
    },
  );

  return BotIssueTriageService.of({
    syncSettings,
    sweepNewIssues,
    listPendingInboxItems,
    ignoreProposal,
    actOnProposal,
  });
});

export const layer = Layer.effect(BotIssueTriageService, make);
