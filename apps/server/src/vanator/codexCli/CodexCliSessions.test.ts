import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as VanatorStore from "../policy/VanatorStore.ts";
import {
  CODEX_DELETE_GUARD_STATUS_MESSAGE,
  CODEX_DELETE_GUARD_SUBCOMMAND,
  codexShellCommandLine,
} from "./codexCliConfig.ts";
import type { CodexCliRpc, CodexCliServerMessage } from "./codexCliRpc.ts";
import * as CodexCliSessions from "./CodexCliSessions.ts";

const THREAD_ID = ThreadId.make("thread-codex-cli-1");
const PROJECT_ID = ProjectId.make("project-codex-cli-1");
const INSTANCE_ID = ProviderInstanceId.make("codex-default");

const makeTestHarness = Effect.fn("test.makeCodexCliSessionsHarness")(function* (options?: {
  readonly baseAppServerPid?: number;
  readonly baseTerminalPid?: number;
  readonly descendantPids?: ReadonlyArray<number>;
  readonly stubbornSurvivorPids?: ReadonlyArray<number>;
  /** A recorded descendant PID that an unrelated process reuses while the app server is killed. */
  readonly reusedPid?: number;
  /** A child the app server spawns during its own tree-kill, which that kill misses. */
  readonly lateChildPid?: number;
  readonly processTableUnreadable?: boolean;
  readonly defectOnKillPid?: number;
  readonly killAppServerOnFirstPass?: boolean;
  readonly threadExists?: boolean;
  readonly threadWorktreePath?: string | null;
  readonly runtimeEnvironment?: NodeJS.ProcessEnv;
  readonly sandboxReadiness?: string;
  readonly connectGate?: Deferred.Deferred<void>;
  readonly useDefaultProcessControl?: boolean;
  readonly icaclsExitCode?: number;
  readonly username?: string | null;
  readonly hostEnvironment?: NodeJS.ProcessEnv;
  readonly executablePath?: string;
  readonly isExecutable?: boolean;
  readonly processArgs?: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-cli-sess-" });
  const workspaceDir = path.join(rootDir, "workspace");
  const sharedCodexHomeDir = path.join(rootDir, "shared-codex-home");
  const venatorInstallDir = path.join(rootDir, "venator-install");
  yield* fs.makeDirectory(workspaceDir, { recursive: true });
  yield* fs.makeDirectory(sharedCodexHomeDir, { recursive: true });
  yield* fs.makeDirectory(venatorInstallDir, { recursive: true });

  // Seed user's shared home config.toml and auth.json so tests verify nothing in the account home
  // is ever modified, copied, or linked into VENATOR's private CLI home.
  const sharedConfigPath = path.join(sharedCodexHomeDir, "config.toml");
  const sharedConfigInitial = '# user shared config\nmodel = "gpt-5"\n';
  yield* fs.writeFileString(sharedConfigPath, sharedConfigInitial);
  const sharedAuthPath = path.join(sharedCodexHomeDir, "auth.json");
  const sharedAuthInitial = '{"access_token":"initial"}\n';
  yield* fs.writeFileString(sharedAuthPath, sharedAuthInitial);

  const baseAppServerPid = options?.baseAppServerPid ?? 41001;
  const baseTerminalPid = options?.baseTerminalPid ?? 42002;
  const descendantPids = options?.descendantPids ?? [43003];
  const stubborn = new Set(options?.stubbornSurvivorPids ?? []);
  const alive = new Set<number>(descendantPids);
  // Roots start at 1000 and descendants later, matching real parent-before-child start times.
  const startedAtByPid = new Map<number, number>(descendantPids.map((pid) => [pid, 2000]));
  const events: Array<string> = [];
  const spawnedArgs: Array<ReadonlyArray<string>> = [];
  const spawnedCodexHomes: Array<string | undefined> = [];
  const spawnedApiKeys: Array<string | undefined> = [];
  const spawnedEnvs: Array<Record<string, unknown>> = [];
  const tokenFilesSeen: Array<string> = [];
  const terminalEnvs: Array<Record<string, string> | undefined> = [];
  const terminalWrites: Array<string> = [];
  const auditedActions: Array<VanatorStore.AppendDesktopActionInput> = [];
  let onServerMessage: ((message: CodexCliServerMessage) => Effect.Effect<void>) | undefined;
  let spawnCount = 0;
  let terminalOpenCount = 0;

  const executablePath = options?.executablePath ?? path.join(venatorInstallDir, "t3.exe");
  const isExecutable = options?.isExecutable ?? true;
  const processArgs = options?.processArgs ?? [executablePath];
  const expectedHookCommand = codexShellCommandLine(
    "win32",
    executablePath,
    isExecutable || processArgs[1] === undefined
      ? [CODEX_DELETE_GUARD_SUBCOMMAND]
      : [path.resolve(processArgs[1]), CODEX_DELETE_GUARD_SUBCOMMAND],
  );

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (ChildProcess.isStandardCommand(command)) {
        const stringArgs = command.args.map((arg) => String(arg));
        if (
          command.command === "icacls" ||
          command.command === "powershell.exe" ||
          command.command === "taskkill"
        ) {
          const code = command.command === "icacls" ? (options?.icaclsExitCode ?? 0) : 0;
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(55000),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
            exitStatus: Effect.succeed({
              _tag: "Exited" as const,
              code: ChildProcessSpawner.ExitCode(code),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }
        spawnedArgs.push(stringArgs);
        const codexHome = command.options.env?.CODEX_HOME;
        spawnedCodexHomes.push(typeof codexHome === "string" ? codexHome : undefined);
        const apiKey = command.options.env?.OPENAI_API_KEY;
        spawnedApiKeys.push(typeof apiKey === "string" ? apiKey : undefined);
        spawnedEnvs.push({ ...command.options.env });
        const idx = stringArgs.indexOf("--ws-token-file");
        if (idx >= 0 && stringArgs[idx + 1] !== undefined) {
          tokenFilesSeen.push(stringArgs[idx + 1]!);
        }
      }
      const pid = baseAppServerPid + spawnCount;
      spawnCount += 1;
      alive.add(pid);
      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(pid),
        exitCode: Deferred.await(exitDeferred),
        exitStatus: Deferred.await(exitDeferred).pipe(
          Effect.map((code) => ({ _tag: "Exited" as const, code })),
        ),
        isRunning: Effect.sync(() => alive.has(pid)),
        kill: () =>
          Effect.gen(function* () {
            events.push(`handle.kill:${pid}`);
            if (!stubborn.has(pid)) alive.delete(pid);
            yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0));
          }),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  const makeFakeRpc = (): CodexCliRpc => {
    let hookTrusted = false;
    return {
      request: (method, params, resultSchema) =>
        Effect.suspend(() => {
          let payload: unknown = {};
          if (method === "hooks/list") {
            payload = {
              data: [
                {
                  hooks: [
                    {
                      key: "guard-0",
                      eventName: "preToolUse",
                      command: expectedHookCommand,
                      statusMessage: CODEX_DELETE_GUARD_STATUS_MESSAGE,
                      enabled: true,
                      currentHash: "sha256:abc",
                      trustStatus: hookTrusted ? "trusted" : "untrusted",
                    },
                  ],
                },
              ],
            };
          } else if (method === "config/batchWrite") {
            hookTrusted = true;
          } else if (method === "windowsSandbox/readiness") {
            payload = { status: options?.sandboxReadiness ?? "ready" };
          } else if (method === "thread/loaded/list") {
            payload = { data: ["codex-t1"] };
          } else if (method === "thread/turns/list") {
            payload = { data: [{ id: "turn-1", status: "inProgress" }] };
          } else if (method === "turn/interrupt") {
            events.push(`rpc.turn/interrupt:${(params as { turnId?: string })?.turnId}`);
          }
          return Schema.decodeUnknownEffect(resultSchema)(payload);
        }).pipe(Effect.orDie),
      notify: () => Effect.void,
    };
  };

  let killPasses = 0;
  const mockProcessControl: CodexCliSessions.CodexCliProcessControl = {
    listProcesses: () =>
      Effect.sync(() => {
        events.push("listProcesses");
        if (options?.processTableUnreadable) return Option.none();
        return Option.some(
          [...alive].map((pid) => ({
            pid,
            ppid:
              descendantPids.includes(pid) || pid === options?.lateChildPid ? baseAppServerPid : 1,
            startedAt: startedAtByPid.get(pid) ?? 1000,
          })),
        );
      }),
    killProcessTree: (pid) =>
      Effect.suspend(() => {
        if (options?.defectOnKillPid === pid) {
          return Effect.die(new Error(`kill defect on ${pid}`));
        }
        return Effect.sync(() => {
          killPasses += 1;
          events.push(`killTree:${pid}`);
          if (pid === baseAppServerPid) {
            if (options?.reusedPid !== undefined) startedAtByPid.set(options.reusedPid, 9000);
            if (options?.lateChildPid !== undefined && killPasses === 1) {
              alive.add(options.lateChildPid);
              startedAtByPid.set(options.lateChildPid, 3000);
            }
            if (options?.killAppServerOnFirstPass !== false && !stubborn.has(baseAppServerPid)) {
              alive.delete(baseAppServerPid);
            }
            // Leave descendants alive on the first tree-kill so the rescan pass must catch them.
            if (killPasses > 1) {
              for (const d of descendantPids) {
                if (!stubborn.has(d)) alive.delete(d);
              }
            }
            return;
          }
          if (!stubborn.has(pid)) alive.delete(pid);
        });
      }),
    isProcessAlive: (pid) =>
      Effect.sync(() => {
        const running = alive.has(pid);
        events.push(`isAlive:${pid}=${running}`);
        return running;
      }),
    restrictOwnerOnly: () => Effect.void,
  };

  const terminalPidsById = new Map<string, number>();
  const terminalLayer = Layer.mock(TerminalManager.TerminalManager)({
    open: (input) =>
      Effect.sync(() => {
        const pid = baseTerminalPid + terminalOpenCount;
        terminalOpenCount += 1;
        alive.add(pid);
        terminalPidsById.set(input.terminalId, pid);
        terminalEnvs.push(input.env);
        return {
          threadId: input.threadId,
          terminalId: input.terminalId,
          cwd: input.cwd,
          worktreePath: input.worktreePath ?? null,
          status: "running" as const,
          pid,
          supportsConditionalWrites: true,
          history: "",
          exitCode: null,
          exitSignal: null,
          label: "Codex",
          updatedAt: "2026-12-10T00:00:00.000Z",
          sequence: 1,
          sessionGeneration: "gen-1",
          cols: 120,
          rows: 30,
        };
      }),
    getShell: () => Effect.succeed("powershell.exe"),
    subscribe: () => Effect.succeed(() => {}),
    write: (input) =>
      Effect.sync(() => {
        terminalWrites.push(input.data);
      }),
    close: (input) =>
      Effect.sync(() => {
        events.push(`terminals.close:${input.terminalId}`);
        const pid = input.terminalId ? terminalPidsById.get(input.terminalId) : undefined;
        if (pid !== undefined && !stubborn.has(pid)) alive.delete(pid);
      }),
  });

  const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.succeed(
        options?.threadExists === false || threadId !== THREAD_ID
          ? null
          : ({
              id: threadId,
              projectId: PROJECT_ID,
              worktreePath: options?.threadWorktreePath ?? null,
            } as never),
      ),
  });

  const projectsLayer = Layer.mock(ProjectService.ProjectService)({
    getById: (projectId) =>
      Effect.succeed(
        projectId === PROJECT_ID
          ? Option.some({
              id: PROJECT_ID,
              workspaceRoot: workspaceDir,
              deletedAt: null,
            } as never)
          : Option.none(),
      ),
  });

  const storeLayer = Layer.mock(VanatorStore.VanatorStore)({
    appendAction: (entry) =>
      Effect.sync(() => {
        auditedActions.push(entry);
        return {} as never;
      }),
  });

  let nextPort = 19876;
  const netLayer = Layer.mock(NetService.NetService)({
    reserveLoopbackPort: () => Effect.sync(() => nextPort++),
  });

  const configLayer = ServerConfig.layerTest(workspaceDir, {
    prefix: "t3-codex-cli-config-",
  });

  const runtime = (homeOverride?: string): CodexCliSessions.CodexCliRuntime => ({
    executablePath: "C:\\codex\\codex.exe",
    environment: options?.runtimeEnvironment ?? {},
    homeLayout: {
      mode: "direct",
      sharedHomePath: homeOverride ?? sharedCodexHomeDir,
      effectiveHomePath: homeOverride ?? sharedCodexHomeDir,
      continuationKey: `codex:home:${homeOverride ?? sharedCodexHomeDir}`,
    },
  });

  const buildService = (homeOverride?: string) =>
    CodexCliSessions.make(() => Effect.succeed(runtime(homeOverride)), {
      ...(options?.useDefaultProcessControl ? {} : { processControl: mockProcessControl }),
      connectRpc: (_url, _token, rpcOptions) =>
        Effect.gen(function* () {
          if (options?.connectGate !== undefined) {
            yield* Deferred.await(options.connectGate);
          }
          onServerMessage = rpcOptions?.onServerMessage;
          return makeFakeRpc();
        }),
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          terminalLayer,
          threadsLayer,
          projectsLayer,
          storeLayer,
          netLayer,
          configLayer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.ExecutablePath, executablePath),
      Effect.provideService(HostProcess.IsExecutable, isExecutable),
      Effect.provideService(HostProcess.Arguments, processArgs),
      Effect.provideService(
        HostProcess.Username,
        options?.username === undefined ? "devuser" : options.username,
      ),
      Effect.provideService(HostProcess.Environment, options?.hostEnvironment ?? {}),
    );

  return {
    fs,
    path,
    rootDir,
    workspaceDir,
    sharedCodexHomeDir,
    sharedConfigPath,
    sharedConfigInitial,
    sharedAuthPath,
    sharedAuthInitial,
    appServerPid: baseAppServerPid,
    terminalPid: baseTerminalPid,
    descendantPids,
    events,
    spawnedArgs,
    spawnedCodexHomes,
    spawnedApiKeys,
    spawnedEnvs,
    tokenFilesSeen,
    terminalEnvs,
    terminalWrites,
    auditedActions,
    emitServerMessage: (message: CodexCliServerMessage) =>
      onServerMessage ? onServerMessage(message) : Effect.void,
    buildService,
  };
});

const baseLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("CodexCliSessions", () => {
  it.effect(
    "isolates CLI home from account home without linking auth.json, forwards API key env, runs fixed app-server args, and sequences Global Stop with residuals",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeTestHarness({
          descendantPids: [43003, 44004],
          stubbornSurvivorPids: [44004],
          runtimeEnvironment: {
            OPENAI_API_KEY: "sk-test-env-key",
            CODEX_API_KEY: "codex-test-key",
            CODEX_SQLITE_HOME: "C:/elsewhere/sqlite",
            CODEX_APP_SERVER_MANAGED_CONFIG_PATH: "C:/elsewhere/managed.toml",
            codex_sandbox: "seatbelt",
          },
        });
        const service = yield* harness.buildService();

        yield* service.open({
          threadId: THREAD_ID,
          terminalId: "codex-cli-1",
          cwd: harness.workspaceDir,
          providerInstanceId: INSTANCE_ID,
        });

        // Nothing in the account home (config.toml, auth.json, or extra files) may be touched.
        expect(yield* harness.fs.readFileString(harness.sharedConfigPath)).toBe(
          harness.sharedConfigInitial,
        );
        expect(yield* harness.fs.readFileString(harness.sharedAuthPath)).toBe(
          harness.sharedAuthInitial,
        );
        expect((yield* harness.fs.readDirectory(harness.sharedCodexHomeDir)).toSorted()).toEqual([
          "auth.json",
          "config.toml",
        ]);

        // Private CLI home under stateDir holds its own config.toml and NEVER links/copies auth.json.
        const cliHome = harness.spawnedCodexHomes[0];
        expect(cliHome).toBeDefined();
        expect(cliHome).not.toBe(harness.sharedCodexHomeDir);
        expect(yield* harness.fs.exists(harness.path.join(cliHome!, "config.toml"))).toBe(true);
        expect(yield* harness.fs.exists(harness.path.join(cliHome!, "auth.json"))).toBe(false);
        expect(
          yield* harness.fs.readLink(harness.path.join(cliHome!, "auth.json")).pipe(Effect.option),
        ).toEqual(Option.none());

        // API-key auth provided via runtime env is forwarded to the app server process env.
        expect(harness.spawnedApiKeys[0]).toBe("sk-test-env-key");
        // Codex overrides that could escape the private home are dropped; auth keys pass through.
        const spawnedEnv = harness.spawnedEnvs[0] ?? {};
        expect(spawnedEnv.CODEX_API_KEY).toBe("codex-test-key");
        expect(spawnedEnv).not.toHaveProperty("CODEX_SQLITE_HOME");
        expect(spawnedEnv).not.toHaveProperty("CODEX_APP_SERVER_MANAGED_CONFIG_PATH");
        expect(spawnedEnv).not.toHaveProperty("codex_sandbox");

        // The app-server argv is fixed; provider launch args never reach it.
        const args = harness.spawnedArgs[0] ?? [];
        expect(args.slice(0, 3)).toEqual(["app-server", "-c", "features.hooks=true"]);
        expect(args.join(" ")).not.toContain("sandbox_mode");
        expect(args.join(" ")).not.toContain("approval_policy");
        expect(args.join(" ")).not.toContain("windows.sandbox=off");
        expect(args.join(" ")).not.toContain("features.hooks=false");
        expect(args.join(" ")).not.toContain("dangerously");

        // Token file must already be deleted after app-server startup succeeded.
        expect(harness.tokenFilesSeen).toHaveLength(1);
        expect(yield* harness.fs.exists(harness.tokenFilesSeen[0]!)).toBe(false);

        // TUI receives forward-slash private CODEX_HOME on Windows and never receives the token in argv.
        expect(harness.terminalEnvs[0]?.CODEX_HOME).toBe(cliHome!.replaceAll("\\", "/"));
        expect(harness.terminalEnvs[0]?.CODEX_HOME).not.toContain("\\");
        expect(harness.terminalWrites[0]).toContain("--remote-auth-token-env");
        expect(harness.terminalWrites[0]).not.toContain(
          harness.terminalEnvs[0]?.[CodexCliSessions.CODEX_REMOTE_TOKEN_ENV] ?? "__missing__",
        );

        // Status reports the active session with recorded PIDs.
        const activeStatus = yield* service.status({ threadId: THREAD_ID });
        expect(activeStatus.sessions).toHaveLength(1);
        expect(activeStatus.sessions[0]).toMatchObject({
          threadId: THREAD_ID,
          terminalId: "codex-cli-1",
          state: "running",
          appServerPid: harness.appServerPid,
          terminalPid: harness.terminalPid,
        });

        // Observe-only approval audit records the request without answering it.
        yield* harness.emitServerMessage({
          id: 7,
          method: "item/commandExecution/requestApproval",
          params: { command: "echo hi" },
        });
        expect(
          harness.auditedActions.some(
            (row) => row.tool === "codex_cli_approval" && row.mode === "observe",
          ),
        ).toBe(true);

        // Global Stop: interrupt -> tree kill + terminal close -> rescan -> kill survivors -> report residuals.
        const stopResult = yield* service.stopAll;
        expect(stopResult).toEqual({
          stoppedSessions: 1,
          failedSessions: 0,
          residualPids: [44004],
        });

        const interruptIndex = harness.events.indexOf("rpc.turn/interrupt:turn-1");
        const firstTreeKillIndex = harness.events.indexOf(`killTree:${harness.appServerPid}`);
        const terminalCloseIndex = harness.events.indexOf("terminals.close:codex-cli-1");
        const survivorKill43003 = harness.events.indexOf("killTree:43003");
        const survivorKill44004 = harness.events.indexOf("killTree:44004");

        expect(interruptIndex).toBeGreaterThanOrEqual(0);
        expect(firstTreeKillIndex).toBeGreaterThan(interruptIndex);
        expect(terminalCloseIndex).toBeGreaterThan(firstTreeKillIndex);
        expect(survivorKill43003).toBeGreaterThan(terminalCloseIndex);
        expect(survivorKill44004).toBeGreaterThan(terminalCloseIndex);

        expect((yield* service.status()).sessions).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect("refuses when workspace overlaps CODEX_HOME or VENATOR hook code root", () =>
    Effect.gen(function* () {
      // 1. Workspace contains account CODEX_HOME
      const nestedHarness = yield* makeTestHarness();
      const nestedCodexHome = nestedHarness.path.join(nestedHarness.workspaceDir, ".codex");
      const nestedService = yield* nestedHarness.buildService(nestedCodexHome);
      const nestedErr = yield* nestedService
        .open({
          threadId: THREAD_ID,
          terminalId: "codex-cli-unsafe-home",
          cwd: nestedHarness.workspaceDir,
          providerInstanceId: INSTANCE_ID,
        })
        .pipe(Effect.flip);
      expect(nestedErr.reason).toBe("unsafe_path");
      expect(nestedHarness.tokenFilesSeen).toHaveLength(0);

      // 2. Checkout-run server dogfooding its own repo (entrypoint inside workspace with .git)
      const dogfoodDir = yield* nestedHarness.fs.makeTempDirectoryScoped({
        prefix: "t3-dogfood-repo-",
      });
      const entryDir = nestedHarness.path.join(dogfoodDir, "apps", "server", "src");
      yield* nestedHarness.fs.makeDirectory(entryDir, { recursive: true });
      yield* nestedHarness.fs.writeFileString(
        nestedHarness.path.join(dogfoodDir, "pnpm-workspace.yaml"),
        "packages: []\n",
      );
      const entryFile = nestedHarness.path.join(entryDir, "bin.ts");
      yield* nestedHarness.fs.writeFileString(entryFile, "");

      const dogfoodHarness = yield* makeTestHarness({
        isExecutable: false,
        executablePath: "C:\\Program Files\\nodejs\\node.exe",
        processArgs: ["C:\\Program Files\\nodejs\\node.exe", entryFile],
        threadWorktreePath: dogfoodDir,
      });
      const dogfoodService = yield* dogfoodHarness.buildService();
      const dogfoodErr = yield* dogfoodService
        .open({
          threadId: THREAD_ID,
          terminalId: "codex-cli-dogfood",
          cwd: dogfoodDir,
          worktreePath: dogfoodDir,
          providerInstanceId: INSTANCE_ID,
        })
        .pipe(Effect.flip);
      expect(dogfoodErr.reason).toBe("unsafe_path");
      expect(dogfoodHarness.tokenFilesSeen).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect("validates thread cwd and worktreePath against orchestration read model", () =>
    Effect.gen(function* () {
      const harness = yield* makeTestHarness();
      const foreignDir = yield* harness.fs.makeTempDirectoryScoped({ prefix: "t3-foreign-ws-" });
      const service = yield* harness.buildService();

      const unknownThread = yield* service
        .open({
          threadId: ThreadId.make("unknown-thread"),
          terminalId: "t-1",
          cwd: harness.workspaceDir,
          providerInstanceId: INSTANCE_ID,
        })
        .pipe(Effect.flip);
      expect(unknownThread.reason).toBe("unsafe_path");

      const wrongCwd = yield* service
        .open({
          threadId: THREAD_ID,
          terminalId: "t-2",
          cwd: foreignDir,
          providerInstanceId: INSTANCE_ID,
        })
        .pipe(Effect.flip);
      expect(wrongCwd.reason).toBe("unsafe_path");

      const unexpectedWorktree = yield* service
        .open({
          threadId: THREAD_ID,
          terminalId: "t-3",
          cwd: harness.workspaceDir,
          worktreePath: foreignDir,
          providerInstanceId: INSTANCE_ID,
        })
        .pipe(Effect.flip);
      expect(unexpectedWorktree.reason).toBe("unsafe_path");

      expect(harness.spawnedArgs).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect("fails closed when Windows token directory ACL cannot be restricted", () =>
    Effect.gen(function* () {
      const noUserHarness = yield* makeTestHarness({
        useDefaultProcessControl: true,
        username: null,
        hostEnvironment: {},
      });
      const noUserService = yield* noUserHarness.buildService();
      const noUserError = yield* noUserService
        .open({
          threadId: THREAD_ID,
          terminalId: "acl-no-user",
          cwd: noUserHarness.workspaceDir,
          providerInstanceId: INSTANCE_ID,
        })
        .pipe(Effect.flip);
      expect(noUserError.reason).toBe("launch_failed");
      expect(noUserHarness.spawnedArgs).toHaveLength(0);

      const icaclsFailHarness = yield* makeTestHarness({
        useDefaultProcessControl: true,
        username: "devuser",
        icaclsExitCode: 5,
      });
      const icaclsFailService = yield* icaclsFailHarness.buildService();
      const icaclsFailError = yield* icaclsFailService
        .open({
          threadId: THREAD_ID,
          terminalId: "acl-icacls-fail",
          cwd: icaclsFailHarness.workspaceDir,
          providerInstanceId: INSTANCE_ID,
        })
        .pipe(Effect.flip);
      expect(icaclsFailError.reason).toBe("launch_failed");
      expect(icaclsFailHarness.spawnedArgs).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect("Global Stop never kills a recorded PID that another process reused", () =>
    Effect.gen(function* () {
      const harness = yield* makeTestHarness({ descendantPids: [43003, 45005], reusedPid: 45005 });
      const service = yield* harness.buildService();
      yield* service.open({
        threadId: THREAD_ID,
        terminalId: "codex-cli-reuse",
        cwd: harness.workspaceDir,
        providerInstanceId: INSTANCE_ID,
      });

      const result = yield* service.stopAll;
      expect(result).toEqual({ stoppedSessions: 1, failedSessions: 0, residualPids: [] });
      expect(harness.events).toContain("killTree:43003");
      expect(harness.events).not.toContain("killTree:45005");
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect(
    "Global Stop kills late children of a dead app server and never kills unverified PIDs",
    () =>
      Effect.gen(function* () {
        const input = {
          threadId: THREAD_ID,
          terminalId: "codex-cli-late",
          providerInstanceId: INSTANCE_ID,
        };
        // A child spawned after the snapshot outlives its killed parent and is still found and killed.
        const late = yield* makeTestHarness({ descendantPids: [43003], lateChildPid: 46006 });
        const lateService = yield* late.buildService();
        yield* lateService.open({ ...input, cwd: late.workspaceDir });
        expect(yield* lateService.stopAll).toEqual({
          stoppedSessions: 1,
          failedSessions: 0,
          residualPids: [],
        });
        expect(late.events).toContain("killTree:46006");

        // Without a readable process table nothing beyond the app server is killed; live roots are reported.
        const blind = yield* makeTestHarness({
          descendantPids: [],
          processTableUnreadable: true,
          stubbornSurvivorPids: [41001],
        });
        const blindService = yield* blind.buildService();
        yield* blindService.open({ ...input, cwd: blind.workspaceDir });
        const blindResult = yield* blindService.stopAll;
        expect(blindResult.residualPids).toEqual([41001]);
        expect(blind.events.filter((event) => event.startsWith("killTree:"))).toEqual([
          "killTree:41001",
        ]);
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect(
    "concurrent stop waiters get the real result and a defective stop frees the session",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeTestHarness({
          descendantPids: [43003, 44004],
          stubbornSurvivorPids: [44004],
        });
        const service = yield* harness.buildService();
        const input = {
          threadId: THREAD_ID,
          terminalId: "codex-cli-concurrent",
          cwd: harness.workspaceDir,
          providerInstanceId: INSTANCE_ID,
        };
        yield* service.open(input);
        const [single, global] = yield* Effect.all(
          [service.stop({ threadId: THREAD_ID, terminalId: input.terminalId }), service.stopAll],
          { concurrency: "unbounded" },
        );
        expect(single.residualPids).toEqual([44004]);
        expect(global.residualPids).toEqual([44004]);

        const broken = yield* makeTestHarness({ descendantPids: [], defectOnKillPid: 41001 });
        const brokenService = yield* broken.buildService();
        yield* brokenService.open({ ...input, cwd: broken.workspaceDir });
        const stopExit = yield* brokenService
          .stop({ threadId: THREAD_ID, terminalId: input.terminalId })
          .pipe(Effect.exit);
        expect(Exit.isFailure(stopExit)).toBe(true);
        expect((yield* brokenService.status()).sessions).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect("isolates per-session stop defects during stopAll so sibling sessions still stop", () =>
    Effect.gen(function* () {
      const harness = yield* makeTestHarness({
        baseAppServerPid: 51001,
        baseTerminalPid: 52001,
        descendantPids: [],
        defectOnKillPid: 51001,
      });
      const service = yield* harness.buildService();

      yield* service.open({
        threadId: THREAD_ID,
        terminalId: "sess-broken",
        cwd: harness.workspaceDir,
        providerInstanceId: INSTANCE_ID,
      });
      yield* service.open({
        threadId: THREAD_ID,
        terminalId: "sess-healthy",
        cwd: harness.workspaceDir,
        providerInstanceId: INSTANCE_ID,
      });

      const result = yield* service.stopAll;
      expect(result).toEqual({
        stoppedSessions: 1,
        failedSessions: 1,
        residualPids: [51001, 52001],
      });
      expect(harness.events).toContain("killTree:51002");
      expect(harness.events).toContain("terminals.close:sess-healthy");
      expect((yield* service.status()).sessions).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect("concurrent open awaits the in-flight open outcome on both success and failure", () =>
    Effect.gen(function* () {
      // 1. Concurrent failure propagates the exact same error to both callers.
      const failGate = yield* Deferred.make<void>();
      const failHarness = yield* makeTestHarness({
        connectGate: failGate,
        sandboxReadiness: "unavailable",
      });
      const failService = yield* failHarness.buildService();
      const input = {
        threadId: THREAD_ID,
        terminalId: "concurrent-1",
        cwd: failHarness.workspaceDir,
        providerInstanceId: INSTANCE_ID,
      };
      const firstFail = yield* failService.open(input).pipe(Effect.flip, Effect.forkChild);
      const secondFail = yield* failService.open(input).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.succeed(failGate, undefined);
      const [errA, errB] = yield* Effect.all([Fiber.join(firstFail), Fiber.join(secondFail)]);
      expect(errA.reason).toBe("sandbox_not_ready");
      expect(errB.reason).toBe("sandbox_not_ready");
      expect(failHarness.spawnedArgs).toHaveLength(1);

      // 2. Concurrent success waits for startup to complete and spawns only once.
      const okGate = yield* Deferred.make<void>();
      const okHarness = yield* makeTestHarness({ connectGate: okGate });
      const okService = yield* okHarness.buildService();
      const okInput = {
        threadId: THREAD_ID,
        terminalId: "concurrent-2",
        cwd: okHarness.workspaceDir,
        providerInstanceId: INSTANCE_ID,
      };
      const firstOk = yield* okService.open(okInput).pipe(Effect.forkChild);
      const secondOk = yield* okService.open(okInput).pipe(Effect.forkChild);
      yield* Deferred.succeed(okGate, undefined);
      yield* Effect.all([Fiber.join(firstOk), Fiber.join(secondOk)]);
      expect(okHarness.spawnedArgs).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );
});
