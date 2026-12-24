import { RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  GitRefName,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Query from "effect/ui/Query";

import * as Environments from "../services/Environments.ts";
import { makePlayApp, type PlayAppOptions } from "../../testkit/PlayApp.ts";
import { project } from "../../testkit/fixtures/ServerData.ts";
import * as Timeline from "../../testkit/fixtures/Timeline.ts";
import * as Turns from "../../testkit/fixtures/Turns.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import { GetEntryDetail } from "./GetEntryDetail.ts";
import { CachedPullRequestSummary, PullRequestFinals } from "./LivePullRequestSummary.ts";
import { LiveEnvironmentOrigin } from "./LiveEnvironmentOrigin.ts";
import { LiveShells } from "./LiveShells.ts";
import { LiveThreadSnapshot } from "./LiveThreadSnapshot.ts";
import { ReadFile } from "./ReadFile.ts";

const primary = LOCAL_ENVIRONMENT_ID;
const remote = EnvironmentId.make("build-box");

/** The page's own server and a saved build box, each with its own project and README. */
const twoMachines: PlayAppOptions = {
  primary: { workspace: { files: { "README.md": "# Local\n" } } },
  saved: [
    {
      environmentId: remote,
      label: "Build box",
      shell: {
        projects: [
          project({
            id: "proj-box",
            title: "build-box-repo",
            workspaceRoot: "/srv/build-box-repo",
          }),
        ],
        threads: [],
      },
      workspace: { files: { "README.md": "# Build box\n" } },
    },
  ],
};

const withQueries = <ROut, E, RIn>(
  queries: Layer.Layer<ROut, E, RIn>,
  options: PlayAppOptions = twoMachines,
) => Layer.mergeAll(queries, Query.layer()).pipe(Layer.provideMerge(makePlayApp(options)));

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

// Two environments can open a folder at the same path; one's file is never served for the other.
it.effect("ReadFile keeps a file apart per environment at the same path", () =>
  Effect.gen(function* () {
    const file = { cwd: "/workspace/codething-mvp", relativePath: "README.md" };
    const local = yield* ReadFile.get({ environmentId: primary, ...file });
    const box = yield* ReadFile.get({ environmentId: remote, ...file });
    assert.deepStrictEqual([local.contents, box.contents], ["# Local\n", "# Build box\n"]);
  }).pipe(Effect.provide(withQueries(ReadFile.layer))),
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

it.effect("LiveThreadSnapshot projects its first snapshot for the tool call setting", () => {
  const timeline = Timeline.projection(Turns.threadId, {
    runs: [Turns.run("run-1", 1, "completed", "msg-user")],
    messages: [Turns.message("msg-user", "run-1", "Add a clamp helper")],
    visibleTurnItems: [
      Turns.projection.visibleTurnItems[0]!,
      Turns.projection.visibleTurnItems[1]!,
      Turns.item(2, {
        id: "m-interim",
        type: "assistant_message",
        messageId: "msg-interim",
        text: "Looking.",
        streaming: false,
      }),
      Turns.projection.visibleTurnItems[3]!,
    ],
    updatedAt: Turns.at(12),
  });
  const first = (toolCallVisibility: "showAll" | "hideAll" | "zen", finding?: true) =>
    LiveThreadSnapshot.get({
      environmentId: primary,
      threadId: Turns.threadId,
      ...(finding ? { finding } : {}),
    }).pipe(
      Effect.map((snapshot) => snapshot.rows.map((row) => row._tag)),
      Effect.provide(
        withQueries(LiveThreadSnapshot.layer, {
          primary: { threads: { timelines: { [Turns.threadId]: { projection: timeline } } } },
          storage: {
            local: { "t3code:client-settings:v1": JSON.stringify({ toolCallVisibility }) },
          },
        }),
      ),
    );
  return Effect.gen(function* () {
    const replies = ["UserMessage", "AssistantMessage", "AssistantMessage"];
    assert.deepStrictEqual(yield* first("showAll"), [
      "UserMessage",
      "TurnFold",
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
    );
    return Effect.gen(function* () {
      assert.strictEqual(
        yield* LiveEnvironmentOrigin.get({ environmentId: remote }),
        "https://relay.example",
      );
      assert.isNull(yield* LiveEnvironmentOrigin.get({ environmentId: primary }));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(LiveEnvironmentOrigin.layer, Query.layer()).pipe(
          Layer.provide(relayEnvironments),
          Layer.provideMerge(makePlayApp(twoMachines)),
        ),
      ),
    );
  },
);
