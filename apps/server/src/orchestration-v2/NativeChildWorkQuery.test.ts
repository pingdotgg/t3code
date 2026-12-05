// @effect-diagnostics nodeBuiltinImport:off -- fixtures write a native session database and log URI.
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { writeAntigravitySessionState } from "../fork/antigravityCliRuntime/antigravityCliRuntime.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  describeAntigravitySubagentLaunches,
} from "../provider/acp/AntigravityChildWork.ts";
import {
  CHILD,
  invokeStep,
  LAUNCH,
  makeProfile,
  ROOT,
} from "../provider/acp/AntigravityChildWork.testkit.ts";
import * as NativeChildWorkQuery from "./NativeChildWorkQuery.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const childThreadId = ThreadId.make("thread-child");
const launch = describeAntigravitySubagentLaunches([LAUNCH]);

// A permission-prompt batch in session ROOT, plus an older batch with no launch text in `olderRun`.
// `rootThreadSession` is where the root provider thread points now; a rollback moves it.
const records = (olderRun: string, rootThreadSession: string) => ({
  thread: {
    id: childThreadId,
    creationSource: "provider",
    lineage: { parentThreadId: "thread-parent", relationshipToParent: "subagent" },
    forkedFrom: { type: "node", nodeId: "subagent-new" },
  },
  subagents: [
    {
      id: "subagent-new",
      childThreadId,
      driver: "antigravity",
      origin: "provider_native",
      providerInstanceId: instanceId,
      runId: "run-root",
      nativeTaskRef: { nativeId: "35bea692fa95447fbdae6333fec5515f" },
      ...launch,
    },
    {
      id: "subagent-old",
      childThreadId: "thread-old",
      driver: "antigravity",
      origin: "provider_native",
      providerInstanceId: instanceId,
      runId: olderRun,
      nativeTaskRef: { nativeId: "0ld" },
      title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
      prompt: "Running",
    },
  ],
  runs: [
    { id: "run-root", providerThreadId: "provider-root", activeAttemptId: "attempt-root" },
    {
      id: "run-root-earlier",
      providerThreadId: "provider-root",
      activeAttemptId: "attempt-root-earlier",
    },
    { id: "run-other", providerThreadId: "provider-other", activeAttemptId: null },
  ],
  attempts: [
    { id: "attempt-root", nativeThreadId: ROOT },
    { id: "attempt-root-earlier", nativeThreadId: ROOT },
  ],
  providerThreads: [
    {
      id: "provider-root",
      providerInstanceId: instanceId,
      nativeThreadRef: { nativeId: rootThreadSession },
    },
    {
      id: "provider-other",
      providerInstanceId: instanceId,
      nativeThreadRef: { nativeId: "00000000-0000-4000-8000-000000000000" },
    },
  ],
});

const readChildren = (olderRun: string, rootThreadSession = ROOT) =>
  Effect.gen(function* () {
    const query = yield* NativeChildWorkQuery.NativeChildWorkQuery;
    return (yield* query.getNativeChildWork({ threadId: childThreadId })).children;
  }).pipe(
    Effect.provide(
      NativeChildWorkQuery.layer.pipe(
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(records(olderRun, rootThreadSession) as never),
          }),
        ),
      ),
    ),
  );

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "native-child-work-" }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
)("NativeChildWorkQuery", (it) => {
  it.effect("weighs only batches from the same agent session", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const { profile } = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId);
      const emptyHome = yield* fs.makeTempDirectoryScoped({ prefix: "native-empty-home-" });
      const withEmptyHome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: emptyHome }),
          Effect.provideService(HostProcess.HomeDirectory, emptyHome),
        );
      yield* makeProfile({
        profile,
        steps: (logUri) => [
          [
            2,
            127,
            invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      const fromOtherSession = yield* withEmptyHome(readChildren("run-other"));
      expect(fromOtherSession.map((child) => child.conversationId)).toEqual([CHILD]);
      // An earlier run in the same session may own the only record.
      expect(yield* withEmptyHome(readChildren("run-root-earlier"))).toEqual([]);
      // After a rollback, kept batches still read the session they ran in.
      const rolledBack = "1a7f8b0c-3c55-4c1e-9a43-5d0e2b6f9c11";
      expect(
        (yield* withEmptyHome(readChildren("run-other", rolledBack))).map(
          (child) => child.conversationId,
        ),
      ).toEqual([CHILD]);
      expect(yield* withEmptyHome(readChildren("run-root-earlier", rolledBack))).toEqual([]);
    }),
  );

  it.effect(
    "resolves owning attempt across steering_restart, uses recorded session state, and fails closed on corrupt state files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const customHome = yield* fs.makeTempDirectoryScoped({ prefix: "native-custom-home-" });
        const customRoot = path.join(customHome, ".gemini");
        const cliDir = path.join(customRoot, "antigravity-cli");
        // Write a valid CLI profile by reusing makeProfile's layout under antigravity-cli.
        const tempManaged = yield* makeProfile({
          steps: (logUri) => [
            [
              2,
              127,
              invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
            ],
          ],
        });
        yield* fs.makeDirectory(customRoot, { recursive: true });
        yield* fs.rename(path.join(tempManaged.profile, "antigravity-acp"), cliDir);
        // Rewrite the DB logUri to point at the moved CLI transcript.
        const movedTranscript = path.join(
          cliDir,
          "brain",
          CHILD,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        const movedDbPath = path.join(cliDir, "conversations", `${ROOT}.db`);
        yield* fs.remove(movedDbPath);
        const db = new NodeSqlite.DatabaseSync(movedDbPath);
        try {
          db.exec(
            "CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_format integer NOT NULL DEFAULT 0, step_payload blob)",
          );
          db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(
            2,
            127,
            invokeStep({
              callId: "x",
              launches: [LAUNCH],
              children: [{ id: CHILD, logUri: NodeURL.pathToFileURL(movedTranscript).href }],
            }),
          );
        } finally {
          db.close();
        }

        yield* writeAntigravitySessionState({
          stateDir,
          sessionId: ROOT,
          state: { root: customRoot, appFolder: "antigravity-cli" },
        });

        // Two attempts on the same runId (initial attempt ran ROOT, steering_restart ran another session).
        const steeringRecords = {
          thread: {
            id: childThreadId,
            creationSource: "provider",
            lineage: { parentThreadId: "thread-parent", relationshipToParent: "subagent" },
            forkedFrom: { type: "node", nodeId: "subagent-attempt-1" },
          },
          subagents: [
            {
              id: "subagent-attempt-1",
              childThreadId,
              driver: "antigravity",
              origin: "provider_native",
              providerInstanceId: instanceId,
              runId: "run-steered",
              parentNodeId: "node-attempt-1",
              nativeTaskRef: { nativeId: "task-attempt-1" },
              ...launch,
            },
            {
              id: "subagent-attempt-2",
              childThreadId: "thread-attempt-2",
              driver: "antigravity",
              origin: "provider_native",
              providerInstanceId: instanceId,
              runId: "run-steered",
              parentNodeId: "node-attempt-2",
              nativeTaskRef: { nativeId: "task-attempt-2" },
              title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
              prompt: "Running",
            },
          ],
          runs: [
            {
              id: "run-steered",
              providerThreadId: "provider-root",
              activeAttemptId: "attempt-2",
            },
          ],
          attempts: [
            {
              id: "attempt-1",
              runId: "run-steered",
              rootNodeId: "node-attempt-1",
              providerThreadId: "provider-root",
              providerInstanceId: instanceId,
              nativeThreadId: ROOT,
            },
            {
              id: "attempt-2",
              runId: "run-steered",
              rootNodeId: "node-attempt-2",
              providerThreadId: "provider-root",
              providerInstanceId: instanceId,
              nativeThreadId: "22222222-2222-4000-8000-222222222222",
            },
          ],
          providerThreads: [
            {
              id: "provider-root",
              providerInstanceId: instanceId,
              nativeThreadRef: { nativeId: "22222222-2222-4000-8000-222222222222" },
            },
          ],
        };

        const runQuery = () =>
          Effect.gen(function* () {
            const query = yield* NativeChildWorkQuery.NativeChildWorkQuery;
            return yield* query.getNativeChildWork({ threadId: childThreadId });
          }).pipe(
            Effect.provide(
              NativeChildWorkQuery.layer.pipe(
                Layer.provide(
                  Layer.mock(ThreadManagement.ThreadManagementService)({
                    getThreadRecords: () => Effect.succeed(steeringRecords as never),
                  }),
                ),
              ),
            ),
          );

        const found = yield* runQuery();
        expect(found.children.map((child) => child.conversationId)).toEqual([CHILD]);

        // Corrupt session state file fails closed instead of falling back to Pre-PR probing.
        const stateDirEntries = yield* fs.readDirectory(
          path.join(stateDir, "antigravity-session-states"),
        );
        yield* fs.writeFileString(
          path.join(stateDir, "antigravity-session-states", stateDirEntries[0]!),
          "{not valid json",
        );
        const failed = yield* runQuery().pipe(Effect.result);
        expect(failed._tag).toBe("Failure");
      }),
  );

  it.effect(
    "probes managed then default CLI for pre-PR sessions even when managed DB is corrupt or symlinked to CLI",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const { profile } = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId);
        // Remove any recorded session states from earlier tests in the shared layer.
        yield* fs.remove(path.join(stateDir, "antigravity-session-states"), {
          recursive: true,
          force: true,
        });

        const cliHome = yield* fs.makeTempDirectoryScoped({ prefix: "native-pre-pr-cli-" });
        const cliDir = path.join(cliHome, ".gemini", "antigravity-cli");
        const tempManaged = yield* makeProfile({
          steps: (logUri) => [
            [
              2,
              127,
              invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
            ],
          ],
        });
        yield* fs.makeDirectory(path.join(cliHome, ".gemini"), { recursive: true });
        yield* fs.rename(path.join(tempManaged.profile, "antigravity-acp"), cliDir);
        const movedTranscript = path.join(
          cliDir,
          "brain",
          CHILD,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        const movedDbPath = path.join(cliDir, "conversations", `${ROOT}.db`);
        yield* fs.remove(movedDbPath);
        const db = new NodeSqlite.DatabaseSync(movedDbPath);
        try {
          db.exec(
            "CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_format integer NOT NULL DEFAULT 0, step_payload blob)",
          );
          db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(
            2,
            127,
            invokeStep({
              callId: "x",
              launches: [LAUNCH],
              children: [{ id: CHILD, logUri: NodeURL.pathToFileURL(movedTranscript).href }],
            }),
          );
        } finally {
          db.close();
        }

        // Case 1: Managed DB is corrupt, CLI DB is valid -> falls through to CLI.
        yield* fs.remove(profile, { recursive: true, force: true });
        yield* fs.makeDirectory(path.join(profile, "antigravity-acp", "conversations"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(profile, "antigravity-acp", "conversations", `${ROOT}.db`),
          "not a sqlite database",
        );
        const fromCorruptManaged = yield* readChildren("run-other").pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOME: cliHome }),
          Effect.provideService(HostProcess.HomeDirectory, cliHome),
        );
        expect(fromCorruptManaged.map((child) => child.conversationId)).toEqual([CHILD]);

        // Case 2: Managed <profile>/antigravity-acp symlinks to CLI -> managed rejects symlink, falls through to CLI.
        yield* fs.remove(path.join(profile, "antigravity-acp"), { recursive: true, force: true });
        yield* fs.symlink(cliDir, path.join(profile, "antigravity-acp"));
        const fromSymlinkedManaged = yield* readChildren("run-other").pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOME: cliHome }),
          Effect.provideService(HostProcess.HomeDirectory, cliHome),
        );
        expect(fromSymlinkedManaged.map((child) => child.conversationId)).toEqual([CHILD]);
      }),
  );
});
