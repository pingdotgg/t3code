import { RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  GitRefName,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import type { ShellState } from "../model.ts";
import * as Environments from "../services/Environments.ts";
import * as LayersFixtures from "../services/layers.test-fixtures.ts";
import * as ServerConfigFixtures from "../services/ServerConfig.test-fixtures.ts";
import { serverConfig } from "../../testkit/fixtures/ServerConfig.ts";
import { inEnvironment } from "../services/EnvironmentServices.ts";
import { FilesApi } from "../services/FilesApi.ts";
import { SettingsCoreApi } from "../services/SettingsCoreApi.ts";
import * as SettingsCoreApiFixtures from "../services/SettingsCoreApi.test-fixtures.ts";
import * as T3ServerFixtures from "../services/T3Server.test-fixtures.ts";
import { LOCAL_ENVIRONMENT_ID, THREAD_DETAILS } from "../../testkit/fixtures/ViewModels.ts";
import { GetEntryDetail } from "./GetEntryDetail.ts";
import { GetWorkflowRun } from "./GetWorkflowRun.ts";
import { ListDirectory } from "./ListDirectory.ts";
import { LiveClientSettings } from "./LiveClientSettings.ts";
import { CachedPullRequestSummary, PullRequestFinals } from "./LivePullRequestSummary.ts";
import { LiveDevicePreferences } from "./LiveDevicePreferences.ts";
import { LiveEnvironmentOrigin } from "./LiveEnvironmentOrigin.ts";
import { LivePreviewServers } from "./LivePreviewServers.ts";
import { LiveServerConfig } from "./LiveServerConfig.ts";
import { LiveShells } from "./LiveShells.ts";
import { LiveTheme } from "./LiveTheme.ts";
import { LiveThreadSnapshot } from "./LiveThreadSnapshot.ts";
import { LiveVcsStatus } from "./LiveVcsStatus.ts";
import { LiveWorkflowRuns } from "./LiveWorkflowRuns.ts";
import { ReadFile } from "./ReadFile.ts";
import { SearchEntries } from "./SearchEntries.ts";
import { SearchThreadMessages } from "./SearchThreadMessages.ts";

const primary = LOCAL_ENVIRONMENT_ID;
const remote = EnvironmentId.make("build-box");

const remoteShell: ShellState = {
  projects: [
    {
      id: ProjectId.make("proj-box"),
      environmentId: remote,
      title: "build-box-repo",
      workspaceRoot: "/srv/build-box-repo",
      defaultProvider: ProviderInstanceId.make("devReplay"),
      defaultModel: "showcase",
    },
  ],
  threads: [],
};

/** The memory app root with a second, remote environment, and a query cache. */
const environments = LayersFixtures.makeMemory(
  [
    LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
    {
      environmentId: remote,
      label: "Build box",
      primary: false,
      phase: "connected",
      error: null,
      address: "https://build-box.example",
    },
  ],
  { [remote]: { shell: remoteShell } },
).pipe(Layer.provideMerge(T3ServerFixtures.makeMemory()));

const withQueries = <ROut, E, RIn>(
  queries: Layer.Layer<ROut, E, RIn>,
  overrides: Layer.Layer<never> = Layer.empty,
) =>
  Layer.mergeAll(queries, Query.layer()).pipe(
    Layer.provide(overrides),
    Layer.provideMerge(environments),
  );

it.effect("LiveShells follows the shell of the environment its args name", () =>
  Effect.gen(function* () {
    const local = yield* LiveShells.get({ environmentId: primary });
    const box = yield* LiveShells.get({ environmentId: remote });
    assert.deepStrictEqual(
      local.projects.map((project) => project.title),
      ["codething-mvp"],
    );
    assert.deepStrictEqual(
      box.projects.map((project) => project.title),
      ["build-box-repo"],
    );
  }).pipe(Effect.provide(withQueries(LiveShells.layer))),
);

it.effect("CachedPullRequestSummary answers what the app holds, never asking the host", () =>
  Effect.gen(function* () {
    const args = {
      environmentId: primary,
      projectId: ProjectId.make("proj-1"),
      host: "github.com",
      repository: "PingDotGG/T3Code",
      number: 142,
    };
    assert.isNull(yield* CachedPullRequestSummary.get(args));
    const finals = yield* PullRequestFinals;
    const summary = {
      provider: SourceControlProviderKind.make("github"),
      projectId: ProjectId.make("proj-1"),
      repository: "pingdotgg/t3code",
      number: 142,
      title: "Port the web app",
      url: "https://github.com/pingdotgg/t3code/pull/142",
      state: "merged" as const,
      headBranch: GitRefName.make("port"),
      baseBranch: GitRefName.make("main"),
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    // A row's read names the repository as its project does, which may differ in case.
    finals.set({ [`${primary}\u0000proj-1\u0000\u0000pingdotgg/t3code\u0000142`]: summary });
    yield* CachedPullRequestSummary.invalidate();
    assert.strictEqual((yield* CachedPullRequestSummary.get(args))?.title, "Port the web app");
  }).pipe(Effect.provide(withQueries(CachedPullRequestSummary.layer))),
);

it.effect("LiveThreadSnapshot projects the thread detail when there are no rich snapshots", () =>
  Effect.gen(function* () {
    const snapshot = yield* LiveThreadSnapshot.get({
      environmentId: primary,
      threadId: ThreadId.make("thread-1"),
    });
    assert.strictEqual(snapshot.detail.title, "Try Effect UI");
  }).pipe(Effect.provide(withQueries(LiveThreadSnapshot.layer))),
);

it.effect("LiveThreadSnapshot projects its first snapshot for the tool call setting", () => {
  const thread = THREAD_DETAILS["thread-1"]!;
  const withWork = {
    ...thread,
    items: [
      thread.items[0]!,
      {
        _tag: "CommandExecution" as const,
        id: TurnItemId.make("cmd-1"),
        input: "ls",
        output: "",
        exitCode: 0,
        status: "completed" as const,
      },
      {
        _tag: "AssistantMessage" as const,
        id: TurnItemId.make("m-interim"),
        text: "Looking.",
        streaming: false,
        createdAt: "2026-11-25T22:00:00.500Z",
      },
      thread.items[1]!,
    ],
  };
  const first = (toolCallVisibility: "showAll" | "hideAll" | "zen", finding?: true) =>
    LiveThreadSnapshot.get({
      environmentId: primary,
      threadId: thread.threadId,
      ...(finding ? { finding } : {}),
    }).pipe(
      Effect.map((snapshot) => snapshot.rows.map((row) => row._tag)),
      Effect.provide(
        withQueries(
          LiveThreadSnapshot.layer,
          Layer.mergeAll(
            T3ServerFixtures.makeMemory({ threads: { "thread-1": withWork } }),
            SettingsCoreApiFixtures.makeMemory({ client: { toolCallVisibility } }),
          ),
        ),
      ),
    );
  return Effect.gen(function* () {
    const replies = ["UserMessage", "AssistantMessage", "AssistantMessage"];
    assert.deepStrictEqual(yield* first("showAll"), [
      "UserMessage",
      "WorkGroup",
      "AssistantMessage",
      "AssistantMessage",
    ]);
    assert.deepStrictEqual(yield* first("hideAll"), replies);
    assert.deepStrictEqual(yield* first("zen"), ["UserMessage", "AssistantMessage"]);
    // As apps/web, find reads a zen thread as "Hide all".
    assert.deepStrictEqual(yield* first("zen", true), replies);
  });
});

it.effect("LiveServerConfig serves the environment's config", () => {
  const config = serverConfig({ cwd: "/workspace/codething-mvp" });
  return Effect.gen(function* () {
    const read = yield* LiveServerConfig.get({ environmentId: primary });
    assert.strictEqual(read.cwd, "/workspace/codething-mvp");
  }).pipe(
    Effect.provide(withQueries(LiveServerConfig.layer, ServerConfigFixtures.makeMemory(config))),
  );
});

it.effect("LiveClientSettings follows each change", () =>
  Effect.gen(function* () {
    const settings = yield* SettingsCoreApi;
    assert.isFalse((yield* LiveClientSettings.get({})).boringSidebarEnabled);
    yield* settings.updateClientSettings({ boringSidebarEnabled: true });
    yield* Effect.yieldNow;
    assert.isTrue((yield* LiveClientSettings.get({})).boringSidebarEnabled);
  }).pipe(Effect.provide(withQueries(LiveClientSettings.layer))),
);

it.effect("LiveDevicePreferences serves this device's preferences", () =>
  Effect.gen(function* () {
    const settings = yield* SettingsCoreApi;
    const served = yield* LiveDevicePreferences.get({});
    const current = yield* Stream.runHead(settings.devicePreferences);
    assert.deepStrictEqual(Option.some(served), current);
  }).pipe(Effect.provide(withQueries(LiveDevicePreferences.layer))),
);

it.effect("LiveTheme serves the theme state", () =>
  Effect.gen(function* () {
    const settings = yield* SettingsCoreApi;
    const served = yield* LiveTheme.get({});
    const current = yield* Stream.runHead(settings.themeState);
    assert.deepStrictEqual(Option.some(served), current);
  }).pipe(Effect.provide(withQueries(LiveTheme.layer))),
);

it.effect("LiveVcsStatus fails with a typed error when the folder can't be read", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      LiveVcsStatus.get({ environmentId: primary, cwd: "/workspace/codething-mvp" }),
    );
    assert.strictEqual(error._tag, "RpcUnavailableError");
  }).pipe(Effect.provide(withQueries(LiveVcsStatus.layer))),
);

it.effect("LiveWorkflowRuns serves the environment's runs", () =>
  Effect.gen(function* () {
    const snapshot = yield* LiveWorkflowRuns.get({ environmentId: primary });
    assert.includeMembers(
      snapshot.runs.map((run) => run.runId),
      ["wf-1", "wf-2"],
    );
  }).pipe(Effect.provide(withQueries(LiveWorkflowRuns.layer))),
);

it.effect("LivePreviewServers serves the discovered dev servers", () =>
  Effect.gen(function* () {
    const servers = yield* LivePreviewServers.get({ environmentId: primary });
    assert.deepStrictEqual(
      servers.map((server) => server.port),
      [5173],
    );
  }).pipe(Effect.provide(withQueries(LivePreviewServers.layer))),
);

it.effect("SearchThreadMessages answers from the environment's search", () =>
  Effect.gen(function* () {
    const results = yield* SearchThreadMessages.get({ environmentId: primary, query: "effect" });
    assert.deepStrictEqual(results, { matches: [], threads: [] });
  }).pipe(Effect.provide(withQueries(SearchThreadMessages.layer))),
);

it.effect("GetWorkflowRun reads one run", () =>
  Effect.gen(function* () {
    const detail = yield* GetWorkflowRun.get({
      environmentId: primary,
      runId: "wf-2",
      revision: "2026-11-26T01:02:00.000Z",
    });
    assert.strictEqual(detail.run.title, "Release 2.0.1");
  }).pipe(Effect.provide(withQueries(GetWorkflowRun.layer))),
);

it.effect("ListDirectory lists a folder of the workspace", () =>
  Effect.gen(function* () {
    const list = yield* ListDirectory.get({
      environmentId: primary,
      cwd: "/workspace/codething-mvp",
      directoryPath: "src",
    });
    assert.includeMembers(
      list.entries.map((entry) => entry.path),
      ["src/index.ts", "src/math.ts"],
    );
  }).pipe(Effect.provide(withQueries(ListDirectory.layer))),
);

// Two environments can open a folder at the same path; one's file is never served for the other.
it.effect("ReadFile keeps a file apart per environment at the same path", () =>
  Effect.gen(function* () {
    const file = { cwd: "/workspace/codething-mvp", relativePath: "README.md" };
    const local = yield* ReadFile.get({ environmentId: primary, ...file });
    yield* inEnvironment(remote)(
      Effect.flatMap(FilesApi, (files) => files.writeFile({ ...file, contents: "# Build box\n" })),
    );
    const box = yield* ReadFile.get({ environmentId: remote, ...file });
    assert.strictEqual(box.contents, "# Build box\n");
    assert.notStrictEqual(local.contents, box.contents);
  }).pipe(Effect.provide(withQueries(ReadFile.layer))),
);

it.effect("SearchEntries finds files by path", () =>
  Effect.gen(function* () {
    const list = yield* SearchEntries.get({
      environmentId: primary,
      cwd: "/workspace/codething-mvp",
      query: "math",
    });
    assert.include(
      list.entries.map((entry) => entry.path),
      "src/math.ts",
    );
  }).pipe(Effect.provide(withQueries(SearchEntries.layer))),
);

it.effect("GetEntryDetail answers null for an item the server no longer has", () =>
  Effect.gen(function* () {
    const item = yield* GetEntryDetail.get({
      environmentId: primary,
      threadId: ThreadId.make("thread-1"),
      itemId: TurnItemId.make("item-1"),
      revision: "1",
    });
    assert.isNull(item);
  }).pipe(Effect.provide(withQueries(GetEntryDetail.layer))),
);

it.effect(
  "LiveEnvironmentOrigin answers the live connection's origin, not the saved address",
  () => {
    const relay = new RelayConnectionTarget({ environmentId: remote, label: "Build box" });
    const relayEnvironments = Layer.effect(
      Environments.Environments,
      Effect.map(Effect.service(Environments.Environments), (base) => ({
        ...base,
        prepared: (environmentId: EnvironmentId) =>
          Effect.succeed(
            environmentId === remote
              ? Option.some({
                  environmentId: remote,
                  label: relay.label,
                  httpBaseUrl: "https://relay.example/environments/build-box/",
                  socketUrl: "wss://relay.example/environments/build-box/ws",
                  httpAuthorization: null,
                  target: relay,
                })
              : Option.none(),
          ),
      })),
    ).pipe(Layer.provide(environments));
    return Effect.gen(function* () {
      assert.strictEqual(
        yield* LiveEnvironmentOrigin.get({ environmentId: remote }),
        "https://relay.example",
      );
      assert.isNull(yield* LiveEnvironmentOrigin.get({ environmentId: primary }));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(LiveEnvironmentOrigin.layer, Query.layer()).pipe(
          Layer.provideMerge(relayEnvironments),
        ),
      ),
    );
  },
);
