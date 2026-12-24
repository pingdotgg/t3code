// oxlint-disable effecttsgo/node-builtin-import -- FIFO gates must be released with a synchronous
// open on the main thread, because the Effect FileSystem queues behind the pinned libuv pool.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "@effect/vitest";
import { AgentSessionImportSource } from "@t3tools/contracts/agentSessions";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ContractServerSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";

interface ScannerTestInput {
  readonly claudeHomePath: string;
  readonly codexHomePath: string;
  readonly piAgentDir?: string;
  readonly importedWorkspaceRoots?: ReadonlyArray<string>;
  readonly configBaseDir?: string;
  readonly providerInstances?: ContractServerSettings["providerInstances"];
  readonly importedTranscripts?: {
    readonly cwd: string;
    readonly sources: ReadonlyArray<AgentSessionImportSource>;
  };
}

const layerSeededStores = (input: ScannerTestInput) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerDatabase));
  const layerRuntimeRepository = ProviderSessionRuntime.layer.pipe(Layer.provide(layerDatabase));
  const layerStores = Layer.mergeAll(layerProjectStore, layerRuntimeRepository);
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const timestamp = "2026-01-01T00:00:00.000Z";
      for (const [index, workspaceRoot] of (input.importedWorkspaceRoots ?? []).entries()) {
        const projectId = ProjectId.make(`project-${index + 1}`);
        yield* projectStore.apply({
          type: "project.created",
          eventId: EventId.make(`seed:project:${index + 1}`),
          sequence: index + 1,
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: timestamp,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId,
            title: "Imported",
            workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        });
      }
      for (const source of input.importedTranscripts?.sources ?? []) {
        const threadId = ThreadId.make(
          `import:${source.providerInstanceId}:${source.providerSessionId}`,
        );
        yield* runtimes.upsert({
          threadId,
          providerName: source.provider,
          providerInstanceId: source.providerInstanceId,
          adapterKey: source.provider,
          runtimeMode: "full-access",
          status: "stopped",
          lastSeenAt: timestamp,
          resumeCursor: null,
          runtimePayload: { cwd: input.importedTranscripts?.cwd },
        });
        yield* runtimes.recordImportedTranscript({ threadId, source });
      }
    }),
  ).pipe(Layer.provide(layerStores));
  return Layer.mergeAll(layerStores, layerSeed);
};

const layerScannerTest = (input: ScannerTestInput) =>
  AgentSessionScanner.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              config: { homePath: input.claudeHomePath },
            },
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath: input.codexHomePath },
            },
            // Keeps the default Pi instance off the developer's real ~/.pi.
            [ProviderInstanceId.make("pi")]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              environment: [
                {
                  name: "PI_CODING_AGENT_DIR",
                  value: input.piAgentDir ?? `${input.claudeHomePath}/pi-agent`,
                  sensitive: false,
                },
                { name: "PI_CODING_AGENT_SESSION_DIR", value: "", sensitive: false },
              ],
              config: {},
            },
            ...input.providerInstances,
          },
        }),
        ServerConfig.layerTest(
          input.claudeHomePath,
          input.configBaseDir ?? { prefix: "t3code-scanner-config-" },
        ),
        layerSeededStores(input),
      ),
    ),
  );

const runScan = (input: ScannerTestInput) =>
  Effect.gen(function* () {
    const scanner = yield* AgentSessionScanner.AgentSessionScanner;
    return yield* scanner.scan;
  }).pipe(Effect.provide(layerScannerTest(input)));

const runRecentThreadOutcomes = (input: ScannerTestInput & { readonly workspaceRoot: string }) =>
  Effect.gen(function* () {
    const scanner = yield* AgentSessionScanner.AgentSessionScanner;
    return yield* scanner.recentThreads(input.workspaceRoot).pipe(
      Stream.runCollect,
      Effect.map((outcomes) => Array.from(outcomes)),
    );
  }).pipe(Effect.provide(layerScannerTest(input)));

const runRecentThreads = (input: ScannerTestInput & { readonly workspaceRoot: string }) =>
  runRecentThreadOutcomes(input).pipe(
    Effect.map((outcomes) =>
      outcomes.flatMap((outcome) => (outcome._tag === "Importable" ? [outcome.thread] : [])),
    ),
  );

const makeTempDir = Effect.fn("AgentSessionScanner.test.makeTempDir")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix });
});

const writeTranscript = Effect.fn("AgentSessionScanner.test.writeTranscript")(function* (input: {
  readonly filePath: string;
  readonly contents: string;
  readonly mtimeMs: number;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(input.filePath), { recursive: true });
  yield* fileSystem.writeFileString(input.filePath, input.contents);
  const seconds = input.mtimeMs / 1000;
  yield* fileSystem.utimes(input.filePath, seconds, seconds);
});

const writeCompressedTranscript = Effect.fn("AgentSessionScanner.test.writeCompressedTranscript")(
  function* (input: {
    readonly filePath: string;
    readonly contents: string;
    readonly mtimeMs: number;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(input.filePath), { recursive: true });
    yield* fileSystem.writeFile(input.filePath, NodeZlib.zstdCompressSync(input.contents));
    const seconds = input.mtimeMs / 1000;
    yield* fileSystem.utimes(input.filePath, seconds, seconds);
  },
);

const claudeSessionLine = (cwd: string) =>
  `${JSON.stringify({ type: "user", cwd, sessionId: "s1" })}\n${JSON.stringify({ type: "assistant" })}\n`;

const claudeTranscript = (cwd: string, sessionId: string) =>
  `${JSON.stringify({
    type: "user",
    cwd,
    sessionId,
    timestamp: "2026-08-23T12:00:00.000Z",
    message: { role: "user", content: "Fix the project" },
  })}\n${JSON.stringify({
    type: "assistant",
    sessionId,
    timestamp: "2026-08-23T12:01:00.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
  })}\n`;

const codexRolloutLine = (cwd: string) =>
  `${JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", type: "session_meta", payload: { id: "r1", cwd } })}\n`;

const decodeImportSource = Schema.decodeUnknownSync(AgentSessionImportSource);

const encodeTranscriptRecord = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const makeFileIdentityFixture = Effect.fn("AgentSessionScanner.test.makeFileIdentityFixture")(
  function* (originalInode = 10_000_000_000_000_001n, replacementInode = 10_000_000_000_000_000n) {
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
    yield* TestClock.setTime(nowMs);
    const claudeHomePath = yield* makeTempDir("t3code-large-id-claude-");
    const codexHomePath = yield* makeTempDir("t3code-large-id-codex-");
    const workspace = yield* makeTempDir("t3code-large-id-workspace-");
    const filePath = path.join(
      codexHomePath,
      "sessions",
      "2026",
      "08",
      "24",
      "rollout-identity.jsonl",
    );
    const replacementPath = `${filePath}.replacement`;
    const savedPath = `${filePath}.saved`;
    for (const [target, sessionId] of [
      [filePath, "original-session"],
      [replacementPath, "replaced-session"],
    ] as const) {
      yield* writeTranscript({
        filePath: target,
        contents: [
          encodeTranscriptRecord({
            type: "session_meta",
            payload: { id: sessionId, cwd: workspace },
          }),
          encodeTranscriptRecord({
            type: "event_msg",
            payload: { type: "user_message", message: "Imported prompt" },
          }),
        ].join("\n"),
        mtimeMs: nowMs,
      });
    }

    // Adjacent NTFS IDs round to the same number; birthtimes can also collide.
    const birthtime = Option.some(DateTime.toDateUtc(DateTime.makeUnsafe(nowMs)));
    const ids = new Map<bigint, bigint>();
    const effectIdentity = (target: string, info: FileSystem.File.Info) => {
      if (target !== filePath) return info;
      const realInode = Option.getOrThrow(info.ino);
      const inode = ids.get(realInode) ?? (ids.size === 0 ? originalInode : replacementInode);
      ids.set(realInode, inode);
      return { ...info, ino: Option.some(inode), birthtime };
    };
    let opens = 0;
    const simulatedFileSystem = FileSystem.FileSystem.of({
      ...fileSystem,
      stat: (target) =>
        fileSystem.stat(target).pipe(Effect.map((info) => effectIdentity(target, info))),
      open: (target, options) => {
        if (target === filePath) opens += 1;
        return fileSystem.open(target, options).pipe(
          Effect.map((file) => ({
            ...file,
            stat: file.stat.pipe(Effect.map((info) => effectIdentity(target, info))),
            readAlloc: (size: number) => file.readAlloc(size),
          })),
        );
      },
    });
    const built = yield* Layer.build(
      layerScannerTest({ claudeHomePath, codexHomePath }).pipe(
        Layer.provide(Layer.succeed(FileSystem.FileSystem, simulatedFileSystem)),
      ),
    );
    const scanner = Context.get(built, AgentSessionScanner.AgentSessionScanner);
    const settings = Context.get(built, ServerSettings.ServerSettingsService);
    return {
      scanner,
      settings,
      codexHomePath,
      workspace,
      opens: () => opens,
      replace: Effect.gen(function* () {
        yield* fileSystem.rename(filePath, savedPath);
        yield* fileSystem.rename(replacementPath, filePath);
      }).pipe(Effect.orDie),
    };
  },
);

const LIBUV_POOL_SIZE = Number(process.env.UV_THREADPOOL_SIZE ?? 4);

/**
 * Opening a FIFO for reading waits in `open()` until a writer appears, like a
 * TCC-protected file in a headless macOS daemon, and pins one libuv pool thread
 * that fiber interruption cannot free. The finalizer opens it for writing on the
 * main thread, which releases every waiting reader even with the pool exhausted.
 */
const makeOpenGate = Effect.fn("AgentSessionScanner.test.makeOpenGate")(function* (
  gatePath: string,
) {
  NodeChildProcess.execFileSync("mkfifo", [gatePath]);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      try {
        NodeFS.closeSync(
          NodeFS.openSync(gatePath, NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK),
        );
      } catch {
        // ENXIO: no reader is waiting.
      }
    }),
  );
});

/**
 * Resolves once a reader has opened the FIFO, so its read deadline is already
 * scheduled on the TestClock. The writer stays open until the scope closes, so
 * the reader sees no EOF and has to wait out that deadline.
 */
const awaitGateReader = (gatePath: string) =>
  Effect.acquireRelease(
    Effect.promise(() => NodeFS.promises.open(gatePath, NodeFS.constants.O_WRONLY)),
    (handle) => Effect.promise(() => handle.close()),
  );

it.layer(NodeServices.layer)("AgentSessionScanner", (it) => {
  describe("scan", () => {
    it.effect("reads Claude project cwds from transcripts, newest first", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const olderWorkspace = yield* makeTempDir("t3code-workspace-older-");
        const newerWorkspace = yield* makeTempDir("t3code-workspace-newer-");

        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-slug-older", "a.jsonl"),
          contents: claudeSessionLine(olderWorkspace),
          mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
        });
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-slug-older", "b.jsonl"),
          contents: claudeSessionLine(olderWorkspace),
          mtimeMs: Date.parse("2026-01-02T00:00:00.000Z"),
        });
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-slug-newer", "c.jsonl"),
          contents: claudeSessionLine(newerWorkspace),
          mtimeMs: Date.parse("2026-03-01T00:00:00.000Z"),
        });

        const result = yield* runScan({ claudeHomePath, codexHomePath });

        expect(result.candidates).toEqual([
          {
            path: newerWorkspace,
            title: path.basename(newerWorkspace),
            sources: ["claudeAgent"],
            threadCount: 1,
            lastActiveAt: "2026-03-01T00:00:00.000Z",
            alreadyImported: false,
            git: null,
          },
          {
            path: olderWorkspace,
            title: path.basename(olderWorkspace),
            sources: ["claudeAgent"],
            threadCount: 2,
            lastActiveAt: "2026-01-02T00:00:00.000Z",
            alreadyImported: false,
            git: null,
          },
        ]);
      }),
    );

    it.effect("merges the same cwd seen by both agents and flags imported projects", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const workspace = yield* makeTempDir("t3code-workspace-");

        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
          contents: claudeSessionLine(workspace),
          mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
        });
        yield* writeTranscript({
          filePath: path.join(
            codexHomePath,
            "sessions",
            "2026",
            "04",
            "01",
            "rollout-2026-04-01T09-00-00-aaa.jsonl",
          ),
          contents: codexRolloutLine(workspace),
          mtimeMs: Date.parse("2026-04-01T09:00:00.000Z"),
        });

        const result = yield* runScan({
          claudeHomePath,
          codexHomePath,
          importedWorkspaceRoots: [workspace],
        });

        expect(result.candidates).toEqual([
          {
            path: workspace,
            title: path.basename(workspace),
            projectId: ProjectId.make("project-1"),
            sources: ["claudeAgent", "codex"],
            threadCount: 2,
            lastActiveAt: "2026-04-01T09:00:00.000Z",
            alreadyImported: true,
            git: null,
          },
        ]);
      }),
    );

    it.effect("scans each distinct home across multiple instances once", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const otherCodexHome = yield* makeTempDir("t3code-codex-other-");
        const workspace = yield* makeTempDir("t3code-workspace-");
        const otherWorkspace = yield* makeTempDir("t3code-workspace-other-");

        for (const [home, cwd] of [
          [codexHomePath, workspace],
          [otherCodexHome, otherWorkspace],
        ] as const) {
          yield* writeTranscript({
            filePath: path.join(home, "sessions", "2026", "01", "01", "rollout-session.jsonl"),
            contents: codexRolloutLine(cwd),
            mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
          });
        }

        const result = yield* runScan({
          claudeHomePath,
          codexHomePath,
          providerInstances: {
            [ProviderInstanceId.make("codex-personal")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath: codexHomePath },
            },
            [ProviderInstanceId.make("codex-work")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath: otherCodexHome },
            },
          },
        });

        expect(result.candidates).toHaveLength(2);
        expect(result.candidates.map((candidate) => candidate.threadCount)).toEqual([1, 1]);
        expect(result.candidates.map((candidate) => candidate.path).sort()).toEqual(
          [workspace, otherWorkspace].sort(),
        );
      }),
    );

    it.effect.each(["environment", "settings"] as const)(
      "discovers Pi projects with an absolute sessionDir from global %s",
      (source) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const agent = yield* makeTempDir("pi-agent-");
          const sessionDir = yield* makeTempDir("pi-history-");
          const cwd = yield* makeTempDir("pi-project-");
          yield* fs.writeFileString(
            path.join(agent, "settings.json"),
            JSON.stringify({
              sessionDir: source === "settings" ? sessionDir : yield* makeTempDir("pi-unused-"),
            }),
          );
          yield* writeTranscript({
            filePath: path.join(sessionDir, "2026-01-03_pi.jsonl"),
            contents: encodeTranscriptRecord({ type: "session", version: 3, id: "pi", cwd }) + "\n",
            mtimeMs: Date.parse("2026-01-03T00:00:00Z"),
          });
          const result = yield* runScan({
            claudeHomePath: yield* makeTempDir("claude-"),
            codexHomePath: yield* makeTempDir("codex-"),
            providerInstances: {
              [ProviderInstanceId.make("pi")]: {
                driver: ProviderDriverKind.make("pi"),
                enabled: true,
                environment: [
                  { name: "PI_CODING_AGENT_DIR", value: agent, sensitive: false },
                  {
                    name: "PI_CODING_AGENT_SESSION_DIR",
                    value: source === "environment" ? sessionDir : "",
                    sensitive: false,
                  },
                ],
              },
            },
          });
          expect(result.candidates).toHaveLength(1);
          expect(result.candidates[0]?.path).toBe(cwd);
        }),
    );

    it.effect("honors provider instance home directory environment variables", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const claudeHomePath = yield* makeTempDir("t3code-claude-legacy-");
        const codexHomePath = yield* makeTempDir("t3code-codex-legacy-");
        const claudeEnvironmentHome = yield* makeTempDir("t3code-claude-env-");
        const codexEnvironmentHome = yield* makeTempDir("t3code-codex-env-");
        const piAgentDir = yield* makeTempDir("t3code-pi-agent-");
        const piSessionDir = yield* makeTempDir("t3code-pi-sessions-");
        const claudeWorkspace = yield* makeTempDir("t3code-workspace-claude-");
        const codexWorkspace = yield* makeTempDir("t3code-workspace-codex-");
        const piWorkspace = yield* makeTempDir("t3code-workspace-pi-");
        const piFlatWorkspace = yield* makeTempDir("t3code-workspace-pi-flat-");
        const piInstanceHome = yield* makeTempDir("t3code-pi-instance-home-");
        const piHomeWorkspace = yield* makeTempDir("t3code-workspace-pi-home-");

        // Pi nests sessions per cwd by default and keeps a custom session directory flat.
        for (const [filePath, cwd, mtime] of [
          [
            path.join(piAgentDir, "sessions", "--slug--", "2026-01-03_pi.jsonl"),
            piWorkspace,
            "2026-01-03T00:00:00.000Z",
          ],
          [
            path.join(piSessionDir, "2026-01-04_pi-flat.jsonl"),
            piFlatWorkspace,
            "2026-01-04T00:00:00.000Z",
          ],
          [
            path.join(piInstanceHome, "custom-pi", "sessions", "--slug--", "2026-01-05_pi.jsonl"),
            piHomeWorkspace,
            "2026-01-05T00:00:00.000Z",
          ],
        ] as const) {
          yield* writeTranscript({
            filePath,
            contents: `${encodeTranscriptRecord({ type: "session", version: 3, id: "pi", cwd })}\n`,
            mtimeMs: Date.parse(mtime),
          });
        }
        yield* writeTranscript({
          filePath: path.join(claudeEnvironmentHome, "projects", "-actual", "session.jsonl"),
          contents: claudeSessionLine(claudeWorkspace),
          mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
        });
        yield* writeTranscript({
          filePath: path.join(
            codexEnvironmentHome,
            "sessions",
            "2026",
            "01",
            "01",
            "rollout-session.jsonl",
          ),
          contents: codexRolloutLine(codexWorkspace),
          mtimeMs: Date.parse("2026-01-02T00:00:00.000Z"),
        });

        const result = yield* runScan({
          claudeHomePath,
          codexHomePath,
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              environment: [
                { name: "CLAUDE_CONFIG_DIR", value: claudeEnvironmentHome, sensitive: false },
              ],
              config: {},
            },
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "CODEX_HOME", value: codexEnvironmentHome, sensitive: false }],
              config: {},
            },
            [ProviderInstanceId.make("pi")]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              environment: [
                { name: "PI_CODING_AGENT_DIR", value: piAgentDir, sensitive: false },
                { name: "PI_CODING_AGENT_SESSION_DIR", value: "", sensitive: false },
              ],
              config: {},
            },
            [ProviderInstanceId.make("pi-flat")]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              environment: [
                { name: "PI_CODING_AGENT_SESSION_DIR", value: piSessionDir, sensitive: false },
              ],
              config: {},
            },
            [ProviderInstanceId.make("pi-home")]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              environment: [
                { name: "HOME", value: piInstanceHome, sensitive: false },
                { name: "USERPROFILE", value: piInstanceHome, sensitive: false },
                { name: "PI_CODING_AGENT_DIR", value: "~/custom-pi", sensitive: false },
                { name: "PI_CODING_AGENT_SESSION_DIR", value: "", sensitive: false },
              ],
              config: {},
            },
          },
        });

        expect(result.candidates.map((candidate) => [candidate.path, candidate.sources])).toEqual([
          [piHomeWorkspace, ["pi"]],
          [piFlatWorkspace, ["pi"]],
          [piWorkspace, ["pi"]],
          [codexWorkspace, ["codex"]],
          [claudeWorkspace, ["claudeAgent"]],
        ]);
      }),
    );

    it.effect("drops candidates whose directory no longer exists", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");

        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
          contents: claudeSessionLine(path.join(claudeHomePath, "does-not-exist")),
          mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
        });

        const result = yield* runScan({ claudeHomePath, codexHomePath });

        expect(result.candidates).toEqual([]);
      }),
    );

    it.effect("excludes home, tmp, and T3 data dir until home is added as a project", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const configBaseDir = yield* makeTempDir("t3code-scanner-base-");
        const workspace = yield* makeTempDir("t3code-workspace-");

        for (const [index, cwd] of [
          NodeOS.homedir(),
          NodeOS.tmpdir(),
          configBaseDir,
          workspace,
        ].entries()) {
          yield* writeTranscript({
            filePath: path.join(claudeHomePath, "projects", `-slug-${index}`, "session.jsonl"),
            contents: claudeTranscript(cwd, `00000000-0000-4000-8000-00000000000${index}`),
            mtimeMs: Date.parse("2026-01-01T00:00:00.000Z") + index,
          });
        }

        const result = yield* runScan({ claudeHomePath, codexHomePath, configBaseDir });

        expect(result.candidates.map((candidate) => candidate.path)).toEqual([workspace]);

        yield* TestClock.setTime(Date.parse("2026-01-02T00:00:00.000Z"));
        const explicitHome = {
          claudeHomePath,
          codexHomePath,
          configBaseDir,
          importedWorkspaceRoots: [NodeOS.homedir()],
        };
        const explicitResult = yield* runScan(explicitHome);
        expect(
          explicitResult.candidates.map((candidate) => [candidate.path, candidate.alreadyImported]),
        ).toEqual([
          [workspace, false],
          [NodeOS.homedir(), true],
        ]);
        const threads = yield* runRecentThreads({
          ...explicitHome,
          workspaceRoot: NodeOS.homedir(),
        });
        expect(threads.map((thread) => thread.providerSessionId)).toEqual([
          "00000000-0000-4000-8000-000000000000",
        ]);
      }),
    );

    it.effect("excludes T3-managed worktree sandboxes", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const fileSystem = yield* FileSystem.FileSystem;

        const worktreeCwd = path.join(claudeHomePath, ".t3", "worktrees", "t3code", "wt-1");
        yield* fileSystem.makeDirectory(worktreeCwd, { recursive: true });
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
          contents: claudeSessionLine(worktreeCwd),
          mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
        });

        const result = yield* runScan({ claudeHomePath, codexHomePath });

        expect(result.candidates).toEqual([]);
      }),
    );

    it.effect("folds linked git worktrees into their checkout and reports real origins", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const repo = yield* makeTempDir("t3code-workspace-repo-");
        const worktree = yield* makeTempDir("t3code-workspace-worktree-");
        const plain = yield* makeTempDir("t3code-workspace-plain-");
        const noRemote = yield* makeTempDir("t3code-workspace-noremote-");
        const submodule = yield* makeTempDir("t3code-workspace-submodule-");

        yield* fileSystem.makeDirectory(path.join(repo, ".git"));
        yield* fileSystem.writeFileString(
          path.join(repo, ".git", "config"),
          '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:pingdotgg/t3code.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
        );
        const worktreeGitDir = path.join(repo, ".git", "worktrees", "wt");
        yield* fileSystem.makeDirectory(worktreeGitDir, { recursive: true });
        yield* fileSystem.writeFileString(path.join(worktreeGitDir, "commondir"), "../..\n");
        yield* fileSystem.writeFileString(
          path.join(worktree, ".git"),
          `gitdir: ${worktreeGitDir}\n`,
        );
        yield* fileSystem.makeDirectory(path.join(noRemote, ".git"));
        yield* fileSystem.writeFileString(path.join(noRemote, ".git", "config"), "[core]\n");
        const submoduleGitDir = path.join(repo, ".git", "modules", "vendor");
        yield* fileSystem.makeDirectory(submoduleGitDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(submoduleGitDir, "config"),
          '[remote "origin"]\n\turl = ssh://gitlab.com/pingdotgg/libs/vendor.git\n',
        );
        yield* fileSystem.writeFileString(
          path.join(submodule, ".git"),
          `gitdir: ${submoduleGitDir}\n`,
        );
        // A repository whose sessions all ran in a linked worktree is still offered.
        const worktreeOnly = yield* makeTempDir("t3code-workspace-worktree-only-");
        const worktreeOnlyCheckout = yield* makeTempDir("t3code-workspace-worktree-only-wt-");
        const worktreeOnlyGitDir = path.join(worktreeOnly, ".git", "worktrees", "wt");
        yield* fileSystem.makeDirectory(worktreeOnlyGitDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(worktreeOnly, ".git", "config"),
          '[remote "origin"]\n\turl = git@github.com:pingdotgg/other.git\n',
        );
        yield* fileSystem.writeFileString(path.join(worktreeOnlyGitDir, "commondir"), "../..\n");
        yield* fileSystem.writeFileString(
          path.join(worktreeOnlyCheckout, ".git"),
          `gitdir: ${worktreeOnlyGitDir}\n`,
        );

        // Not offered: the config is unreadable, so the repository could be bare; and
        // the main checkout is reached through a symlink into T3's own state.
        const configBaseDir = yield* fileSystem.realPath(
          yield* makeTempDir("t3code-scanner-base-"),
        );
        const links = yield* makeTempDir("t3code-workspace-links-");
        const unknown = yield* makeTempDir("t3code-workspace-unknown-");
        yield* fileSystem.makeDirectory(path.join(configBaseDir, "state-repo"));
        yield* fileSystem.symlink(path.join(configBaseDir, "state-repo"), path.join(links, "repo"));
        const hiddenCheckouts: Array<string> = [];
        for (const [main, config] of [
          [unknown, null],
          [path.join(links, "repo"), "[core]\n"],
        ] as const) {
          const gitDir = path.join(main, ".git", "worktrees", "wt");
          yield* fileSystem.makeDirectory(gitDir, { recursive: true });
          if (config !== null) {
            yield* fileSystem.writeFileString(path.join(main, ".git", "config"), config);
          }
          yield* fileSystem.writeFileString(path.join(gitDir, "commondir"), "../..\n");
          const checkout = yield* makeTempDir("t3code-workspace-hidden-wt-");
          yield* fileSystem.writeFileString(path.join(checkout, ".git"), `gitdir: ${gitDir}\n`);
          hiddenCheckouts.push(checkout);
        }

        const sessionDirectories = [
          repo,
          worktree,
          plain,
          noRemote,
          submodule,
          worktreeOnlyCheckout,
          ...hiddenCheckouts,
        ];
        for (const [index, cwd] of sessionDirectories.entries()) {
          yield* writeTranscript({
            filePath: path.join(claudeHomePath, "projects", `-slug-${index}`, "a.jsonl"),
            contents: claudeSessionLine(cwd),
            mtimeMs: Date.parse(`2026-01-0${index + 1}T00:00:00.000Z`),
          });
        }

        const result = yield* runScan({ claudeHomePath, codexHomePath, configBaseDir });

        expect(
          result.candidates.map((candidate) => ({
            path: candidate.path,
            git: candidate.git,
            threadCount: candidate.threadCount,
          })),
        ).toEqual([
          {
            path: worktreeOnly,
            git: { remoteKey: "github.com/pingdotgg/other", repository: "pingdotgg/other" },
            threadCount: 1,
          },
          {
            path: submodule,
            git: {
              remoteKey: "gitlab.com/pingdotgg/libs/vendor",
              repository: "pingdotgg/libs/vendor",
            },
            threadCount: 1,
          },
          { path: noRemote, git: { remoteKey: null, repository: null }, threadCount: 1 },
          { path: plain, git: null, threadCount: 1 },
          {
            path: repo,
            git: { remoteKey: "github.com/pingdotgg/t3code", repository: "pingdotgg/t3code" },
            threadCount: 2,
          },
        ]);
      }),
    );

    it.effect("imports a checkout's sessions from the linked worktrees the scan counts", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const repo = yield* makeTempDir("t3code-workspace-repo-");
        const branch = "feat\u00a0";
        const worktree = path.join(repo, ".claude", "worktrees", "feature\u2028tools");
        yield* Effect.sync(() => {
          const git = (...args: string[]) =>
            NodeChildProcess.execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
          git("init");
          git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "Initial commit",
          );
          git("worktree", "add", "-b", branch, worktree);
        });

        for (const [index, [cwd, sessionId]] of [
          [repo, "at-root"],
          [worktree, "in-worktree"],
        ].entries()) {
          yield* writeTranscript({
            filePath: path.join(claudeHomePath, "projects", `-slug-${index}`, `${sessionId}.jsonl`),
            contents: `${JSON.stringify({
              type: "user",
              cwd,
              sessionId,
              message: { role: "user", content: "Fix the project" },
            })}\n${JSON.stringify({
              type: "assistant",
              sessionId,
              message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
            })}\n`,
            mtimeMs: nowMs - (index + 1) * 60 * 60 * 1000,
          });
        }

        const input = { claudeHomePath, codexHomePath };
        const { candidates } = yield* runScan(input);
        expect(candidates.map(({ path, threadCount }) => ({ path, threadCount }))).toEqual([
          { path: repo, threadCount: 2 },
        ]);
        const outcomes = yield* runRecentThreadOutcomes({ ...input, workspaceRoot: repo });
        expect(
          outcomes.flatMap((outcome) =>
            outcome._tag === "Importable"
              ? [{ sessionId: outcome.thread.providerSessionId, worktree: outcome.worktree }]
              : [],
          ),
        ).toEqual([
          { sessionId: "at-root", worktree: null },
          { sessionId: "in-worktree", worktree: { path: worktree, branch } },
        ]);
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "imports a whitespace-ending worktree apart from its trimmed sibling",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
          yield* TestClock.setTime(nowMs);
          const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
          const codexHomePath = yield* makeTempDir("t3code-codex-home-");
          const repo = yield* makeTempDir("t3code-workspace-repo-");
          const worktree = path.join(repo, ".claude", "worktrees", "feature");
          yield* Effect.sync(() => {
            const git = (...args: string[]) =>
              NodeChildProcess.execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
            git("init");
            git(
              "-c",
              "user.name=Test",
              "-c",
              "user.email=test@example.com",
              "-c",
              "commit.gpgsign=false",
              "commit",
              "--allow-empty",
              "-m",
              "Initial commit",
            );
            git("worktree", "add", "-b", "feature", worktree);
            git("worktree", "add", "-b", "feature-spaced", `${worktree} `);
          });

          for (const [index, [cwd, sessionId]] of [
            [worktree, "in-worktree"],
            [`${worktree} `, "in-spaced-worktree"],
          ].entries()) {
            yield* writeTranscript({
              filePath: path.join(
                claudeHomePath,
                "projects",
                `-slug-${index}`,
                `${sessionId}.jsonl`,
              ),
              contents: `${JSON.stringify({
                type: "user",
                cwd,
                sessionId,
                message: { role: "user", content: "Fix the project" },
              })}\n${JSON.stringify({
                type: "assistant",
                sessionId,
                message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
              })}\n`,
              mtimeMs: nowMs - (index + 1) * 60 * 60 * 1000,
            });
          }

          const input = { claudeHomePath, codexHomePath };
          const { candidates } = yield* runScan(input);
          expect(candidates.map(({ path, threadCount }) => ({ path, threadCount }))).toEqual([
            { path: repo, threadCount: 2 },
          ]);
          const outcomes = yield* runRecentThreadOutcomes({ ...input, workspaceRoot: repo });
          expect(
            outcomes.flatMap((outcome) =>
              outcome._tag === "Importable"
                ? [{ sessionId: outcome.thread.providerSessionId, worktree: outcome.worktree }]
                : [],
            ),
          ).toEqual([
            { sessionId: "in-worktree", worktree: { path: worktree, branch: "feature" } },
            {
              sessionId: "in-spaced-worktree",
              worktree: { path: `${worktree} `, branch: "feature-spaced" },
            },
          ]);
        }),
    );

    it.effect("finds the cwd on a later line when the first records carry none", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const workspace = yield* makeTempDir("t3code-workspace-");

        const contents = `{"type":"file-history-snapshot","messageId":"m1"}\n{"type":"queue-operation","operation":"enqueue"}\n${claudeSessionLine(workspace)}`;
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
          contents,
          mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
        });

        const result = yield* runScan({ claudeHomePath, codexHomePath });

        expect(result.candidates.map((candidate) => candidate.path)).toEqual([workspace]);
      }),
    );

    it.effect("reads cwds from short records exactly as the streaming reader does", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const prefix = "t3code-workspace-";
        const { firstKey, lastKey, noisy, budgeted, overBudget } = yield* Effect.all({
          firstKey: makeTempDir(prefix),
          lastKey: makeTempDir(prefix),
          noisy: makeTempDir(prefix),
          budgeted: makeTempDir(prefix),
          overBudget: makeTempDir(prefix),
        });
        const transcripts = {
          duplicate: `{"cwd":${JSON.stringify(firstKey)},"cwd":${JSON.stringify(lastKey)}}\n`,
          noisy: `\nnot json\n{"type":"summary"}\r\n${claudeSessionLine(noisy)}`,
          // Blank lines count toward the 1,000 records read from one transcript.
          budgeted: `${"{}\n\n".repeat(499)}{}\n${claudeSessionLine(budgeted)}`,
          overBudget: `${"{}\n\n".repeat(500)}${claudeSessionLine(overBudget)}`,
        };
        for (const [name, contents] of Object.entries(transcripts)) {
          yield* writeTranscript({
            filePath: path.join(claudeHomePath, "projects", `-${name}`, "a.jsonl"),
            contents,
            mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
          });
        }

        const result = yield* runScan({ claudeHomePath, codexHomePath });

        expect(result.candidates.map((candidate) => candidate.path).toSorted()).toEqual(
          [firstKey, noisy, budgeted].toSorted(),
        );
        expect(result.truncated).toBe(true);
      }),
    );

    it.effect("skips malformed transcripts without failing the scan", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const workspace = yield* makeTempDir("t3code-workspace-");

        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-broken", "a.jsonl"),
          contents: "not json at all\n",
          mtimeMs: Date.parse("2026-05-01T00:00:00.000Z"),
        });
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-no-cwd", "a.jsonl"),
          contents: `{"type":"summary"}\n`,
          mtimeMs: Date.parse("2026-05-02T00:00:00.000Z"),
        });
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-good", "a.jsonl"),
          contents: claudeSessionLine(workspace),
          mtimeMs: Date.parse("2026-05-03T00:00:00.000Z"),
        });

        const result = yield* runScan({ claudeHomePath, codexHomePath });

        expect(result.candidates).toEqual([
          {
            path: workspace,
            title: path.basename(workspace),
            sources: ["claudeAgent"],
            threadCount: 1,
            lastActiveAt: "2026-05-03T00:00:00.000Z",
            alreadyImported: false,
            git: null,
          },
        ]);
      }),
    );

    it.effect("keeps Codex rollout cwds when the Codex state database is unreadable", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const workspace = yield* makeTempDir("t3code-workspace-");
        yield* writeTranscript({
          filePath: path.join(
            codexHomePath,
            "sessions",
            "2026",
            "05",
            "03",
            "rollout-2026-05-03T00-00-00-019a5f00-0000-7000-8000-00000000000a.jsonl",
          ),
          contents: codexRolloutLine(workspace),
          mtimeMs: Date.parse("2026-05-03T00:00:00.000Z"),
        });
        yield* fileSystem.writeFileString(
          path.join(codexHomePath, "state_5.sqlite"),
          "not a database",
        );

        const result = yield* runScan({ claudeHomePath, codexHomePath });

        expect(result.candidates.map(({ path, threadCount }) => ({ path, threadCount }))).toEqual([
          { path: workspace, threadCount: 1 },
        ]);
      }),
    );
  });

  it.effect("discovers Antigravity App, IDE, and CLI sessions once per conversation", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
      const codexHomePath = yield* makeTempDir("t3code-codex-home-");
      const homeDir = yield* makeTempDir("t3code-antigravity-home-");
      const workspace = path.join(homeDir, "my project");
      yield* fs.makeDirectory(workspace, { recursive: true });
      const geminiHome = path.join(homeDir, ".gemini");
      const workspaceUri = NodeURL.pathToFileURL(workspace).href;
      const transcript = (prompt: string, reply: string, hiddenToolContent?: string) =>
        [
          encodeTranscriptRecord({
            type: "USER_INPUT",
            created_at: "2026-08-24T11:00:00.000Z",
            content: `<USER_REQUEST>${prompt}</USER_REQUEST>`,
          }),
          ...(hiddenToolContent === undefined
            ? []
            : [
                encodeTranscriptRecord({
                  content: hiddenToolContent,
                  type: "TOOL_CALL",
                }),
              ]),
          encodeTranscriptRecord({
            type: "PLANNER_RESPONSE",
            created_at: "2026-08-24T11:01:00.000Z",
            content: reply,
          }),
        ].join("\n") + "\n";
      const writeAntigravityTranscript = (
        store: string,
        conversationId: string,
        fileName: string,
        contents: string,
        mtimeMs: number,
      ) =>
        writeTranscript({
          filePath: path.join(
            geminiHome,
            store,
            "brain",
            conversationId,
            ".system_generated",
            "logs",
            fileName,
          ),
          contents,
          mtimeMs,
        });
      const writeSummaries = (
        store: string,
        rows: ReadonlyArray<readonly [string, string, string, string | null]>,
      ) =>
        Effect.gen(function* () {
          const storeDir = path.join(geminiHome, store);
          yield* fs.makeDirectory(storeDir, { recursive: true });
          yield* Effect.sync(() => {
            const db = new NodeSqlite.DatabaseSync(
              path.join(storeDir, "conversation_summaries.db"),
            );
            try {
              db.exec(
                "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)",
              );
              const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)");
              for (const row of rows) insert.run(...row);
            } finally {
              db.close();
            }
          });
        });

      yield* writeSummaries("antigravity", [
        ["11111111-1111-4111-8111-111111111111", "App chat", JSON.stringify([workspaceUri]), null],
        [
          "22222222-2222-4222-8222-222222222222",
          "Subagent",
          JSON.stringify([workspaceUri]),
          "11111111-1111-4111-8111-111111111111",
        ],
        ["33333333-3333-4333-8333-333333333333", "Malformed", "not-json", null],
        [
          "44444444-4444-4444-8444-444444444444",
          "Missing transcript",
          JSON.stringify([workspaceUri]),
          null,
        ],
      ]);
      yield* writeSummaries("antigravity-ide", [
        [
          "55555555-5555-4555-8555-555555555555",
          "IDE chat",
          JSON.stringify(` ${workspaceUri} `),
          null,
        ],
        [
          "99999999-9999-4999-8999-999999999999",
          "Empty chat",
          JSON.stringify([workspaceUri]),
          null,
        ],
      ]);
      yield* writeSummaries("antigravity-acp", [
        ["77777777-7777-4777-8777-777777777777", "ACP chat", JSON.stringify([workspaceUri]), null],
      ]);
      yield* writeAntigravityTranscript(
        "antigravity",
        "11111111-1111-4111-8111-111111111111",
        "transcript.jsonl",
        transcript("App prompt", "App reply"),
        nowMs - 3_000,
      );
      yield* writeAntigravityTranscript(
        "antigravity",
        "22222222-2222-4222-8222-222222222222",
        "transcript.jsonl",
        transcript("Subagent prompt", "Subagent reply"),
        nowMs - 2_500,
      );
      yield* writeAntigravityTranscript(
        "antigravity-ide",
        "55555555-5555-4555-8555-555555555555",
        "transcript.jsonl",
        transcript("IDE prompt", "IDE reply"),
        nowMs - 2_000,
      );
      // The same conversation cloned into the CLI store must not count twice.
      yield* writeAntigravityTranscript(
        "antigravity-cli",
        "11111111-1111-4111-8111-111111111111",
        "transcript.jsonl",
        transcript("App prompt clone", "App reply clone"),
        nowMs - 2_500,
      );
      yield* writeAntigravityTranscript(
        "antigravity-cli",
        "66666666-6666-4666-8666-666666666666",
        "transcript.jsonl",
        transcript("CLI compact prompt", "CLI compact reply"),
        nowMs - 1_000,
      );
      yield* writeAntigravityTranscript(
        "antigravity-cli",
        "66666666-6666-4666-8666-666666666666",
        "transcript_full.jsonl",
        transcript("CLI full prompt", "CLI full reply", "x".repeat(17 * 1024 * 1024)),
        nowMs - 500,
      );
      yield* writeAntigravityTranscript(
        "antigravity-acp",
        "77777777-7777-4777-8777-777777777777",
        "transcript.jsonl",
        transcript("ACP prompt", "ACP reply"),
        nowMs - 750,
      );
      yield* writeAntigravityTranscript(
        "antigravity-ide",
        "99999999-9999-4999-8999-999999999999",
        "transcript.jsonl",
        "",
        nowMs - 100,
      );
      yield* writeTranscript({
        filePath: path.join(geminiHome, "antigravity-cli", "history.jsonl"),
        contents:
          [
            // Older history beyond the 1 MiB tail read must flag truncation.
            "x".repeat(1_100_000),
            encodeTranscriptRecord({
              conversationId: "66666666-6666-4666-8666-666666666666",
              workspace,
              display: "",
            }),
            encodeTranscriptRecord({
              conversationId: "66666666-6666-4666-8666-666666666666",
              workspace,
              display: "CLI chat",
            }),
            encodeTranscriptRecord({
              conversationId: "66666666-6666-4666-8666-666666666666",
              workspace,
              display: "CLI chat duplicate",
            }),
            encodeTranscriptRecord({
              conversationId: "11111111-1111-4111-8111-111111111111",
              workspace,
              display: "App chat clone",
            }),
            "not-json",
          ].join("\n") + "\n",
        mtimeMs: nowMs,
      });

      const input = {
        claudeHomePath,
        codexHomePath,
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: {},
            environment: [{ name: "GEMINI_HOME", value: geminiHome, sensitive: false }],
          },
        },
      };
      const result = yield* runScan(input).pipe(
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
      );
      expect(result.truncated).toBe(true);
      expect(result.candidates).toEqual([
        {
          path: workspace,
          title: "my project",
          sources: ["antigravity"],
          threadCount: 4,
          lastActiveAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 500)),
          alreadyImported: false,
          git: null,
        },
      ]);

      const threads = yield* runRecentThreads({ ...input, workspaceRoot: workspace }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
      );
      expect(threads.map((thread) => thread.providerSessionId).toSorted()).toEqual([
        "11111111-1111-4111-8111-111111111111",
        "55555555-5555-4555-8555-555555555555",
        "66666666-6666-4666-8666-666666666666",
        "77777777-7777-4777-8777-777777777777",
      ]);
      expect(threads.map((thread) => thread.title).toSorted()).toEqual([
        "ACP chat",
        "App chat clone",
        "CLI chat",
        "IDE chat",
      ]);
      expect(
        threads
          .find((thread) => thread.title === "CLI chat")
          ?.messages.map((message) => message.text),
      ).toEqual(["CLI full prompt", "CLI full reply"]);
    }),
  );

  it.effect("uses Antigravity CLI summary titles and keeps a valid workspace", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
      const codexHomePath = yield* makeTempDir("t3code-codex-home-");
      const homeDir = yield* makeTempDir("t3code-antigravity-cli-home-");
      const workspace = path.join(homeDir, "workspace");
      const missingWorkspace = path.join(homeDir, "missing-workspace");
      yield* fs.makeDirectory(workspace, { recursive: true });
      const geminiHome = path.join(homeDir, ".gemini");
      const cliDir = path.join(geminiHome, "antigravity-cli");
      yield* fs.makeDirectory(cliDir, { recursive: true });
      const workspaceUri = NodeURL.pathToFileURL(workspace).href;
      const missingWorkspaceUri = NodeURL.pathToFileURL(missingWorkspace).href;
      const renamedId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const cliOnlyId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const duplicateId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const recoveredId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      const crossStoreId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

      yield* Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(path.join(cliDir, "conversation_summaries.db"));
        try {
          db.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)",
          );
          const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, NULL)");
          insert.run(renamedId, "Renamed CLI chat", JSON.stringify([workspaceUri]));
          insert.run(cliOnlyId, "CLI only chat", JSON.stringify([workspaceUri]));
          insert.run(recoveredId, "Recovered chat", JSON.stringify([missingWorkspaceUri]));
        } finally {
          db.close();
        }
      });
      for (const [conversationId, prompt] of [
        [renamedId, "Renamed prompt"],
        [cliOnlyId, "CLI only prompt"],
        [duplicateId, "Duplicate prompt"],
        [recoveredId, "Recovered prompt"],
      ] as const) {
        yield* writeTranscript({
          filePath: path.join(
            cliDir,
            "brain",
            conversationId,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          ),
          contents:
            [
              encodeTranscriptRecord({
                type: "USER_INPUT",
                content: `<USER_REQUEST>${prompt}</USER_REQUEST>`,
              }),
              encodeTranscriptRecord({ type: "PLANNER_RESPONSE", content: `${prompt} reply` }),
            ].join("\n") + "\n",
          mtimeMs: nowMs - 1_000,
        });
      }
      // The same conversation in two stores: the newer copy names a missing
      // workspace, the older copy names the real one. The newest transcript
      // wins, but the usable workspace must survive the merge.
      for (const [store, title, uri, prompt, mtimeMs] of [
        [
          "antigravity",
          "Cross store older",
          workspaceUri,
          "Cross store older prompt",
          nowMs - 2_000,
        ],
        [
          "antigravity-ide",
          "Cross store newer",
          missingWorkspaceUri,
          "Cross store newer prompt",
          nowMs - 500,
        ],
      ] as const) {
        const storeDir = path.join(geminiHome, store);
        yield* fs.makeDirectory(storeDir, { recursive: true });
        yield* Effect.sync(() => {
          const db = new NodeSqlite.DatabaseSync(path.join(storeDir, "conversation_summaries.db"));
          try {
            db.exec(
              "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)",
            );
            db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, NULL)").run(
              crossStoreId,
              title,
              JSON.stringify([uri]),
            );
          } finally {
            db.close();
          }
        });
        yield* writeTranscript({
          filePath: path.join(
            storeDir,
            "brain",
            crossStoreId,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          ),
          contents:
            [
              encodeTranscriptRecord({
                type: "USER_INPUT",
                content: `<USER_REQUEST>${prompt}</USER_REQUEST>`,
              }),
              encodeTranscriptRecord({ type: "PLANNER_RESPONSE", content: `${prompt} reply` }),
            ].join("\n") + "\n",
          mtimeMs,
        });
      }
      yield* writeTranscript({
        filePath: path.join(cliDir, "history.jsonl"),
        contents:
          [
            // The first history line is a slash command; the summary title wins.
            encodeTranscriptRecord({ conversationId: renamedId, workspace, display: "/model" }),
            // A later duplicate pointing at a missing workspace must not hide
            // the conversation from the workspace an earlier entry named.
            encodeTranscriptRecord({
              conversationId: duplicateId,
              workspace,
              display: "Duplicate chat",
            }),
            encodeTranscriptRecord({
              conversationId: duplicateId,
              workspace: missingWorkspace,
              display: "Duplicate chat later",
            }),
            // The summary workspace is gone, but history still knows the real one.
            encodeTranscriptRecord({ conversationId: recoveredId, workspace, display: "/model" }),
          ].join("\n") + "\n",
        mtimeMs: nowMs,
      });

      const threads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: {},
            environment: [{ name: "GEMINI_HOME", value: geminiHome, sensitive: false }],
          },
        },
        workspaceRoot: workspace,
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, homeDir));

      expect(threads.map((thread) => thread.title).toSorted()).toEqual([
        "CLI only chat",
        "Cross store newer",
        "Duplicate chat",
        "Recovered chat",
        "Renamed CLI chat",
      ]);
      expect(
        threads
          .find((thread) => thread.title === "Cross store newer")
          ?.messages.map((message) => message.text),
      ).toEqual(["Cross store newer prompt", "Cross store newer prompt reply"]);
    }),
  );

  it.effect("dedupes Antigravity UUID casing and keeps a title from an older copy", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const homeDir = yield* makeTempDir("t3code-antigravity-case-home-");
      const workspace = path.join(homeDir, "workspace");
      const geminiHome = path.join(homeDir, ".gemini");
      const workspaceUri = NodeURL.pathToFileURL(workspace).href;
      const lowerId = "abcdefab-cdef-4abc-8def-abcdefabcdef";
      const upperId = lowerId.toUpperCase();
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      yield* fs.makeDirectory(workspace);

      for (const [store, conversationId, title, mtimeMs] of [
        ["antigravity", lowerId, "", nowMs - 1_000],
        ["antigravity-ide", upperId, "Preserved title", nowMs - 2_000],
        ["antigravity-acp", upperId, "", nowMs - 500],
      ] as const) {
        const storeDir = path.join(geminiHome, store);
        yield* fs.makeDirectory(storeDir, { recursive: true });
        yield* Effect.sync(() => {
          const database = new NodeSqlite.DatabaseSync(
            path.join(storeDir, "conversation_summaries.db"),
          );
          try {
            database.exec(
              "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)",
            );
            database
              .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, NULL)")
              .run(conversationId, title, JSON.stringify([workspaceUri]));
          } finally {
            database.close();
          }
        });
        yield* writeTranscript({
          filePath: path.join(
            storeDir,
            "brain",
            conversationId,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          ),
          contents: [
            encodeTranscriptRecord({
              type: "USER_INPUT",
              content: `<USER_REQUEST>${store}</USER_REQUEST>`,
            }),
            encodeTranscriptRecord({ type: "PLANNER_RESPONSE", content: `${store} reply` }),
          ].join("\n"),
          mtimeMs,
        });
      }

      const threads = yield* runRecentThreads({
        claudeHomePath: path.join(homeDir, "claude"),
        codexHomePath: path.join(homeDir, "codex"),
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: {},
            environment: [{ name: "GEMINI_HOME", value: geminiHome, sensitive: false }],
          },
        },
        workspaceRoot: workspace,
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, homeDir));

      const realGeminiHome = yield* fs.realPath(geminiHome);
      expect(threads).toHaveLength(1);
      expect(threads[0]).toMatchObject({
        providerSessionId: lowerId,
        nativeSessionId: upperId,
        title: "Preserved title",
        nativeStateSourceFilePaths: [
          path.join(
            realGeminiHome,
            "antigravity-acp",
            "brain",
            upperId,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          ),
          path.join(
            realGeminiHome,
            "antigravity",
            "brain",
            lowerId,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          ),
          path.join(
            realGeminiHome,
            "antigravity-ide",
            "brain",
            upperId,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          ),
        ],
        messages: [
          { role: "user", text: "antigravity-acp" },
          { role: "assistant", text: "antigravity-acp reply" },
        ],
      });
    }),
  );

  it.effect("does not read Antigravity transcripts through symbolic links", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const homeDir = yield* makeTempDir("t3code-antigravity-symlink-home-");
      const workspace = path.join(homeDir, "workspace");
      const geminiHome = path.join(homeDir, ".gemini");
      const storeDir = path.join(geminiHome, "antigravity");
      const conversationId = "abcdefab-cdef-4abc-8def-abcdefabcdef";
      const parentLinkId = "bcdefabc-defa-4bcd-8efa-bcdefabcdefa";
      const workspaceUri = NodeURL.pathToFileURL(workspace).href;
      const outsideTranscript = path.join(homeDir, "outside.jsonl");
      const outsideBrain = path.join(homeDir, "outside-brain");
      const transcriptPath = path.join(
        storeDir,
        "brain",
        conversationId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      yield* fs.makeDirectory(workspace);
      yield* fs.makeDirectory(path.dirname(transcriptPath), { recursive: true });
      yield* writeTranscript({
        filePath: outsideTranscript,
        contents: `${encodeTranscriptRecord({ type: "USER_INPUT", content: "<USER_REQUEST>outside secret</USER_REQUEST>" })}\n${encodeTranscriptRecord({ type: "PLANNER_RESPONSE", content: "outside reply" })}`,
        mtimeMs: nowMs,
      });
      yield* fs.symlink(outsideTranscript, transcriptPath);
      yield* writeTranscript({
        filePath: path.join(outsideBrain, ".system_generated", "logs", "transcript.jsonl"),
        contents: `${encodeTranscriptRecord({ type: "USER_INPUT", content: "<USER_REQUEST>outside parent</USER_REQUEST>" })}\n${encodeTranscriptRecord({ type: "PLANNER_RESPONSE", content: "outside reply" })}`,
        mtimeMs: nowMs,
      });
      yield* fs.symlink(outsideBrain, path.join(storeDir, "brain", parentLinkId));
      yield* fs.makeDirectory(storeDir, { recursive: true });
      yield* Effect.sync(() => {
        const database = new NodeSqlite.DatabaseSync(
          path.join(storeDir, "conversation_summaries.db"),
        );
        try {
          database.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)",
          );
          database
            .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, NULL)")
            .run(conversationId, "Unsafe transcript", JSON.stringify([workspaceUri]));
          database
            .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, NULL)")
            .run(parentLinkId, "Unsafe parent", JSON.stringify([workspaceUri]));
        } finally {
          database.close();
        }
      });

      const threads = yield* runRecentThreads({
        claudeHomePath: path.join(homeDir, "claude"),
        codexHomePath: path.join(homeDir, "codex"),
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: {},
            environment: [{ name: "GEMINI_HOME", value: geminiHome, sensitive: false }],
          },
        },
        workspaceRoot: workspace,
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, homeDir));

      expect(threads).toEqual([]);
    }),
  );

  it.effect("matches configured GEMINI_HOME names without case on Windows", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const homeDir = yield* makeTempDir("t3code-antigravity-windows-home-");
      const workspace = path.join(homeDir, "workspace");
      // Non-default home: the default ~/.gemini fallback must not be what
      // makes this pass.
      const geminiHome = path.join(homeDir, "custom-gemini");
      const conversationId = "abcdefab-cdef-4abc-8def-abcdefabcdef";
      const storeDir = path.join(geminiHome, "antigravity");
      const workspaceUri = NodeURL.pathToFileURL(workspace).href;
      yield* fs.makeDirectory(workspace);
      yield* writeTranscript({
        filePath: path.join(
          storeDir,
          "brain",
          conversationId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
        contents: `${encodeTranscriptRecord({ type: "USER_INPUT", content: "<USER_REQUEST>prompt</USER_REQUEST>" })}\n${encodeTranscriptRecord({ type: "PLANNER_RESPONSE", content: "reply" })}`,
        mtimeMs: Date.parse("2026-08-24T12:00:00.000Z"),
      });
      yield* fs.makeDirectory(storeDir, { recursive: true });
      yield* Effect.sync(() => {
        const database = new NodeSqlite.DatabaseSync(
          path.join(storeDir, "conversation_summaries.db"),
        );
        try {
          database.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)",
          );
          database
            .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, NULL)")
            .run(conversationId, "Windows configured home", JSON.stringify([workspaceUri]));
        } finally {
          database.close();
        }
      });

      const result = yield* runScan({
        claudeHomePath: path.join(homeDir, "claude"),
        codexHomePath: path.join(homeDir, "codex"),
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: {},
            environment: [{ name: "gemini_home", value: geminiHome, sensitive: false }],
          },
        },
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
        Effect.provideService(HostProcess.Platform, "win32"),
      );

      expect(result.candidates.map((candidate) => candidate.path)).toEqual([workspace]);
    }),
  );

  it.effect("rejects UNC Antigravity workspaces and caps summary titles", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const homeDir = yield* makeTempDir("t3code-antigravity-unc-home-");
      const workspace = path.join(homeDir, "workspace");
      const geminiHome = path.join(homeDir, ".gemini");
      const storeDir = path.join(geminiHome, "antigravity");
      const cliDir = path.join(geminiHome, "antigravity-cli");
      yield* fs.makeDirectory(workspace, { recursive: true });
      const transcriptFor = (conversationId: string) =>
        writeTranscript({
          filePath: path.join(
            storeDir,
            "brain",
            conversationId,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          ),
          contents: `${encodeTranscriptRecord({ type: "USER_INPUT", content: "<USER_REQUEST>prompt</USER_REQUEST>" })}\n${encodeTranscriptRecord({ type: "PLANNER_RESPONSE", content: "reply" })}`,
          mtimeMs: nowMs,
        });
      const validId = "abcdefab-cdef-4abc-8def-abcdefabcdef";
      const uncId = "abcdefab-cdef-4abc-8def-abcdefabcde0";
      const historyUncId = "abcdefab-cdef-4abc-8def-abcdefabcde1";
      yield* transcriptFor(validId);
      yield* transcriptFor(uncId);
      yield* writeTranscript({
        filePath: path.join(
          cliDir,
          "brain",
          historyUncId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
        contents: `${encodeTranscriptRecord({ type: "USER_INPUT", content: "<USER_REQUEST>prompt</USER_REQUEST>" })}\n${encodeTranscriptRecord({ type: "PLANNER_RESPONSE", content: "reply" })}`,
        mtimeMs: nowMs,
      });
      yield* fs.makeDirectory(storeDir, { recursive: true });
      yield* Effect.sync(() => {
        const database = new NodeSqlite.DatabaseSync(
          path.join(storeDir, "conversation_summaries.db"),
        );
        try {
          database.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)",
          );
          const insert = database.prepare(
            "INSERT INTO conversation_summaries VALUES (?, ?, ?, NULL)",
          );
          insert.run(
            validId,
            "x".repeat(10_000),
            JSON.stringify([NodeURL.pathToFileURL(workspace).href]),
          );
          insert.run(uncId, "UNC chat", JSON.stringify(["file://evil.example/share"]));
        } finally {
          database.close();
        }
      });
      yield* writeTranscript({
        filePath: path.join(cliDir, "history.jsonl"),
        contents: `${encodeTranscriptRecord({
          conversationId: historyUncId,
          workspace: "\\\\evil.example\\share",
          display: "History UNC chat",
        })}\n`,
        mtimeMs: nowMs,
      });

      const threads = yield* runRecentThreads({
        claudeHomePath: path.join(homeDir, "claude"),
        codexHomePath: path.join(homeDir, "codex"),
        workspaceRoot: workspace,
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: {},
            environment: [{ name: "GEMINI_HOME", value: geminiHome, sensitive: false }],
          },
        },
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, homeDir));

      expect(threads.map((thread) => thread.providerSessionId)).toEqual([validId]);
      expect(threads[0]?.title).toBe("x".repeat(100));
    }),
  );

  it.effect("imports Antigravity sessions after scan when GEMINI_HOME is a symlink", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const homeDir = yield* makeTempDir("t3code-antigravity-linked-home-");
      const workspace = path.join(homeDir, "workspace");
      const realGeminiHome = path.join(homeDir, "real-gemini");
      const linkedGeminiHome = path.join(homeDir, "linked-gemini");
      const conversationId = "abcdefab-cdef-4abc-8def-abcdefabcdef";
      const storeDir = path.join(realGeminiHome, "antigravity");
      const workspaceUri = NodeURL.pathToFileURL(workspace).href;
      yield* fs.makeDirectory(workspace);
      yield* writeTranscript({
        filePath: path.join(
          storeDir,
          "brain",
          conversationId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
        contents: `${encodeTranscriptRecord({ type: "USER_INPUT", content: "<USER_REQUEST>prompt</USER_REQUEST>" })}\n${encodeTranscriptRecord({ type: "PLANNER_RESPONSE", content: "reply" })}`,
        mtimeMs: nowMs,
      });
      yield* fs.makeDirectory(storeDir, { recursive: true });
      yield* Effect.sync(() => {
        const database = new NodeSqlite.DatabaseSync(
          path.join(storeDir, "conversation_summaries.db"),
        );
        try {
          database.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)",
          );
          database
            .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, NULL)")
            .run(conversationId, "Symlinked home", JSON.stringify([workspaceUri]));
        } finally {
          database.close();
        }
      });
      yield* fs.symlink(realGeminiHome, linkedGeminiHome);

      const input = {
        claudeHomePath: path.join(homeDir, "claude"),
        codexHomePath: path.join(homeDir, "codex"),
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: {},
            environment: [{ name: "GEMINI_HOME", value: linkedGeminiHome, sensitive: false }],
          },
        },
      };
      const { scanResult, threads } = yield* Effect.gen(function* () {
        const scanner = yield* AgentSessionScanner.AgentSessionScanner;
        const scanResult = yield* scanner.scan;
        const outcomes = yield* scanner.recentThreads(workspace).pipe(
          Stream.runCollect,
          Effect.map((items) => Array.from(items)),
        );
        return {
          scanResult,
          threads: outcomes.flatMap((outcome) =>
            outcome._tag === "Importable" ? [outcome.thread] : [],
          ),
        };
      }).pipe(
        Effect.provide(layerScannerTest(input)),
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
      );

      expect(scanResult.candidates.map((candidate) => candidate.path)).toEqual([workspace]);
      expect(threads.map((thread) => thread.providerSessionId)).toEqual([conversationId]);
      expect(threads[0]?.nativeStateSourceFilePaths).toEqual([
        path.join(
          yield* fs.realPath(realGeminiHome),
          "antigravity",
          "brain",
          conversationId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
      ]);
    }),
  );

  describe("recentThreads", () => {
    it.effect("imports Codex conversations stored only as zstd-compressed rollouts", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const workspace = yield* makeTempDir("t3code-workspace-");
        yield* writeCompressedTranscript({
          filePath: path.join(
            codexHomePath,
            "sessions",
            "2026",
            "08",
            "20",
            "rollout-2026-08-20T10-00-00-019a5f00-0000-7000-8000-00000000000c.jsonl.zst",
          ),
          contents: [
            encodeTranscriptRecord({
              type: "session_meta",
              payload: { id: "019a5f00-0000-7000-8000-00000000000c", cwd: workspace },
            }),
            encodeTranscriptRecord({
              type: "event_msg",
              timestamp: "2026-08-20T10:00:00.000Z",
              payload: { type: "user_message", message: "Compressed prompt" },
            }),
            encodeTranscriptRecord({
              type: "response_item",
              timestamp: "2026-08-20T10:01:00.000Z",
              payload: {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Compressed answer" }],
              },
            }),
          ].join("\n"),
          mtimeMs: nowMs - 4 * 24 * 60 * 60 * 1000,
        });

        const threads = yield* runRecentThreads({
          claudeHomePath,
          codexHomePath,
          workspaceRoot: workspace,
        });

        expect(
          threads.map((thread) => ({
            id: thread.providerSessionId,
            messages: thread.messages.map((message) => message.text),
          })),
        ).toEqual([
          {
            id: "019a5f00-0000-7000-8000-00000000000c",
            messages: ["Compressed prompt", "Compressed answer"],
          },
        ]);
      }),
    );

    it.effect("titles a renamed Codex session by its newest nonempty session-index name", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const workspace = yield* makeTempDir("t3code-workspace-");
        yield* writeTranscript({
          filePath: path.join(
            codexHomePath,
            "sessions",
            "2026",
            "08",
            "24",
            "rollout-codex-renamed.jsonl",
          ),
          contents: [
            encodeTranscriptRecord({
              type: "session_meta",
              payload: { id: "codex-renamed", cwd: workspace },
            }),
            encodeTranscriptRecord({
              type: "event_msg",
              timestamp: "2026-08-24T10:00:00.000Z",
              payload: { type: "user_message", message: "Original prompt" },
            }),
            encodeTranscriptRecord({
              type: "response_item",
              timestamp: "2026-08-24T10:01:00.000Z",
              payload: {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Done" }],
              },
            }),
          ].join("\n"),
          mtimeMs: nowMs - 60_000,
        });
        yield* writeTranscript({
          filePath: path.join(codexHomePath, "session_index.jsonl"),
          contents:
            [
              encodeTranscriptRecord({ id: "codex-renamed", thread_name: "First name" }),
              encodeTranscriptRecord({ id: "codex-renamed", thread_name: "Newest name" }),
              encodeTranscriptRecord({ id: "codex-renamed", thread_name: "  " }),
            ].join("\n") + "\n",
          mtimeMs: nowMs,
        });

        const threads = yield* runRecentThreads({
          claudeHomePath,
          codexHomePath,
          workspaceRoot: workspace,
        });

        expect(threads.map((thread) => thread.title)).toEqual(["Newest name"]);
      }),
    );

    it.effect("imports recent Claude, Codex, and Pi sessions for the selected project only", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const piAgentDir = yield* makeTempDir("t3code-pi-agent-");
        const workspace = yield* makeTempDir("t3code-workspace-");
        const otherWorkspace = yield* makeTempDir("t3code-workspace-other-");

        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-selected", "claude-recent.jsonl"),
          contents: claudeTranscript(workspace, "claude-recent"),
          mtimeMs: nowMs - 24 * 60 * 60 * 1000,
        });
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-selected", "claude-old.jsonl"),
          contents: claudeTranscript(workspace, "claude-old"),
          mtimeMs: nowMs - 31 * 24 * 60 * 60 * 1000,
        });
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-other", "claude-other.jsonl"),
          contents: claudeTranscript(otherWorkspace, "claude-other"),
          mtimeMs: nowMs - 24 * 60 * 60 * 1000,
        });
        yield* writeTranscript({
          filePath: path.join(
            codexHomePath,
            "sessions",
            "2026",
            "08",
            "24",
            "rollout-codex-recent.jsonl",
          ),
          contents: [
            encodeTranscriptRecord({
              type: "session_meta",
              payload: { id: "codex-recent", cwd: workspace },
            }),
            encodeTranscriptRecord({
              type: "event_msg",
              timestamp: "2026-08-24T10:00:00.000Z",
              payload: { type: "user_message", message: "Review this code" },
            }),
            encodeTranscriptRecord({
              type: "response_item",
              timestamp: "2026-08-24T10:01:00.000Z",
              payload: {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Looks good" }],
              },
            }),
          ].join("\n"),
          mtimeMs: nowMs - 60 * 60 * 1000,
        });
        const piMessage = (
          id: string,
          parentId: string | null,
          message: { readonly role: string; readonly content: unknown },
        ) =>
          encodeTranscriptRecord({
            type: "message",
            id,
            parentId,
            timestamp: "2026-08-24T11:00:00.000Z",
            message,
          });
        // The user rewound to the first prompt; the abandoned branch stays in the file.
        yield* writeTranscript({
          filePath: path.join(piAgentDir, "sessions", "--selected--", "2026-08-24_pi.jsonl"),
          contents: [
            encodeTranscriptRecord({
              type: "session",
              version: 3,
              id: "pi-recent",
              cwd: workspace,
            }),
            piMessage("a1", null, { role: "user", content: "Plan the change" }),
            piMessage("a2", "a1", {
              role: "assistant",
              content: [{ type: "text", text: "Abandoned answer" }],
            }),
            piMessage("a3", "a2", { role: "user", content: "Abandoned follow-up" }),
            piMessage("b1", "a1", {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "Hidden reasoning" },
                { type: "toolCall", id: "call-1", name: "bash", arguments: {} },
              ],
            }),
            piMessage("bn", "b1", { role: "toolResult", content: null }),
            piMessage("b2", "bn", {
              role: "toolResult",
              content: [{ type: "text", text: "Tool output" }],
            }),
            piMessage("b3", "b2", {
              role: "assistant",
              content: [{ type: "text", text: "Active answer" }],
            }),
            encodeTranscriptRecord({
              type: "session_info",
              id: "b4",
              parentId: "b3",
              name: "Pi refactor",
            }),
          ].join("\n"),
          mtimeMs: nowMs - 30 * 60 * 1000,
        });
        // Version 1 sessions predate the entry tree.
        yield* writeTranscript({
          filePath: path.join(piAgentDir, "sessions", "--selected--", "2025-01-01_pi-v1.jsonl"),
          contents: [
            encodeTranscriptRecord({ type: "session", id: "pi-v1", cwd: workspace }),
            encodeTranscriptRecord({
              type: "message",
              message: { role: "user", content: "Legacy prompt" },
            }),
            encodeTranscriptRecord({
              type: "message",
              message: { role: "assistant", content: [{ type: "text", text: "Legacy answer" }] },
            }),
          ].join("\n"),
          mtimeMs: nowMs - 2 * 24 * 60 * 60 * 1000,
        });

        const threads = yield* runRecentThreads({
          claudeHomePath,
          codexHomePath,
          piAgentDir,
          workspaceRoot: workspace,
        });

        expect(threads.map((thread) => thread.providerSessionId)).toEqual([
          "pi-recent",
          "codex-recent",
          "claude-recent",
          "pi-v1",
        ]);
        expect(threads.map((thread) => thread.messages.map((message) => message.text))).toEqual([
          ["Plan the change", "Active answer"],
          ["Review this code", "Looks good"],
          ["Fix the project", "Done"],
          ["Legacy prompt", "Legacy answer"],
        ]);
        expect(threads[0]).toMatchObject({ source: "pi", title: "Pi refactor" });
      }),
    );

    it.effect("keeps the provider instance that owns a custom session home", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const customHome = yield* makeTempDir("t3code-codex-custom-");
        const workspace = yield* makeTempDir("t3code-workspace-");

        yield* writeTranscript({
          filePath: path.join(customHome, "sessions", "2026", "08", "24", "rollout-custom.jsonl"),
          contents: [
            encodeTranscriptRecord({
              type: "session_meta",
              payload: { id: "custom-session", cwd: workspace },
            }),
            encodeTranscriptRecord({
              type: "event_msg",
              payload: { type: "user_message", message: "Use my work account" },
            }),
          ].join("\n"),
          mtimeMs: nowMs,
        });

        const threads = yield* runRecentThreads({
          claudeHomePath,
          codexHomePath,
          workspaceRoot: workspace,
          providerInstances: {
            [ProviderInstanceId.make("codex-work")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath: customHome },
            },
          },
        });

        expect(threads[0]?.providerInstanceId).toBe("codex-work");
      }),
    );

    it.effect("imports Codex chats moved from a scratch folder into a Codex project", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-11-08T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const homeDir = yield* makeTempDir("t3code-home-");
        const projectDir = path.join(homeDir, "code", "my-project");
        const scratchDir = path.join(homeDir, "Documents", "Codex", "2026-11-08", "new-chat");
        const otherDir = path.join(homeDir, "code", "other-project");
        yield* fileSystem.makeDirectory(projectDir, { recursive: true });
        yield* fileSystem.makeDirectory(scratchDir, { recursive: true });
        yield* fileSystem.makeDirectory(otherDir, { recursive: true });

        const projectId = "019a5f00-0000-7000-8000-000000000001";
        const chats = [
          {
            id: "019a5f00-0000-7000-8000-00000000000a",
            cwd: scratchDir,
            message: "Started with no project",
          },
          {
            id: "019a5f00-0000-7000-8000-00000000000b",
            cwd: projectDir,
            message: "Started in the project",
          },
          {
            id: "019a5f00-0000-7000-8000-00000000000c",
            cwd: otherDir,
            message: "Started in another folder",
          },
          {
            id: "019a5f00-0000-7000-8000-00000000000d",
            rolloutId: "019a5f00-0000-7000-8000-0000000000d1",
            cwd: scratchDir,
            message: "Rewound with no project",
          },
        ];
        const rolloutPaths: Array<string> = [];
        for (const [index, chat] of chats.entries()) {
          const filePath = path.join(
            codexHomePath,
            "sessions",
            "2026",
            "11",
            "08",
            `rollout-2026-11-08T08-0${index}-00-${"rolloutId" in chat ? `${chat.id}_${chat.rolloutId}` : chat.id}.jsonl`,
          );
          rolloutPaths.push(filePath);
          yield* writeTranscript({
            filePath,
            contents: [
              encodeTranscriptRecord({
                type: "session_meta",
                payload: { id: chat.id, cwd: chat.cwd },
              }),
              encodeTranscriptRecord({ type: "turn_context", payload: { cwd: chat.cwd } }),
              encodeTranscriptRecord({
                type: "event_msg",
                payload: { type: "user_message", message: chat.message },
              }),
            ].join("\n"),
            mtimeMs: nowMs - 60_000 + index,
          });
        }
        // Codex records a chat's project only in its state DB; the rollout keeps the original cwd.
        yield* Effect.sync(() => {
          const db = new NodeSqlite.DatabaseSync(path.join(codexHomePath, "state_5.sqlite"));
          try {
            db.exec(`
              CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                metadata TEXT NOT NULL DEFAULT '{}',
                position INTEGER NOT NULL,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
              );
              CREATE TABLE project_roots (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                position INTEGER NOT NULL,
                path TEXT NOT NULL,
                PRIMARY KEY (project_id, position)
              );
              CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                rollout_path TEXT NOT NULL,
                cwd TEXT NOT NULL,
                project_id TEXT REFERENCES projects(id) ON DELETE SET NULL
              );
            `);
            db.prepare("INSERT INTO projects VALUES (?, ?, '{}', 0, ?, ?)").run(
              projectId,
              "my-project",
              nowMs,
              nowMs,
            );
            db.prepare("INSERT INTO project_roots VALUES (?, 0, ?)").run(projectId, projectDir);
            const insertThread = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)");
            for (const [index, chat] of chats.entries()) {
              insertThread.run(chat.id, rolloutPaths[index]!, chat.cwd, projectId);
            }
          } finally {
            db.close();
          }
        });

        const threads = yield* runRecentThreads({
          claudeHomePath,
          codexHomePath,
          workspaceRoot: projectDir,
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, homeDir));
        expect(threads.map((thread) => thread.title).toSorted()).toEqual([
          "Rewound with no project",
          "Started in the project",
          "Started with no project",
        ]);

        const result = yield* runScan({ claudeHomePath, codexHomePath }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
        );
        expect(
          result.candidates
            .map(({ path, threadCount }) => ({ path, threadCount }))
            .toSorted((left, right) => left.path.localeCompare(right.path)),
        ).toEqual([
          { path: projectDir, threadCount: 3 },
          { path: otherDir, threadCount: 1 },
        ]);
      }),
    );

    it.effect("imports Codex history whose base rollout was archived", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const workspace = yield* makeTempDir("t3code-workspace-");
        const threadId = "019a0000-0000-7000-8000-000000000001";
        const rolloutId = "019a0000-0000-7000-8000-000000000002";
        const prompt = (message: string) =>
          encodeTranscriptRecord({ type: "event_msg", payload: { type: "user_message", message } });
        const baseHistory = [
          encodeTranscriptRecord({
            type: "session_meta",
            payload: { id: threadId, cwd: workspace, history_mode: "paginated" },
          }),
          prompt("Earlier request"),
          encodeTranscriptRecord({
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Earlier reply" }],
            },
          }),
        ]
          .map((record) => `${record}\n`)
          .join("");

        yield* writeTranscript({
          filePath: path.join(
            codexHomePath,
            "archived_sessions",
            `rollout-2026-08-24T10-00-00-${threadId}.jsonl`,
          ),
          contents: baseHistory,
          mtimeMs: nowMs - 60_000,
        });
        yield* writeTranscript({
          filePath: path.join(
            codexHomePath,
            "sessions",
            "2026",
            "08",
            "24",
            `rollout-2026-08-24T11-00-00-${threadId}_${rolloutId}.jsonl`,
          ),
          contents: [
            encodeTranscriptRecord({
              type: "session_meta",
              payload: {
                id: threadId,
                cwd: workspace,
                history_mode: "paginated",
                history_base: {
                  thread_id: threadId,
                  end_ordinal_exclusive: 3,
                  end_byte_offset: Buffer.byteLength(baseHistory),
                },
              },
            }),
            prompt("Latest request"),
          ].join("\n"),
          mtimeMs: nowMs,
        });

        const threads = yield* runRecentThreads({
          claudeHomePath,
          codexHomePath,
          workspaceRoot: workspace,
        });

        expect(threads.map((thread) => thread.messages.map((message) => message.text))).toEqual([
          ["Earlier request", "Earlier reply", "Latest request"],
        ]);
      }),
    );

    it.effect("counts a rewound Codex thread once in discovery and the 100-thread import", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const workspaceRoot = yield* makeTempDir("t3code-workspace-");
        const dir = path.join(codexHomePath, "sessions", "2026", "08", "24");
        const ids = Array.from(
          { length: 100 },
          (_, i) => `019a0000-0000-7000-8000-${String(i).padStart(12, "0")}`,
        );
        // A rewind starts a new rollout without deleting the first one.
        for (const [index, id] of [ids[0]!, ...ids].entries()) {
          const suffix = index === 0 ? `${id}_019a0000-0000-7000-8000-000000000100` : id;
          yield* writeTranscript({
            filePath: path.join(dir, `rollout-2026-08-24T10-00-00-${suffix}.jsonl`),
            contents: [
              encodeTranscriptRecord({ type: "session_meta", payload: { id, cwd: workspaceRoot } }),
              encodeTranscriptRecord({
                type: "event_msg",
                payload: { type: "user_message", message: `Prompt ${index}` },
              }),
            ].join("\n"),
            mtimeMs: nowMs - index * 1000,
          });
        }

        const scan = yield* runScan({ claudeHomePath, codexHomePath });
        expect.soft(scan.candidates.map((candidate) => candidate.threadCount)).toEqual([100]);
        const threads = yield* runRecentThreads({ claudeHomePath, codexHomePath, workspaceRoot });
        expect(threads.map((thread) => thread.providerSessionId)).toEqual(ids);
        expect(threads[0]?.title).toBe("Prompt 0");
      }),
    );

    it.effect(
      "imports a rewound Codex thread from its rewound rollout when both have the same mtime",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
          yield* TestClock.setTime(nowMs);
          const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
          const codexHomePath = yield* makeTempDir("t3code-codex-home-");
          const workspaceRoot = yield* makeTempDir("t3code-workspace-");
          const dir = path.join(codexHomePath, "sessions", "2026", "08", "24");
          const id = "019a0000-0000-7000-8000-000000000001";
          // A copy or a coarse-timestamp filesystem can give both rollouts the same mtime.
          for (const [name, message] of [
            [`rollout-2026-08-24T10-00-00-${id}.jsonl`, "Original prompt"],
            [
              `rollout-2026-08-24T11-00-00-${id}_019a0000-0000-7000-8000-000000000100.jsonl`,
              "Prompt after the rewind",
            ],
          ] as const) {
            yield* writeTranscript({
              filePath: path.join(dir, name),
              contents: [
                encodeTranscriptRecord({
                  type: "session_meta",
                  payload: { id, cwd: workspaceRoot },
                }),
                encodeTranscriptRecord({
                  type: "event_msg",
                  payload: { type: "user_message", message },
                }),
              ].join("\n"),
              mtimeMs: nowMs - 1000,
            });
          }

          const threads = yield* runRecentThreads({ claudeHomePath, codexHomePath, workspaceRoot });
          expect(threads.map((thread) => thread.messages.map((message) => message.text))).toEqual([
            ["Prompt after the rewind"],
          ]);
        }),
    );

    it.effect("excludes Codex subagents from discovery and the recent-thread budget", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const workspace = yield* makeTempDir("t3code-workspace-");
        const subagentSources = [
          { subagent: { thread_spawn: { parent_thread_id: "session-100", depth: 1 } } },
          { subagent: "review" },
          { subagent: { other: "guardian" } },
          { subAgent: "compact" },
        ];
        // Newer subagents would exhaust the 100-transcript import budget before any parent.
        const sources = [
          ...Array.from({ length: 100 }, (_, index) => subagentSources[index % 4]),
          "vscode",
          undefined,
          null,
          { custom: "launcher" },
        ];
        const fileSystem = yield* FileSystem.FileSystem;
        // Rollouts imported before subagents were excluded still have import records.
        const legacyImports: Array<AgentSessionImportSource> = [];
        for (const [index, source] of sources.entries()) {
          const filePath = path.join(
            codexHomePath,
            "sessions",
            "2026",
            "08",
            "24",
            `rollout-${index}.jsonl`,
          );
          yield* writeTranscript({
            filePath,
            contents: [
              { type: "session_meta", payload: { id: `session-${index}`, cwd: workspace, source } },
              // A later cwd must not make an excluded rollout eligible again.
              { type: "turn_context", payload: { cwd: workspace } },
              {
                type: "event_msg",
                payload: { type: "user_message", message: "Import this prompt" },
              },
            ]
              .map((record) => encodeTranscriptRecord(record))
              .join("\n"),
            mtimeMs: nowMs - index * 60_000,
          });
          if (index >= 100) continue;
          const stats = yield* fileSystem.stat(filePath);
          legacyImports.push(
            decodeImportSource({
              provider: "codex",
              providerInstanceId: "codex",
              providerSessionId: `session-${index}`,
              filePath,
              size: Number(stats.size),
              mtimeMs: Option.getOrNull(Option.map(stats.mtime, (date) => date.getTime())),
              device: Number(stats.dev),
              inode: Option.getOrNull(Option.map(stats.ino, String)),
              birthtimeMs: Option.getOrNull(Option.map(stats.birthtime, (date) => date.getTime())),
            }),
          );
        }

        yield* Effect.gen(function* () {
          const scanner = yield* AgentSessionScanner.AgentSessionScanner;
          const scan = yield* scanner.scan;
          expect.soft(scan.candidates.map((candidate) => candidate.threadCount)).toEqual([4]);
          const outcomes = yield* Stream.runCollect(scanner.recentThreads(workspace));
          expect(
            outcomes.map((outcome) =>
              outcome._tag === "Importable" ? outcome.thread.providerSessionId : outcome._tag,
            ),
          ).toEqual(["session-100", "session-101", "session-102", "session-103"]);
        }).pipe(
          Effect.provide(
            layerScannerTest({
              claudeHomePath,
              codexHomePath,
              importedTranscripts: { cwd: workspace, sources: legacyImports },
            }),
          ),
        );
      }),
    );

    it.effect("imports a Claude session whose first prompt carries an image over 1 MiB", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-large-image-claude-");
        const codexHomePath = yield* makeTempDir("t3code-large-image-codex-");
        const workspace = yield* makeTempDir("t3code-large-image-workspace-");
        const sessionId = "large-image-session";
        const contents = [
          { type: "queue-operation", operation: "enqueue", sessionId },
          { type: "queue-operation", operation: "dequeue", sessionId },
          {
            type: "user",
            cwd: workspace,
            sessionId,
            timestamp: "2026-08-24T10:00:00.000Z",
            message: {
              role: "user",
              content: [
                { type: "text", text: "Look at this screenshot" },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: "A".repeat(1_100 * 1024),
                  },
                },
              ],
            },
          },
          {
            type: "assistant",
            sessionId,
            timestamp: "2026-08-24T10:01:00.000Z",
            message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
          },
        ]
          .map((record) => encodeTranscriptRecord(record))
          .join("\n");
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-large-image", `${sessionId}.jsonl`),
          contents,
          mtimeMs: nowMs - 60 * 60 * 1000,
        });

        const threads = yield* runRecentThreads({
          claudeHomePath,
          codexHomePath,
          workspaceRoot: workspace,
        });

        expect(threads.map((thread) => thread.providerSessionId)).toEqual([sessionId]);
      }),
    );

    it.effect("repeated imports reach older transcripts behind already-imported ones", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-repeat-import-claude-");
        const codexHomePath = yield* makeTempDir("t3code-repeat-import-codex-");
        const workspace = yield* makeTempDir("t3code-repeat-import-workspace-");
        const sessionIds = Array.from(
          { length: 102 },
          (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        );
        for (const [index, sessionId] of sessionIds.entries()) {
          yield* writeTranscript({
            filePath: path.join(claudeHomePath, "projects", "p", `${sessionId}.jsonl`),
            // 999 cwd-less records cost 1,000 metadata records, so 100 newer transcripts
            // exhaust MAX_METADATA_RECORDS_PER_SOURCE.
            contents:
              "{}\n".repeat(999) +
              `${encodeTranscriptRecord({
                type: "user",
                cwd: workspace,
                sessionId,
                timestamp: "2026-08-23T12:00:00.000Z",
                message: { role: "user", content: `Prompt ${index}` },
              })}\n`,
            mtimeMs: nowMs - (index + 1) * 60_000,
          });
        }

        const completed: Array<AgentSessionImportSource> = [];
        const imported = yield* Effect.gen(function* () {
          const scanner = yield* AgentSessionScanner.AgentSessionScanner;
          const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
          while (true) {
            const outcomes = yield* scanner
              .recentThreads(workspace, completed)
              .pipe(Stream.runCollect);
            const added = Array.from(outcomes).flatMap((outcome) =>
              outcome._tag === "Importable" ? [outcome.source] : [],
            );
            if (added.length === 0) return completed;
            completed.push(...added);
            for (const source of added) {
              const threadId = ThreadId.make(
                `import:${source.providerInstanceId}:${source.providerSessionId}`,
              );
              yield* runtimes.upsert({
                threadId,
                providerName: source.provider,
                providerInstanceId: source.providerInstanceId,
                adapterKey: source.provider,
                runtimeMode: "full-access",
                status: "stopped",
                lastSeenAt: "2026-01-01T00:00:00.000Z",
                resumeCursor: null,
                runtimePayload: { cwd: workspace },
              });
              yield* runtimes.recordImportedTranscript({ threadId, source });
            }
          }
        }).pipe(
          Effect.provide(
            layerScannerTest({
              claudeHomePath,
              codexHomePath,
            }),
          ),
        );

        expect(imported.map((source) => source.providerSessionId).toSorted()).toEqual(sessionIds);
      }),
    );

    it.effect("ignores scanned sessions after disabling an instance or changing its home", () =>
      Effect.gen(function* () {
        const { scanner, settings, codexHomePath, workspace, opens } =
          yield* makeFileIdentityFixture();
        const instanceId = ProviderInstanceId.make("codex");
        const update = (enabled: boolean, homePath: string) =>
          settings.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { driver: ProviderDriverKind.make("codex"), enabled, config: { homePath } },
          });
        const read = scanner.recentThreads(workspace).pipe(Stream.runCollect);
        expect((yield* scanner.scan).candidates).toHaveLength(1);
        const before = opens();

        yield* update(false, codexHomePath);
        expect.soft(yield* read).toHaveLength(0);
        yield* update(true, yield* makeTempDir("t3code-other-codex-"));
        expect.soft(yield* read).toHaveLength(0);
        expect.soft(opens()).toBe(before);

        yield* update(true, codexHomePath);
        expect((yield* read)[0]?._tag).toBe("Importable");
      }),
    );

    it.effect("checks file identity and provider before skipping completed history", () =>
      Effect.gen(function* () {
        const fixture = yield* makeFileIdentityFixture(42n, 43n);
        const { scanner, workspace } = fixture;
        const initial = yield* scanner.recentThreads(workspace).pipe(Stream.runCollect);
        const imported = initial[0];
        expect(imported?._tag).toBe("Importable");
        if (imported?._tag !== "Importable") return;
        const legacy = decodeImportSource({ ...imported.source, inode: 42 });
        const opensBeforeCompleted = fixture.opens();
        const completed = yield* scanner.recentThreads(workspace, [legacy]).pipe(Stream.runCollect);
        expect(completed[0]?._tag).toBe("AlreadyImported");
        expect(fixture.opens()).toBe(opensBeforeCompleted);
        const wrongProvider = yield* scanner
          .recentThreads(workspace, [{ ...imported.source, provider: "claudeAgent" }])
          .pipe(Stream.runCollect);
        expect(wrongProvider[0]?._tag).toBe("Importable");

        yield* fixture.replace;
        const replaced = yield* scanner
          .recentThreads(workspace, [imported.source])
          .pipe(Stream.runCollect);
        expect(replaced[0]).toMatchObject({
          _tag: "Importable",
          thread: { providerSessionId: "replaced-session" },
          source: { size: imported.source.size, mtimeMs: imported.source.mtimeMs },
        });
      }),
    );

    it.effect("imports long Claude tool history with metadata from discarded records", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-long-claude-");
        const codexHomePath = yield* makeTempDir("t3code-long-codex-");
        const workspace = yield* makeTempDir("t3code-long-workspace-");
        const record = (fields: Record<string, unknown>) =>
          encodeTranscriptRecord({ sessionId: "first-session", ...fields });
        const toolResult = record({
          type: "user",
          cwd: path.join(workspace, "later-cwd"),
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }],
          },
        });
        // Claude Code's own command output is not a message and must not take a history slot.
        const commandOutput = record({
          type: "user",
          message: {
            role: "user",
            content: "<local-command-stdout>Compacted</local-command-stdout>",
          },
        });
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-slug", "long-session.jsonl"),
          contents: [
            record({ type: "attachment", cwd: workspace, aiTitle: "Old title" }),
            commandOutput,
            record({ type: "user", message: { role: "user", content: "First prompt" } }),
            record({
              type: "assistant",
              message: { role: "assistant", model: "claude-opus-5-5", content: "First reply" },
            }),
            ...Array.from({ length: 200 }, () => commandOutput),
            // Small tool records exceed the real 32 MiB selected-history budget in aggregate.
            ...Array.from({ length: 20_000 }, () => toolResult),
            record({ type: "user", message: { role: "user", content: "Latest prompt" } }),
            record({
              type: "attachment",
              attachment: {
                type: "queued_command",
                prompt: "Sent mid-turn",
                commandMode: "prompt",
              },
            }),
            record({
              type: "assistant",
              message: {
                role: "assistant",
                model: "claude-sonnet-5-5",
                content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }],
              },
            }),
            record({ type: "custom-title", customTitle: "Renamed conversation" }),
            record({ type: "ai-title", aiTitle: "Newest title" }),
            record({ type: "attachment", sessionId: "latest-session" }),
          ].join("\n"),
          mtimeMs: nowMs,
        });

        const threads = yield* runRecentThreads({
          claudeHomePath,
          codexHomePath,
          workspaceRoot: workspace,
        });

        expect(threads).toMatchObject([
          {
            providerSessionId: "latest-session",
            title: "Renamed conversation",
            model: "claude-sonnet-5-5",
            messages: [
              { role: "user", text: "First prompt" },
              { role: "assistant", text: "First reply" },
              { role: "user", text: "Latest prompt" },
              { role: "user", text: "Sent mid-turn" },
            ],
          },
        ]);
      }),
    );
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "AgentSessionScanner scan with a git config open() that never returns",
  () => {
    it.effect(
      "completes every scan and leaves the libuv pool free when .git/config is a FIFO",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const fileSystem = yield* FileSystem.FileSystem;
          const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
          const codexHomePath = yield* makeTempDir("t3code-codex-home-");
          const repo = yield* makeTempDir("t3code-workspace-fifo-config-");
          yield* fileSystem.makeDirectory(path.join(repo, ".git"));
          yield* makeOpenGate(path.join(repo, ".git", "config"));
          const transcriptPath = path.join(claudeHomePath, "projects", "-fifo", "a.jsonl");
          yield* writeTranscript({
            filePath: transcriptPath,
            contents: claudeSessionLine(repo),
            mtimeMs: Date.parse("2026-05-03T00:00:00.000Z"),
          });

          for (let attempt = 1; attempt <= LIBUV_POOL_SIZE + 1; attempt++) {
            const scan = yield* Effect.forkChild(
              runScan({ claudeHomePath, codexHomePath }).pipe(
                Effect.map(({ candidates }) => candidates.map(({ path }) => path)),
              ),
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                yield* awaitGateReader(path.join(repo, ".git", "config"));
                yield* TestClock.adjust("2 seconds");
                expect(yield* Fiber.join(scan), `scan ${attempt}`).toEqual([repo]);
              }),
            );
          }
          // Hangs if the scans left libuv pool threads stuck in open().
          yield* fileSystem.readFileString(transcriptPath);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  },
);

describe("parseAgentSessionTranscript", () => {
  it.each([200, 201])(
    "counts only omitted conversation messages for a %s-message Claude transcript",
    (count) => {
      const thread = AgentSessionScanner.parseAgentSessionTranscript({
        contents: [
          ...Array.from({ length: count }, (_, index) =>
            encodeTranscriptRecord({
              type: index === 0 ? "user" : "assistant",
              sessionId: "claude-session",
              message: { content: `Message ${index}` },
            }),
          ),
          encodeTranscriptRecord({ type: "user", isMeta: true, message: { content: "Setup" } }),
          encodeTranscriptRecord({
            type: "user",
            isCompactSummary: true,
            message: { content: "Summary" },
          }),
          encodeTranscriptRecord({
            type: "assistant",
            isSidechain: true,
            message: { content: "Sidechain" },
          }),
          encodeTranscriptRecord({
            type: "assistant",
            message: { content: [{ type: "tool_use" }] },
          }),
          "malformed",
        ].join("\n"),
        source: "claudeAgent",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        fallbackSessionId: "fallback",
        lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
      });

      expect(thread?.omittedMessageCount).toBe(Math.max(0, count - 200));
      expect(thread?.messages).toHaveLength(Math.min(200, count));
      expect(thread?.messages[0]?.text).toBe("Message 0");
      expect(thread?.messages.at(-1)?.text).toBe(`Message ${count - 1}`);
    },
  );

  it("omits the Claude Desktop scratch workspace reminder from imported user text", () => {
    const reminder =
      "<system-reminder>\nThe user started this session without choosing a project folder, so your working directory is a scratch workspace the app created for it: /fixture.\n</system-reminder>";
    const quoted = "<system-reminder>Example quoted by the user</system-reminder>";
    const indented = "    const answer = 42;\n    console.log(answer);";
    const notification = "<task-notification>example</task-notification>\nExplain this XML.";
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        ...[
          reminder,
          `${reminder}\nReview the fixture.`,
          `${reminder}\r\n${indented}`,
          `${reminder}\n${notification}`,
          quoted,
        ].map((content) =>
          encodeTranscriptRecord({
            type: "user",
            sessionId: "claude-session",
            message: { role: "user", content },
          }),
        ),
        encodeTranscriptRecord({ type: "assistant", message: { content: "Fixture answer" } }),
      ].join("\n"),
      source: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      fallbackSessionId: "fallback",
      lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
    });
    expect(thread).toMatchObject({
      title: "Review the fixture.",
      messages: [
        { role: "user", text: "Review the fixture." },
        { role: "user", text: indented },
        { role: "user", text: notification },
        { role: "user", text: quoted },
        { role: "assistant", text: "Fixture answer" },
      ],
    });
  });

  it("derives a Claude import title from the prompt rather than the context injected ahead of it", () => {
    const tag = '<project id="chan_fixture" type="project">';
    const context = `${tag}\nSynthetic project context\n</project>`;
    const reminder = "<system-reminder>\nSynthetic worktree notice\n</system-reminder>";
    const prompt = `${reminder}\n${context}\nReview the fixture.`;
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        ...[tag, context, reminder, prompt].map((content) =>
          encodeTranscriptRecord({
            type: "user",
            sessionId: "claude-session",
            message: { role: "user", content },
          }),
        ),
        encodeTranscriptRecord({ type: "assistant", message: { content: "Fixture answer" } }),
      ].join("\n"),
      source: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      fallbackSessionId: "fallback",
      lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
    });
    expect(thread).toMatchObject({
      title: "Review the fixture.",
      messages: [
        { role: "user", text: tag },
        { role: "user", text: context },
        { role: "user", text: reminder },
        { role: "user", text: prompt },
        { role: "assistant", text: "Fixture answer" },
      ],
    });
  });

  it("titles a Claude import after the prompt, not the IDE context sent with it", () => {
    const opened =
      "<ide_opened_file>The user opened the file /fixture/src/app.ts in the IDE. This may or may not be related to the current task.</ide_opened_file>";
    const selection =
      "<ide_selection>The user selected the lines 1 to 2 from /fixture/src/app.ts:\nconst a = 1;\n\nThis may or may not be related to the current task.</ide_selection>";
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        encodeTranscriptRecord({
          type: "user",
          sessionId: "claude-session",
          message: {
            role: "user",
            content: [
              { type: "text", text: opened },
              { type: "text", text: selection },
              { type: "text", text: "Rename the fixture constant." },
            ],
          },
        }),
        encodeTranscriptRecord({ type: "assistant", message: { content: "Fixture answer" } }),
      ].join("\n"),
      source: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      fallbackSessionId: "fallback",
      lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
    });
    expect(thread?.title).toBe("Rename the fixture constant.");
  });

  it("uses the request as the Pi import title after expanded files or skills", () => {
    const skill =
      '<skill name="fixture-review" location="/fixture/skills/fixture-review/SKILL.md">\nReferences are relative to /fixture/skills/fixture-review.\n\nReview the fixture.\n</skill>';
    const parse = (prompt: string) =>
      AgentSessionScanner.parseAgentSessionTranscript({
        contents: [
          encodeTranscriptRecord({ type: "session", id: "pi-session" }),
          encodeTranscriptRecord({ type: "message", message: { role: "user", content: prompt } }),
          encodeTranscriptRecord({
            type: "message",
            message: { role: "assistant", content: [{ type: "text", text: "Fixture answer" }] },
          }),
        ].join("\n"),
        source: "pi",
        providerInstanceId: ProviderInstanceId.make("pi"),
        fallbackSessionId: "fallback",
        lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
      });
    expect(parse(`${skill}\n\nRename the fixture constant.`)?.title).toBe(
      "Rename the fixture constant.",
    );
    expect(parse(skill)?.title).toBe("/skill:fixture-review");

    const prompt = [
      '<file name="/demo/build.log">',
      "error TS2322 near <file>",
      "</file>",
      '<file name="/demo/shot.png"></file>',
      "Why did the build fail?",
      "<file>\nexample\n</file>",
    ].join("\n");
    const thread = parse(prompt);
    expect(thread?.title).toBe("Why did the build fail?");
    expect(thread?.messages[0]?.text).toBe(prompt);
  });

  it("keeps Claude text and titles while dropping malformed and tool records", () => {
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        "not valid json",
        JSON.stringify({ type: "ai-title", aiTitle: "Fix authentication" }),
        JSON.stringify({
          type: "user",
          sessionId: "claude-session",
          isMeta: true,
          message: { role: "user", content: "Injected skill instructions" },
        }),
        JSON.stringify({
          type: "user",
          sessionId: "claude-session",
          isCompactSummary: true,
          message: { role: "user", content: "Injected compaction summary" },
        }),
        JSON.stringify({
          type: "user",
          sessionId: "claude-session",
          timestamp: "2026-08-24T10:00:00.000Z",
          message: { role: "user", content: [{ type: "text", text: "Fix authentication" }] },
        }),
        JSON.stringify({
          type: "user",
          sessionId: "claude-session",
          message: { role: "user", content: [{ type: "tool_result", text: "hidden" }] },
        }),
        ...[
          "<command-name>/review</command-name>\n<command-message>review</command-message>\n<command-args>the login flow</command-args>",
          "<local-command-stdout>Enabled plan mode</local-command-stdout>",
          "<bash-input>npm test</bash-input>",
          "<bash-stdout>1 passed</bash-stdout><bash-stderr></bash-stderr>",
          "<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n</task-notification>",
          "[Request interrupted by user for tool use]",
        ].map((content) =>
          JSON.stringify({
            type: "user",
            sessionId: "claude-session",
            message: { role: "user", content },
          }),
        ),
        JSON.stringify({
          type: "assistant",
          sessionId: "claude-session",
          message: {
            role: "assistant",
            model: "claude-sonnet-5",
            content: [{ type: "text", text: "Updated the login flow" }],
          },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "claude-session",
          message: {
            role: "assistant",
            model: "<synthetic>",
            content: [{ type: "text", text: "The provider request failed" }],
          },
        }),
      ].join("\n"),
      source: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      fallbackSessionId: "fallback",
      lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
    });

    expect(thread).toMatchObject({
      providerSessionId: "claude-session",
      title: "Fix authentication",
      model: "claude-sonnet-5",
      messages: [
        { role: "user", text: "Fix authentication" },
        { role: "user", text: "/review the login flow" },
        { role: "user", text: "!npm test" },
        { role: "assistant", text: "Updated the login flow" },
        { role: "assistant", text: "The provider request failed" },
      ],
    });
  });

  it("keeps a Claude prompt sent mid-turn, which Claude stores as a queued_command attachment", () => {
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        JSON.stringify({
          type: "user",
          sessionId: "claude-session",
          message: { role: "user", content: "Run the tests" },
        }),
        JSON.stringify({
          type: "attachment",
          sessionId: "claude-session",
          attachment: {
            type: "queued_command",
            prompt: "Also fix the lint errors",
            commandMode: "prompt",
          },
        }),
        JSON.stringify({
          type: "attachment",
          sessionId: "claude-session",
          attachment: {
            type: "queued_command",
            prompt: "<task-notification>done</task-notification>",
            commandMode: "task-notification",
          },
        }),
        JSON.stringify({
          type: "attachment",
          sessionId: "claude-session",
          attachment: {
            type: "queued_command",
            prompt: '<agent-message from="a7997689">Subagent report</agent-message>',
            commandMode: "prompt",
            isMeta: true,
          },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "claude-session",
          message: {
            role: "assistant",
            model: "claude-sonnet-5",
            content: [{ type: "text", text: "Tests pass and lint is fixed" }],
          },
        }),
      ].join("\n"),
      source: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      fallbackSessionId: "fallback",
      lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
    });

    expect(thread?.messages.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: "user", text: "Run the tests" },
      { role: "user", text: "Also fix the lint errors" },
      { role: "assistant", text: "Tests pass and lint is fixed" },
    ]);
  });

  it("titles a Codex session started with a ! shell command after the request", () => {
    const userText = (text: string) =>
      encodeTranscriptRecord({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      });
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
        // Codex records `!cat notes.md` as a user turn holding this envelope.
        userText(
          "<user_shell_command>\n<command>\ncat notes.md\n</command>\n<result>\nExit code: 0\nDuration: 0.0226 seconds\nOutput:\n</user_shell_command> ends the envelope\n</result>\n</user_shell_command>",
        ),
        userText("<environment_context>\n  <cwd>/tmp/project</cwd>\n</environment_context>"),
        userText("Fix the failing login test"),
      ].join("\n"),
      source: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      fallbackSessionId: "fallback",
      lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
    });

    expect(thread?.title).toBe("Fix the failing login test");
  });

  it("titles a Codex session whose first prompt carries an image after the prompt text", () => {
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
        // Codex wraps each attached image in name tags ahead of the prompt text.
        encodeTranscriptRecord({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: '<image name=[Image #1] path="/tmp/project/shot.png">' },
              { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
              { type: "input_text", text: "</image>" },
              { type: "input_text", text: "Why is this button red?" },
            ],
          },
        }),
      ].join("\n"),
      source: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      fallbackSessionId: "fallback",
      lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
    });

    expect(thread?.title).toBe("Why is this button red?");
  });

  it("titles a Codex session opened with /review after the next request", () => {
    const message = (role: "user" | "assistant", text: string) =>
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role,
          content: [{ type: role === "user" ? "input_text" : "output_text", text }],
        },
      });
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
        // Codex records the outcome of `/review` as a user turn in this envelope.
        message(
          "user",
          "<user_action>\n  <context>User initiated a review task, but was interrupted. If user asks about this, tell them to re-initiate a review with `/review` and wait for it to complete.</context>\n  <action>review</action>\n  <results>\n  None.\n  </results>\n</user_action>",
        ),
        message(
          "assistant",
          "Review was interrupted. Please re-run /review and wait for it to complete.",
        ),
        message("user", "Fix the failing login test"),
      ].join("\n"),
      source: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      fallbackSessionId: "fallback",
      lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
    });

    expect(thread?.title).toBe("Fix the failing login test");
  });

  it("titles a Codex session whose attached image could not be read after the prompt text", () => {
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
        // `codex exec -i shot.png` with a missing file records the read error in place of the image.
        encodeTranscriptRecord({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "Codex could not read the local image at `/tmp/project/shot.png`: No such file or directory (os error 2)",
              },
              { type: "input_text", text: "Why is this button red?" },
            ],
          },
        }),
        encodeTranscriptRecord({
          type: "event_msg",
          payload: { type: "user_message", message: "Why is this button red?" },
        }),
      ].join("\n"),
      source: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      fallbackSessionId: "fallback",
      lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
    });

    expect(thread?.title).toBe("Why is this button red?");
  });

  it("uses the canonical Codex event when its turn has generated response context", () => {
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
        encodeTranscriptRecord({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
            content: [
              {
                type: "input_text",
                text: "<environment_context>\n<cwd>/tmp/project</cwd>\n<shell>zsh</shell>\n</environment_context>",
              },
            ],
          },
        }),
        encodeTranscriptRecord({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
            content: [
              {
                type: "input_text",
                text: "# AGENTS.md instructions for /tmp/project\n\n<INSTRUCTIONS>\nPrivate project rules\n</INSTRUCTIONS>",
              },
            ],
          },
        }),
        encodeTranscriptRecord({
          type: "event_msg",
          payload: {
            type: "user_message",
            message: "Do something here so it looks like a real project.",
          },
        }),
        encodeTranscriptRecord({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
            content: [
              {
                type: "input_text",
                text: "Do something here so it looks like a real project.",
              },
            ],
          },
        }),
        encodeTranscriptRecord({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Created the project." }],
          },
        }),
      ].join("\n"),
      source: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      fallbackSessionId: "fallback",
      lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
    });

    expect(thread?.title).toBe("Do something here so it looks like a real project.");
    expect(thread?.messages.map((message) => message.text)).toEqual([
      "Do something here so it looks like a real project.",
      "Created the project.",
    ]);
  });

  it.each([
    {
      name: "only a bare command",
      records: [{ type: "user", message: { content: "<command-name>/clear</command-name>" } }],
      expected: null,
    },
    {
      name: "a bare command the agent answered",
      records: [
        { type: "user", message: { content: "<command-name>/review</command-name>" } },
        { type: "assistant", message: { content: "Found two issues" } },
      ],
      expected: { title: "/review", texts: ["/review", "Found two issues"] },
    },
  ])("imports a Claude session only if it got a request: $name", ({ records, expected }) => {
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: records.map((record) => JSON.stringify(record)).join("\n"),
      source: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      fallbackSessionId: "claude-session",
      lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
    });

    expect(
      thread === null
        ? null
        : { title: thread.title, texts: thread.messages.map((message) => message.text) },
    ).toEqual(expected);
  });

  it("parses Antigravity transcript with USER_REQUEST unwrap and filters tool/thinking/system records", () => {
    const records = [
      {
        step_index: 0,
        source: "user",
        type: "USER_INPUT",
        status: "done",
        created_at: "2026-08-24T12:00:00.000Z",
        content:
          '<system>meta</system>\n<USER_REQUEST sender="user" timestamp="2026-08-24T12:00:00Z">\nFix </USER_REQUEST> handling\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: "model",
        type: "TOOL_CALL",
        status: "done",
        created_at: "2026-08-24T12:00:01.000Z",
        content: "read_file foo.ts",
      },
      {
        step_index: 2,
        source: "model",
        type: "PLANNER_RESPONSE",
        status: "done",
        created_at: "2026-08-24T12:00:02.000Z",
        content: "",
        thinking: "thinking only",
      },
      {
        step_index: 3,
        source: "model",
        type: "PLANNER_RESPONSE",
        status: "done",
        created_at: "2026-08-24T12:00:03.000Z",
        content: "Fixed the login bug.",
        model: "gemini-2.5-pro",
      },
    ];
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: records.map((record) => JSON.stringify(record)).join("\n"),
      source: "antigravity",
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      fallbackSessionId: "ag-session-1",
      lastActiveAtMs: Date.parse("2026-08-24T12:00:03.000Z"),
      initialTitle: "Login fix",
    });

    expect(thread).not.toBeNull();
    expect(thread?.providerSessionId).toBe("ag-session-1");
    expect(thread?.title).toBe("Login fix");
    expect(thread?.model).toBe("gemini-2.5-pro");
    expect(thread?.messages.map((message) => ({ role: message.role, text: message.text }))).toEqual(
      [
        { role: "user", text: "Fix </USER_REQUEST> handling" },
        { role: "assistant", text: "Fixed the login bug." },
      ],
    );
  });

  it("ignores non-string Antigravity content while parsing later messages", () => {
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        JSON.stringify({ type: "USER_INPUT", content: { future: "payload" } }),
        JSON.stringify({
          type: "USER_INPUT",
          content: "<USER_REQUEST>Keep parsing</USER_REQUEST>",
        }),
        JSON.stringify({ type: "PLANNER_RESPONSE", content: ["future", "payload"] }),
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "Still parsed." }),
      ].join("\n"),
      source: "antigravity",
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      fallbackSessionId: "ag-future-content",
      lastActiveAtMs: Date.parse("2026-08-24T12:00:03.000Z"),
    });

    expect(thread?.messages.map((message) => message.text)).toEqual([
      "Keep parsing",
      "Still parsed.",
    ]);
  });

  it("skips Antigravity transcripts with no USER_INPUT", () => {
    const records = [
      {
        step_index: 0,
        source: "model",
        type: "PLANNER_RESPONSE",
        status: "done",
        created_at: "2026-08-24T12:00:00.000Z",
        content: "Subagent output without user prompt.",
      },
    ];
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: records.map((record) => JSON.stringify(record)).join("\n"),
      source: "antigravity",
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      fallbackSessionId: "ag-subagent-1",
      lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
    });

    expect(thread).toBeNull();
  });
});
