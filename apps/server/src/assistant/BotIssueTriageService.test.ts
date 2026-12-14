import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  ThreadId,
  type IssueListEntry,
  type IssueListInput,
  type IssueListResult,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  type ServerProvider,
  type ServerSettings as ServerSettingsType,
  type WorkItem,
} from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsError } from "@t3tools/contracts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as WorkItemService from "../work-items/WorkItemService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { BotIssueTriageService, canonicalizeIssueUrl } from "./BotIssueTriageService.ts";
import * as TriageModule from "./BotIssueTriageService.ts";

const PROJECT_ID = ProjectId.make("project-app");
const BOT_THREAD_ID = ThreadId.make("thread-bot");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const DRIVER = ProviderDriverKind.make("codex");
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const HOUR = 3_600_000;
const NOW_ISO = IsoDateTime.make("2026-01-01T00:00:00.000Z");

const projectShell = (workspaceRoot: string): OrchestrationProjectShell =>
  ({
    id: PROJECT_ID,
    title: "App",
    workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  }) as unknown as OrchestrationProjectShell;

function makeProvider(): ServerProvider {
  return {
    instanceId: INSTANCE_ID,
    driver: DRIVER,
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: NOW_ISO,
    models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    supportedRuntimeModes: ["auto", "full-access", "approval-required"],
  };
}

function entry(overrides: {
  key: string;
  createdAt: string;
  updatedAt?: string;
  tracker?: string;
  url?: string;
  title?: string;
  projectId?: ProjectId;
  projectTitle?: string;
  host?: string;
  scope?: string;
}): IssueListEntry {
  const tracker = overrides.tracker ?? "github";
  const url =
    overrides.url ??
    (tracker === "meituan"
      ? `https://mep.sankuai.com/app/ones/space/1/workItem/requirement/detail/${overrides.key}`
      : `https://github.com/acme/app/issues/${overrides.key}`);
  return {
    projectId: overrides.projectId ?? PROJECT_ID,
    projectTitle: overrides.projectTitle ?? "App",
    tracker,
    host: overrides.host ?? (tracker === "meituan" ? "mep.sankuai.com" : "github.com"),
    scope: overrides.scope ?? (tracker === "meituan" ? "1" : "acme/app"),
    key: overrides.key,
    displayKey: tracker === "meituan" ? `W-${overrides.key}` : `#${overrides.key}`,
    title: overrides.title ?? `Issue ${overrides.key}`,
    url,
    author: null,
    state: { name: "open", boardCategory: "todo" },
    createdAt: overrides.createdAt,
    updatedAt: overrides.updatedAt ?? overrides.createdAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
  } as unknown as IssueListEntry;
}

function namedProjectShell(
  id: string,
  title: string,
  workspaceRoot: string,
  overrides: Partial<OrchestrationProjectShell> = {},
): OrchestrationProjectShell {
  return {
    ...projectShell(workspaceRoot),
    id: ProjectId.make(id),
    title,
    workspaceRoot,
    ...overrides,
  } as OrchestrationProjectShell;
}

function activeThreadShell(input: {
  readonly id: string;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly branch: string | null;
  readonly updatedAtMs?: number;
  readonly settledAt?: DateTime.Utc | null;
  readonly issues?: ReadonlyArray<{
    readonly displayKey: string;
    readonly key: string;
    readonly title: string;
    readonly url: string;
  }>;
}): OrchestrationV2ThreadShell {
  const id = ThreadId.make(input.id);
  return {
    id,
    projectId: input.projectId,
    title: input.title,
    branch: input.branch,
    issues: input.issues ?? [],
    updatedAt: DateTime.makeUnsafe(input.updatedAtMs ?? T0),
    deletedAt: null,
    archivedAt: null,
    settledOverride: null,
    settledAt: input.settledAt ?? null,
    lineage: {
      rootThreadId: id,
      parentThreadId: null,
      relationshipToParent: null,
    },
  } as unknown as OrchestrationV2ThreadShell;
}

function listResult(entries: ReadonlyArray<IssueListEntry>): IssueListResult {
  return {
    viewers: {},
    trackers: [],
    entries: [...entries],
    errors: [],
    nextCursors: {},
  };
}

function persistedProposal(overrides: Record<string, unknown> = {}) {
  return {
    id: "triage:seed",
    createdAt: iso(T0),
    projectId: "project-app",
    projectTitle: "App",
    tracker: "github",
    host: "github.com",
    scope: "acme/app",
    issueKey: "1",
    displayKey: "#1",
    issueUrl: "https://github.com/acme/app/issues/1",
    title: "Issue 1",
    problemSummary: "Problem",
    suspectedFiles: [],
    missingInfo: "Missing",
    clarificationPrompt: "Prompt",
    ...overrides,
  };
}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

interface Harness {
  readonly layer: Layer.Layer<
    BotIssueTriageService | ServerSettings.ServerSettingsService,
    PlatformError.PlatformError | ServerSettingsError,
    FileSystem.FileSystem | Path.Path
  >;
  readonly settings: Partial<ServerSettingsType>;
  readonly listCalls: Array<IssueListInput>;
  readonly mutations: Array<Record<string, unknown>>;
  readonly launches: Array<Record<string, unknown>>;
  readonly links: Array<Record<string, unknown>>;
  readonly associations: Array<Record<string, unknown>>;
  readonly sends: Array<Record<string, unknown>>;
  readonly worktreeChecks: Array<Record<string, unknown>>;
  readonly prompts: Array<string>;
  readonly calls: {
    getShellSnapshot: number;
    listShells: number;
    getShell: number;
    getThreadShell: number;
  };
  readonly baseDir: string;
}

function makeHarness(input: {
  baseDir: string;
  settings: Partial<ServerSettingsType>;
  list: (call: IssueListInput, index: number) => IssueListResult;
  detailBody?: string;
  trackedItems?: ReadonlyArray<WorkItem>;
  nonGit?: boolean;
  textReply?: {
    problemSummary: string;
    suspectedFiles: ReadonlyArray<string>;
    missingInfo: string;
    clarificationPrompt: string;
    recommendedProjectId?: string | null;
    matchedThreadId?: string | null;
    matchedThreadReason?: string | null;
  } | null;
  withTextGenerator?: boolean;
  launches?: Array<Record<string, unknown>>;
  mutations?: Array<Record<string, unknown>>;
  /** Holds issue detail reads so a test can change settings mid-sweep. */
  detailGate?: Deferred.Deferred<void>;
  detailEntered?: Deferred.Deferred<void>;
  /** Holds the thread launch so a test can race a second action against it. */
  launchGate?: Deferred.Deferred<void>;
  launchEntered?: Deferred.Deferred<void>;
  projects?: ReadonlyArray<OrchestrationProjectShell>;
  projectsForScope?: ReadonlyArray<OrchestrationProjectShell>;
  git?: {
    readCurrentBranch?: (cwd: string) => Effect.Effect<string | null, never>;
    resolvePrimaryRemoteName?: (cwd: string) => Effect.Effect<string, never>;
    resolveDefaultBranchName?: (cwd: string, remote: string) => Effect.Effect<string | null, never>;
    resolveCommit?: (input: {
      cwd: string;
      revision: string;
    }) => Effect.Effect<{ commitSha: string }, never>;
    execute?: (input: {
      operation: string;
      cwd: string;
      args: ReadonlyArray<string>;
    }) => Effect.Effect<
      {
        stdout: string;
        stderr: string;
        exitCode: never;
        stdoutTruncated: boolean;
        stderrTruncated: boolean;
      },
      never
    >;
  };
  checkWorktreeBase?: (input: unknown) => Effect.Effect<void, never>;
  resolveClientWorkspaceStrategy?: (input: unknown) => Effect.Effect<unknown, never>;
  threadManagement?: {
    threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
    snapshotThreads?: () => ReadonlyArray<OrchestrationV2ThreadShell>;
    getThreadShell?: (threadId: ThreadId) => OrchestrationV2ThreadShell | null;
    sendToThread?: (input: unknown) => Effect.Effect<unknown, never>;
  };
}): Harness {
  const listCalls: Array<IssueListInput> = [];
  const mutations = input.mutations ?? [];
  const launches = input.launches ?? [];
  const links: Array<Record<string, unknown>> = [];
  const associations: Array<Record<string, unknown>> = [];
  const sends: Array<Record<string, unknown>> = [];
  const worktreeChecks: Array<Record<string, unknown>> = [];
  const prompts: Array<string> = [];
  const calls = { getShellSnapshot: 0, listShells: 0, getShell: 0, getThreadShell: 0 };
  const shell = projectShell(input.baseDir + "/app");
  const projectShells = input.projects ?? [shell];
  const threadShells = input.threadManagement?.threads ?? [];

  const threadManagementConfig = input.threadManagement;
  const threadManagementLayer =
    threadManagementConfig === undefined
      ? Layer.empty
      : Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getShellSnapshot: () =>
            Effect.sync(() => {
              calls.getShellSnapshot += 1;
              return {
                schemaVersion: 1,
                snapshotSequence: 0,
                threads:
                  threadManagementConfig.snapshotThreads?.() ??
                  threadManagementConfig.threads ??
                  [],
                archivedThreads: [],
              } as never;
            }),
          getThreadShell: (threadId: ThreadId) =>
            Effect.sync(() => {
              calls.getThreadShell += 1;
              return (
                threadManagementConfig.getThreadShell?.(threadId) ??
                threadShells.find((thread) => thread.id === threadId) ??
                null
              );
            }),
          sendToThread: (sendInput: unknown) =>
            Effect.gen(function* () {
              sends.push(sendInput as unknown as Record<string, unknown>);
              if (threadManagementConfig.sendToThread !== undefined) {
                yield* threadManagementConfig.sendToThread(sendInput);
              }
              return {} as never;
            }),
        } as unknown as ThreadManagementService.ThreadManagementServiceShape);
  const layer = TriageModule.layer.pipe(
    Layer.provide(ServerConfig.ServerConfig.layerTest(input.baseDir, input.baseDir)),
    Layer.provideMerge(
      ServerSettings.layerTest({
        ...input.settings,
        textGenerationModelSelection: {
          instanceId: INSTANCE_ID,
          model: "gpt-5.4",
        },
        ...(input.withTextGenerator
          ? {
              textGenerators: {
                [INSTANCE_ID]: {
                  kind: "openaiCompatible" as const,
                  baseUrl: "https://models.example/v1",
                  apiKey: "test-key",
                  enabled: true,
                },
              },
            }
          : {}),
      }),
    ),
    Layer.provide(
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunHostWork: Effect.succeed(true),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        listShells: () =>
          Effect.sync(() => {
            calls.listShells += 1;
            return projectShells;
          }),
        getShell: (projectId) =>
          Effect.sync(() => {
            calls.getShell += 1;
            return Option.fromNullishOr(projectShells.find((item) => item.id === projectId));
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(IssueService.IssueService)({
        list: (call) =>
          Effect.sync(() => {
            const result = input.list(call, listCalls.length);
            listCalls.push(call);
            return result;
          }),
        detail: () =>
          Effect.gen(function* () {
            if (input.detailEntered !== undefined)
              yield* Deferred.succeed(input.detailEntered, undefined);
            if (input.detailGate !== undefined) yield* Deferred.await(input.detailGate);
            return { body: input.detailBody ?? "" } as never;
          }),
        ...(input.projectsForScope === undefined
          ? {}
          : { projectsForScope: () => Effect.succeed(input.projectsForScope!) }),
      }),
    ),
    Layer.provide(
      Layer.mock(WorkItemService.WorkItemService)({
        listActiveFull: () => Effect.succeed(input.trackedItems ?? []),
        mutate: (mutation) =>
          Effect.sync(() => {
            mutations.push(mutation as unknown as Record<string, unknown>);
            return { item: { id: "work-item-created" } } as never;
          }),
        associateIssue: (association) =>
          Effect.sync(() => {
            associations.push(association as unknown as Record<string, unknown>);
            return { id: "work-item-associated" } as never;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        isNonGitProject: () => Effect.succeed(input.nonGit ?? false),
        checkWorktreeBase: (check) =>
          Effect.gen(function* () {
            worktreeChecks.push(check as unknown as Record<string, unknown>);
            if (input.checkWorktreeBase !== undefined) yield* input.checkWorktreeBase(check);
          }),
        ...(input.resolveClientWorkspaceStrategy === undefined
          ? {}
          : { resolveClientWorkspaceStrategy: input.resolveClientWorkspaceStrategy as never }),
        launch: (launch) =>
          Effect.gen(function* () {
            launches.push(launch as unknown as Record<string, unknown>);
            if (input.launchEntered !== undefined)
              yield* Deferred.succeed(input.launchEntered, undefined);
            if (input.launchGate !== undefined) yield* Deferred.await(input.launchGate);
            return { threadId: ThreadId.make("thread-launched") } as never;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadIssueService.ThreadIssueService)({
        link: (link) =>
          Effect.sync(() => {
            links.push(link as unknown as Record<string, unknown>);
            return { alreadyLinked: false };
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        scratchRoot: Effect.succeedNone,
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([makeProvider()]),
      }),
    ),
    Layer.provide(
      Layer.mock(TextGenerators.TextGenerators)({
        runner: () =>
          Effect.succeed(
            input.textReply === undefined || input.textReply === null
              ? undefined
              : (((request: { readonly prompt?: string }) => {
                  prompts.push(request.prompt ?? "");
                  return Effect.succeed(input.textReply);
                }) as never),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        readCurrentBranch: input.git?.readCurrentBranch ?? (() => Effect.succeed("main")),
        ...(input.git?.resolvePrimaryRemoteName === undefined
          ? {}
          : { resolvePrimaryRemoteName: input.git.resolvePrimaryRemoteName }),
        ...(input.git?.resolveDefaultBranchName === undefined
          ? {}
          : { resolveDefaultBranchName: input.git.resolveDefaultBranchName }),
        ...(input.git?.resolveCommit === undefined
          ? {}
          : { resolveCommit: input.git.resolveCommit }),
        ...(input.git?.execute === undefined ? {} : { execute: input.git.execute }),
      }),
    ),
    Layer.provide(threadManagementLayer),
    Layer.provide(NodeCrypto.layer),
  );

  return {
    layer,
    settings: input.settings,
    listCalls,
    mutations,
    launches,
    links,
    associations,
    sends,
    worktreeChecks,
    prompts,
    calls,
    baseDir: input.baseDir,
  };
}

const enabledSettings = {
  botEnabled: true,
  botThreadId: BOT_THREAD_ID,
  botAutoTriageNewIssues: true,
  botModelSelection: { instanceId: INSTANCE_ID, model: "gpt-5.4" },
  botGlobalSupervision: true,
} satisfies Partial<ServerSettingsType>;

describe("BotIssueTriageService", () => {
  it.effect("does nothing while the switch is off", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-off-" });
      const harness = makeHarness({
        baseDir,
        settings: { ...enabledSettings, botAutoTriageNewIssues: false },
        list: () => listResult([entry({ key: "1", createdAt: iso(T0) })]),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* triage.sweepNewIssues();
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(harness.layer));

      assert.equal(harness.listCalls.length, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("records a watermark when first enabled and never backfills the backlog", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-baseline-" });
      yield* TestClock.setTime(T0);
      const history = [
        entry({ key: "1", createdAt: iso(T0 - 5 * HOUR) }),
        entry({ key: "2", createdAt: iso(T0 - 4 * HOUR) }),
        entry({ key: "3", createdAt: iso(T0 - 3 * HOUR) }),
        entry({ key: "4", createdAt: iso(T0 - 2 * HOUR) }),
        entry({ key: "5", createdAt: iso(T0 - HOUR) }),
      ];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: () => listResult(history),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        // The baseline read is the only listing, and it proposes nothing.
        assert.equal(harness.listCalls.length, 1);
        assert.equal(harness.listCalls[0]!.limit, 100);
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
        yield* triage.sweepNewIssues();
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("proposes only new issues, one sort for ONES and GitHub, and skips tracked ones", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-sweep-" });
      yield* TestClock.setTime(T0);
      const history = [entry({ key: "1", createdAt: iso(T0 - 9 * HOUR) })];
      const fresh = [
        entry({ key: "10", tracker: "meituan", createdAt: iso(T0 + 2 * HOUR) }),
        entry({ key: "11", tracker: "github", createdAt: iso(T0 + HOUR) }),
        entry({
          key: "12",
          createdAt: iso(T0 + 3 * HOUR),
          url: "https://github.com/acme/app/issues/12/",
        }),
        entry({
          key: "13",
          createdAt: iso(T0 + 4 * HOUR),
          url: "https://github.com/acme/app/issues/13#issuecomment-1",
        }),
      ];
      const trackedItems = [
        {
          id: "work-item-1",
          delivery: {
            issue: { provider: "github", id: "13", url: fresh[3]!.url, repository: "acme/app" },
          },
        },
      ] as unknown as ReadonlyArray<WorkItem>;
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult(history) : listResult(fresh)),
        trackedItems,
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();

        const proposals = yield* triage.listPendingInboxItems(new Set());
        // Three per sweep, oldest first; the tracked issue (#13) and the duplicate are absent.
        assert.equal(proposals.length, 3);
        assert.deepEqual(
          proposals.map((proposal) => proposal.triage?.issueKey),
          ["11", "10", "12"],
        );
        for (const proposal of proposals) {
          assert.equal(proposal.kind, "triage_proposal");
          assert.isAtMost(proposal.triage!.problemSummary.length, 320);
          assert.isAtMost(proposal.triage!.missingInfo.length, 320);
          assert.isTrue(proposal.triage!.clarificationPrompt.length > 0);
        }

        const sweepCall = harness.listCalls.find((call) => call.limit === 30);
        assert.isDefined(sweepCall);
        assert.equal(sweepCall!.sort, "updated");
        assert.isTrue(harness.listCalls.every((call) => call.sort !== "created"));
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resets the watermark when switched off, so the gap never arrives later", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-reset-" });
      yield* TestClock.setTime(T0);
      const history = [entry({ key: "1", createdAt: iso(T0 - 9 * HOUR) })];
      const duringOff = entry({ key: "20", createdAt: iso(T0 + HOUR) });
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult(history) : listResult([duringOff])),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        const settingsService = yield* ServerSettings.ServerSettingsService;
        yield* triage.syncSettings(yield* settingsService.getSettings);

        // Off: the watermark is cleared while pending cards and ignores stay.
        yield* settingsService.updateSettings({ botAutoTriageNewIssues: false });
        yield* TestClock.adjust(2 * HOUR);
        yield* triage.syncSettings(yield* settingsService.getSettings);

        // On again at T0+2h: the issue created during the off period is older than the new
        // watermark, so neither the snapshot nor the sweep proposes it.
        yield* settingsService.updateSettings({ botAutoTriageNewIssues: true });
        yield* TestClock.adjust(HOUR);
        yield* triage.syncSettings(yield* settingsService.getSettings);
        yield* triage.sweepNewIssues();
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotIssueTriageService actions", () => {
  it.effect("clarifies without side effects and adds a zero-form Todo", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-actions-" });
      yield* TestClock.setTime(T0);
      const fresh = [
        entry({ key: "30", createdAt: iso(T0 + HOUR), title: "Login fails" }),
        entry({ key: "31", createdAt: iso(T0 + 2 * HOUR), title: "Checkout is slow" }),
      ];
      const mutations: Array<Record<string, unknown>> = [];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        detailBody: "Users cannot log in after the last release.",
        mutations,
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const proposals = yield* triage.listPendingInboxItems(new Set());
        assert.equal(proposals.length, 2);
        const login = proposals.find((proposal) => proposal.triage?.issueKey === "30");
        const checkout = proposals.find((proposal) => proposal.triage?.issueKey === "31");
        assert.isDefined(login);
        assert.isDefined(checkout);

        const clarify = yield* triage.actOnProposal(login!.id, "clarify");
        assert.isTrue(clarify.ok);
        assert.equal(clarify.threadId, BOT_THREAD_ID);
        assert.isTrue((clarify.clarificationPrompt ?? "").includes("Login fails"));
        assert.deepEqual(harness.mutations, []);
        assert.deepEqual(harness.launches, []);

        const todo = yield* triage.actOnProposal(checkout!.id, "add_todo");
        assert.isTrue(todo.ok);
        assert.equal(todo.workItemId, "work-item-created");
        assert.equal(harness.mutations.length, 1);
        const mutation = harness.mutations[0]!;
        assert.equal(mutation.type, "create");
        assert.isUndefined(mutation.delivery);
        assert.isTrue(
          String(mutation.description).includes("https://github.com/acme/app/issues/31"),
        );
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps an ignored issue ignored after a restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-ignore-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "70", createdAt: iso(T0 + HOUR), title: "Noisy alert" })];

      const first = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
      });
      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...first.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        const ignored = yield* triage.actOnProposal(proposal!.id, "ignore");
        assert.isTrue(ignored.ok);
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(first.layer));

      const stateFile = `${baseDir}/bot/triage-state.json`;
      const persisted = yield* fs.readFileString(stateFile);
      assert.include(persisted, "ignoredUrls");
      assert.include(persisted, "https://github.com/acme/app/issues/70");
      // Drop the seen set so only the persisted ignore can keep this issue out of the next sweep.
      const tampered = JSON.parse(persisted) as { seenUrls: Record<string, string> };
      tampered.seenUrls = {};
      yield* fs.writeFileString(stateFile, JSON.stringify(tampered));

      // A fresh process reads the stored ignore and never proposes that issue again.
      const second = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
      });
      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...second.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(2 * HOUR);
        yield* triage.sweepNewIssues();
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(second.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("starts a supervised lane without ever launching twice", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-lane-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "40", createdAt: iso(T0 + HOUR), title: "Crash on save" })];
      const mutations: Array<Record<string, unknown>> = [];
      const launches: Array<Record<string, unknown>> = [];
      const harness = makeHarness({
        baseDir,
        settings: { ...enabledSettings, botGlobalSupervision: false },
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        launches,
        mutations,
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        const settingsService = yield* ServerSettings.ServerSettingsService;
        yield* triage.syncSettings(yield* settingsService.getSettings);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);

        const started = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isTrue(started.ok);
        assert.equal(started.threadId, ThreadId.make("thread-launched"));
        assert.equal(started.workItemId, "work-item-associated");
        assert.equal(harness.launches.length, 1);
        assert.deepEqual(harness.mutations, []);
        const strategy = harness.launches[0]!.workspaceStrategy as {
          type: string;
          baseRef?: string;
        };
        assert.equal(strategy.type, "worktree");
        assert.equal(strategy.baseRef, "main");
        assert.equal(harness.links.length, 1);
        assert.equal(harness.associations.length, 1);
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);

        // The card is gone, so a second click cannot launch another thread.
        const again = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isFalse(again.ok);
        assert.equal(harness.launches.length, 1);

        const settings = yield* settingsService.getSettings;
        assert.isTrue(settings.botWatchedThreadIds.includes(ThreadId.make("thread-launched")));
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotIssueTriageService scope and ownership guards", () => {
  it.effect("rejects project overrides outside the proposal scope", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-scope-guard-" });
      yield* TestClock.setTime(T0);
      const app = namedProjectShell("project-app", "App", `${baseDir}/app`);
      const other = namedProjectShell("project-other", "Other", `${baseDir}/other`);
      const fresh = [
        entry({
          key: "300",
          createdAt: iso(T0 + HOUR),
          title: "Scoped issue",
          projectId: app.id,
          projectTitle: app.title,
        }),
      ];
      const mutations: Array<Record<string, unknown>> = [];
      const launches: Array<Record<string, unknown>> = [];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        projects: [app, other],
        projectsForScope: [app],
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        mutations,
        launches,
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);

        const started = yield* triage.actOnProposal(proposal!.id, "start_lane", {
          projectId: other.id,
        });
        assert.isFalse(started.ok);
        assert.include(started.message ?? "", "outside this issue's scope");
        assert.equal(harness.launches.length, 0);

        const todo = yield* triage.actOnProposal(proposal!.id, "add_todo", {
          projectId: other.id,
        });
        assert.isFalse(todo.ok);
        assert.include(todo.message ?? "", "outside this issue's scope");
        assert.equal(harness.mutations.length, 0);
        assert.equal((yield* triage.listPendingInboxItems(new Set())).length, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects archived target projects for start_lane, add_todo, and continue_thread", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-archived-" });
      yield* TestClock.setTime(T0);
      const archived = namedProjectShell("project-archived", "Archived", `${baseDir}/archived`, {
        archivedAt: IsoDateTime.make("2026-01-02T00:00:00.000Z"),
      } as never);
      const assetThread = activeThreadShell({
        id: "thread-asset",
        projectId: archived.id,
        title: "【资产盘点】功能开发",
        branch: "lg/asset-inventory-mvp",
      });
      const fresh = [
        entry({
          key: "301",
          tracker: "meituan",
          createdAt: iso(T0 + HOUR),
          title: "【资产盘点】导出excel内容优化",
          projectId: archived.id,
          projectTitle: archived.title,
        }),
      ];
      const mutations: Array<Record<string, unknown>> = [];
      const launches: Array<Record<string, unknown>> = [];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        projects: [archived],
        projectsForScope: [archived],
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        mutations,
        launches,
        threadManagement: { threads: [assetThread] },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        assert.equal(proposal!.triage!.matchedThread, undefined);

        for (const action of ["start_lane", "add_todo", "continue_thread"] as const) {
          const result = yield* triage.actOnProposal(proposal!.id, action);
          assert.isFalse(result.ok, action);
          assert.include(result.message ?? "", "archived", action);
        }
        assert.equal(harness.launches.length, 0);
        assert.equal(harness.mutations.length, 0);
        assert.equal(harness.sends.length, 0);
        assert.equal((yield* triage.listPendingInboxItems(new Set())).length, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects client thread ids without a recorded match or outside the scope", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-thread-guard-" });
      yield* TestClock.setTime(T0);
      const app = namedProjectShell("project-app", "App", `${baseDir}/app`);
      const other = namedProjectShell("project-other", "Other", `${baseDir}/other`);
      const matchedThread = activeThreadShell({
        id: "thread-matched",
        projectId: app.id,
        title: "Matched thread",
        branch: "lg/matched",
      });
      const otherThread = activeThreadShell({
        id: "thread-other",
        projectId: app.id,
        title: "Other thread",
        branch: "lg/other",
      });
      const outsideThread = activeThreadShell({
        id: "thread-outside",
        projectId: other.id,
        title: "Outside thread",
        branch: "lg/outside",
      });
      yield* fs.makeDirectory(`${baseDir}/bot`, { recursive: true });
      yield* fs.writeFileString(
        `${baseDir}/bot/triage-state.json`,
        JSON.stringify({
          version: 1,
          watermarkIso: iso(T0),
          baselineComplete: true,
          seenUrls: {},
          ignoredUrls: {},
          pendingProposals: [
            persistedProposal({ id: "triage:no-match" }),
            persistedProposal({
              id: "triage:matched",
              matchedThread: {
                threadId: matchedThread.id,
                projectId: app.id,
                projectTitle: app.title,
                title: "Matched thread",
                branch: "lg/matched",
              },
            }),
            persistedProposal({
              id: "triage:outside",
              matchedThread: {
                threadId: outsideThread.id,
                projectId: app.id,
                projectTitle: app.title,
                title: "Outside thread",
                branch: "lg/outside",
              },
            }),
          ],
        }),
      );
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        projects: [app, other],
        projectsForScope: [app],
        list: () => listResult([]),
        threadManagement: { threads: [matchedThread, otherThread, outsideThread] },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        const noMatch = yield* triage.actOnProposal("triage:no-match", "continue_thread", {
          threadId: otherThread.id,
        });
        assert.isFalse(noMatch.ok);
        assert.include(noMatch.message ?? "", "No matching thread");

        const mismatched = yield* triage.actOnProposal("triage:matched", "continue_thread", {
          threadId: otherThread.id,
        });
        assert.isFalse(mismatched.ok);
        assert.include(mismatched.message ?? "", "not the matching thread");

        const outside = yield* triage.actOnProposal("triage:outside", "continue_thread");
        assert.isFalse(outside.ok);
        assert.include(outside.message ?? "", "outside this issue's scope");
        assert.equal(harness.sends.length, 0);

        const continued = yield* triage.actOnProposal("triage:matched", "continue_thread", {
          threadId: matchedThread.id,
        });
        assert.isTrue(continued.ok);
        assert.equal(continued.threadId, matchedThread.id);
        assert.equal(harness.sends.length, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotIssueTriageService scout", () => {
  it.effect("falls back to a deterministic three-line summary without a text generator", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-fallback-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "50", createdAt: iso(T0 + HOUR), title: "Slow dashboard" })];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        detailBody: "",
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        assert.equal(proposal!.triage!.problemSummary, "Slow dashboard");
        assert.deepEqual(proposal!.triage!.suspectedFiles, []);
        assert.isTrue(proposal!.triage!.missingInfo.length > 0);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rescans files for the final project when the model switches projects", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-rescan-" });
      const rootA = `${baseDir}/alpha`;
      const rootB = `${baseDir}/beta`;
      yield* fs.makeDirectory(rootA, { recursive: true });
      yield* fs.makeDirectory(rootB, { recursive: true });
      yield* fs.writeFileString(`${rootA}/legacy-widget.ts`, "export {};\n");
      yield* fs.writeFileString(`${rootB}/upload-queue.ts`, "export {};\n");
      yield* TestClock.setTime(T0);
      const alpha = namedProjectShell("project-alpha", "Alpha", rootA);
      const beta = namedProjectShell("project-beta", "Beta", rootB);
      const fresh = [
        entry({
          key: "61",
          createdAt: iso(T0 + HOUR),
          title: "Upload queue stalls",
          projectId: alpha.id,
          projectTitle: alpha.title,
        }),
      ];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        projects: [alpha, beta],
        projectsForScope: [alpha, beta],
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        withTextGenerator: true,
        textReply: {
          problemSummary: "Uploads stall.",
          suspectedFiles: ["legacy-widget.ts"],
          missingInfo: "Which upload?",
          clarificationPrompt: "Which upload stalls?",
          recommendedProjectId: beta.id,
        },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        assert.equal(proposal!.triage!.projectId, beta.id);
        assert.deepEqual(proposal!.triage!.suspectedFiles, ["upload-queue.ts"]);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses structured generator output when a text generator is configured", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-generate-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "60", createdAt: iso(T0 + HOUR), title: "Broken upload" })];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        withTextGenerator: true,
        textReply: {
          problemSummary: "Uploads fail with a 500 after the storage change.",
          suspectedFiles: ["src/upload.ts"],
          missingInfo: "Which file sizes reproduce it?",
          clarificationPrompt: "Which upload sizes fail?",
        },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        assert.equal(
          proposal!.triage!.problemSummary,
          "Uploads fail with a 500 after the storage change.",
        );
        assert.deepEqual(proposal!.triage!.suspectedFiles, ["src/upload.ts"]);
        assert.equal(proposal!.triage!.clarificationPrompt, "Which upload sizes fail?");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotIssueTriageService boundaries", () => {
  it.effect("detects a newly assigned old issue only while the baseline is complete", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-assigned-" });
      yield* TestClock.setTime(T0);
      const assigned = entry({
        key: "80",
        createdAt: iso(T0 - 5 * HOUR),
        updatedAt: iso(T0 + 30 * 60 * 1000),
        title: "Reassigned to me",
      });
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult([assigned])),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const proposals = yield* triage.listPendingInboxItems(new Set());
        assert.deepEqual(
          proposals.map((proposal) => proposal.triage?.issueKey),
          ["80"],
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never backfills a newly assigned issue when the baseline is incomplete", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-incomplete-" });
      yield* TestClock.setTime(T0);
      const assigned = entry({
        key: "81",
        createdAt: iso(T0 - 5 * HOUR),
        updatedAt: iso(T0 + 30 * 60 * 1000),
      });
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        // A next page on the last allowed page proves the snapshot is incomplete.
        list: (call) =>
          call.limit === 100
            ? { ...listResult([]), nextCursors: { github: "cursor-1" } }
            : listResult([assigned]),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drops newly-assigned detection once the seen set overflows its cap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-overflow-" });
      yield* TestClock.setTime(T0);
      const seenUrls: Record<string, string> = {};
      for (let index = 0; index < 500; index += 1) {
        seenUrls[`https://github.com/acme/app/issues/seen-${index}`] = iso(T0);
      }
      const stateFile = `${baseDir}/bot/triage-state.json`;
      yield* fs.makeDirectory(`${baseDir}/bot`, { recursive: true });
      yield* fs.writeFileString(
        stateFile,
        JSON.stringify({
          version: 1,
          watermarkIso: iso(T0),
          baselineComplete: true,
          seenUrls,
          ignoredUrls: {},
          pendingProposals: [],
        }),
      );

      const sweeps = [
        entry({ key: "82", createdAt: iso(T0 - 5 * HOUR), updatedAt: iso(T0 + HOUR) }),
        entry({ key: "83", createdAt: iso(T0 - 5 * HOUR), updatedAt: iso(T0 + 2 * HOUR) }),
      ];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult([sweeps.shift()!])),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        assert.deepEqual(
          (yield* triage.listPendingInboxItems(new Set())).map(
            (proposal) => proposal.triage?.issueKey,
          ),
          ["82"],
        );
        const persisted = JSON.parse(yield* fs.readFileString(stateFile)) as {
          baselineComplete: boolean;
        };
        assert.isFalse(persisted.baselineComplete);

        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        assert.deepEqual(
          (yield* triage.listPendingInboxItems(new Set())).map(
            (proposal) => proposal.triage?.issueKey,
          ),
          ["82"],
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not persist a proposal when the switch turns off mid-analysis", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-race-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "84", createdAt: iso(T0 + HOUR), title: "Racy issue" })];
      const detailGate = yield* Deferred.make<void>();
      const detailEntered = yield* Deferred.make<void>();
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        detailGate,
        detailEntered,
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        const settingsService = yield* ServerSettings.ServerSettingsService;
        yield* triage.syncSettings(yield* settingsService.getSettings);
        yield* TestClock.adjust(HOUR);

        const sweep = yield* triage.sweepNewIssues().pipe(Effect.forkChild);
        yield* Deferred.await(detailEntered);
        yield* settingsService.updateSettings({ botAutoTriageNewIssues: false });
        yield* triage.syncSettings(yield* settingsService.getSettings);
        yield* Deferred.succeed(detailGate, undefined);
        yield* Fiber.join(sweep);

        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resets the watermark when the whole Bot is switched off", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-bot-off-" });
      yield* TestClock.setTime(T0);
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: () => listResult([]),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        const settingsService = yield* ServerSettings.ServerSettingsService;
        yield* triage.syncSettings(yield* settingsService.getSettings);
        yield* settingsService.updateSettings({ botEnabled: false });
        yield* TestClock.adjust(HOUR);
        yield* triage.syncSettings(yield* settingsService.getSettings);

        const persisted = JSON.parse(
          yield* fs.readFileString(`${baseDir}/bot/triage-state.json`),
        ) as { watermarkIso: string | null };
        assert.isNull(persisted.watermarkIso);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("links a non-GitHub tracker when starting a lane", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-linear-" });
      yield* TestClock.setTime(T0);
      const linear = {
        ...entry({ key: "ABC-1", createdAt: iso(T0 + HOUR), title: "Linear issue" }),
        tracker: "linear",
        host: "linear.app",
        scope: "acme",
        displayKey: "ABC-1",
        url: "https://linear.app/acme/issue/ABC-1/linear-issue",
      } as IssueListEntry;
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult([linear])),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        const started = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isTrue(started.ok);
        assert.equal(harness.links.length, 1);
        assert.deepEqual((harness.links[0]!.ref as { tracker: string }).tracker, "linear");
        assert.equal(harness.associations.length, 0);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips unsafe or oversized persisted proposals instead of failing the inbox", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-decode-" });
      yield* TestClock.setTime(T0);
      const proposal = (overrides: Record<string, unknown>) => ({
        id: "triage:1",
        createdAt: iso(T0),
        projectId: "project-app",
        projectTitle: "App",
        tracker: "github",
        host: "github.com",
        scope: "acme/app",
        issueKey: "1",
        displayKey: "#1",
        issueUrl: "https://github.com/acme/app/issues/1",
        title: "Issue 1",
        problemSummary: "Problem",
        suspectedFiles: [],
        missingInfo: "Missing",
        clarificationPrompt: "Prompt",
        ...overrides,
      });
      yield* fs.makeDirectory(`${baseDir}/bot`, { recursive: true });
      yield* fs.writeFileString(
        `${baseDir}/bot/triage-state.json`,
        JSON.stringify({
          version: 1,
          watermarkIso: iso(T0),
          baselineComplete: true,
          seenUrls: {},
          ignoredUrls: {},
          pendingProposals: [
            proposal({ id: "triage:valid" }),
            proposal({ id: "triage:blank-project", projectId: "" }),
            proposal({ id: "triage:js", issueUrl: "javascript:alert(1)" }),
            proposal({ id: "triage:big", problemSummary: "x".repeat(321) }),
          ],
        }),
      );
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: () => listResult([]),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        const items = yield* triage.listPendingInboxItems(new Set());
        assert.deepEqual(
          items.map((item) => item.id),
          ["triage:valid"],
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the deterministic lines when the model returns blank fields", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-blank-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "85", createdAt: iso(T0 + HOUR), title: "Blank model fields" })];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult([fresh[0]!])),
        withTextGenerator: true,
        textReply: {
          problemSummary: "   ",
          suspectedFiles: [],
          missingInfo: "",
          clarificationPrompt: "  ",
        },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        assert.equal(proposal!.triage!.problemSummary, "Blank model fields");
        assert.isAtLeast(proposal!.triage!.missingInfo.length, 1);
        assert.include(proposal!.triage!.clarificationPrompt, "Blank model fields");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "ignores workspace symlinks that point outside the project",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-symlink-" });
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-outside-" });
        yield* TestClock.setTime(T0);
        yield* fs.makeDirectory(`${baseDir}/app/src`, { recursive: true });
        yield* fs.writeFileString(`${baseDir}/app/src/login-handler.ts`, "export {};\n");
        yield* fs.writeFileString(`${outside}/login-secret.ts`, "export {};\n");
        yield* fs.symlink(outside, `${baseDir}/app/leaked`);
        const fresh = [entry({ key: "86", createdAt: iso(T0 + HOUR), title: "Login is broken" })];
        const harness = makeHarness({
          baseDir,
          settings: enabledSettings,
          list: (call) => (call.limit === 100 ? listResult([]) : listResult([fresh[0]!])),
        });

        yield* Effect.gen(function* () {
          const triage = yield* BotIssueTriageService;
          yield* triage.syncSettings({
            ...DEFAULT_SERVER_SETTINGS,
            ...harness.settings,
          } as ServerSettingsType);
          yield* TestClock.adjust(HOUR);
          yield* triage.sweepNewIssues();
          const [proposal] = yield* triage.listPendingInboxItems(new Set());
          assert.isDefined(proposal);
          assert.include(proposal!.triage!.suspectedFiles, "src/login-handler.ts");
          assert.isFalse(
            proposal!.triage!.suspectedFiles.some((file) => file.includes("login-secret")),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotIssueTriageService concurrency", () => {
  it.effect("rejects a second start_lane while the first launch is still running", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-double-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "87", createdAt: iso(T0 + HOUR), title: "Double click" })];
      const launchGate = yield* Deferred.make<void>();
      const launchEntered = yield* Deferred.make<void>();
      const harness = makeHarness({
        baseDir,
        settings: { ...enabledSettings, botGlobalSupervision: false },
        list: (call) => (call.limit === 100 ? listResult([]) : listResult([fresh[0]!])),
        launchGate,
        launchEntered,
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);

        const firstFiber = yield* triage
          .actOnProposal(proposal!.id, "start_lane")
          .pipe(Effect.forkChild);
        yield* Deferred.await(launchEntered);
        assert.equal(harness.launches.length, 1);

        const second = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isFalse(second.ok);
        assert.include(second.message ?? "", "already being handled");

        yield* Deferred.succeed(launchGate, undefined);
        const first = yield* Fiber.join(firstFiber);
        assert.isTrue(first.ok);
        assert.equal(harness.launches.length, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotIssueTriageService workspace launch", () => {
  it.effect("resolves the default main branch instead of the checked-out feature branch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-main-branch-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "90", createdAt: iso(T0 + HOUR), title: "Main branch target" })];
      const harness = makeHarness({
        baseDir,
        settings: {
          ...enabledSettings,
          newWorktreesMainBranchOnly: true,
          newWorktreesStartFromOrigin: true,
        },
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        git: {
          readCurrentBranch: () => Effect.succeed("lg/history-report-excel-export"),
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed("main"),
          resolveCommit: ({ revision }) =>
            Effect.sync(() => {
              if (revision !== "refs/remotes/origin/main") throw new Error("missing ref");
              return { commitSha: "abc123" };
            }),
        },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        const started = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isTrue(started.ok);
        assert.equal(harness.launches.length, 1);
        const strategy = harness.launches[0]!.workspaceStrategy as {
          type: string;
          baseRef?: string;
          startFromOrigin?: boolean;
        };
        assert.equal(strategy.type, "worktree");
        assert.equal(strategy.baseRef, "origin/main");
        assert.isTrue(strategy.startFromOrigin);
        assert.equal(harness.worktreeChecks.length, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails before launching when the worktree base precheck rejects", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-precheck-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "91", createdAt: iso(T0 + HOUR), title: "Precheck failure" })];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        checkWorktreeBase: () => Effect.die(new Error("Base ref does not resolve to a commit.")),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        const started = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isFalse(started.ok);
        assert.include(started.message ?? "", "Base ref does not resolve");
        assert.equal(harness.launches.length, 0);
        assert.equal(harness.associations.length, 0);
        assert.equal(harness.links.length, 0);
        assert.equal((yield* triage.listPendingInboxItems(new Set())).length, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a resolved non-main branch when main-only worktrees are required", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-main-only-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "92", createdAt: iso(T0 + HOUR), title: "Develop branch" })];
      const harness = makeHarness({
        baseDir,
        settings: { ...enabledSettings, newWorktreesMainBranchOnly: true },
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        git: {
          readCurrentBranch: () => Effect.succeed("develop"),
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed("develop"),
          resolveCommit: ({ revision }) =>
            Effect.sync(() => {
              if (revision !== "refs/remotes/origin/develop") throw new Error("missing ref");
              return { commitSha: "abc123" };
            }),
          execute: ({ args }) =>
            Effect.succeed({
              stdout: args.includes("rev-parse")
                ? "refs/remotes/origin/develop\n"
                : args[0] === "remote"
                  ? "origin\n"
                  : "",
              stderr: "",
              exitCode: 0 as never,
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        const started = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isFalse(started.ok);
        assert.include(started.message ?? "", "main or master");
        assert.equal(harness.launches.length, 0);
        assert.equal(harness.associations.length, 0);
        assert.equal(harness.worktreeChecks.length, 0);
        assert.equal((yield* triage.listPendingInboxItems(new Set())).length, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the workspaceConfig primary root defaultBaseRef instead of HEAD", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-multi-base-" });
      yield* TestClock.setTime(T0);
      const root = `${baseDir}/dcim`;
      const primary = `${root}/backend`;
      const frontend = `${root}/frontend`;
      const multi = namedProjectShell("project-multi", "DCIM", root, {
        workspaceConfig: {
          version: 1,
          primaryRootId: "backend",
          roots: [
            {
              id: "backend",
              alias: "backend",
              sourcePath: primary,
              description: "",
              defaultSelected: true,
              accessIntent: "write",
              defaultBaseRef: "origin/release",
            },
            {
              id: "frontend",
              alias: "frontend",
              sourcePath: frontend,
              description: "",
              defaultSelected: false,
              accessIntent: "write",
            },
          ],
        } as never,
      });
      const fresh = [
        entry({
          key: "94",
          createdAt: iso(T0 + HOUR),
          title: "Multi repo issue",
          projectId: multi.id,
          projectTitle: multi.title,
        }),
      ];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        projects: [multi],
        projectsForScope: [multi],
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        const started = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isTrue(started.ok);
        const strategy = harness.launches[0]!.workspaceStrategy as {
          type: string;
          baseRef?: string;
        };
        assert.equal(strategy.type, "worktree");
        assert.equal(strategy.baseRef, "origin/release");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves the multi-repo primary root default branch and prechecks its source path",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-multi-main-" });
        yield* TestClock.setTime(T0);
        const root = `${baseDir}/dcim`;
        const primary = `${root}/backend`;
        const multi = namedProjectShell("project-multi", "DCIM", root, {
          workspaceConfig: {
            version: 1,
            primaryRootId: "backend",
            roots: [
              {
                id: "backend",
                alias: "backend",
                sourcePath: primary,
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
            ],
          } as never,
        });
        const executed: Array<{ readonly cwd: string; readonly args: ReadonlyArray<string> }> = [];
        const fresh = [
          entry({
            key: "95",
            createdAt: iso(T0 + HOUR),
            title: "Multi repo main branch",
            projectId: multi.id,
            projectTitle: multi.title,
          }),
        ];
        const harness = makeHarness({
          baseDir,
          settings: {
            ...enabledSettings,
            newWorktreesMainBranchOnly: true,
            newWorktreesStartFromOrigin: true,
          },
          projects: [multi],
          projectsForScope: [multi],
          list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
          git: {
            readCurrentBranch: () => Effect.succeed("feature/work"),
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            resolveDefaultBranchName: () => Effect.succeed("main"),
            resolveCommit: ({ revision }) =>
              Effect.sync(() => {
                if (revision !== "refs/remotes/origin/main") throw new Error("missing ref");
                return { commitSha: "abc123" };
              }),
            execute: ({ cwd, args }) =>
              Effect.sync(() => {
                executed.push({ cwd, args });
                return {
                  stdout: args.includes("rev-parse")
                    ? "refs/remotes/origin/main\n"
                    : args[0] === "remote"
                      ? "origin\n"
                      : "",
                  stderr: "",
                  exitCode: 0 as never,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                };
              }),
          },
        });

        yield* Effect.gen(function* () {
          const triage = yield* BotIssueTriageService;
          yield* triage.syncSettings({
            ...DEFAULT_SERVER_SETTINGS,
            ...harness.settings,
          } as ServerSettingsType);
          yield* TestClock.adjust(HOUR);
          yield* triage.sweepNewIssues();
          const [proposal] = yield* triage.listPendingInboxItems(new Set());
          assert.isDefined(proposal);
          const started = yield* triage.actOnProposal(proposal!.id, "start_lane");
          assert.isTrue(started.ok);
          const strategy = harness.launches[0]!.workspaceStrategy as {
            type: string;
            baseRef?: string;
            startFromOrigin?: boolean;
          };
          assert.equal(strategy.baseRef, "origin/main");
          assert.isTrue(strategy.startFromOrigin);
          assert.isTrue(
            executed.some((call) => call.cwd === primary && call.args.includes("--end-of-options")),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a multi-repo primary root that is not on main when main-only is enabled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-multi-reject-" });
      yield* TestClock.setTime(T0);
      const root = `${baseDir}/dcim`;
      const primary = `${root}/backend`;
      const multi = namedProjectShell("project-multi", "DCIM", root, {
        workspaceConfig: {
          version: 1,
          primaryRootId: "backend",
          roots: [
            {
              id: "backend",
              alias: "backend",
              sourcePath: primary,
              description: "",
              defaultSelected: true,
              accessIntent: "write",
            },
          ],
        } as never,
      });
      const fresh = [
        entry({
          key: "96",
          createdAt: iso(T0 + HOUR),
          title: "Multi repo feature branch",
          projectId: multi.id,
          projectTitle: multi.title,
        }),
      ];
      const harness = makeHarness({
        baseDir,
        settings: { ...enabledSettings, newWorktreesMainBranchOnly: true },
        projects: [multi],
        projectsForScope: [multi],
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        git: {
          readCurrentBranch: () => Effect.succeed("feature/work"),
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed("main"),
          resolveCommit: () => Effect.die(new Error("missing ref")),
          execute: ({ args }) =>
            Effect.succeed({
              stdout: args.includes("rev-parse")
                ? "refs/heads/feature/work\n"
                : args[0] === "remote"
                  ? "origin\n"
                  : "",
              stderr: "",
              exitCode: 0 as never,
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        const started = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isFalse(started.ok);
        assert.include(started.message ?? "", "main or master");
        assert.equal(harness.launches.length, 0);
        assert.equal(harness.associations.length, 0);
        assert.equal(harness.worktreeChecks.length, 0);
        assert.equal((yield* triage.listPendingInboxItems(new Set())).length, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the worktree strategy for a multi-repo plain directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-nongit-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "93", createdAt: iso(T0 + HOUR), title: "Plain folder" })];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        nonGit: true,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        resolveClientWorkspaceStrategy: () =>
          Effect.succeed({
            type: "worktree",
            baseRef: "HEAD",
            startFromOrigin: true,
          }),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        const started = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isTrue(started.ok);
        const strategy = harness.launches[0]!.workspaceStrategy as {
          type: string;
          baseRef?: string;
        };
        assert.equal(strategy.type, "worktree");
        assert.equal(strategy.baseRef, "HEAD");
        assert.equal(harness.worktreeChecks.length, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotIssueTriageService candidate projects and active threads", () => {
  it.effect("routes scope candidates, scans multi-repo roots, and honors project overrides", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-scope-" });
      const multiRoot = `${baseDir}/dcim`;
      const trackedRoot = `${baseDir}/billing-service`;
      const singleRoot = `${baseDir}/orders`;
      yield* fs.makeDirectory(multiRoot, { recursive: true });
      yield* fs.makeDirectory(trackedRoot, { recursive: true });
      yield* fs.makeDirectory(singleRoot, { recursive: true });
      yield* fs.writeFileString(`${trackedRoot}/billing-export.ts`, "export {};\n");
      yield* TestClock.setTime(T0);
      const multi = namedProjectShell("project-multi", "DCIM前后端", multiRoot, {
        trackedFolders: [{ path: trackedRoot, name: "billing-service" }],
      });
      const single = namedProjectShell("project-single", "订单中心", singleRoot);
      const fresh = [
        entry({
          key: "100",
          tracker: "meituan",
          createdAt: iso(T0 + HOUR),
          title: "【资产盘点】billing-export 导出优化",
          projectId: multi.id,
          projectTitle: multi.title,
        }),
        entry({
          key: "101",
          tracker: "meituan",
          createdAt: iso(T0 + 2 * HOUR),
          title: "订单中心列表导出失败",
          projectId: single.id,
          projectTitle: single.title,
        }),
      ];
      const mutations: Array<Record<string, unknown>> = [];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        projects: [multi, single],
        projectsForScope: [multi, single],
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        mutations,
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const proposals = yield* triage.listPendingInboxItems(new Set());
        const multiProposal = proposals.find((item) => item.triage?.issueKey === "100");
        const singleProposal = proposals.find((item) => item.triage?.issueKey === "101");
        assert.isDefined(multiProposal);
        assert.isDefined(singleProposal);

        assert.equal(multiProposal!.triage!.projectId, multi.id);
        assert.equal(multiProposal!.triage!.projectTitle, multi.title);
        assert.deepEqual(
          multiProposal!.triage!.candidateProjects?.map((project) => project.projectId),
          [multi.id, single.id],
        );
        assert.isTrue(
          multiProposal!.triage!.suspectedFiles.some((file) => file.includes("billing-export.ts")),
        );

        assert.equal(singleProposal!.triage!.projectId, single.id);
        assert.equal(singleProposal!.triage!.projectTitle, single.title);
        assert.deepEqual(
          singleProposal!.triage!.candidateProjects?.map((project) => project.projectId),
          [multi.id, single.id],
        );

        const started = yield* triage.actOnProposal(multiProposal!.id, "start_lane", {
          projectId: single.id,
        });
        assert.isTrue(started.ok);
        assert.equal(harness.launches[0]!.projectId, single.id);
        assert.include(
          String((harness.launches[0]!.initialMessage as { text: string }).text),
          "Project: 订单中心",
        );
        assert.equal(harness.associations[0]!.projectId, single.id);

        const todo = yield* triage.actOnProposal(singleProposal!.id, "add_todo", {
          projectId: multi.id,
        });
        assert.isTrue(todo.ok);
        assert.equal(mutations[0]!.projectId, multi.id);
        assert.include(String(mutations[0]!.description), "Project: DCIM前后端");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("matches an active thread and continues it with the linked issue", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-continue-" });
      yield* TestClock.setTime(T0);
      const multiRoot = `${baseDir}/dcim`;
      const multi = namedProjectShell("project-multi", "DCIM前后端", multiRoot);
      const assetThread = activeThreadShell({
        id: "thread-asset",
        projectId: multi.id,
        title: "【资产盘点】功能开发",
        branch: "lg/asset-inventory-mvp",
        updatedAtMs: T0 + 1_000,
      });
      const historyThread = activeThreadShell({
        id: "thread-history",
        projectId: multi.id,
        title: "历史报表导出",
        branch: "lg/history-report-excel-export",
        updatedAtMs: T0 + 2_000,
      });
      const fresh = [
        entry({
          key: "200",
          tracker: "meituan",
          createdAt: iso(T0 + HOUR),
          title: "【资产盘点】导出excel内容优化",
          projectId: multi.id,
          projectTitle: multi.title,
        }),
      ];
      const harness = makeHarness({
        baseDir,
        settings: { ...enabledSettings, botGlobalSupervision: false },
        projects: [multi],
        projectsForScope: [multi],
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        threadManagement: { threads: [assetThread, historyThread] },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        const settingsService = yield* ServerSettings.ServerSettingsService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        assert.equal(proposal!.triage!.matchedThread?.threadId, assetThread.id);
        assert.equal(proposal!.triage!.matchedThread?.projectId, multi.id);
        assert.equal(proposal!.triage!.matchedThread?.projectTitle, multi.title);
        assert.equal(proposal!.triage!.matchedThread?.branch, "lg/asset-inventory-mvp");
        assert.include(proposal!.triage!.matchedThread?.reason ?? "", "资产盘点");
        assert.equal(proposal!.triage!.projectId, multi.id);

        const continued = yield* triage.actOnProposal(proposal!.id, "continue_thread");
        assert.isTrue(continued.ok);
        assert.equal(continued.action, "continue_thread");
        assert.equal(continued.threadId, assetThread.id);
        assert.isNull(continued.laneThreadId);
        assert.equal(continued.workItemId, "work-item-associated");
        assert.equal(continued.message, "Sent issue to the existing thread.");
        assert.equal(harness.sends.length, 1);
        assert.equal(harness.sends[0]!.threadId, assetThread.id);
        assert.equal(harness.sends[0]!.projectId, multi.id);
        assert.include(
          String(harness.sends[0]!.text),
          "https://mep.sankuai.com/app/ones/space/1/workItem/requirement/detail/200",
        );
        assert.include(String(harness.sends[0]!.text), "Project: DCIM前后端");
        assert.equal(harness.associations.length, 1);
        assert.equal(harness.associations[0]!.threadId, assetThread.id);
        assert.equal(harness.associations[0]!.projectId, multi.id);
        assert.equal(harness.links.length, 1);
        assert.equal(harness.links[0]!.threadId, assetThread.id);
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
        const settings = yield* settingsService.getSettings;
        assert.isTrue(settings.botWatchedThreadIds.includes(assetThread.id));
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("strips a stale matched thread and rejects continuing it while keeping the card", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-stale-" });
      yield* TestClock.setTime(T0);
      const multi = namedProjectShell("project-multi", "DCIM前后端", `${baseDir}/dcim`);
      const assetThread = activeThreadShell({
        id: "thread-asset",
        projectId: multi.id,
        title: "【资产盘点】功能开发",
        branch: "lg/asset-inventory-mvp",
      });
      const threads: Array<OrchestrationV2ThreadShell> = [assetThread];
      const fresh = [
        entry({
          key: "201",
          tracker: "meituan",
          createdAt: iso(T0 + HOUR),
          title: "【资产盘点】导出excel内容优化",
          projectId: multi.id,
          projectTitle: multi.title,
        }),
      ];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        projects: [multi],
        projectsForScope: [multi],
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        threadManagement: {
          threads,
          snapshotThreads: () => threads,
          getThreadShell: (threadId) => threads.find((thread) => thread.id === threadId) ?? null,
        },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        assert.equal(proposal!.triage!.matchedThread?.threadId, assetThread.id);

        threads.splice(
          0,
          threads.length,
          activeThreadShell({
            id: "thread-asset",
            projectId: multi.id,
            title: "【资产盘点】功能开发",
            branch: "lg/asset-inventory-mvp",
            settledAt: DateTime.makeUnsafe(T0 + 5_000),
          }),
        );

        const [stale] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(stale);
        assert.equal(stale!.triage!.matchedThread, undefined);

        const withoutThread = yield* triage.actOnProposal(stale!.id, "continue_thread");
        assert.isFalse(withoutThread.ok);
        assert.equal(harness.sends.length, 0);
        assert.equal((yield* triage.listPendingInboxItems(new Set())).length, 1);

        const settled = yield* triage.actOnProposal(stale!.id, "continue_thread", {
          threadId: assetThread.id,
        });
        assert.isFalse(settled.ok);
        assert.include(settled.message ?? "", "settled");
        assert.equal(harness.sends.length, 0);
        assert.equal(harness.associations.length, 0);
        assert.equal((yield* triage.listPendingInboxItems(new Set())).length, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("respects an explicit model no-match", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-llm-null-" });
      yield* TestClock.setTime(T0);
      const multi = namedProjectShell("project-multi", "DCIM前后端", `${baseDir}/dcim`);
      const assetThread = activeThreadShell({
        id: "thread-asset",
        projectId: multi.id,
        title: "【资产盘点】功能开发",
        branch: "lg/asset-inventory-mvp",
      });
      const fresh = [
        entry({
          key: "202",
          tracker: "meituan",
          createdAt: iso(T0 + HOUR),
          title: "【资产盘点】导出excel内容优化",
          projectId: multi.id,
          projectTitle: multi.title,
        }),
      ];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        projects: [multi],
        projectsForScope: [multi],
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        withTextGenerator: true,
        textReply: {
          problemSummary: "Export content needs tuning.",
          suspectedFiles: [],
          missingInfo: "Which export fields?",
          clarificationPrompt: "Which fields should change?",
          recommendedProjectId: multi.id,
          matchedThreadId: null,
          matchedThreadReason: null,
        },
        threadManagement: { threads: [assetThread] },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        assert.equal(proposal!.triage!.matchedThread, undefined);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps an exact linked-issue match even when the model reports no match", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-llm-exact-" });
      yield* TestClock.setTime(T0);
      const multi = namedProjectShell("project-multi", "DCIM前后端", `${baseDir}/dcim`);
      const issueUrl = "https://mep.sankuai.com/app/ones/space/1/workItem/requirement/detail/203";
      const linkedThread = activeThreadShell({
        id: "thread-linked",
        projectId: multi.id,
        title: "Unrelated title",
        branch: null,
        issues: [{ displayKey: "W-203", key: "203", title: "Earlier issue", url: issueUrl }],
      });
      const fresh = [
        entry({
          key: "203",
          tracker: "meituan",
          createdAt: iso(T0 + HOUR),
          title: "Follow up on export",
          url: issueUrl,
          projectId: multi.id,
          projectTitle: multi.title,
        }),
      ];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        projects: [multi],
        projectsForScope: [multi],
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        withTextGenerator: true,
        textReply: {
          problemSummary: "Follow up export issue.",
          suspectedFiles: [],
          missingInfo: "Which rows?",
          clarificationPrompt: "Which rows should change?",
          recommendedProjectId: multi.id,
          matchedThreadId: null,
          matchedThreadReason: null,
        },
        threadManagement: { threads: [linkedThread] },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        assert.equal(proposal!.triage!.matchedThread?.threadId, linkedThread.id);
        assert.include(proposal!.triage!.matchedThread?.reason ?? "", "linked issue");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "includes the rule-matched thread in the model prompt when it falls past the slice",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-llm-slice-" });
        yield* TestClock.setTime(T0);
        const multi = namedProjectShell("project-multi", "DCIM前后端", `${baseDir}/dcim`);
        const oldThread = activeThreadShell({
          id: "thread-old",
          projectId: multi.id,
          title: "【库存盘点】功能开发",
          branch: null,
          updatedAtMs: T0,
        });
        const fillers = Array.from({ length: 14 }, (_, index) =>
          activeThreadShell({
            id: `thread-filler-${index}`,
            projectId: multi.id,
            title: `Unrelated task ${index}`,
            branch: null,
            updatedAtMs: T0 + (index + 1) * 1_000,
          }),
        );
        const fresh = [
          entry({
            key: "204",
            tracker: "meituan",
            createdAt: iso(T0 + HOUR),
            title: "【库存盘点】导出优化",
            projectId: multi.id,
            projectTitle: multi.title,
          }),
        ];
        const harness = makeHarness({
          baseDir,
          settings: enabledSettings,
          projects: [multi],
          projectsForScope: [multi],
          list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
          withTextGenerator: true,
          textReply: {
            problemSummary: "Inventory export needs tuning.",
            suspectedFiles: [],
            missingInfo: "Which export fields?",
            clarificationPrompt: "Which fields should change?",
            recommendedProjectId: multi.id,
            matchedThreadId: null,
            matchedThreadReason: null,
          },
          threadManagement: { threads: [oldThread, ...fillers] },
        });

        yield* Effect.gen(function* () {
          const triage = yield* BotIssueTriageService;
          yield* triage.syncSettings({
            ...DEFAULT_SERVER_SETTINGS,
            ...harness.settings,
          } as ServerSettingsType);
          yield* TestClock.adjust(HOUR);
          yield* triage.sweepNewIssues();
          assert.equal(harness.prompts.length, 1);
          const prompt = harness.prompts[0]!;
          assert.include(prompt, `threadId=${oldThread.id}`);
          assert.include(prompt, "【库存盘点】功能开发");
          const [proposal] = yield* triage.listPendingInboxItems(new Set());
          assert.isDefined(proposal);
          assert.equal(proposal!.triage!.matchedThread, undefined);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("validates matched threads with point lookups and dedupes by thread", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-point-lookup-" });
      yield* TestClock.setTime(T0);
      const multi = namedProjectShell("project-multi", "DCIM前后端", `${baseDir}/dcim`);
      const assetThread = activeThreadShell({
        id: "thread-asset",
        projectId: multi.id,
        title: "【资产盘点】功能开发",
        branch: "lg/asset-inventory-mvp",
        updatedAtMs: T0 + 1_000,
      });
      const fresh = [
        entry({
          key: "205",
          tracker: "meituan",
          createdAt: iso(T0 + HOUR),
          title: "【资产盘点】导出excel内容优化",
          projectId: multi.id,
          projectTitle: multi.title,
        }),
        entry({
          key: "206",
          tracker: "meituan",
          createdAt: iso(T0 + 2 * HOUR),
          title: "【资产盘点】列表导出优化",
          projectId: multi.id,
          projectTitle: multi.title,
        }),
      ];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        projects: [multi],
        projectsForScope: [multi],
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        threadManagement: { threads: [assetThread] },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        harness.calls.getShellSnapshot = 0;
        harness.calls.listShells = 0;
        harness.calls.getShell = 0;
        harness.calls.getThreadShell = 0;
        const items = yield* triage.listPendingInboxItems(new Set());
        assert.equal(items.length, 2);
        assert.isTrue(
          items.every((item) => item.triage?.matchedThread?.threadId === assetThread.id),
        );
        assert.equal(harness.calls.getShellSnapshot, 0);
        assert.equal(harness.calls.listShells, 0);
        assert.equal(harness.calls.getThreadShell, 1);
        assert.equal(harness.calls.getShell, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("canonicalizeIssueUrl", () => {
  it("normalizes tracker URLs for deduplication", () => {
    assert.equal(
      canonicalizeIssueUrl("https://GitHub.com/acme/app/issues/7/"),
      "https://github.com/acme/app/issues/7",
    );
    assert.equal(
      canonicalizeIssueUrl("https://github.com/acme/app/issues/7#comment"),
      "https://github.com/acme/app/issues/7",
    );
    assert.equal(
      canonicalizeIssueUrl(
        "https://mep.sankuai.com/app/ones/space/1/workItem/requirement/detail/9/",
      ),
      "https://mep.sankuai.com/app/ones/space/1/workItem/requirement/detail/9",
    );
  });
});
