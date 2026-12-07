import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EMPTY_SHELL_STATE, EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  ProjectId,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as LayersFixtures from "./layers.test-fixtures.ts";
import * as ServerConfigFixtures from "./ServerConfig.test-fixtures.ts";
import * as SourceControlApi from "./SourceControlApi.ts";
import { issueListErrors, mergedListAnswer } from "./SourceControlAcrossEnvironments.ts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";

it("shows a repository's issue errors once when two environments hold it", () => {
  const repository = "github.com/acme/api";
  // A fork fails its own and its upstream's scope separately.
  const failing = (projectId: string) => ({
    errors: ["api (me/api)", "api (acme/api)"].map((projectTitle) => ({
      projectId: ProjectId.make(projectId),
      projectTitle,
      repository,
      message: "Repository not found.",
    })),
  });
  const errors = issueListErrors([
    { environmentId: EnvironmentId.make("env-1"), value: failing("api") },
    { environmentId: EnvironmentId.make("env-2"), value: failing("other") },
  ]);
  assert.deepStrictEqual(
    errors.map((error) => `${error.projectTitle}: ${error.message}`),
    ["api (me/api): Repository not found.", "api (acme/api): Repository not found."],
  );
});

// One repository cloned on this machine and the build box, and one only on the build box.
const shellWith = (projects: ReadonlyArray<{ readonly id: string; readonly key: string }>) =>
  decodeShellSnapshot({
    schemaVersion: 1,
    snapshotSequence: 1,
    threads: [],
    archivedThreads: [],
    projects: projects.map(({ id, key }) => ({
      id,
      title: id,
      workspaceRoot: `/workspace/${id}`,
      repositoryIdentity: {
        canonicalKey: key,
        locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${key}.git` },
        displayName: id,
        provider: "github",
      },
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    })),
  });
const decodeShellSnapshot = Schema.decodeUnknownSync(OrchestrationV2ShellSnapshot);

const twoMachines = (
  boxProjects: ReadonlyArray<{ readonly id: string; readonly key: string }>,
  box: { readonly phase: "connected" | "offline" } = { phase: "connected" },
) =>
  LayersFixtures.makeTest({
    url: "/",
    environments: [
      LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
      {
        environmentId: EnvironmentId.make("build-box"),
        label: "Build box",
        primary: false,
        phase: box.phase,
        connectionPhase: box.phase,
        enabled: true,
        error: null,
        address: "https://build-box.example",
      },
    ],
    connectionStates: new Map([
      [
        EnvironmentId.make("build-box"),
        { ...AVAILABLE_CONNECTION_STATE, desired: true, phase: box.phase },
      ],
    ]),
  }).pipe(
    // Its server config is kept from an earlier session, so the list still reads it.
    Layer.provide(
      Layer.mock(EnvironmentServers.EnvironmentServers, {
        subscription: {},
        config: () => Stream.make(ServerConfigFixtures.serverConfig()),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        EnvironmentShells.EnvironmentShells,
        EnvironmentShells.EnvironmentShells.of({
          changes: (environmentId) =>
            Stream.make({
              ...EMPTY_SHELL_STATE,
              snapshot: Option.some(
                shellWith(
                  environmentId === "build-box"
                    ? boxProjects
                    : [{ id: "t3code", key: "github.com/pingdotgg/t3code" }],
                ),
              ),
            }),
        }),
      ),
    ),
  );

it.effect("a repository on two machines is read on one, as apps/web assigns projects", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    // The build box only has a clone of what this machine reads, so it is not asked.
    assert.deepStrictEqual(yield* api.listEnvironmentIds({ state: "open", involvement: "all" }), [
      memoryEnvironmentId,
    ]);
  }).pipe(Effect.provide(twoMachines([{ id: "t3code-box", key: "github.com/pingdotgg/t3code" }]))),
);

it.effect("a machine with a repository of its own is read for that one only", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    assert.deepStrictEqual(yield* api.listEnvironmentIds({ state: "open", involvement: "all" }), [
      memoryEnvironmentId,
      EnvironmentId.make("build-box"),
    ]);
  }).pipe(
    Effect.provide(
      twoMachines([
        { id: "t3code-box", key: "github.com/pingdotgg/t3code" },
        { id: "infra", key: "github.com/pingdotgg/infra" },
      ]),
    ),
  ),
);

it.effect("a live list across machines is merged as apps/web's mergePullRequestLists", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const listed = yield* api.listPullRequests({ state: "open", involvement: "all" });
    const [newer, older] = listed.entries;
    if (newer === undefined || older === undefined) return assert.fail("two listed rows");
    const box = EnvironmentId.make("build-box");
    const github = (projectCount: number) => ({
      host: "github.com",
      kind: SourceControlProviderKind.make("github"),
      searchesOnHost: true,
      projectCount,
      configured: true,
      detail: null,
    });
    const merged = mergedListAnswer([
      {
        environmentId: memoryEnvironmentId,
        value: { ...listed, entries: [older], providers: [github(1)] },
      },
      {
        environmentId: box,
        value: {
          ...listed,
          entries: [{ ...newer, environmentId: box }],
          providers: [github(2)],
          nextCursors: { [box]: { "github.com/acme/app": "page-2" } },
        },
      },
    ]);
    // Newest first, whichever machine answered first; a host's providers add up.
    assert.deepStrictEqual(
      merged.entries.map((entry) => [entry.environmentId, entry.number]),
      [
        [box, newer.number],
        [memoryEnvironmentId, older.number],
      ],
    );
    assert.deepStrictEqual(
      merged.providers.map((provider) => [provider.host, provider.projectCount]),
      [["github.com", 3]],
    );
    assert.deepStrictEqual(merged.nextCursors, { [box]: { "github.com/acme/app": "page-2" } });
  }).pipe(Effect.provide(twoMachines([]))),
);

it.effect("a project only a disconnected machine holds is read there and its failure shown", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const box = EnvironmentId.make("build-box");
    const input = { state: "open", involvement: "all" } as const;
    // The clone it shares with this machine is read here; its own repository stays with it.
    assert.deepStrictEqual(yield* api.listEnvironmentIds(input), [memoryEnvironmentId, box]);
    const listed = yield* api.listPullRequests(input);
    assert.deepStrictEqual(listed.failed, { environmentId: box, message: null, phase: "offline" });
    assert.isTrue(listed.entries.length > 0);
    assert.isTrue(listed.entries.every((entry) => entry.environmentId === memoryEnvironmentId));
  }).pipe(
    Effect.provide(
      twoMachines(
        [
          { id: "t3code-box", key: "github.com/pingdotgg/t3code" },
          { id: "infra", key: "github.com/pingdotgg/infra" },
        ],
        { phase: "offline" },
      ),
    ),
  ),
);
