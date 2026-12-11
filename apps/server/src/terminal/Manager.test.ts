import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  DEFAULT_TERMINAL_ID,
  TERMINAL_BRACKETED_PASTE_START,
  TERMINAL_BRACKETED_PASTE_END,
  type TerminalWriteInput,
  ProjectId,
  ThreadId,
  TerminalCwdNotFoundError,
  TerminalAttachStreamEvent,
  type TerminalEvent,
  type TerminalOpenInput,
  ProviderDriverKind,
  ProviderInstanceId,
  retainedTerminalHistory,
  SecretProviderId,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
  TerminalProviderInstanceNotFoundError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as TerminalManager from "./Manager.ts";
<<<<<<< HEAD
import type { ForegroundCommandSources } from "./foregroundCommand.ts";
import type {
  AdoptedTerminalSession,
  HostedPtyProcess,
  RestorableTerminalCommand,
  TerminalLaunchRecord,
  TerminalSessionHostShape,
  TerminalSessionKey,
} from "./sessionHost.ts";
||||||| 163c174803
=======
import * as GitManager from "../git/GitManager.ts";
>>>>>>> 48308f146c
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import {
  layerThreadWorktreeRestore,
  makePrepareTerminalLaunch,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import { layerNoTaskFolders } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { terminalOutputStream } from "./OutputProtocol.ts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

vi.mock("effect/SynchronizedRef", async (importOriginal) => {
  const original = await importOriginal<typeof SynchronizedRef>();
  return { ...original, make: vi.fn(original.make), modify: vi.fn(original.modify) };
});

// The server omits DOM types, which include TypeScript's WebAssembly declarations.

const POWERSHELL_ARGS = [
  "-NoLogo",
  "-NoExit",
  "-Command",
  "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new()",
];
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

class FakePtyProcess implements PtyAdapter.PtyProcess {
  readonly writes: Array<string | Buffer> = [];
  readonly resizeCalls: Array<{ cols: number; rows: number }> = [];
  readonly killSignals: Array<string | undefined> = [];
  readonly pid: number;
  writeFailure: unknown | undefined;
  resizeFailure: unknown | undefined;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  killed = false;
  exitOnSubscribe: PtyAdapter.PtyExitEvent | undefined;
  onKill: ((signal?: string) => void) | undefined;

  constructor(pid: number) {
    this.pid = pid;
  }

  write(data: string | Buffer): void {
    if (this.writeFailure !== undefined) {
      throw this.writeFailure;
    }
    this.writes.push(data);
  }

  resize(cols: number, rows: number): void {
    if (this.resizeFailure !== undefined) {
      throw this.resizeFailure;
    }
    this.resizeCalls.push({ cols, rows });
  }

  kill(signal?: string): void {
    this.killed = true;
    this.killSignals.push(signal);
    this.onKill?.(signal);
  }

  onData(callback: (data: string) => void): () => void {
    this.dataListeners.add(callback);
    return () => {
      this.dataListeners.delete(callback);
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.exitOnSubscribe) callback(this.exitOnSubscribe);
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) {
      listener(data);
    }
  }

  get exitListenerCount(): number {
    return this.exitListeners.size;
  }

  emitExit(event: PtyAdapter.PtyExitEvent): void {
    for (const listener of this.exitListeners) {
      listener(event);
    }
  }
}

class FakePtyAdapter {
  readonly spawnInputs: PtyAdapter.PtySpawnInput[] = [];
  readonly processes: FakePtyProcess[] = [];
  readonly spawnFailures: Error[] = [];
  private readonly mode: "sync" | "async";
  private nextPid = 9000;
  exitOnSubscribe: PtyAdapter.PtyExitEvent | undefined;

  constructor(mode: "sync" | "async" = "sync") {
    this.mode = mode;
  }

  spawn(
    input: PtyAdapter.PtySpawnInput,
  ): Effect.Effect<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError> {
    this.spawnInputs.push(input);
    const failure = this.spawnFailures.shift();
    if (failure) {
      return Effect.fail(
        new PtyAdapter.PtySpawnError({
          adapter: "fake",
          shell: input.shell,
          cause: failure,
        }),
      );
    }
    const process = new FakePtyProcess(this.nextPid++);
    process.exitOnSubscribe = this.exitOnSubscribe;
    this.processes.push(process);
    if (this.mode === "async") {
      return Effect.tryPromise({
        try: async () => process,
        catch: (cause) =>
          new PtyAdapter.PtySpawnError({
            adapter: "fake",
            shell: input.shell,
            cause,
          }),
      });
    }
    return Effect.succeed(process);
  }
}

class FakeHostedPtyProcess extends FakePtyProcess implements HostedPtyProcess {
  detachCount = 0;

  detach(): void {
    this.detachCount += 1;
  }
}

class FakeSessionHost implements TerminalSessionHostShape {
  readonly persistent: boolean;
  readonly adoptAll: Effect.Effect<ReadonlyArray<AdoptedTerminalSession>>;
  readonly spawns: Array<{
    readonly key: TerminalSessionKey;
    readonly launch: TerminalLaunchRecord;
    readonly input: PtyAdapter.PtySpawnInput;
    readonly process: FakeHostedPtyProcess;
  }> = [];
  readonly commands: Array<{
    readonly key: TerminalSessionKey;
    readonly command: RestorableTerminalCommand | null;
  }> = [];
  private readonly restorable:
    | { readonly key: TerminalSessionKey; readonly command: RestorableTerminalCommand }
    | undefined;
  private readonly commandWaiters: Array<{ count: number; done: Deferred.Deferred<void> }> = [];
  private nextPid = 7000;

  constructor(
    options: {
      readonly persistent?: boolean;
      readonly adoptAll?: Effect.Effect<ReadonlyArray<AdoptedTerminalSession>>;
      readonly restorable?: FakeSessionHost["restorable"];
    } = {},
  ) {
    this.persistent = options.persistent ?? true;
    this.adoptAll = options.adoptAll ?? Effect.succeed([]);
    this.restorable = options.restorable;
  }

  awaitCommands(count: number): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.commands.length >= count) return Effect.void;
      const done = Deferred.makeUnsafe<void>();
      this.commandWaiters.push({ count, done });
      return Deferred.await(done);
    });
  }

  readonly spawn = (
    key: TerminalSessionKey,
    launch: TerminalLaunchRecord,
    input: PtyAdapter.PtySpawnInput,
  ): Effect.Effect<HostedPtyProcess, PtyAdapter.PtySpawnError> =>
    Effect.sync(() => {
      const process = new FakeHostedPtyProcess(this.nextPid++);
      this.spawns.push({ key, launch, input, process });
      return process;
    });

  readonly restorableCommand = (key: TerminalSessionKey) =>
    Effect.succeed(
      this.restorable?.key.threadId === key.threadId &&
        this.restorable.key.terminalId === key.terminalId
        ? Option.some(this.restorable.command)
        : Option.none(),
    );

  readonly recordCommand = (key: TerminalSessionKey, command: RestorableTerminalCommand | null) =>
    Effect.sync(() => {
      this.commands.push({ key, command });
      for (const waiter of this.commandWaiters) {
        if (this.commands.length >= waiter.count) Deferred.doneUnsafe(waiter.done, Effect.void);
      }
    });
}

// Fixture pids are not real processes, so unrelated tests read nothing from the machine.
const unreadableProcessSources: ForegroundCommandSources = {
  readText: () => Effect.succeed(null),
  readLink: () => Effect.succeed(null),
  run: () => Effect.succeed(null),
};

function procSources(
  processes: Readonly<
    Record<
      number,
      { readonly argv: ReadonlyArray<string>; readonly cwd: string; readonly exe: string }
    >
  >,
): ForegroundCommandSources {
  return {
    readText: (path) => {
      const match = /^\/proc\/(\d+)\/cmdline$/.exec(path);
      const process = match ? processes[Number(match[1])] : undefined;
      return Effect.succeed(process ? `${process.argv.join("\0")}\0` : null);
    },
    readLink: (path) => {
      const match = /^\/proc\/(\d+)\/(cwd|exe)$/.exec(path);
      const process = match ? processes[Number(match[1])] : undefined;
      return Effect.succeed((match?.[2] === "exe" ? process?.exe : process?.cwd) ?? null);
    },
    run: () => Effect.succeed(null),
  };
}

function adoptedTerminal(input: {
  readonly pid: number;
  readonly threadId?: string;
  readonly terminalId?: string;
  readonly backlog?: string;
  readonly exit?: PtyAdapter.PtyExitEvent;
  readonly launch?: Partial<TerminalLaunchRecord>;
}): { readonly session: AdoptedTerminalSession; readonly process: FakeHostedPtyProcess } {
  const pty = new FakeHostedPtyProcess(input.pid);
  return {
    process: pty,
    session: {
      key: {
        threadId: input.threadId ?? "thread-1",
        terminalId: input.terminalId ?? DEFAULT_TERMINAL_ID,
      },
      launch: {
        cwd: process.cwd(),
        worktreePath: null,
        shell: "/bin/zsh",
        runtimeEnv: null,
        stopOnSettle: false,
        cols: 100,
        rows: 24,
        ...input.launch,
      },
      process: pty,
      backlog: input.backlog ?? "",
      exit: input.exit ?? null,
    },
  };
}

// Publishes 9 MiB of output, past a stream's 8 MiB budget, while nothing pulls.
const publishPastOutputBudget = (
  manager: TerminalManager.TerminalManager["Service"],
  process: FakePtyProcess,
) =>
  Effect.gen(function* () {
    const published = yield* Deferred.make<void>();
    const unsubscribe = yield* manager.subscribe((event) =>
      event.type === "output" && event.data === "last\n"
        ? Deferred.succeed(published, undefined).pipe(Effect.asVoid)
        : Effect.void,
    );
    for (let index = 0; index < 9; index++) process.emitData("x".repeat(1024 * 1024));
    process.emitData("last\n");
    yield* Deferred.await(published);
    unsubscribe();
  });

// Holds the next spawn, and with it the thread lock, until `release` succeeds.
class GatedPtyAdapter extends FakePtyAdapter {
  gate: {
    readonly spawning: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  } | null = null;

  override spawn(
    input: PtyAdapter.PtySpawnInput,
  ): Effect.Effect<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError> {
    const gate = this.gate;
    this.gate = null;
    if (!gate) return super.spawn(input);
    return Deferred.succeed(gate.spawning, undefined).pipe(
      Effect.andThen(Deferred.await(gate.release)),
      Effect.andThen(super.spawn(input)),
    );
  }
}

function openInput(overrides: Partial<TerminalOpenInput> = {}): TerminalOpenInput {
  return {
    threadId: "thread-1",
    terminalId: DEFAULT_TERMINAL_ID,
    cwd: process.cwd(),
    cols: 100,
    rows: 24,
    ...overrides,
  };
}

const historyLogPath = (logsDir: string, threadId = "thread-1") =>
  Effect.service(Path.Path).pipe(
    Effect.map(({ join }) => join(logsDir, `terminal_${Base64Url.encode(threadId)}.log`)),
  );

interface CreateManagerOptions {
  shellResolver?: () => string;
  env?: NodeJS.ProcessEnv;
  subprocessInspector?: (terminalPid: number) => Effect.Effect<{
    readonly hasRunningSubprocess: boolean;
    readonly childCommand: string | null;
    readonly processIds: ReadonlyArray<number>;
  }>;
  processTable?: Effect.Effect<
    ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly name: string }>,
    never
  >;
  foregroundProcessGroup?: (terminalPid: number) => Effect.Effect<number | null>;
<<<<<<< HEAD
  foregroundCommandSources?: ForegroundCommandSources;
||||||| 163c174803
=======
  canonicalInput?: (process: PtyAdapter.PtyProcess) => Effect.Effect<boolean | undefined>;
>>>>>>> 48308f146c
  subprocessPollIntervalMs?: number;
  processKillGraceMs?: number;
  registerTerminalProcesses?: Parameters<
    typeof TerminalManager.makeWithOptions
  >[0]["registerTerminalProcesses"];
  maxRetainedInactiveSessions?: number;
  historyByteLimit?: number;
  ptyAdapter?: FakePtyAdapter;
  resolveProviderInstanceEnvironment?: Parameters<
    typeof TerminalManager.makeWithOptions
  >[0]["resolveProviderInstanceEnvironment"];
  managedBinaryCacheDir?: string;
  managedBinaryToolsDir?: string;
  sessionHost?: TerminalSessionHostShape;
  /** Saved default-terminal history for thread-1, written before the manager starts. */
  initialHistory?: string;
  /** Owns only the manager, so closing it leaves the fixture's directories in place. */
  managerScope?: Scope.Scope;
}

interface ManagerFixture {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly ptyAdapter: FakePtyAdapter;
  readonly manager: TerminalManager.TerminalManager["Service"];
  readonly getEvents: Effect.Effect<ReadonlyArray<TerminalEvent>>;
}

const createManager = (
  historyLineLimit = 5,
  options: CreateManagerOptions = {},
): Effect.Effect<
  ManagerFixture,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path | Scope.Scope | ProcessRunner.ProcessRunner
> =>
  Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-terminal-" });
      const logsDir = join(baseDir, "userdata", "logs", "terminals");
      const ptyAdapter = options.ptyAdapter ?? new FakePtyAdapter();
      if (options.initialHistory !== undefined) {
        yield* fs.makeDirectory(logsDir, { recursive: true });
        yield* fs.writeFileString(yield* historyLogPath(logsDir), options.initialHistory);
      }

      const makeManager = TerminalManager.makeWithOptions({
        logsDir,
        historyLineLimit,
        ptyAdapter,
        ...(options.historyByteLimit !== undefined
          ? { historyByteLimit: options.historyByteLimit }
          : {}),
        ...(options.shellResolver !== undefined ? { shellResolver: options.shellResolver } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.subprocessInspector !== undefined
          ? { subprocessInspector: options.subprocessInspector }
          : {}),
        ...(options.processTable !== undefined ? { processTable: options.processTable } : {}),
        // Fixture pids are not real processes; default to a shell idle at its prompt.
        foregroundProcessGroup: options.foregroundProcessGroup ?? ((pid) => Effect.succeed(pid)),
<<<<<<< HEAD
        foregroundCommandSources: options.foregroundCommandSources ?? unreadableProcessSources,
||||||| 163c174803
=======
        ...(options.canonicalInput !== undefined ? { canonicalInput: options.canonicalInput } : {}),
>>>>>>> 48308f146c
        ...(options.subprocessPollIntervalMs !== undefined
          ? { subprocessPollIntervalMs: options.subprocessPollIntervalMs }
          : {}),
        processKillGraceMs: options.processKillGraceMs ?? 1,
        ...(options.registerTerminalProcesses !== undefined
          ? { registerTerminalProcesses: options.registerTerminalProcesses }
          : {}),
        ...(options.maxRetainedInactiveSessions !== undefined
          ? { maxRetainedInactiveSessions: options.maxRetainedInactiveSessions }
          : {}),
        ...(options.resolveProviderInstanceEnvironment !== undefined
          ? { resolveProviderInstanceEnvironment: options.resolveProviderInstanceEnvironment }
          : {}),
        ...(options.managedBinaryCacheDir === undefined
          ? {}
          : {
              managedBinaryCacheDir: options.managedBinaryCacheDir,
              managedBinaryToolsDir: options.managedBinaryToolsDir,
            }),
        ...(options.sessionHost !== undefined ? { sessionHost: options.sessionHost } : {}),
      }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));
      const manager = yield* options.managerScope === undefined
        ? makeManager
        : makeManager.pipe(Effect.provideService(Scope.Scope, options.managerScope));
      const eventsRef = yield* Ref.make<ReadonlyArray<TerminalEvent>>([]);
      const unsubscribe = yield* manager.subscribe((event) =>
        Ref.update(eventsRef, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      return {
        baseDir,
        logsDir,
        join,
        ptyAdapter,
        manager,
        getEvents: Ref.get(eventsRef),
      };
    }),
  );

const layerWithHostPlatform = (platform: NodeJS.Platform) =>
  Layer.succeed(HostProcess.Platform, platform);

function retainedHistory(text: string, maxLines: number, maxBytes = Infinity): string {
  const terminated = text.endsWith("\n");
  const lines = text.split("\n");
  if (terminated) lines.pop();
  const retained = lines.slice(Math.max(0, lines.length - maxLines)).join("\n");
  const capped = terminated ? `${retained}\n` : retained;
  const points = Array.from(capped);
  let start = points.length;
  let bytes = 0;
  while (start > 0) {
    const next = Buffer.byteLength(points[start - 1]!);
    if (bytes + next > maxBytes) break;
    bytes += next;
    start -= 1;
  }
  const kept = points.slice(start).join("");
  if (maxLines <= 0 || maxBytes <= 0) return kept;
  // A cut inside a control sequence drops the rest of that sequence too.
  const state = terminalSequenceStateAfter(0, text, 0, text.length - kept.length);
  return kept.slice(terminalSequenceEnd(state, kept));
}

it("preserves line and byte limits across arbitrary chunks, Unicode, ANSI sequences, and clear", () => {
  let randomSeed = 0x20260904;
  const fragments = [
    "",
    "a",
    "\n",
    "\n\n",
    "\r",
    "\r\n",
    "café",
    "名",
    "🚀",
    "\u001b[31m",
    "\u001b[0m",
    "\u001b]8;;url\u0007",
    "\u001b]0;",
    "\u001bP",
    "\u0007",
    "\u001b\\",
    "\ud83d",
    "\ude80",
  ];
  const nextFragment = () => {
    randomSeed = (Math.imul(randomSeed, 1_664_525) + 1_013_904_223) >>> 0;
    return fragments[randomSeed % fragments.length]!;
  };

  for (const maxBytes of [0, 3, 8, 64, Infinity]) {
    for (const maxLines of [0, 1, 3, 5, 5_000]) {
      let full = "before\ninitial\n";
      let expected = retainedHistory(full, maxLines, maxBytes);
      const history = new TerminalManager.BoundedTerminalHistory(
        maxLines,
        "before\ninitial\n",
        maxBytes,
      );
      expect(history.value()).toBe(expected);

      for (let step = 0; step < 300; step += 1) {
        if (step % 73 === 0) {
          history.clear();
          full = "";
          expect(history.value()).toBe("");
        }
        const chunk = nextFragment() + nextFragment();
        history.append(chunk);
        full += chunk;
        expected = retainedHistory(full, maxLines, maxBytes);
        expect(history.value()).toBe(expected);
      }
    }
  }
});

it("resends a stripped query without the controls history already ran", () => {
  const omitted: string[] = [];
  expect(TerminalManager.sanitizeTerminalHistoryChunk("", "a\u001b[6\nnb", omitted)).toEqual({
    visibleText: "a\nb",
    pendingControlSequence: "",
  });
  expect(omitted).toEqual(["\u001b[6n"]);
});

it("stops holding a control sequence that outgrows its limit", () => {
  const limit = DEFAULT_MAX_TERMINAL_BUFFER_BYTES;
  // No final byte for a CSI and no terminator for a string.
  const filler = "0123456789 123\r\n".repeat(64);
  const fed = filler.repeat(Math.ceil(limit / filler.length) + 2);
  // The terminal runs the line breaks inside a CSI while it waits for the final byte.
  const lineBreaks = fed.replaceAll(/[^\r\n]/g, "");
  for (const { name, open, end, history } of [
    { name: "OSC, BEL", open: ["\u001b]0;"], end: ["\u0007"], history: "\u001b\\" },
    {
      name: "OSC, split ST",
      open: ["\u001b]0;"],
      end: ["\u001b", "\\\u001b[31m"],
      history: "\u001b\\\u001b[31m",
    },
    // The last UTF-8 byte of U+20805 is 0x85, NEL, which ends the DCS and replays as ESC E.
    {
      name: "DCS, split code point",
      open: ["\u001bPstuck"],
      end: ["\ud842", "\udc05"],
      history: "\u001b\\\u001bE",
    },
    // The dropped CSI's ESC ended the title, so history ends it too. Its final byte would have
    // made it a query that the replay answers.
    {
      name: "CSI after a title its ESC cuts short",
      open: ["\u001b]0;title", "\u001b["],
      end: ["\n6n"],
      history: `\u001b]0;title\u001b\\${lineBreaks}\n`,
    },
    {
      name: "CSI, ESC",
      open: ["\u001b["],
      end: ["\n\u001b[31m"],
      history: `\u001b\\${lineBreaks}\n\u001b[31m`,
    },
  ]) {
    let held = "";
    let visible = "";
    const feed = (data: string) => {
      const sanitized = TerminalManager.sanitizeTerminalHistoryChunk(held, data);
      held = sanitized.pendingControlSequence;
      visible += sanitized.visibleText;
    };

    feed("before\n");
    for (const data of open) feed(data);
    for (let offset = 0; offset < fed.length; offset += filler.length) {
      feed(fed.slice(offset, offset + filler.length));
    }
    expect(held.length, name).toBeLessThanOrEqual(3);

    for (const data of end) feed(data);
    feed("after\n");
    expect(held, name).toBe("");
    expect(visible, name).toBe(`before\n${history}after\n`);
  }

  // Held text of exactly the limit stays held, and a sequence that ends in the chunk where it
  // passes the limit is kept whole.
  for (const atLimit of ["\u001b]".padEnd(limit, "0"), "\u001b[".padEnd(limit, "0")]) {
    expect(TerminalManager.sanitizeTerminalHistoryChunk("", atLimit)).toEqual({
      visibleText: "",
      pendingControlSequence: atLimit,
    });
    const ended = `${atLimit}0${atLimit[1] === "]" ? "\u0007" : "m"}`;
    expect(TerminalManager.sanitizeTerminalHistoryChunk("", ended)).toEqual({
      visibleText: ended,
      pendingControlSequence: "",
    });
  }

  // An escape sequence keeps its first four intermediates, the only ones libghostty reads.
  const escape = '\u001b!"#$';
  expect(TerminalManager.sanitizeTerminalHistoryChunk(escape, "%&")).toEqual({
    visibleText: "",
    pendingControlSequence: escape,
  });
  expect(TerminalManager.sanitizeTerminalHistoryChunk(escape, "%&B")).toEqual({
    visibleText: `${escape}%&B`,
    pendingControlSequence: "",
  });

  // A completed escape sequence stays when another ESC follows it at once.
  for (const kept of ["OLD\u001bc\u001b[31mNEW", "abc\u001b7\u001b[2;5HB\u001b8Z"]) {
    expect(TerminalManager.sanitizeTerminalHistoryChunk("", kept)).toEqual({
      visibleText: kept,
      pendingControlSequence: "",
    });
  }
});

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ProcessRunner.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  ),
  { excludeTestServices: true },
)("TerminalManager", (it) => {
  it.effect.each([
    { method: "open", location: "managed" },
    { method: "attach", location: "managed" },
    { method: "open", location: "subdirectory" },
    { method: "open", location: "unmanaged" },
    { method: "open", location: "no-worktree" },
  ] as const)(
    "recovers $method with a $location cwd without a cleanup gap",
    ({ method, location }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { manager, ptyAdapter, baseDir } = yield* createManager();
        const worktreesDir = path.join(baseDir, "worktrees");
        const worktreePath =
          location === "unmanaged"
            ? path.join(baseDir, "missing")
            : path.join(worktreesDir, "project", "feature");
        const cwd = location === "subdirectory" ? path.join(worktreePath, "src") : worktreePath;
        const cleanupQueued = yield* Deferred.make<Fiber.Fiber<void>>();
        let creations = 0;
        const { prepareLaunch, pendingSetup } = yield* Effect.all({
          prepareLaunch: makePrepareTerminalLaunch(() =>
            Effect.succeed({
              id: ThreadId.make("thread-1"),
              projectId: ProjectId.make("project-1"),
              worktreePath: location === "no-worktree" ? null : worktreePath,
              branch: "feature",
            }),
          ),
          pendingSetup: Effect.map(ThreadWorktreeRestore, (restore) => restore.pendingSetup),
        }).pipe(
          Effect.provide(
            Layer.provide(
              layerThreadWorktreeRestore,
              Layer.mergeAll(
                Layer.mock(ServerConfig.ServerConfig)({
                  worktreesDir,
                  stateDir: path.join(baseDir, "state"),
                } as ServerConfig.ServerConfig["Service"]),
                ServerSettings.layerTest(),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () => Effect.succeedSome({ workspaceRoot: baseDir } as never),
                }),
                layerNoTaskFolders,
                Layer.mock(GitWorkflowService.GitWorkflowService)({
                  pruneWorktrees: () => Effect.void,
                  listLocalBranchNames: () => Effect.succeed(["feature"]),
                  createWorktree: () =>
                    Effect.gen(function* () {
                      creations++;
                      yield* fs.makeDirectory(cwd, { recursive: true }).pipe(Effect.orDie);
                      const cleanup = yield* withWorkspaceLease(
                        worktreePath,
                        Effect.sync(() => {
                          assert.equal(ptyAdapter.spawnInputs.length, 1);
                        }),
                      ).pipe(Effect.forkChild({ startImmediately: true }));
                      yield* Deferred.succeed(cleanupQueued, cleanup);
                      return {} as never;
                    }),
                }),
              ),
            ),
          ),
        );
        const input = openInput({
          cwd,
          worktreePath: location === "subdirectory" ? null : worktreePath,
        });
        const launch = prepareLaunch(input).pipe(
          Effect.flatMap(({ input, recover }) =>
            (method === "attach"
              ? manager.attachStream(input, () => Effect.void).pipe(Effect.asVoid)
              : manager.open(input).pipe(Effect.asVoid)
            ).pipe(Effect.provideService(TerminalManager.TerminalCwdRecovery, recover)),
          ),
        );
        if (location === "unmanaged" || location === "no-worktree") {
          const error = yield* launch.pipe(Effect.flip);
          assert.deepEqual(error, new TerminalCwdNotFoundError({ cwd }));
          assert.equal(creations, 0);
          assert.equal(ptyAdapter.spawnInputs.length, 0);
          return;
        }
        yield* launch;
        yield* Fiber.join(yield* Deferred.await(cleanupQueued));
        assert.equal(creations, 1);
        expect(
          yield* pendingSetup({ projectId: ProjectId.make("project-1"), worktreePath }),
        ).toMatchObject({ worktreePath });
        assert.equal(ptyAdapter.spawnInputs.length, 1);
        assert.isTrue(yield* fs.exists(cwd));
      }),
  );

  it.effect("opens while a Git action runs in the same checkout", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager();
      const cwd = yield* Effect.service(FileSystem.FileSystem).pipe(
        Effect.flatMap((fs) => fs.realPath(process.cwd())),
      );
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const workflow = yield* GitWorkflowService.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () =>
                Effect.succeed({
                  kind: "git",
                  repository: { rootPath: cwd },
                } as VcsDriverRegistry.VcsDriverHandle),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            // Stands in for commit message generation and `git push`.
            Layer.mock(GitManager.GitManager)({
              runStackedAction: () =>
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as({} as never),
                ),
            }),
          ),
        ),
      );
      const action = yield* workflow
        .runStackedAction({ actionId: "action-1", cwd, action: "commit_push" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);

      const opened = yield* manager
        .open(openInput({ cwd }))
        .pipe(Effect.timeoutOption("5 seconds"));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(action);

      assert.isTrue(Option.isSome(opened), "terminal.open waited for the Git action");
    }),
  );

  it.effect("spawns lazily and reuses running terminal per thread", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const [first, second] = yield* Effect.all(
        [manager.open(openInput()), manager.open(openInput())],
        { concurrency: "unbounded" },
      );
      const third = yield* manager.open(openInput());

      assert.equal(first.threadId, "thread-1");
      assert.equal(first.terminalId, DEFAULT_TERMINAL_ID);
      assert.equal(second.threadId, "thread-1");
      assert.equal(third.threadId, "thread-1");
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  it.effect("keeps attach streams live when a terminal id is closed and reopened", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* manager.close({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        deleteHistory: true,
      });
      yield* manager.open(openInput());

      const events = yield* Ref.get(attachEvents);
      expect(events.map((event) => event.type)).toEqual(["snapshot", "closed", "snapshot"]);
      expect(
        events.filter((event) => event.type === "snapshot").map((event) => event.snapshot.status),
      ).toEqual(["running", "running"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  // Which client owns the shared PTY size is left open by the issue, so this only asserts
  // that every attached renderer is told the grid the PTY actually has.
  it.effect("tells every attached stream the shared PTY size when attaches disagree", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const wideEvents: TerminalAttachStreamEvent[] = [];
      const narrowEvents: TerminalAttachStreamEvent[] = [];
      const stopWide = yield* manager.attachStream(openInput({ cols: 130, rows: 15 }), (event) =>
        Effect.sync(() => {
          wideEvents.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const stopNarrow = yield* manager.attachStream(openInput({ cols: 54, rows: 15 }), (event) =>
        Effect.sync(() => {
          narrowEvents.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopNarrow));

      const spawned = ptyAdapter.spawnInputs[0]!;
      const ptySize = ptyAdapter.processes[0]!.resizeCalls.at(-1) ?? {
        cols: spawned.cols,
        rows: spawned.rows,
      };
      const lastReportedSize = (events: ReadonlyArray<TerminalAttachStreamEvent>) => {
        for (const event of events.toReversed()) {
          const source: Record<string, unknown> =
            event.type === "snapshot" ? event.snapshot : event;
          if (typeof source.cols === "number" && typeof source.rows === "number") {
            return { cols: source.cols, rows: source.rows };
          }
        }
        return null;
      };

      expect({
        wide: lastReportedSize(wideEvents),
        narrow: lastReportedSize(narrowEvents),
      }).toEqual({ wide: ptySize, narrow: ptySize });
    }),
  );

  it.effect("gives the PTY back to the remaining viewer when the narrowest one detaches", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const restored = yield* Deferred.make<void>();
      const stopWide = yield* manager.attachStream(
        openInput({ cols: 130, rows: 15 }),
        (event) =>
          event.type === "activity" && event.cols === 130 && event.rows === 15
            ? Deferred.succeed(restored, undefined).pipe(Effect.asVoid)
            : Effect.void,
        undefined,
        "wide",
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const stopNarrow = yield* manager.attachStream(
        openInput({ cols: 54, rows: 15 }),
        () => Effect.void,
        undefined,
        "narrow",
      );
      const process = ptyAdapter.processes[0]!;

      yield* manager.resize(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 80, rows: 12 },
        "narrow",
      );
      // A resize from a client with no attached stream cannot override attached viewers.
      yield* manager.resize({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        cols: 200,
        rows: 50,
      });
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 80, rows: 12 });

      stopNarrow();
      yield* Deferred.await(restored);
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 130, rows: 15 });
    }),
  );

  // Every attached renderer answers the same query; a second DECRQM answer breaks Vim's input.
  it.effect("lets one attached viewer answer terminal queries on a shared PTY", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attach = (terminalId: string, viewerId: string) =>
        manager.attachStream(openInput({ terminalId }), () => Effect.void, undefined, viewerId);
      const stopFirst = yield* attach(DEFAULT_TERMINAL_ID, "first");
      const stopSecond = yield* attach(DEFAULT_TERMINAL_ID, "second");
      const stopOther = yield* attach("other", "second");
      yield* Effect.addFinalizer(() => Effect.sync(() => (stopSecond(), stopOther())));
      const [shared, other] = ptyAdapter.processes;
      const modeReply = "\x1b[?12;2$y";
      const write = (terminalId: string, viewerId: string, data: string, reply?: boolean) =>
        manager.write(
          { threadId: "thread-1", terminalId, data, ...(reply ? { reply } : {}) },
          viewerId,
        );

      yield* write(DEFAULT_TERMINAL_ID, "first", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "second", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "second", "iHELLO");
      yield* write("other", "second", modeReply, true);
      expect(shared!.writes).toEqual([modeReply, "iHELLO"]);
      expect(other!.writes).toEqual([modeReply]);

      stopFirst();
      yield* write(DEFAULT_TERMINAL_ID, "first", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "second", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "first", modeReply, true);
      expect(shared!.writes).toEqual([modeReply, "iHELLO", modeReply]);
    }),
  );

  it.effect.each(["complete", "abort", "timeout", "close"] as const)(
    "releases pending terminal input after paste %s",
    (interruption) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        const endPrefix = TERMINAL_BRACKETED_PASTE_END.slice(0, -1);
        const endSuffix = TERMINAL_BRACKETED_PASTE_END.slice(-1);
        const begin = TERMINAL_BRACKETED_PASTE_START + "partial";
        const writePaste = (data: string, bracketedPaste: TerminalWriteInput["bracketedPaste"]) =>
          manager.write({ ...target, data, ...(bracketedPaste && { bracketedPaste }) }, "paste");
        yield* writePaste(begin, "start");
        const pending = yield* manager
          .write({ ...target, data: "next" }, "typing")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        expect(process.writes).toEqual([begin]);

        if (interruption === "complete") {
          const badEnd = yield* writePaste("incomplete end", "end").pipe(Effect.flip);
          expect(badEnd._tag).toBe("TerminalWriteError");
          expect(process.writes).toEqual([begin]);
          yield* writePaste(endPrefix, "continue");
          yield* writePaste(endSuffix, "end");
        } else if (interruption === "abort") {
          yield* writePaste(TERMINAL_BRACKETED_PASTE_END, "abort");
        } else if (interruption === "timeout") {
          yield* TestClock.adjust("15 seconds");
        } else {
          yield* manager.close(target);
          yield* manager.open(openInput());
          const reopened = ptyAdapter.processes[1]!;
          reopened.onKill = () => reopened.emitExit({ exitCode: 0, signal: 0 });
          expect(reopened.writes).toEqual([]);
        }
        if (interruption === "close") {
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalNotRunningError");
          expect(process.writes).toEqual([begin]);
          expect(ptyAdapter.processes[1]!.writes).toEqual([]);
        } else {
          yield* Fiber.join(pending);
          expect(process.writes).toEqual(
            interruption === "complete"
              ? [begin, endPrefix, endSuffix, "next"]
              : [begin, TERMINAL_BRACKETED_PASTE_END, "next"],
          );
        }
        const lateEnd = yield* writePaste(TERMINAL_BRACKETED_PASTE_END, "end").pipe(Effect.exit);
        expect(Exit.isFailure(lateEnd)).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["end", "abort", "timeout"] as const)(
    "releases input after a plain split write ends by %s without adding a bracket",
    (finish) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        yield* manager.write({ ...target, data: "first", plainWrite: "start" }, "paste");
        const pending = yield* manager
          .write({ ...target, data: "typing" }, "other")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        expect(process.writes).toEqual(["first"]);
        if (finish === "timeout") {
          yield* TestClock.adjust("15 seconds");
        } else {
          yield* manager.write(
            { ...target, data: finish === "end" ? "last" : "", plainWrite: finish },
            "paste",
          );
        }
        yield* Fiber.join(pending);
        expect(process.writes).toEqual(
          finish === "end" ? ["first", "last", "typing"] : ["first", "typing"],
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("checks permission for a write after a pending paste finishes", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
      yield* manager.write({ ...target, data: "first", plainWrite: "start" }, "paste");
      let permitted = true;
      const canWrite = Effect.sync(() => permitted);
      const pending = yield* manager
        .writeAuthorized({ ...target, data: "guarded" }, canWrite)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      expect(process.writes).toEqual(["first"]);

      permitted = false;
      yield* manager.write({ ...target, data: "last", plainWrite: "end" }, "paste");

      expect(yield* Fiber.join(pending)).toBe(false);
      expect(process.writes).toEqual(["first", "last"]);

      permitted = true;
      expect(yield* manager.writeAuthorized({ ...target, data: "guarded" }, canWrite)).toBe(true);
      expect(process.writes).toEqual(["first", "last", "guarded"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["raw", "close", "deadline"] as const)(
    "holds a new shell's overlong command until its terminal leaves canonical mode (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const probes = yield* Queue.unbounded<Deferred.Deferred<boolean>>();
        const { manager, ptyAdapter } = yield* createManager(5, {
          canonicalInput: () =>
            Effect.gen(function* () {
              const probe = yield* Deferred.make<boolean>();
              yield* Queue.offer(probes, probe);
              return yield* Deferred.await(probe);
            }),
        });
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        const answerProbe = (canonical: boolean) =>
          Queue.take(probes).pipe(Effect.flatMap((probe) => Deferred.succeed(probe, canonical)));
        const first = `echo ${"x".repeat(5_000)}\r`;
        const second = `echo ${"y".repeat(5_000)}\r`;

        const pending = yield* Effect.all(
          [manager.write({ ...target, data: first }), manager.write({ ...target, data: second })],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* answerProbe(true);
        process.emitData("Starting shell\n");
        yield* TestClock.adjust("250 millis");
        yield* answerProbe(true);
        yield* TestClock.adjust("10 seconds");
        yield* answerProbe(true);
        yield* manager.write({ ...target, data: "y\r" });
        expect(process.writes).toEqual(["y\r"]);

        if (outcome === "close") {
          yield* manager.close(target);
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalNotRunningError");
          expect(process.writes).toEqual(["y\r"]);
          return;
        }
        if (outcome === "deadline") {
          // A shell with no line editor never reads raw: the write fails rather than being cut.
          yield* TestClock.adjust("60 seconds");
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalWriteError");
          expect(process.writes).toEqual(["y\r"]);
          // The probe cut off at the deadline was the last one.
          yield* Queue.take(probes);
          yield* TestClock.adjust("10 seconds");
          expect(yield* Queue.size(probes)).toBe(0);
          return;
        }
        process.emitData("$ ");
        yield* TestClock.adjust("250 millis");
        yield* answerProbe(false);
        yield* Fiber.join(pending);
        expect(process.writes).toEqual(["y\r", first, second]);
        // Past startup, a program reading canonical input gets what it is sent.
        yield* manager.write({ ...target, data: first });
        expect(process.writes).toEqual(["y\r", first, second, first]);
        expect(yield* Queue.size(probes)).toBe(0);
      }).pipe(Effect.provide([TestClock.layer(), layerWithHostPlatform("linux")])),
  );

  it.effect("resumed attaches after close never respawn until the terminal is reopened", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      yield* manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect((yield* Ref.get(attachEvents)).map((event) => event.type)).toEqual(["closed"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      yield* manager.open(openInput());
      const events = yield* Ref.get(attachEvents);
      expect(events.map((event) => event.type)).toEqual(["closed", "snapshot"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("resumed attaches leave exited and evicted terminals stopped", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        maxRetainedInactiveSessions: 1,
      });
      const exited = yield* Deferred.make<void>();
      const unsubscribeEvents = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeEvents));
      yield* manager.open(openInput());
      ptyAdapter.processes[0]?.emitExit({ exitCode: 0, signal: 0 });
      yield* Deferred.await(exited);

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect(yield* Ref.get(attachEvents)).toEqual([
        { type: "snapshot", snapshot: expect.objectContaining({ status: "exited" }) },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      // A failed startup adds a second inactive session before the next resumed attach.
      ptyAdapter.spawnFailures.push(new Error("forkpty(3) failed."));
      expect((yield* manager.open(openInput({ threadId: "thread-2" }))).status).toBe("error");
      const unsubscribeEvicted = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeEvicted));
      expect((yield* Ref.get(attachEvents)).map((event) => event.type)).toEqual([
        "snapshot",
        "closed",
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("resumed attaches recreate terminals this server has never seen", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream({ ...openInput(), resume: true }, (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect(yield* Ref.get(attachEvents)).toEqual([
        { type: "snapshot", snapshot: expect.objectContaining({ status: "running" }) },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  const readFileString = (filePath: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.readFileString(filePath));

  it.effect("rejects conditional paste chunks when the process has gone", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      const original = yield* manager.open(input);
      if (original.pid === null) throw new Error("Expected a running terminal");
      expect(original.supportsConditionalWrites).toBe(true);
      const pasteChunk = {
        threadId: input.threadId,
        terminalId: original.terminalId,
        data: "\x1b[200~paste",
        expectedPid: original.pid,
      };
      yield* manager.write(pasteChunk);
      yield* manager.close({ threadId: input.threadId, terminalId: original.terminalId });
      expect(yield* manager.write(pasteChunk).pipe(Effect.flip)).toMatchObject({
        _tag: "TerminalProcessChangedError",
      });
      yield* manager.open(input);
      expect(yield* manager.write(pasteChunk).pipe(Effect.flip)).toMatchObject({
        _tag: "TerminalProcessChangedError",
      });
      yield* manager.write({
        threadId: input.threadId,
        terminalId: original.terminalId,
        data: "after",
      });
      expect(ptyAdapter.processes.map(({ writes }) => writes)).toEqual([
        [pasteChunk.data],
        ["after"],
      ]);
    }),
  );

  it.effect("supports multiple terminals per thread independently", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput({ terminalId: "default" }));
      yield* manager.open(openInput({ terminalId: "term-2" }));

      const first = ptyAdapter.processes[0];
      const second = ptyAdapter.processes[1];
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      if (!first || !second) return;

      yield* manager.write({ threadId: "thread-1", terminalId: "default", data: "pwd\n" });
      yield* manager.write({ threadId: "thread-1", terminalId: "term-2", data: "ls\n" });
      yield* manager.write({
        threadId: "thread-1",
        terminalId: "term-2",
        data: "\x1b[M \x80(",
        binary: true,
      });

      expect(first.writes).toEqual(["pwd\n"]);
      expect(second.writes).toEqual(["ls\n", Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0x80, 0x28])]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect(
    "closes idle shells and opted-in actions on settlement without stopping other commands",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "zsh" },
            { pid: 100, ppid: 9000, name: "zsh" },
            { pid: 9001, ppid: 1, name: "zsh" },
            { pid: 200, ppid: 9001, name: "node" },
            { pid: 9002, ppid: 1, name: "zsh" },
            { pid: 300, ppid: 9002, name: "zsh" },
            { pid: 301, ppid: 300, name: "sleep" },
            { pid: 9003, ppid: 1, name: "zsh" },
            { pid: 9004, ppid: 1, name: "zsh" },
            { pid: 400, ppid: 9004, name: "node" },
          ]),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput({ terminalId: "idle" }));
        yield* manager.open(openInput({ terminalId: "dev-server" }));
        yield* manager.open(openInput({ terminalId: "subshell" }));
        yield* manager.open(openInput({ threadId: "thread-2", stopOnSettle: true }));
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: true }));

        yield* manager.closeIdle({ threadId: "thread-1" });

        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          true,
          false,
          false,
          false,
          false,
        ]);
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: false }));
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes[4]?.killed).toBe(false);
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: true }));
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          true,
          false,
          false,
          false,
          true,
        ]);
      }),
  );

  it.effect("reports whether any terminal session for a thread has an active subprocess", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager(5, {
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "zsh" },
          { pid: 100, ppid: 9000, name: "zsh" },
          { pid: 9001, ppid: 1, name: "zsh" },
          { pid: 200, ppid: 9001, name: "node" },
          { pid: 9002, ppid: 1, name: "zsh" },
          { pid: 300, ppid: 9002, name: "node" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput({ terminalId: "idle", threadId: "thread-idle" }));
      yield* manager.open(openInput({ terminalId: "dev-server", threadId: "thread-active" }));
      yield* manager.open(
        openInput({ terminalId: "managed-dev", threadId: "thread-managed", stopOnSettle: true }),
      );

      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-none" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-managed" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-idle" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-active" })).toBe(true);
    }),
  );

  it.effect.each([
    ["linux", ["SIGHUP", "SIGTERM"]],
    ["win32", ["SIGTERM"]],
  ] as const)("closing a %s terminal hangs up the shell's jobs", ([platform, signals]) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5).pipe(
        Effect.provide(layerWithHostPlatform(platform)),
      );
      yield* manager.open(openInput());
      const shell = ptyAdapter.processes[0]!;
      const terminated = yield* Deferred.make<void>();
      shell.onKill = (signal) => {
        if (signal === "SIGTERM") Deferred.doneUnsafe(terminated, Effect.void);
      };

      yield* manager.close({ threadId: "thread-1" });
      yield* Deferred.await(terminated);

      expect(shell.killSignals).toEqual(signals);
      shell.emitExit({ exitCode: 0, signal: 0 });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { label: "foreground job", platform: "linux", foregroundProcessGroup: 100, killed: false },
  ] as const)(
    "settles a shell with a childless shell-named child by its foreground group: $label ($platform)",
    ({ platform, foregroundProcessGroup, killed }) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/bash",
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "bash" },
            { pid: 100, ppid: 9000, name: "bash" },
          ]),
          foregroundProcessGroup: () => Effect.succeed(foregroundProcessGroup),
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput());

        yield* manager.closeOnSettle({ threadId: "thread-1" });

        expect(ptyAdapter.processes[0]?.killed).toBe(killed);
      }),
  );

  it.effect("keeps a nested PowerShell running when its thread settles", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager(5, {
        shellResolver: () => "powershell.exe",
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "powershell.exe" },
          { pid: 100, ppid: 9000, name: "powershell.exe" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      const input = openInput();
      yield* manager.open(input);

      yield* manager.closeOnSettle({ threadId: input.threadId });

      expect((yield* manager.listMetadata).map((terminal) => terminal.status)).toEqual(["running"]);
    }),
  );

  it.effect("backs off polling a steady command and still sees it exit within five seconds", () =>
    Effect.gen(function* () {
      const shell = { pid: 9000, ppid: 1, name: "zsh" };
      let table = [shell, { pid: 200, ppid: 9000, name: "node" }];
      let queries = 0;
      const { manager, ptyAdapter, getEvents } = yield* createManager(5, {
        subprocessPollIntervalMs: 1_000,
        processKillGraceMs: 0,
        processTable: Effect.sync(() => {
          queries += 1;
          return table;
        }),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      const activity = Effect.map(getEvents, (events) =>
        events.flatMap((event) =>
          event.type === "activity" ? [event.hasRunningSubprocess ? event.label : null] : [],
        ),
      );
      yield* manager.open(openInput());

      yield* TestClock.adjust("10 minutes");
      expect(yield* activity).toEqual(["node"]);
      expect(queries).toBeGreaterThanOrEqual(115);
      expect(queries).toBeLessThanOrEqual(125);

      table = [...table, { pid: 201, ppid: 200, name: "esbuild" }];
      ptyAdapter.processes[0]!.emitData("rebuilt\r\n");
      queries = 0;
      yield* TestClock.adjust("1 second");
      expect(queries).toBe(1);

      yield* TestClock.adjust("1 minute");
      table = [shell];
      yield* TestClock.adjust("5 seconds");
      expect(yield* activity).toEqual(["node", null]);
      yield* manager.close({ threadId: "thread-1" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // Answers process-table queries after `queryDuration`, honoring the caller's
  // timeout the way ProcessRunner's `timedOutResult` mode does.
  const slowProcessTable = (
    platform: "linux" | "win32",
    queryDuration: Duration.Input,
    queries: Array<{ start: number; end?: number }>,
    started: ReadonlyArray<Deferred.Deferred<void>>,
  ): ProcessRunner.ProcessRunner["Service"] => ({
    run: (input) =>
      Effect.gen(function* () {
        const query: { start: number; end?: number } = { start: yield* Clock.currentTimeMillis };
        queries.push(query);
        const deferred = started[queries.length - 1];
        if (deferred) yield* Deferred.succeed(deferred, undefined);
        const completed = yield* Effect.sleep(queryDuration).pipe(
          Effect.timeoutOption(input.timeout ?? "1 hour"),
        );
        query.end = yield* Clock.currentTimeMillis;
        return {
          stdout: Option.isNone(completed)
            ? ""
            : platform === "win32"
              ? "100|9000|node.exe\n"
              : "  100  9000 node\n",
          stderr: "",
          code: Option.isSome(completed) ? ChildProcessSpawner.ExitCode(0) : null,
          timedOut: Option.isNone(completed),
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });

  const createFallbackManager = (
    platform: "linux" | "win32",
    runner: ProcessRunner.ProcessRunner["Service"],
  ) =>
    createManager(5, { subprocessPollIntervalMs: 1_000, processKillGraceMs: 0 }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provide(layerWithHostPlatform(platform)),
    );

  it.effect.each([["linux", 1_000]] as const)(
    "bounds closeIdle's %s query so other operations on the thread still run",
    ([platform, budgetMs]) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const queries: Array<{ start: number; end?: number }> = [];
        const { manager, ptyAdapter } = yield* createFallbackManager(
          platform,
          slowProcessTable(platform, "1 day", queries, [started]),
        );
        yield* manager.open(openInput());

        const closing = yield* manager
          .closeIdle({ threadId: "thread-1" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        const resizing = yield* manager
          .resize({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 80, rows: 30 })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(Duration.millis(budgetMs));

        expect(closing.pollUnsafe()).toBeDefined();
        expect(resizing.pollUnsafe()).toBeDefined();
        expect(queries[0]!.end! - queries[0]!.start).toBe(budgetMs);
        expect(ptyAdapter.processes[0]!.resizeCalls).toEqual([{ cols: 80, rows: 30 }]);
        expect(ptyAdapter.processes[0]!.killed).toBe(false);
        yield* manager.close({ threadId: "thread-1" });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    ["zsh", "\r\x1b[0m\x1b[27m\x1b[24m\x1b[J% \x1b[K", "\x1b[?1h\x1b=\x1b[?2004h"],
  ] as const)(
    "closes a successful %s setup shell whose prompt redraw ends in a separate write",
    ([, firstWrite, lastWrite]) =>
      Effect.gen(function* () {
        // An idle check that starts before the last write sees it arrive during the check.
        let duringCheck: Effect.Effect<void> = Effect.void;
        const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
          shellResolver: () => "/bin/zsh",
          subprocessPollIntervalMs: 60_000,
          subprocessInspector: () =>
            Effect.suspend(() => duringCheck).pipe(
              Effect.as({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
            ),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        const written = yield* Deferred.make<void>();
        const redrawSeen = yield* Deferred.make<void>();
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output" && event.data === lastWrite
            ? Deferred.succeed(redrawSeen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        const runner = yield* ProjectSetupScriptRunner.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(
                TerminalManager.TerminalManager,
                TerminalManager.TerminalManager.of({
                  ...manager,
                  write: (input) =>
                    manager
                      .write(input)
                      .pipe(Effect.tap(() => Deferred.succeed(written, undefined))),
                }),
              ),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(null),
              }),
              ServerSettings.layerTest(),
            ),
          ),
        );
        const result = yield* runner.runForThread({
          threadId: "thread-1",
          worktreePath: baseDir,
          project: {
            id: ProjectId.make("project-setup"),
            workspaceRoot: baseDir,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "echo setup-ready",
                icon: "play",
                runOnWorktreeCreate: true,
              },
            ],
          },
          observeCompletion: {},
        });
        if (result.status !== "started" || !result.completion) {
          return yield* Effect.die("setup did not start an observed run");
        }
        const shell = ptyAdapter.processes[0]!;
        shell.onKill = () => shell.emitExit({ exitCode: 0, signal: 0 });
        shell.emitData(`${firstWrite}${lastWrite}`);
        yield* Deferred.await(written);
        const sentinel = String(shell.writes[0]).match(/__T3_SETUP_DONE___[a-f0-9]+:/)?.[0];
        let redrawEnded = false;
        const endRedraw = Effect.suspend(() => {
          if (redrawEnded) return Effect.void;
          redrawEnded = true;
          shell.emitData(lastWrite);
          return Deferred.await(redrawSeen);
        });
        duringCheck = endRedraw;
        shell.emitData(`\x1b[?2004l\r\n\r\n${sentinel}0\r\n`);
        shell.emitData(firstWrite);
        const done = yield* result.completion.pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("500 millis");
        yield* endRedraw;
        // Closing flushes history, which waits out its debounce; this stays inside the 1 s prompt wait.
        yield* TestClock.adjust("250 millis");

        expect(yield* Fiber.join(done)).toMatchObject({ exitCode: 0 });
        expect(shell.killed).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not start a trace span for each output chunk", () =>
    Effect.gen(function* () {
      let spans = 0;
      const tracer = Tracer.make({
        span(options) {
          spans++;
          return new Tracer.NativeSpan(options);
        },
      });
      const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 }).pipe(
        Effect.provideService(Tracer.Tracer, tracer),
      );
      const outputs = yield* Queue.unbounded<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" ? Queue.offer(outputs, undefined).pipe(Effect.asVoid) : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;

      const chunks = 50;
      const before = spans;
      for (let index = 0; index < chunks; index++) {
        process.emitData(`line ${index}\n`);
        yield* Queue.take(outputs);
      }

      expect(spans - before).toBeLessThan(chunks);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("caps incrementally appended history without losing partial or empty lines", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(3);
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("line1\n");
      process.emitData("\n");
      process.emitData("line3");
      process.emitData("-continued\nline4");
      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history).toBe("\nline3-continued\nline4");
    }),
  );

  it.effect("bounds persisted and attached history without truncating live output", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager(5, { historyByteLimit: 10 });
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const writes = ["a".repeat(32), "😀\rEND"];
      const process = ptyAdapter.processes[0]!;
      for (const text of writes) process.emitData(text);
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe("aa😀\rEND");

      const reopened = yield* manager.open(openInput());
      const events = yield* Ref.get(attachEvents);
      expect(events.filter((event) => event.type === "output").map((event) => event.data)).toEqual(
        writes,
      );
      const snapshot = events.filter((event) => event.type === "snapshot").at(-1)?.snapshot;
      expect(snapshot?.history).toBe("aa😀\rEND");
      expect(snapshot?.sequence).toBe(reopened.sequence);
    }),
  );

  it.effect("clears a terminal that keeps printing while its history is saved", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let printWhileSaving = Effect.void;
      const printing = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (filePath, data, options) =>
          printWhileSaving.pipe(Effect.andThen(fs.writeFileString(filePath, data, options))),
      });
      const { manager, ptyAdapter, getEvents } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, printing),
      );
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // Each save sees fresh output, so the history worker never goes idle.
      printWhileSaving = Effect.gen(function* () {
        const printed = yield* Deferred.make<void>();
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output" ? Deferred.succeed(printed, undefined) : Effect.void,
        );
        process.emitData("tick\n");
        yield* Deferred.await(printed);
        unsubscribe();
      });

      yield* manager.clear({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });

      expect((yield* getEvents).map((event) => event.type)).toContain("cleared");
    }),
  );

  it.effect("persists small terminal updates without rewriting the retained history", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const writes = yield* Queue.unbounded<number>();
      const maxBytes = 64 * 1024;
      const { manager, ptyAdapter, logsDir } = yield* createManager(5_000, {
        historyByteLimit: maxBytes,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (path, data, options) =>
            fs
              .writeFileString(path, data, options)
              .pipe(
                Effect.tap(() =>
                  data.length > 0 ? Queue.offer(writes, Buffer.byteLength(data)) : Effect.void,
                ),
              ),
        }),
      );
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.emitData("a".repeat(maxBytes));
      let written = yield* Queue.take(writes);
      for (let index = 0; index < 16; index += 1) {
        process.emitData("b".repeat(1024));
        written += yield* Queue.take(writes);
      }
      expect(written).toBeLessThan(maxBytes * 2);
      const expected = "a".repeat(maxBytes - 16 * 1024) + "b".repeat(16 * 1024);
      const persisted = yield* fs.readFileString(yield* historyLogPath(logsDir));
      expect(Buffer.byteLength(persisted)).toBe(maxBytes + 16 * 1024);
      for (const failure of [undefined, "write", "rename"] as const) {
        let failed = false;
        const fail = () => {
          failed = true;
          return Effect.fail(
            PlatformError.systemError({
              _tag: "Unknown",
              module: "FileSystem",
              method: failure === "write" ? "writeFileString" : "rename",
              cause: { code: "ENOSPC" },
            }),
          );
        };
        const recovered = yield* createManager(5_000, { historyByteLimit: maxBytes }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (file, data, options) =>
              failure === "write" && !failed && data === expected
                ? fs.writeFileString(file, "partial", options).pipe(Effect.andThen(fail))
                : fs.writeFileString(file, data, options),
            rename: (from, to) => (failure === "rename" && !failed ? fail() : fs.rename(from, to)),
          }),
        );
        const recoveredPath = yield* historyLogPath(recovered.logsDir);
        yield* fs.makeDirectory(recovered.logsDir, { recursive: true });
        yield* fs.writeFileString(recoveredPath, persisted);
        const snapshot = yield* recovered.manager.open(openInput());
        expect(snapshot.status).toBe("running");
        expect(snapshot.history).toBe(expected);
        expect(failed).toBe(failure !== undefined);
        expect(yield* fs.readFileString(recoveredPath)).toBe(
          failure === undefined ? expected : persisted,
        );
        expect(yield* fs.readDirectory(recovered.logsDir)).toHaveLength(1);
      }
      yield* manager.close({ threadId: "thread-1" });
      expect((yield* manager.open(openInput())).history).toBe(expected);
      expect(yield* fs.readFileString(yield* historyLogPath(logsDir))).toBe(expected);
    }),
  );

  it.effect("releases delivered output while the process queue stays busy", () =>
    Effect.gen(function* () {
      // Observe retained payloads, since delivery and bounded history alone cannot detect a leak.
      let readState: Effect.Effect<unknown> = Effect.void;
      const makeRef = vi.mocked(SynchronizedRef.make).getMockImplementation()!;
      using _capture = vi.spyOn(SynchronizedRef, "make").mockImplementation(<A>(value: A) =>
        makeRef(value).pipe(
          Effect.tap((ref) =>
            Effect.sync(() => {
              if (typeof value === "object" && value !== null && "sessions" in value) {
                readState = SynchronizedRef.get(ref);
              }
            }),
          ),
        ),
      );
      const { manager, ptyAdapter } = yield* createManager(5, { historyByteLimit: 1024 });
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const measured = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const drained = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined));
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      const chunkBytes = 64 * 1024;
      const chunkCount = 256;
      let delivered = 0;
      const unsubscribe = yield* manager.subscribe((event) =>
        Effect.gen(function* () {
          if (event.type !== "output") return;
          delivered += 1;
          expect(event.data).toBe(
            delivered === 1
              ? "start"
              : (delivered === 2
                  ? "queued-a"
                  : delivered === 3
                    ? "queued-b"
                    : `${delivered - 3}`
                ).padEnd(chunkBytes, "x"),
          );
          if (delivered === 1) {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
          }
          if (delivered === chunkCount) {
            yield* Deferred.succeed(measured, undefined);
            yield* Deferred.await(finish);
          } else if (delivered < chunkCount) {
            process.emitData(`${delivered}`.padEnd(chunkBytes, "x"));
          } else if (delivered === chunkCount + 2) {
            yield* Deferred.succeed(drained, undefined);
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      process.emitData("start");
      yield* Deferred.await(entered);
      process.emitData("queued-a".padEnd(chunkBytes, "x"));
      process.emitData("queued-b".padEnd(chunkBytes, "x"));
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(measured);

      const state = (yield* readState) as {
        sessions: ReadonlyMap<
          string,
          { pendingProcessEvents: ReadonlyArray<{ data?: string } | undefined> }
        >;
      };
      const retained = [...state.sessions.values()].flatMap(
        (session) => session.pendingProcessEvents,
      );
      const retainedBytes = retained.reduce(
        (bytes, event) => bytes + (event?.data?.length ?? 0),
        0,
      );
      expect(delivered).toBe(chunkCount);
      expect(retainedBytes).toBeLessThanOrEqual(2 * chunkBytes);
      expect(retained.length).toBeLessThanOrEqual(4);
      yield* Deferred.succeed(finish, undefined);
      yield* Deferred.await(drained);
    }),
  );

  it.effect("strips replayable CSI, DCS and OSC traffic while preserving setters", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("prompt ");
      process.emitData("\u001b[?2026$p\u001b[?2026;2$y\u001b[>q\u001b[?u\u001b[?31u");
      process.emitData("\u001b[=c\u001b[=0c\u001bZ");
      process.emitData("\u001bP$q m\u001b\\\u001bP1$r0m\u001b\\");
      process.emitData("\u001bP+q544e\u001b\\\u001bP1+r544e=1b\u001b\\");
      // BEL is DCS payload, not a terminator: only ST ends the string.
      process.emitData("\u001bP$qm\u0007hidden\u001b\\\u001bP+q544e\u0007hidden\u001b\\");
      process.emitData('\u001b[!p\u001b["p\u001b[4 q\u001b[u');
      process.emitData("\u001b]11;rgb:44/55/66\u0007\u001b]12;rgb:A/BC/def\u001b\\");
      process.emitData("\u001b]11;rgb:ffff/ffff/ffff\u0007\u001b]10;rgb:1/2/3\n;?\u0007");
      // Ghostty sets a colour beside a query, skips an LF, an empty field and a last index with no
      // colour in an OSC, and runs an OSC that CAN ends or that the next ESC cuts short.
      process.emitData("\u001b]4;1;red;2;?\u0007\u001b]0;t\u001b]\n4;1;?;;2;?;3\u0018\u001b]4;3;?");
      process.emitData("\u001b]0;x\u001b\u001b[?2026$p");
      // A long setter split across chunks is kept whole.
      process.emitData(`\u001b[${"0".repeat(5000)}`);
      process.emitData("31mX");
      process.emitData("done\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(
        reopened.history.startsWith(
          'prompt \u001b[!p\u001b["p\u001b[4 q\u001b[u' +
            "\u001b]11;rgb:44/55/66\u0007\u001b]12;rgb:A/BC/def\u001b\\" +
            "\u001b]4;1;red;2;?\u0007\u001b]0;t\u001b\\\u001b]4;3;?\u001b]0;x\u001b" +
            `\u001b[${"0".repeat(5000)}31mXdone\n`,
        ),
      ).toBe(true);
    }),
  );

  it.effect("handles CSI and DCS query sequences split across output chunks", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("before ");
      process.emitData("\u001b[?2026$");
      process.emitData("pafter ");
      process.emitData("\u001bP$q ");
      process.emitData("m\u001b");
      process.emitData("\\after ");
      process.emitData("\u001b[?3");
      process.emitData("1uafter ");
      process.emitData("\u001bP+q544e");
      process.emitData("\u001b\\after\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      assert.equal(reopened.history, "before after after after after\n");
    }),
  );

  it.effect("preserves large chunked OSC 52 and DCS strings across reopen", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const outputSeen = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" && event.data === "done\n"
          ? Deferred.succeed(outputSeen, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const sequences = [
        { prefix: `\u001b]52;c;${"YWJj".repeat(16_384)}\u001b`, terminator: "\\" },
        { prefix: `\u001bPq${"?".repeat(65_536)}`, terminator: "\u001b\\" },
      ];
      const stripped = "\u001b]11;?\u0007\u001bP$q m\u001b\\";
      const preserved = "\u001b[31m\u001b]52;c;YWJj\u0007";
      const expected =
        sequences.map(({ prefix, terminator }) => prefix + terminator + preserved).join("") +
        "done\n";

      // Counts reads of strings larger than one emitted chunk, so rescanning the
      // pending prefix on every chunk shows up as quadratic work.
      const charCodeAt = String.prototype.charCodeAt;
      let largeStringReads = 0;
      yield* Effect.gen(function* () {
        // eslint-disable-next-line no-extend-native -- Count reads without retaining millions of spy call records.
        String.prototype.charCodeAt = function (this: string, index: number) {
          if (this.length > 4_096) largeStringReads += 1;
          return charCodeAt.call(this, index);
        };
        for (const { prefix, terminator } of sequences) {
          for (let offset = 0; offset < prefix.length; offset += 4_096) {
            process.emitData(prefix.slice(offset, offset + 4_096));
          }
          process.emitData(terminator + stripped + preserved);
        }
        process.emitData("done\n");
        yield* Deferred.await(outputSeen);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            // eslint-disable-next-line no-extend-native -- Restore the counting hook even when the test fails.
            String.prototype.charCodeAt = charCodeAt;
          }),
        ),
      );
      yield* manager.close({ threadId: "thread-1" });

      expect(largeStringReads).toBeLessThan(2 * expected.length);
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe(expected);
      expect((yield* manager.open(openInput())).history.startsWith(expected)).toBe(true);
    }),
  );

  it.effect.each([
    {
      label: "subagent",
      threadId:
        "thread:provider:claudeAgent:native-thread:provider-thread%3Aprovider%3AclaudeAgent%3Anative-thread%3Apending%253Arun%253Athread%253A9175fb53-52d7-4d4d-9be7-25a76cf84b91%253Aordinal%253A7%3Aad899ae84c7a131b0",
    },
  ])("persists history for a $label thread id too long to encode into a filename", ({ threadId }) =>
    Effect.gen(function* () {
      const terminalId = "t".repeat(128);
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      yield* manager.open(openInput({ threadId }));
      yield* manager.open(openInput({ threadId, terminalId }));
      ptyAdapter.processes[0]!.emitData("default\n");
      ptyAdapter.processes[1]!.emitData("long\n");
      yield* manager.close({ threadId });

      expect((yield* manager.open(openInput({ threadId }))).history).toBe("default\n");
      expect((yield* manager.open(openInput({ threadId, terminalId }))).history).toBe("long\n");

      yield* manager.close({ threadId, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect("keeps a startup failure in the snapshot every later attachment receives", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      ptyAdapter.spawnFailures.push(new Error("forkpty(3) failed."));
      const startupFailure = {
        type: "snapshot",
        snapshot: {
          status: "error",
          error: expect.stringContaining("Failed to spawn PTY process"),
        },
      };
      const record = (events: TerminalAttachStreamEvent[]) => (event: TerminalAttachStreamEvent) =>
        Effect.sync(() => events.push(event));

      const creating: TerminalAttachStreamEvent[] = [];
      (yield* manager.attachStream(openInput(), record(creating)))();
      const resumed: TerminalAttachStreamEvent[] = [];
      (yield* manager.attachStream({ ...openInput(), resume: true }, record(resumed)))();
      const observed: TerminalAttachStreamEvent[] = [];
      (yield* manager.observeStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        record(observed),
      ))();
      expect([creating, resumed, observed]).toMatchObject([
        [startupFailure],
        [startupFailure],
        [startupFailure],
      ]);

      const restarted = yield* manager.open(openInput());
      expect(restarted.status).toBe("running");
      expect(restarted).not.toHaveProperty("error");
    }),
  );

  it.effect("retries with fallback shells when preferred shell spawn fails", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const missingShell =
        platform === "win32" ? "C:\\definitely\\missing-shell.exe" : "/definitely/missing-shell -l";
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => missingShell,
      });
      ptyAdapter.spawnFailures.push(new Error("posix_spawnp failed."));

      const snapshot = yield* manager.open(openInput());

      assert.equal(snapshot.status, "running");
      expect(ptyAdapter.spawnInputs.length).toBeGreaterThanOrEqual(2);
      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(
        platform === "win32" ? missingShell : "/definitely/missing-shell",
      );

      if (platform === "win32") {
        expect(
          ptyAdapter.spawnInputs.some(
            (input) =>
              input.shell === "pwsh.exe" ||
              input.shell === "powershell.exe" ||
              input.shell === "cmd.exe",
          ),
        ).toBe(true);
      } else {
        expect(
          ptyAdapter.spawnInputs
            .slice(1)
            .some((input) => input.shell !== "/definitely/missing-shell"),
        ).toBe(true);
      }
    }),
  );

  it.effect.each([
    { platform: "win32", shell: String.raw`C:\Program Files\Git\bin\bash.exe` },
  ] as const)("prefers the configured terminal shell on $platform: $shell", ({ platform, shell }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_TERMINAL_SHELL: ` ${shell} `, SHELL: "/bin/zsh" },
      }).pipe(Effect.provide(layerWithHostPlatform(platform)));

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(shell);
    }),
  );

  it.effect("preserves Windows Path casing when appending managed ACP binaries", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-terminal-acp-path-",
      });
      const installBin = path.join(
        cacheDir,
        "tools",
        "example-agent",
        "1.2.3",
        "windows-x86_64",
        "bin",
      );
      yield* fileSystem.makeDirectory(installBin, { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cacheDir, "acp-registry"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(cacheDir, "acp-registry", "registry.json"),
        encodeUnknownJson({
          version: "1.0.0",
          agents: [
            {
              id: "example-agent",
              name: "Example Agent",
              version: "1.2.3",
              description: "ACP Registry test agent",
              distribution: {
                binary: {
                  "windows-x86_64": {
                    archive: "https://registry.test/example-agent.zip",
                    cmd: "bin/example-agent.exe",
                  },
                },
              },
            },
          ],
        }),
      );
      const { manager, ptyAdapter } = yield* createManager(5, {
        managedBinaryCacheDir: cacheDir,
        managedBinaryToolsDir: path.join(cacheDir, "tools"),
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          Path: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(
        Effect.provide(
          Layer.merge(
            layerWithHostPlatform("win32"),
            Layer.succeed(HostProcess.Architecture, "x64"),
          ),
        ),
      );

      yield* manager.open(openInput());

      const spawnEnv = ptyAdapter.spawnInputs[0]?.env;
      expect(spawnEnv?.PATH).toBeUndefined();
      expect(spawnEnv?.Path).toBe(`C:\\Windows\\System32;${installBin}`);
    }),
  );

  it.effect("falls back to built-in PowerShell by absolute path on Windows", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      const { manager } = yield* createManager(5, {
        ptyAdapter,
        env: {
          T3CODE_TERMINAL_SHELL: "C:\\missing\\custom-shell.exe",
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          PATH: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      ptyAdapter.spawnFailures.push(
        new Error("spawn custom-shell.exe ENOENT"),
        new Error("spawn pwsh.exe ENOENT"),
      );

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual([
        "C:\\missing\\custom-shell.exe",
        "pwsh.exe",
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ]);
      expect(ptyAdapter.spawnInputs[1]?.args).toEqual(POWERSHELL_ARGS);
      expect(ptyAdapter.spawnInputs[2]?.args).toEqual(POWERSHELL_ARGS);
    }),
  );

<<<<<<< HEAD
  it.effect("closes an idle cmd fallback before rejecting its completion wrapper", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
        env: { SystemRoot: "C:\\Windows" },
        subprocessInspector: () =>
          Effect.succeed({
            hasRunningSubprocess: false,
            childCommand: null,
            processIds: [],
          }),
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      ptyAdapter.spawnFailures.push(
        new Error("spawn pwsh ENOENT"),
        new Error("spawn WindowsPowerShell ENOENT"),
        new Error("spawn powershell ENOENT"),
      );
      const runner = yield* ProjectSetupScriptRunner.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(TerminalManager.TerminalManager, manager),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(null),
            }),
            ServerSettings.layerTest(),
          ),
        ),
      );
      const error = yield* runner
        .runForThread({
          threadId: "thread-cmd-fallback",
          worktreePath: baseDir,
          project: {
            id: ProjectId.make("project-cmd-fallback"),
            workspaceRoot: baseDir,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "echo setup-ready",
                icon: "play",
                runOnWorktreeCreate: true,
              },
            ],
          },
          observeCompletion: {},
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("ProjectSetupScriptUnsupportedShellError");
      expect(ptyAdapter.spawnInputs.at(-1)?.shell).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(ptyAdapter.processes[0]?.writes).toEqual([]);
      expect(ptyAdapter.processes[0]?.killed).toBe(true);
    }),
  );

  it.effect("turns off fish terminal queries unless the user chose query-term", () =>
    Effect.gen(function* () {
      for (const [platform, env, runtimeEnv, expected] of [
        ["linux", {}, {}, { fish_features: "no-query-term" }],
        [
          "linux",
          { fish_features: "qmark-noglob" },
          {},
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "linux",
          { fish_features: "qmark-noglob,query-term" },
          {},
          { fish_features: "qmark-noglob,query-term" },
        ],
        [
          "linux",
          { fish_features: "qmark-noglob,no-query-term" },
          {},
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "linux",
          { fish_features: "query-term" },
          { fish_features: "qmark-noglob" },
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "qmark-noglob" },
          {},
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { Fish_Features: "qmark-noglob,query-term" },
          {},
          { Fish_Features: "qmark-noglob,query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
          {},
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { Fish_Features: "query-term" },
          { fish_features: "qmark-noglob" },
          { Fish_Features: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "no-query-term" },
          { fish_features: "qmark-noglob,query-term" },
          { FISH_FEATURES: "qmark-noglob,query-term" },
        ],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          env,
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput({ env: runtimeEnv }));
        const fishFeatures = Object.fromEntries(
          Object.entries(ptyAdapter.spawnInputs[0]!.env).filter(
            ([key]) => key.toLowerCase() === "fish_features",
          ),
        );
        expect.soft(fishFeatures, JSON.stringify({ platform, env, runtimeEnv })).toEqual(expected);
      }
    }),
  );

  it.effect.each([
    {
      platform: "linux",
      parentEnv: { TERM_PROGRAM: "Apple_Terminal", TERM_PROGRAM_VERSION: "455" },
      runtimeEnv: { TERM_PROGRAM: "", TERM_PROGRAM_VERSION: "custom-version" },
    },
    {
      platform: "win32",
      parentEnv: { term_program: "Apple_Terminal", Term_Program_Version: "455" },
      runtimeEnv: { Term_Program: "", term_program_version: "custom-version" },
    },
  ] as const)(
    "identifies as RuCode unless the terminal env overrides it on $platform",
    ({ platform, parentEnv, runtimeEnv }) =>
      Effect.gen(function* () {
        const originalEnv = { ...parentEnv };
        const env = Object.freeze(parentEnv);
        const { manager, ptyAdapter } = yield* createManager(5, { env }).pipe(
          Effect.provide(layerWithHostPlatform(platform)),
        );

        yield* manager.open(openInput());
        yield* manager.open(openInput({ terminalId: "override", env: runtimeEnv }));

        expect(ptyAdapter.spawnInputs).toHaveLength(2);
        for (const [index, expected] of [
          { TERM_PROGRAM: "t3code", TERM_PROGRAM_VERSION: packageJson.version },
          { TERM_PROGRAM: "", TERM_PROGRAM_VERSION: "custom-version" },
        ].entries()) {
          const spawnEnv = ptyAdapter.spawnInputs[index]!.env;
          for (const [key, value] of Object.entries(expected)) {
            expect
              .soft(
                Object.entries(spawnEnv)
                  .filter(([candidate]) => candidate.toUpperCase() === key)
                  .map(([, entryValue]) => entryValue),
                `${index === 0 ? "default" : "override"} ${key}`,
              )
              .toEqual([value]);
          }
        }
        expect(env).toEqual(originalEnv);
      }),
  );

||||||| 163c174803
  it.effect("closes an idle cmd fallback before rejecting its completion wrapper", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
        env: { SystemRoot: "C:\\Windows" },
        subprocessInspector: () =>
          Effect.succeed({
            hasRunningSubprocess: false,
            childCommand: null,
            processIds: [],
          }),
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      ptyAdapter.spawnFailures.push(
        new Error("spawn pwsh ENOENT"),
        new Error("spawn WindowsPowerShell ENOENT"),
        new Error("spawn powershell ENOENT"),
      );
      const runner = yield* ProjectSetupScriptRunner.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(TerminalManager.TerminalManager, manager),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(null),
            }),
            ServerSettings.layerTest(),
          ),
        ),
      );
      const error = yield* runner
        .runForThread({
          threadId: "thread-cmd-fallback",
          worktreePath: baseDir,
          project: {
            id: ProjectId.make("project-cmd-fallback"),
            workspaceRoot: baseDir,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "echo setup-ready",
                icon: "play",
                runOnWorktreeCreate: true,
              },
            ],
          },
          observeCompletion: {},
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("ProjectSetupScriptUnsupportedShellError");
      expect(ptyAdapter.spawnInputs.at(-1)?.shell).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(ptyAdapter.processes[0]?.writes).toEqual([]);
      expect(ptyAdapter.processes[0]?.killed).toBe(true);
    }),
  );

  it.effect("turns off fish terminal queries unless the user chose query-term", () =>
    Effect.gen(function* () {
      for (const [platform, env, runtimeEnv, expected] of [
        ["linux", {}, {}, { fish_features: "no-query-term" }],
        [
          "linux",
          { fish_features: "qmark-noglob" },
          {},
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "linux",
          { fish_features: "qmark-noglob,query-term" },
          {},
          { fish_features: "qmark-noglob,query-term" },
        ],
        [
          "linux",
          { fish_features: "qmark-noglob,no-query-term" },
          {},
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "linux",
          { fish_features: "query-term" },
          { fish_features: "qmark-noglob" },
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "qmark-noglob" },
          {},
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { Fish_Features: "qmark-noglob,query-term" },
          {},
          { Fish_Features: "qmark-noglob,query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
          {},
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { Fish_Features: "query-term" },
          { fish_features: "qmark-noglob" },
          { Fish_Features: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "no-query-term" },
          { fish_features: "qmark-noglob,query-term" },
          { FISH_FEATURES: "qmark-noglob,query-term" },
        ],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          env,
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput({ env: runtimeEnv }));
        const fishFeatures = Object.fromEntries(
          Object.entries(ptyAdapter.spawnInputs[0]!.env).filter(
            ([key]) => key.toLowerCase() === "fish_features",
          ),
        );
        expect.soft(fishFeatures, JSON.stringify({ platform, env, runtimeEnv })).toEqual(expected);
      }
    }),
  );

  it.effect.each([
    {
      platform: "linux",
      parentEnv: { TERM_PROGRAM: "Apple_Terminal", TERM_PROGRAM_VERSION: "455" },
      runtimeEnv: { TERM_PROGRAM: "", TERM_PROGRAM_VERSION: "custom-version" },
    },
    {
      platform: "win32",
      parentEnv: { term_program: "Apple_Terminal", Term_Program_Version: "455" },
      runtimeEnv: { Term_Program: "", term_program_version: "custom-version" },
    },
  ] as const)(
    "identifies as RuCode unless the terminal env overrides it on $platform",
    ({ platform, parentEnv, runtimeEnv }) =>
      Effect.gen(function* () {
        const originalEnv = { ...parentEnv };
        const env = Object.freeze(parentEnv);
        const { manager, ptyAdapter } = yield* createManager(5, { env }).pipe(
          Effect.provide(layerWithHostPlatform(platform)),
        );

        yield* manager.open(openInput());
        yield* manager.open(openInput({ terminalId: "override", env: runtimeEnv }));

        expect(ptyAdapter.spawnInputs).toHaveLength(2);
        for (const [index, expected] of [
          { TERM_PROGRAM: "t3code", TERM_PROGRAM_VERSION: packageJson.version },
          { TERM_PROGRAM: "", TERM_PROGRAM_VERSION: "custom-version" },
        ].entries()) {
          const spawnEnv = ptyAdapter.spawnInputs[index]!.env;
          for (const [key, value] of Object.entries(expected)) {
            expect
              .soft(
                Object.entries(spawnEnv)
                  .filter(([candidate]) => candidate.toUpperCase() === key)
                  .map(([, entryValue]) => entryValue),
                `${index === 0 ? "default" : "override"} ${key}`,
              )
              .toEqual([value]);
          }
        }
        expect(env).toEqual(originalEnv);
      }),
  );

=======
>>>>>>> 48308f146c
  it.effect("filters app runtime env variables from terminal sessions", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          PORT: "5173",
          T3CODE_PORT: "3773",
          T3CODE_THREAD_ID: "server-thread",
          VITE_DEV_SERVER_URL: "http://localhost:5173",
          TEST_TERMINAL_KEEP: "keep-me",
          TMUX: "/tmp/tmux-1000/default,1234,0",
          TMUX_PANE: "%3",
          ZELLIJ_SESSION_NAME: "work",
          ZELLIJ_CONFIG_DIR: "/home/user/.config/zellij",
        },
      });
      yield* manager.open(openInput());
      yield* manager.open(
        openInput({
          terminalId: "explicit",
          env: { TMUX_PANE: "%9", T3CODE_THREAD_ID: "client-thread" },
        }),
      );
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      expect(spawnInput.env.PORT).toBeUndefined();
      expect(spawnInput.env.T3CODE_PORT).toBeUndefined();
      expect(Object.keys(spawnInput.env).filter((key) => key.startsWith("T3CODE_"))).toEqual([
        "T3CODE_THREAD_ID",
      ]);
      expect(spawnInput.env.T3CODE_THREAD_ID).toBe("thread-1");
      expect(ptyAdapter.spawnInputs[1]?.env.T3CODE_THREAD_ID).toBe("thread-1");
      expect(spawnInput.env.VITE_DEV_SERVER_URL).toBeUndefined();
      expect(spawnInput.env.TEST_TERMINAL_KEEP).toBe("keep-me");
      expect(spawnInput.env.TMUX).toBeUndefined();
      expect(spawnInput.env.TMUX_PANE).toBeUndefined();
      expect(spawnInput.env.ZELLIJ_SESSION_NAME).toBeUndefined();
      expect(spawnInput.env.ZELLIJ_CONFIG_DIR).toBe("/home/user/.config/zellij");
      expect(ptyAdapter.spawnInputs[1]?.env.TMUX_PANE).toBe("%9");
    }),
  );

  it.effect("strips AppImage runtime env from terminal sessions", () =>
    Effect.gen(function* () {
      const appDir = "/tmp/.mount_T3Codeabc123";
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          APPIMAGE: "/home/user/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/user/T3-Code.AppImage",
          OWD: "/home/user/project",
          PATH: `${appDir}/usr/bin:${appDir}:/usr/local/bin:/usr/bin:/bin`,
          LD_LIBRARY_PATH: `${appDir}/usr/lib:/home/user/.local/lib`,
          XDG_DATA_DIRS: `${appDir}/usr/share:/usr/local/share:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
          TEST_TERMINAL_KEEP: "keep-me",
        },
      });
      yield* manager.open(openInput());
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      expect(spawnInput.env.APPIMAGE).toBeUndefined();
      expect(spawnInput.env.APPDIR).toBeUndefined();
      expect(spawnInput.env.ARGV0).toBeUndefined();
      expect(spawnInput.env.OWD).toBeUndefined();
      expect(spawnInput.env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
      expect(spawnInput.env.LD_LIBRARY_PATH).toBe("/home/user/.local/lib");
      expect(spawnInput.env.XDG_DATA_DIRS).toBe("/usr/local/share:/usr/share");
      expect(spawnInput.env.GSETTINGS_SCHEMA_DIR).toBeUndefined();
      expect(spawnInput.env.TEST_TERMINAL_KEEP).toBe("keep-me");
    }),
  );

  it.effect("resolves a provider instance environment before spawning", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_SECRET: "server-only" },
        resolveProviderInstanceEnvironment: (requestedId, env) =>
          Effect.succeed({
            env: {
              ...env,
              PROVIDER_SECRET: requestedId === providerInstanceId ? "secret-value" : "wrong",
              CODEX_HOME: "/accounts/codex-work",
            },
            unset: [],
          }),
      });

      const snapshot = yield* manager.open(
        openInput({ providerInstanceId, env: { CLIENT_FLAG: "1" } }),
      );

      expect(ptyAdapter.spawnInputs[0]?.env.PROVIDER_SECRET).toBe("secret-value");
      expect(ptyAdapter.spawnInputs[0]?.env.CODEX_HOME).toBe("/accounts/codex-work");
      expect(ptyAdapter.spawnInputs[0]?.env.CLIENT_FLAG).toBe("1");
      expect(ptyAdapter.spawnInputs[0]?.env.T3CODE_SECRET).toBeUndefined();
      expect(snapshot).not.toHaveProperty("env");
      expect(snapshot).not.toHaveProperty("providerInstanceId");
    }),
  );

  it.effect("keeps an inherited value out of a provider secret that did not resolve", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { OPENAI_API_KEY: "host-value", TEST_TERMINAL_KEEP: "keep-me" },
        resolveProviderInstanceEnvironment: (rawProviderInstanceId, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            deriveProviderInstanceConfigMap,
            serverSettings,
            path,
            rawProviderInstanceId,
            env,
          }),
      });

      yield* manager.open(openInput({ providerInstanceId: ProviderInstanceId.make("codex_work") }));

      expect(ptyAdapter.spawnInputs[0]?.env).not.toHaveProperty("OPENAI_API_KEY");
      expect(ptyAdapter.spawnInputs[0]?.env.TEST_TERMINAL_KEEP).toBe("keep-me");
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("codex_work")]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [
                {
                  name: "OPENAI_API_KEY",
                  value: {
                    provider: SecretProviderId.make("personal"),
                    reference: "op://Private/OpenAI/credential",
                  },
                  sensitive: true,
                },
              ],
            },
          },
        }),
      ),
    ),
  );

  it.effect("fails closed when a provider instance is missing", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("deleted_instance");
      const { manager, ptyAdapter } = yield* createManager(5, {
        resolveProviderInstanceEnvironment: (requestedId) =>
          Effect.fail(
            new TerminalProviderInstanceNotFoundError({
              providerInstanceId: ProviderInstanceId.make(requestedId),
            }),
          ),
      });

      const error = yield* manager.open(openInput({ providerInstanceId })).pipe(Effect.flip);

      assert.deepStrictEqual(
        error,
        new TerminalProviderInstanceNotFoundError({ providerInstanceId }),
      );
      expect(ptyAdapter.spawnInputs).toHaveLength(0);
    }),
  );

  it.effect.each([
    {
      name: "Codex home",
      driver: "codex",
      variable: "CODEX_HOME",
      config: { homePath: "/configured/codex" },
      expectedHome: "/configured/codex",
    },
    {
      name: "Claude home",
      driver: "claudeAgent",
      variable: "CLAUDE_CONFIG_DIR",
      config: { homePath: "/configured/claude" },
      expectedHome: "/configured/claude",
    },
  ])("prefers $name over the instance environment", ({ driver, variable, config, expectedHome }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const environment = yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
        deriveProviderInstanceConfigMap,
        serverSettings,
        path,
        rawProviderInstanceId: "configured_home",
        env: undefined,
      });

      expect(environment.env[variable]).toBe(path.resolve(expectedHome));
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("configured_home")]: {
              driver: ProviderDriverKind.make(driver),
              environment: [{ name: variable, value: "~/.environment-account", sensitive: false }],
              config,
            },
          },
        }),
      ),
    ),
  );

  it.effect(
    "keeps a running terminal when only the order of unset provider variables changes",
    () =>
      Effect.gen(function* () {
        const providerInstanceId = ProviderInstanceId.make("codex_work");
        let unset = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
        const { manager, ptyAdapter } = yield* createManager(5, {
          resolveProviderInstanceEnvironment: () => Effect.succeed({ env: {}, unset }),
        });

        yield* manager.open(openInput({ providerInstanceId }));
        unset = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
        yield* manager.open(openInput({ providerInstanceId }));

        expect(ptyAdapter.processes[0]?.killed).toBe(false);
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
      }),
  );

  it.effect("force-kills a closed terminal that ignores SIGTERM when the manager shuts down", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const { manager, ptyAdapter } = yield* createManager(5, {
        processKillGraceMs: 1_000,
      }).pipe(Effect.provideService(Scope.Scope, scope));
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const sigterm = yield* Deferred.make<void>();
      process.onKill = (signal) => {
        if (signal === "SIGTERM") Deferred.doneUnsafe(sigterm, Effect.void);
      };
      yield* manager.close({ threadId: "thread-1" });
      yield* Deferred.await(sigterm);

      const shutdown = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(shutdown);

      const platform = yield* HostProcess.Platform;
      expect(process.killSignals).toEqual(
        platform === "win32" ? ["SIGTERM", "SIGKILL"] : ["SIGHUP", "SIGTERM", "SIGKILL"],
      );
      expect(process.exitListenerCount).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("starts bash as a login shell on macOS and Windows", () =>
    Effect.gen(function* () {
      for (const [platform, shell, args] of [
        ["darwin", "/bin/bash", ["-l"]],
        ["darwin", "/opt/homebrew/bin/bash", ["-l"]],
        ["linux", "/bin/bash", undefined],
        ["win32", "C:\\Program Files\\Git\\bin\\bash.exe", ["--login", "-i"]],
        ["win32", "C:/Program Files/Git/bin/bash.exe", ["--login", "-i"]],
        ["darwin", "/bin/zsh", ["-o", "nopromptsp"]],
        ["linux", "/bin/zsh", ["-o", "nopromptsp"]],
        ["linux", "/opt/team\\zsh", undefined],
        ["win32", "pwsh.exe", POWERSHELL_ARGS],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => shell,
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput());
        expect.soft(ptyAdapter.spawnInputs[0]?.args, `${platform} ${shell}`).toEqual(args);
      }
    }),
  );

  it.effect("finishes shell startup when its creating attachment is cancelled", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const { manager } = yield* createManager(5, { ptyAdapter });
      const input = openInput();
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = gate;
      const consumer = yield* Stream.runDrain(
        terminalOutputStream(
          (listener, registerCleanup) => manager.attachStream(input, listener, registerCleanup),
          (listener, registerCleanup) => manager.resyncStream(input, listener, registerCleanup),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      const cancelled = yield* Fiber.interrupt(consumer).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(cancelled);

      const snapshots: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream(input, (event) =>
        Effect.sync(() => {
          snapshots.push(event);
        }),
      );
      stop();
      expect(snapshots).toMatchObject([
        { type: "snapshot", snapshot: { status: "running", pid: ptyAdapter.processes[0]?.pid } },
      ]);
      expect(ptyAdapter.processes).toHaveLength(1);
    }),
  );

  it.effect("resyncs bounded history and follows close/reopen across a stalled stream", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const historyByteLimit = 64 * 1024;
      const { manager } = yield* createManager(5, { ptyAdapter, historyByteLimit });
      const input = openInput();
      const pull = yield* Stream.toPull(
        terminalOutputStream(
          (listener, registerCleanup) => manager.attachStream(input, listener, registerCleanup),
          (listener, registerCleanup) => manager.resyncStream(input, listener, registerCleanup),
        ),
      );
      expect(yield* pull).toMatchObject([{ type: "snapshot", snapshot: { history: "" } }]);
      const process = ptyAdapter.processes[0]!;
      yield* publishPastOutputBudget(manager, process);

      const resumed = yield* pull;
      expect(resumed).toHaveLength(1);
      expect(resumed[0]?.type).toBe("snapshot");
      if (resumed[0]?.type !== "snapshot") throw new Error("Expected a recovery snapshot");
      expect(Buffer.byteLength(resumed[0].snapshot.history)).toBeLessThanOrEqual(historyByteLimit);
      expect(resumed[0].snapshot.history.endsWith("last\n")).toBe(true);
      process.emitData("after recovery\n");
      expect(yield* pull).toMatchObject([{ type: "output", data: "after recovery\n" }]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      yield* publishPastOutputBudget(manager, process);
      yield* manager.close(input);
      expect(yield* pull).toEqual([
        { type: "closed", threadId: input.threadId, terminalId: input.terminalId },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      yield* manager.open(input);
      expect(yield* pull).toMatchObject([
        { type: "snapshot", snapshot: { status: "running", pid: ptyAdapter.processes[1]!.pid } },
      ]);
      const reopenedProcess = ptyAdapter.processes[1]!;
      reopenedProcess.emitData("after reopen\n");
      expect(yield* pull).toMatchObject([{ type: "output", data: "after reopen\n" }]);

      yield* publishPastOutputBudget(manager, reopenedProcess);
      // Queue close/reopen ahead of recovery while another spawn owns the thread lock.
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = gate;
      const holder = yield* manager
        .open(openInput({ terminalId: "other" }))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      const closed = yield* manager.close(input).pipe(Effect.forkChild({ startImmediately: true }));
      const reopened = yield* manager
        .open(input)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const recovery = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      reopenedProcess.emitData("old session\n");
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(closed);
      yield* Fiber.join(reopened);

      const batch = yield* Fiber.join(recovery);
      expect(batch).toHaveLength(1);
      expect(batch[0]).toMatchObject({
        type: "snapshot",
        snapshot: { status: "running", pid: ptyAdapter.processes.at(-1)!.pid },
      });
      ptyAdapter.processes.at(-1)!.emitData("new session only\n");
      expect(yield* pull).toMatchObject([{ type: "output", data: "new session only\n" }]);
      expect(ptyAdapter.spawnInputs).toHaveLength(4);
    }),
  );

  it.effect("sends bounded attach streams only the history the client retains", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const maxHistoryBytes = 9;
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const published = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" && event.data === "yz\n"
          ? Deferred.succeed(published, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData("aaaa\nx名😀");
      process.emitData("yz\n");
      yield* Deferred.await(published);
      unsubscribe();

      const full = yield* Stream.toPull(manager.attachOutputStream(openInput(), "full"));
      const bounded = yield* Stream.toPull(
        manager.attachOutputStream({ ...openInput(), maxHistoryBytes }, "bounded"),
      );
      const expectRetained = Effect.fnUntraced(function* () {
        const [fullEvents, boundedEvents] = [yield* full, yield* bounded];
        const fullSnapshot = fullEvents.at(-1);
        if (fullSnapshot?.type !== "snapshot") throw new Error("Expected a full snapshot");
        expect(boundedEvents.at(-1)).toEqual({
          ...fullSnapshot,
          snapshot: {
            ...fullSnapshot.snapshot,
            history: retainedTerminalHistory(fullSnapshot.snapshot.history, maxHistoryBytes),
          },
        });
        return fullSnapshot.snapshot.history;
      });

      expect(yield* expectRetained()).toBe("aaaa\nx名😀yz\n");
      // The cap starts inside 名, so the tail begins at the next code point.
      expect(retainedTerminalHistory("aaaa\nx名😀yz\n", maxHistoryBytes)).toBe("😀yz\n");
      process.emitData("after\n");
      expect(yield* full).toEqual(yield* bounded);

      yield* publishPastOutputBudget(manager, process);
      expect(yield* expectRetained()).toMatch(/last\n$/);

      process.emitExit({ exitCode: 0, signal: 0 });
      expect(yield* full).toEqual(yield* bounded);
      yield* manager.attachStream({ ...openInput(), restartIfNotRunning: true }, () => Effect.void);
      yield* expectRetained();
    }),
  );

  it.effect("observes terminal history and live output without changing the process", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const opened = yield* manager.open(openInput({ env: { OBSERVER_TEST: "original" } }));
      const process = ptyAdapter.processes[0]!;
      const historyReceived = yield* Deferred.make<void>();
      const unsubscribeHistory = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(historyReceived, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData("existing history\n");
      yield* Deferred.await(historyReceived);
      unsubscribeHistory();

      const observed = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const liveReceived = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.observeStream(
        { threadId: opened.threadId, terminalId: opened.terminalId },
        (event) =>
          Ref.update(observed, (events) => [...events, event]).pipe(
            Effect.andThen(
              event.type === "output"
                ? Deferred.succeed(liveReceived, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          ),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      process.emitData("live output\n");
      yield* Deferred.await(liveReceived);

      expect(yield* Ref.get(observed)).toMatchObject([
        {
          type: "snapshot",
          snapshot: {
            cwd: opened.cwd,
            worktreePath: opened.worktreePath,
            pid: opened.pid,
            history: "existing history\n",
          },
        },
        { type: "output", data: "live output\n" },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(ptyAdapter.spawnInputs[0]?.env.OBSERVER_TEST).toBe("original");
      expect(process.resizeCalls).toEqual([]);
      expect(process.writes).toEqual([]);
      expect(process.killSignals).toEqual([]);
    }),
  );

  it.effect("observes exited terminals without restarting and rejects missing sessions", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const missingEvents: TerminalAttachStreamEvent[] = [];
      const missing = yield* manager
        .observeStream({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID }, (event) =>
          Effect.sync(() => {
            missingEvents.push(event);
          }),
        )
        .pipe(Effect.flip);
      expect(missing._tag).toBe("TerminalSessionLookupError");
      expect(ptyAdapter.spawnInputs).toEqual([]);

      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const exited = yield* Deferred.make<void>();
      const unsubscribeExit = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitExit({ exitCode: 7, signal: 0 });
      yield* Deferred.await(exited);
      unsubscribeExit();

      const events: TerminalAttachStreamEvent[] = [];
      const unsubscribe = yield* manager.observeStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      );
      unsubscribe();
      expect(events).toMatchObject([
        { type: "snapshot", snapshot: { status: "exited", exitCode: 7, pid: null } },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(process.resizeCalls).toEqual([]);
      expect(process.writes).toEqual([]);
      expect(process.killSignals).toEqual([]);
      expect(missingEvents).toEqual([]);
    }),
  );

<<<<<<< HEAD
  it.effect("detaches every live terminal without a signal when a persistent host shuts down", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const managerScope = yield* Scope.make();
      const sessionHost = new FakeSessionHost({ persistent: true });
      const { manager, logsDir } = yield* createManager(5, { sessionHost, managerScope });
      yield* manager.open(openInput());
      yield* manager.open(openInput({ terminalId: "term-2" }));
      const output = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(output, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      sessionHost.spawns[0]!.process.emitData("before shutdown\n");
      yield* Deferred.await(output);
      unsubscribe();

      yield* Scope.close(managerScope, Exit.void);

      expect(
        sessionHost.spawns.map(({ process }) => ({
          detached: process.detachCount,
          signals: process.killSignals,
        })),
      ).toEqual([
        { detached: 1, signals: [] },
        { detached: 1, signals: [] },
      ]);
      expect(yield* fs.readFileString(yield* historyLogPath(logsDir))).toBe("before shutdown\n");
    }),
  );

  it.effect(
    "hangs up, terminates, then kills a live terminal when an in-process host shuts down",
    () =>
      Effect.gen(function* () {
        const managerScope = yield* Scope.make();
        const { manager, ptyAdapter } = yield* createManager(5, {
          processKillGraceMs: 1_000,
          managerScope,
        });
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        const sigterm = yield* Deferred.make<void>();
        process.onKill = (signal) => {
          if (signal === "SIGTERM") Deferred.doneUnsafe(sigterm, Effect.void);
        };

        const shutdown = yield* Scope.close(managerScope, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(sigterm);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(shutdown);

        const platform = yield* HostProcess.Platform;
        expect(process.killSignals).toEqual(
          platform === "win32" ? ["SIGTERM", "SIGKILL"] : ["SIGHUP", "SIGTERM", "SIGKILL"],
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("answers open and observe only after adopting the host's live terminals", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const adopted = adoptedTerminal({ pid: 4242 });
      const sessionHost = new FakeSessionHost({
        adoptAll: Deferred.await(release).pipe(Effect.as([adopted.session])),
      });
      const { manager, ptyAdapter } = yield* createManager(5, { sessionHost });
      const observed = yield* Deferred.make<TerminalAttachStreamEvent>();
      const observing = yield* manager
        .observeStream({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID }, (event) =>
          Deferred.succeed(observed, event).pipe(Effect.asVoid),
        )
        .pipe(Effect.forkChild);
      const opening = yield* manager.open(openInput()).pipe(Effect.forkChild);

      yield* Deferred.succeed(release, undefined);

      (yield* Fiber.join(observing))();
      expect(yield* Deferred.await(observed)).toMatchObject({
        type: "snapshot",
        snapshot: { pid: 4242, status: "running" },
      });
      expect(yield* Fiber.join(opening)).toMatchObject({ pid: 4242, status: "running" });
      expect(sessionHost.spawns).toEqual([]);
      expect(ptyAdapter.spawnInputs).toEqual([]);
      expect(adopted.process.killSignals).toEqual([]);
    }),
  );

  it.effect("lists terminals and answers settle checks only after adopting the host's shells", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const busy = adoptedTerminal({ pid: 4301 });
      const { manager } = yield* createManager(5, {
        sessionHost: new FakeSessionHost({
          adoptAll: Deferred.await(release).pipe(Effect.as([busy.session])),
        }),
        processTable: Effect.succeed([
          { pid: 4301, ppid: 1, name: "zsh" },
          { pid: 500, ppid: 4301, name: "node" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      const listing = yield* manager.listMetadata.pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      const checking = yield* manager
        .hasActiveSubprocess({ threadId: "thread-1" })
        .pipe(Effect.forkScoped({ startImmediately: true }));

      yield* Deferred.succeed(release, undefined);

      expect(yield* Fiber.join(listing)).toMatchObject([
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, pid: 4301, status: "running" },
      ]);
      expect(yield* Fiber.join(checking)).toBe(true);
      expect(busy.process.killed).toBe(false);
    }),
  );

  it.effect(
    "resumes an adopted terminal with its saved history and backlog and streams new output",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const adopted = adoptedTerminal({ pid: 4242, backlog: "while\u001b[6n away\n" });
        const sessionHost = new FakeSessionHost({ adoptAll: Effect.succeed([adopted.session]) });
        const { manager, ptyAdapter, logsDir } = yield* createManager(5, {
          sessionHost,
          initialHistory: "before restart\n",
        });
        const events: TerminalAttachStreamEvent[] = [];
        const output = yield* Deferred.make<void>();
        const stop = yield* manager.attachStream(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, resume: true },
          (event) =>
            Effect.sync(() => events.push(event)).pipe(
              Effect.andThen(
                event.type === "output" ? Deferred.succeed(output, undefined) : Effect.void,
              ),
            ),
        );
        yield* Effect.addFinalizer(() => Effect.sync(stop));

        expect(events).toMatchObject([
          {
            type: "snapshot",
            snapshot: {
              pid: 4242,
              status: "running",
              history: "before restart\nwhile away\n",
            },
          },
        ]);
        expect(yield* fs.readFileString(yield* historyLogPath(logsDir))).toBe(
          "before restart\nwhile away\n",
        );
        adopted.process.emitData("after\n");
        yield* Deferred.await(output);
        expect(events[1]).toMatchObject({ type: "output", data: "after\n" });
        expect(sessionHost.spawns).toEqual([]);
        expect(ptyAdapter.spawnInputs).toEqual([]);
      }),
  );

  it.effect("polls an adopted terminal for running commands and registers its processes", () =>
    Effect.gen(function* () {
      const adopted = adoptedTerminal({ pid: 4242 });
      const registered: Array<ReadonlyArray<number>> = [];
      const { manager } = yield* createManager(5, {
        sessionHost: new FakeSessionHost({ adoptAll: Effect.succeed([adopted.session]) }),
        subprocessPollIntervalMs: 1_000,
        processTable: Effect.succeed([
          { pid: 4242, ppid: 1, name: "zsh" },
          { pid: 500, ppid: 4242, name: "node" },
        ]),
        registerTerminalProcesses: ({ processIds }) =>
          Effect.sync(() => {
            registered.push(processIds);
          }),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      const activity = yield* Deferred.make<TerminalEvent>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "activity"
          ? Deferred.succeed(activity, event).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      (yield* manager.observeStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        () => Effect.void,
      ))();

      yield* TestClock.adjust("1 second");

      expect(yield* Deferred.await(activity)).toMatchObject({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        hasRunningSubprocess: true,
        label: "node",
      });
      expect(registered).toContainEqual([4242, 500]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("exposes an adopted terminal that already exited with its exit code", () =>
    Effect.gen(function* () {
      const adopted = adoptedTerminal({ pid: 4242, exit: { exitCode: 3, signal: null } });
      const sessionHost = new FakeSessionHost({ adoptAll: Effect.succeed([adopted.session]) });
      const { manager, ptyAdapter } = yield* createManager(5, { sessionHost });
      const events: TerminalAttachStreamEvent[] = [];

      (yield* manager.observeStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        (event) => Effect.sync(() => events.push(event)),
      ))();

      expect(events).toMatchObject([
        {
          type: "snapshot",
          snapshot: { status: "exited", exitCode: 3, exitSignal: null, pid: null },
        },
      ]);
      expect(sessionHost.spawns).toEqual([]);
      expect(ptyAdapter.spawnInputs).toEqual([]);
    }),
  );

  it.effect("closes only the adopted shells idle at a prompt when their thread settles", () =>
    Effect.gen(function* () {
      const idle = adoptedTerminal({ pid: 4300, terminalId: "idle" });
      const busy = adoptedTerminal({ pid: 4301, terminalId: "busy" });
      const { manager } = yield* createManager(5, {
        sessionHost: new FakeSessionHost({
          adoptAll: Effect.succeed([idle.session, busy.session]),
        }),
        processTable: Effect.succeed([
          { pid: 4300, ppid: 1, name: "zsh" },
          { pid: 4301, ppid: 1, name: "zsh" },
          { pid: 500, ppid: 4301, name: "node" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));

      yield* manager.closeOnSettle({ threadId: "thread-1" });

      expect(idle.process.killSignals.slice(0, 2)).toEqual(["SIGHUP", "SIGTERM"]);
      expect(busy.process.killed).toBe(false);
      expect([idle.process.detachCount, busy.process.detachCount]).toEqual([0, 0]);
    }),
  );

  it.effect("keeps an adopted shell for the same launch context and restarts it for another", () =>
    Effect.gen(function* () {
      const adopted = adoptedTerminal({
        pid: 4242,
        launch: { shell: "/bin/bash", runtimeEnv: { B: "2", A: "1" } },
      });
      const sessionHost = new FakeSessionHost({ adoptAll: Effect.succeed([adopted.session]) });
      const { manager, baseDir } = yield* createManager(5, {
        sessionHost,
        shellResolver: () => "/bin/bash",
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));

      const kept = yield* manager.open(openInput({ env: { A: "1", B: "2" } }));

      expect(kept).toMatchObject({ pid: 4242, status: "running" });
      expect(adopted.process.killed).toBe(false);
      expect(sessionHost.spawns).toEqual([]);

      const restarted = yield* manager.open(openInput({ cwd: baseDir }));

      expect(adopted.process.killSignals.slice(0, 2)).toEqual(["SIGHUP", "SIGTERM"]);
      expect(restarted).toMatchObject({ pid: 7000, status: "running", cwd: baseDir });
      expect(sessionHost.spawns.map(({ key, launch }) => ({ key, launch }))).toEqual([
        {
          key: { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
          launch: {
            cwd: baseDir,
            worktreePath: null,
            shell: "/bin/bash",
            runtimeEnv: null,
            stopOnSettle: false,
            cols: 100,
            rows: 24,
          },
        },
      ]);
    }),
  );

  it.effect("kills an adopted terminal through its host when the user closes or deletes it", () =>
    Effect.gen(function* () {
      const closed = adoptedTerminal({ pid: 4300, terminalId: "closed" });
      const deleted = adoptedTerminal({ pid: 4301, terminalId: "deleted" });
      const { manager, getEvents } = yield* createManager(5, {
        sessionHost: new FakeSessionHost({
          adoptAll: Effect.succeed([closed.session, deleted.session]),
        }),
      });

      yield* manager.close({ threadId: "thread-1", terminalId: "closed" });
      yield* manager.close({ threadId: "thread-1", terminalId: "deleted", deleteHistory: true });

      const hangUp = (yield* HostProcess.Platform) === "win32" ? [] : ["SIGHUP"];
      expect(closed.process.killSignals.slice(0, hangUp.length + 1)).toEqual([
        ...hangUp,
        "SIGTERM",
      ]);
      expect(deleted.process.killSignals.slice(0, hangUp.length + 1)).toEqual([
        ...hangUp,
        "SIGTERM",
      ]);
      expect([closed.process.detachCount, deleted.process.detachCount]).toEqual([0, 0]);
      expect(
        (yield* getEvents)
          .filter((event) => event.type === "closed")
          .map((event) => event.terminalId),
      ).toEqual(["closed", "deleted"]);
    }),
  );

  it.effect("serves open and attach as if nothing was adopted when adoption fails", () =>
    Effect.gen(function* () {
      const sessionHost = new FakeSessionHost({
        adoptAll: Effect.die(new Error("terminal host unreachable")),
      });
      const { manager } = yield* createManager(5, { sessionHost });

      const opened = yield* manager.open(openInput());
      const missing = yield* manager
        .attachStream(
          { threadId: "thread-1", terminalId: "never-opened", resume: true },
          () => Effect.void,
        )
        .pipe(Effect.flip);

      expect(opened).toMatchObject({ pid: 7000, status: "running" });
      expect(sessionHost.spawns).toHaveLength(1);
      expect(missing._tag).toBe("TerminalSessionLookupError");
    }),
  );

  const threadKey = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
  const restoreNoticeFor = (line: string) =>
    `\r\n[terminal] Restored after a restart. Press any key to rerun: ${line}  (Ctrl+C skips)\r\n`;
  const writeInput = (data: string, reply?: boolean) => ({
    ...threadKey,
    data,
    ...(reply === undefined ? {} : { reply }),
  });

  // The shell is the host's first spawn (pid 7000); the foreground job is pid 4242.
  const SHELL_PID = 7000;
  const JOB_PID = 4242;
  const retitledJobArgv = ["node: worker"];
  const createRecordingFixture = (
    foregroundGroup: number = JOB_PID,
    jobArgv: ReadonlyArray<string> = ["node", "/app/server.js", "--name", "my app"],
  ) =>
    Effect.gen(function* () {
      const busy = { value: false, label: "node" };
      const polls = yield* Queue.unbounded<boolean>();
      const sessionHost = new FakeSessionHost();
      const fixture = yield* createManager(5, {
        sessionHost,
        subprocessPollIntervalMs: 1_000,
        subprocessInspector: () =>
          Effect.sync(() => {
            Queue.offerUnsafe(polls, busy.value);
            return {
              hasRunningSubprocess: busy.value,
              childCommand: busy.value ? busy.label : null,
              processIds: [],
            };
          }),
        foregroundProcessGroup: () => Effect.succeed(foregroundGroup),
        foregroundCommandSources: procSources({
          [SHELL_PID]: { argv: ["-zsh"], cwd: "/work/app", exe: "/usr/bin/zsh" },
          [JOB_PID]: {
            argv: jobArgv,
            cwd: "/work/app/sub",
            exe: "/usr/bin/node",
          },
        }),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* fixture.manager.open(openInput());
      // One poll tick, after which the inspector has read `busy` for that tick.
      const tick = TestClock.adjust("1 second").pipe(Effect.andThen(Queue.take(polls)));
      return { ...fixture, sessionHost, busy, tick };
    });

  const jobCommand = { line: "node /app/server.js --name 'my app'", cwd: "/work/app/sub" };

  it.effect.each([" npm run dev", "a", "echo  a  &&  echo b "])(
    "records the whole line %j and the shell's directory when the shell starts a subprocess",
    (line) =>
      Effect.gen(function* () {
        const { manager, sessionHost, busy, tick } = yield* createRecordingFixture(
          JOB_PID,
          retitledJobArgv,
        );
        yield* manager.write(writeInput(`${line}\r`));
        busy.value = true;
        yield* tick;
        yield* sessionHost.awaitCommands(1);

        expect(sessionHost.commands).toEqual([
          { key: threadKey, command: { line, cwd: "/work/app" } },
        ]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { label: "single characters", writes: ["l", "s", "\r"] },
    { label: "a line followed by another keystroke", writes: [" echo hi\r", "x"] },
    { label: "a line followed by a lone Enter", writes: [" echo hi\r", "\r"] },
    { label: "a multi-line paste", writes: ["a\rb\r"] },
    { label: "a line with an escape sequence", writes: ["ls\u001b[A\r"] },
    { label: "a line ended by a line feed", writes: ["echo hi\n"] },
    { label: "a line with no terminator", writes: ["echo hi"] },
  ])("records the foreground argv after typed input: $label", ({ writes }) =>
    Effect.gen(function* () {
      const { manager, sessionHost, busy, tick } = yield* createRecordingFixture();
      for (const data of writes) yield* manager.write(writeInput(data));
      busy.value = true;
      yield* tick;
      yield* sessionHost.awaitCommands(1);

      expect(sessionHost.commands).toEqual([{ key: threadKey, command: jobCommand }]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("records the foreground argv, not the pasted text, after a split paste of a line", () =>
    Effect.gen(function* () {
      const { manager, sessionHost, busy, tick } = yield* createRecordingFixture();
      yield* manager.write({ ...threadKey, data: "echo hi\r", plainWrite: "start" }, "paste");
      yield* manager.write({ ...threadKey, data: "", plainWrite: "end" }, "paste");
      busy.value = true;
      yield* tick;
      yield* sessionHost.awaitCommands(1);

      expect(sessionHost.commands).toEqual([{ key: threadKey, command: jobCommand }]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("records nothing for a retitled foreground process after typed input", () =>
    Effect.gen(function* () {
      const { manager, sessionHost, busy, tick } = yield* createRecordingFixture(
        JOB_PID,
        retitledJobArgv,
      );
      yield* manager.write(writeInput("node /app/server.js"));
      yield* manager.write(writeInput("\r"));
      busy.value = true;
      yield* tick;
      yield* sessionHost.awaitCommands(1);

      expect(sessionHost.commands).toEqual([{ key: threadKey, command: null }]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a script line across a terminal reply written before the subprocess", () =>
    Effect.gen(function* () {
      const { manager, sessionHost, busy, tick } = yield* createRecordingFixture();
      yield* manager.write(writeInput(" npm test\r"));
      yield* manager.write(writeInput("\u001b[?1;2c", true));
      busy.value = true;
      yield* tick;
      yield* sessionHost.awaitCommands(1);

      expect(sessionHost.commands[0]?.command).toEqual({ line: " npm test", cwd: "/work/app" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "records once per transition, not per label change, and clears when the prompt returns",
    () =>
      Effect.gen(function* () {
        const { manager, sessionHost, busy, tick } = yield* createRecordingFixture();
        yield* manager.write(writeInput("x"));
        busy.value = true;
        yield* tick;
        busy.label = "vite";
        yield* tick;
        busy.value = false;
        yield* tick;
        yield* sessionHost.awaitCommands(2);

        expect(sessionHost.commands).toEqual([
          { key: threadKey, command: jobCommand },
          { key: threadKey, command: null },
        ]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("records nothing for a background job that leaves the shell in the foreground", () =>
    Effect.gen(function* () {
      const { manager, sessionHost, busy, tick } = yield* createRecordingFixture(SHELL_PID);
      yield* manager.write(writeInput("x"));
      busy.value = true;
      yield* tick;
      yield* sessionHost.awaitCommands(1);

      expect(sessionHost.commands).toEqual([{ key: threadKey, command: null }]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  const createRestoreFixture = (
    restorable?: RestorableTerminalCommand,
    initialHistory = "saved output\n",
    terminalId = DEFAULT_TERMINAL_ID,
  ) =>
    Effect.gen(function* () {
      const sessionHost = new FakeSessionHost(
        restorable ? { restorable: { key: threadKey, command: restorable } } : {},
      );
      const fixture = yield* createManager(5, { sessionHost, initialHistory });
      const noticed = yield* Deferred.make<void>();
      const unsubscribe = yield* fixture.manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(noticed, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* fixture.manager.open(openInput({ terminalId }));
      return { ...fixture, sessionHost, noticed, shell: sessionHost.spawns[0]!.process };
    });

  it.effect.each(["saved output\n", ""])(
    "shows the restore line after saved history %j",
    (initialHistory) =>
      Effect.gen(function* () {
        const { manager, getEvents, noticed } = yield* createRestoreFixture(
          { line: "npm run dev", cwd: "/other/dir" },
          initialHistory,
        );
        yield* Deferred.await(noticed);

        const outputs = (yield* getEvents).flatMap((event) =>
          event.type === "output" ? [event.data] : [],
        );
        expect(outputs).toEqual([restoreNoticeFor("npm run dev")]);
        const { history } = yield* manager.open(openInput());
        expect(history).toBe(initialHistory + restoreNoticeFor("npm run dev"));
      }),
  );

  it.effect("reruns the command from its directory on the next key, without sending the key", () =>
    Effect.gen(function* () {
      const { manager, noticed, shell } = yield* createRestoreFixture({
        line: "npm run dev",
        cwd: "/other/dir",
      });
      yield* Deferred.await(noticed);

      yield* manager.write(writeInput("x"));
      expect(shell.writes).toEqual(["cd -- '/other/dir' && npm run dev\r"]);

      yield* manager.write(writeInput("y"));
      expect(shell.writes).toEqual(["cd -- '/other/dir' && npm run dev\r", "y"]);
    }),
  );

  it.effect("quotes a single quote in the directory it changes to", () =>
    Effect.gen(function* () {
      const { manager, noticed, shell } = yield* createRestoreFixture({
        line: "make",
        cwd: "/it's here",
      });
      yield* Deferred.await(noticed);

      yield* manager.write(writeInput("x"));

      expect(shell.writes).toEqual([`cd -- '/it'\\''s here' && make\r`]);
    }),
  );

  it.effect("reruns without a cd when the command's directory is the terminal's", () =>
    Effect.gen(function* () {
      const { manager, noticed, shell } = yield* createRestoreFixture({
        line: "npm run dev",
        cwd: process.cwd(),
      });
      yield* Deferred.await(noticed);

      yield* manager.write(writeInput("\r"));

      expect(shell.writes).toEqual(["npm run dev\r"]);
    }),
  );

  it.effect("passes a submitted script through and disarms the restore prompt", () =>
    Effect.gen(function* () {
      const { manager, noticed, shell } = yield* createRestoreFixture({
        line: "npm run dev",
        cwd: "/other/dir",
      });
      yield* Deferred.await(noticed);

      yield* manager.write(writeInput("echo hi\r"));
      expect(shell.writes).toEqual(["echo hi\r"]);

      yield* manager.write(writeInput("\r"));
      expect(shell.writes).toEqual(["echo hi\r", "\r"]);
    }),
  );

  it.effect("passes a split paste through unchanged and disarms the restore prompt", () =>
    Effect.gen(function* () {
      const { manager, noticed, shell } = yield* createRestoreFixture({
        line: "npm run dev",
        cwd: "/other/dir",
      });
      yield* Deferred.await(noticed);

      yield* manager.write({ ...threadKey, data: "first", plainWrite: "start" }, "paste");
      yield* manager.write({ ...threadKey, data: "last", plainWrite: "end" }, "paste");
      expect(shell.writes).toEqual(["first", "last"]);

      yield* manager.write(writeInput("x"));
      expect(shell.writes).toEqual(["first", "last", "x"]);
    }),
  );

  it.effect("skips the rerun on Ctrl+C and passes later keys through", () =>
    Effect.gen(function* () {
      const { manager, noticed, shell } = yield* createRestoreFixture({
        line: "npm run dev",
        cwd: "/other/dir",
      });
      yield* Deferred.await(noticed);

      yield* manager.write(writeInput("\u0003"));
      expect(shell.writes).toEqual([]);

      yield* manager.write(writeInput("a"));
      expect(shell.writes).toEqual(["a"]);
    }),
  );

  it.effect("keeps waiting through terminal replies, resizes and client attachments", () =>
    Effect.gen(function* () {
      const { manager, noticed, shell } = yield* createRestoreFixture({
        line: "npm run dev",
        cwd: "/other/dir",
      });
      yield* Deferred.await(noticed);

      yield* manager.write(writeInput("\u001b[?1;2c", true));
      yield* manager.resize({ ...threadKey, cols: 120, rows: 30 });
      const detach = yield* manager.attachStream(openInput(), () => Effect.void);
      yield* Effect.addFinalizer(() => Effect.sync(detach));
      expect(shell.writes).toEqual(["\u001b[?1;2c"]);

      yield* manager.write(writeInput("x"));
      expect(shell.writes).toEqual(["\u001b[?1;2c", "cd -- '/other/dir' && npm run dev\r"]);
    }),
  );

  it.effect("does not restore a command recorded for another terminal", () =>
    Effect.gen(function* () {
      const terminalId = "other-terminal";
      const { manager, shell } = yield* createRestoreFixture(
        { line: "npm run dev", cwd: "/other/dir" },
        "",
        terminalId,
      );

      yield* manager.write({ ...writeInput("x"), terminalId });

      expect(shell.writes).toEqual(["x"]);
      expect((yield* manager.open(openInput({ terminalId }))).history).toBe("");
    }),
  );

  it.effect("shows only the saved history and passes keys through with nothing to restore", () =>
    Effect.gen(function* () {
      const { manager, getEvents, shell } = yield* createRestoreFixture();

      yield* manager.write(writeInput("x"));

      expect(shell.writes).toEqual(["x"]);
      expect((yield* getEvents).some((event) => event.type === "output")).toBe(false);
      const { history } = yield* manager.open(openInput());
      expect(history).not.toContain("Restored after a restart");
      expect(history.startsWith("saved output")).toBe(true);
    }),
||||||| 163c174803
=======
  it.effect("clips read-only observe snapshots to maxHistoryBytes while keeping full history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const opened = yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const done = yield* Deferred.make<void>();
      const unsub = yield* manager.subscribe((event) =>
        event.type === "output" && event.data.includes("END")
          ? Deferred.succeed(done, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData(`${"a".repeat(200)}END`);
      yield* Deferred.await(done);
      unsub();

      const observed: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.observeStream(
        {
          threadId: opened.threadId,
          terminalId: opened.terminalId,
          maxHistoryBytes: 16,
          supportsSnapshotSequenceState: true,
        },
        (event) =>
          Effect.sync(() => {
            observed.push(event);
          }),
      );
      stop();

      expect(observed).toMatchObject([
        {
          type: "snapshot",
          snapshot: {
            history: `${"a".repeat(13)}END`,
          },
        },
      ]);
      const full: TerminalAttachStreamEvent[] = [];
      const stopFull = yield* manager.observeStream(
        { threadId: opened.threadId, terminalId: opened.terminalId },
        (event) =>
          Effect.sync(() => {
            full.push(event);
          }),
      );
      stopFull();
      expect(full).toMatchObject([
        {
          type: "snapshot",
          snapshot: {
            history: `${"a".repeat(200)}END`,
          },
        },
      ]);
    }),
  );

  it.effect("drains pending saves of evicted terminals before thread-wide history erase", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, { maxRetainedInactiveSessions: 0 });
      yield* manager.open(openInput({ terminalId: "term-evicted" }));
      const firstProcess = ptyAdapter.processes[0]!;
      const outputSeen = yield* Deferred.make<void>();
      const unsub = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(outputSeen, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      firstProcess.emitData("stale-secret");
      yield* Deferred.await(outputSeen);
      unsub();

      const exited = yield* Deferred.make<void>();
      const unsubExit = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      firstProcess.emitExit({ exitCode: 0, signal: 0 });
      yield* Deferred.await(exited);
      unsubExit();

      // Opening another thread's terminal evicts the exited session while its debounced save is pending.
      yield* manager.open(openInput({ threadId: "thread-other", terminalId: "term-other" }));

      // Close thread-1 with deleteHistory; the evicted terminal's pending save must drain before erase.
      yield* manager.close({ threadId: "thread-1", deleteHistory: true });

      // Reopening term-evicted must not resurrect erased text.
      const reopened = yield* manager.open(openInput({ terminalId: "term-evicted" }));
      expect(reopened.history).toBe("");
    }),
  );

  it.effect(
    "keeps persisting terminal output when close is interrupted before removing the session",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        const oldSeen = yield* Deferred.make<void>();
        const unsubOld = yield* manager.subscribe((event) =>
          event.type === "output" && event.data.includes("OLD")
            ? Deferred.succeed(oldSeen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        process.emitData("OLD");
        yield* Deferred.await(oldSeen);
        unsubOld();

        {
          const originalModify = vi.mocked(SynchronizedRef.modify).getMockImplementation()!;
          // closeSession removes the session itself. Earlier updates run in stopProcess and its helpers.
          using _interruptRemoval = vi
            .spyOn(SynchronizedRef, "modify")
            .mockImplementation((ref, f) =>
              Effect.flatMap(Effect.option(Effect.currentSpan), (span) =>
                Option.getOrUndefined(span)?.name === "terminal.closeSession"
                  ? Effect.interrupt
                  : originalModify(ref, f),
              ),
            );
          const closed = yield* Effect.exit(
            manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID }),
          );
          expect(Exit.hasInterrupts(closed)).toBe(true);
        }

        // The session is still registered as exited, so reopening reuses its history with a new PTY.
        yield* manager.open(openInput());
        const reopenedProcess = ptyAdapter.processes[1]!;
        const newSeen = yield* Deferred.make<void>();
        const unsubNew = yield* manager.subscribe((event) =>
          event.type === "output" && event.data.includes("NEW")
            ? Deferred.succeed(newSeen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        reopenedProcess.emitData("NEW");
        yield* Deferred.await(newSeen);
        unsubNew();

        yield* manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });
        const reopened = yield* manager.open(openInput());
        expect(reopened.history).toBe("NEW");
      }),
  );

  // Native mobile terminals answer queries with ordinary writes, not marked replies.
  it.effect("does not resend a query another viewer answered with an unmarked write", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      yield* manager.open(input);
      const process = ptyAdapter.processes[0]!;
      const query = "\u001b]11;?\u001b\\";
      const emitAndWait = Effect.fnUntraced(function* (data: string) {
        const seen = yield* Deferred.make<void>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output" && event.data === data
            ? Deferred.succeed(seen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        process.emitData(data);
        yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
      });
      const pullUntil = Effect.fnUntraced(function* <E>(
        pull: Effect.Effect<ReadonlyArray<TerminalAttachStreamEvent>, E>,
        done: (event: TerminalAttachStreamEvent) => boolean,
      ) {
        const events: TerminalAttachStreamEvent[] = [];
        while (!events.some(done)) events.push(...(yield* pull));
        return events;
      });
      const output = (text: string) => (event: TerminalAttachStreamEvent) =>
        event.type === "output" && event.data.includes(text);

      const mobile = yield* Stream.toPull(manager.attachOutputStream(input, "mobile"));
      const web = yield* Stream.toPull(
        manager.attachOutputStream({ ...input, maxHistoryBytes: 1024 }, "web"),
      );
      const snapshot = (event: TerminalAttachStreamEvent) => event.type === "snapshot";
      yield* pullUntil(mobile, snapshot);
      yield* pullUntil(web, snapshot);
      yield* emitAndWait("hello\n");
      yield* pullUntil(mobile, output("hello"));
      yield* pullUntil(web, output("hello"));

      yield* emitAndWait(query);
      yield* pullUntil(mobile, output(query));
      yield* manager.write(
        {
          threadId: input.threadId,
          terminalId: input.terminalId,
          data: "\u001b]11;rgb:0/0/0\u001b\\",
        },
        "mobile",
      );
      const flood = "x".repeat(1024 * 1024);
      for (let chunk = 0; chunk < 9; chunk += 1) yield* emitAndWait(`${chunk}${flood}`);

      const recovered = yield* pullUntil(web, snapshot);
      yield* emitAndWait("done");
      recovered.push(...(yield* pullUntil(web, output("done"))));
      expect(recovered.some(output(query))).toBe(false);
    }),
  );

  it.effect("does not resend queries a viewer missed while detached", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      yield* manager.open(input);
      const process = ptyAdapter.processes[0]!;
      const emitAndWait = Effect.fnUntraced(function* (data: string) {
        const seen = yield* Deferred.make<void>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output" && event.data === data
            ? Deferred.succeed(seen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        process.emitData(data);
        yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
      });
      const attach = Effect.fnUntraced(function* (
        extra: { readonly afterSequence?: number; readonly sessionGeneration?: string } = {},
      ) {
        const events: TerminalAttachStreamEvent[] = [];
        const stop = yield* manager.attachStream(
          { ...input, ...extra },
          (event) => Effect.sync(() => events.push(event)),
          undefined,
          "viewer",
        );
        stop();
        return events;
      });

      yield* emitAndWait("hello\n");
      const [first] = yield* attach();
      if (first?.type !== "snapshot") throw new Error("Expected snapshot");
      yield* emitAndWait("\u001b]11;?\u001b\\$ prompt");

      const events = yield* attach({
        afterSequence: first.snapshot.sequence!,
        sessionGeneration: first.snapshot.sessionGeneration!,
      });
      expect(events.map((event) => event.type)).toEqual(["snapshot"]);
    }),
  );

  it.effect(
    "replays only missed output for incremental attach and observe, falling back on reset or eviction",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(50, { historyByteLimit: 64 });
        const input = openInput();
        yield* manager.open(input);
        const process = ptyAdapter.processes[0]!;
        const emitAndWait = Effect.fnUntraced(function* (data: string) {
          const seen = yield* Deferred.make<number>();
          const stop = yield* manager.subscribe((event) =>
            event.type === "output" && event.data === data
              ? Deferred.succeed(seen, event.sequence ?? 0).pipe(Effect.asVoid)
              : Effect.void,
          );
          process.emitData(data);
          return yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
        });

        const seqInitial = yield* emitAndWait("initial-history\n");

        const attachOnce = Effect.fnUntraced(function* (
          extra: {
            readonly afterSequence?: number;
            readonly sessionGeneration?: string;
          } = {},
        ) {
          const events: TerminalAttachStreamEvent[] = [];
          const stop = yield* manager.attachStream({ ...input, ...extra }, (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          );
          stop();
          const first = events[0];
          if (first?.type !== "snapshot") throw new Error("Expected snapshot");
          return first.snapshot;
        });

        const full = yield* attachOnce();
        expect(full.history).toBe("initial-history\n");
        expect(full.incremental).toBeUndefined();
        expect(full.sessionGeneration).toEqual(expect.any(String));
        expect(full.sequence).toBe(seqInitial);
        const gen1 = full.sessionGeneration!;

        // Caught up: 0 bytes replayed.
        const caughtUp = yield* attachOnce({
          afterSequence: seqInitial,
          sessionGeneration: gen1,
        });
        expect(caughtUp.incremental).toBe(true);
        expect(caughtUp.history).toBe("");
        expect(caughtUp.sequence).toBe(seqInitial);

        // New output after cursor: replays only the delta for both attach and observe.
        yield* emitAndWait("delta-1\n");
        const seqDelta = yield* emitAndWait("delta-2\n");
        const incremental = yield* attachOnce({
          afterSequence: seqInitial,
          sessionGeneration: gen1,
        });
        expect(incremental.incremental).toBe(true);
        expect(incremental.history).toBe("delta-1\ndelta-2\n");
        expect(incremental.sequence).toBe(seqDelta);

        const observedEvents: TerminalAttachStreamEvent[] = [];
        const stopObserve = yield* manager.observeStream(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            afterSequence: seqInitial,
            sessionGeneration: gen1,
          },
          (event) => Effect.sync(() => observedEvents.push(event)),
        );
        stopObserve();
        expect(observedEvents[0]).toMatchObject({
          type: "snapshot",
          snapshot: {
            incremental: true,
            history: "delta-1\ndelta-2\n",
            sequence: seqDelta,
            sessionGeneration: gen1,
          },
        });

        // Wrong generation falls back to full snapshot.
        const wrongGen = yield* attachOnce({
          afterSequence: seqInitial,
          sessionGeneration: "stale-generation",
        });
        expect(wrongGen.incremental).toBeUndefined();
        expect(wrongGen.history).toBe("initial-history\ndelta-1\ndelta-2\n");

        // Delta exceeding maxHistoryBytes falls back to bounded full snapshot in both attach and observe.
        const boundedPull = yield* Stream.toPull(
          manager.attachOutputStream(
            { ...input, afterSequence: seqInitial, sessionGeneration: gen1, maxHistoryBytes: 4 },
            "bounded-inc",
          ),
        );
        const [boundedEvent] = yield* boundedPull;
        expect(boundedEvent).toMatchObject({
          type: "snapshot",
          snapshot: { history: "a-2\n" },
        });
        if (boundedEvent?.type === "snapshot") {
          expect(boundedEvent.snapshot.incremental).toBeUndefined();
        }

        const boundedObserved: TerminalAttachStreamEvent[] = [];
        const stopBoundedObserve = yield* manager.observeStream(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            afterSequence: seqInitial,
            sessionGeneration: gen1,
            maxHistoryBytes: 4,
          },
          (event) => Effect.sync(() => boundedObserved.push(event)),
        );
        stopBoundedObserve();
        expect(boundedObserved[0]).toMatchObject({
          type: "snapshot",
          snapshot: { history: "a-2\n" },
        });
        if (boundedObserved[0]?.type === "snapshot") {
          expect(boundedObserved[0].snapshot.incremental).toBeUndefined();
        }

        // Overflow recovery (resyncStream) always sends a non-incremental snapshot bounded by maxHistoryBytes.
        const resyncEvents: TerminalAttachStreamEvent[] = [];
        const stopResync = yield* manager.resyncStream(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            afterSequence: seqDelta,
            sessionGeneration: gen1,
            maxHistoryBytes: 4,
          },
          (event) => Effect.sync(() => resyncEvents.push(event)),
        );
        stopResync();
        expect(resyncEvents[0]).toMatchObject({
          type: "snapshot",
          snapshot: { history: "a-2\n", sequence: seqDelta, sessionGeneration: gen1 },
        });
        if (resyncEvents[0]?.type === "snapshot") {
          expect(resyncEvents[0].snapshot.incremental).toBeUndefined();
        }

        // Eviction past the 64-byte delta ring falls back to full snapshot.
        yield* emitAndWait("x".repeat(40));
        const seqAfterOverflow = yield* emitAndWait("y".repeat(40));
        const evicted = yield* attachOnce({
          afterSequence: seqInitial,
          sessionGeneration: gen1,
        });
        expect(evicted.incremental).toBeUndefined();
        expect(evicted.history.endsWith("y".repeat(40))).toBe(true);
        const caughtUpAfterOverflow = yield* attachOnce({
          afterSequence: seqAfterOverflow,
          sessionGeneration: gen1,
        });
        expect(caughtUpAfterOverflow.incremental).toBe(true);
        expect(caughtUpAfterOverflow.history).toBe("");

        // Clear rotates sessionGeneration so stale cursors always receive a clean full reset.
        yield* manager.clear({ threadId: input.threadId, terminalId: input.terminalId });
        yield* emitAndWait("after-clear\n");
        const afterClear = yield* attachOnce({
          afterSequence: seqAfterOverflow,
          sessionGeneration: gen1,
        });
        expect(afterClear.incremental).toBeUndefined();
        expect(afterClear.history).toBe("after-clear\n");
        expect(afterClear.sessionGeneration).not.toBe(gen1);
      }),
  );

  it.effect(
    "falls back to a full snapshot when afterSequence lands inside an unfinished escape sequence",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const input = openInput();
        const opened = yield* manager.open(input);
        const gen = opened.sessionGeneration!;
        const process = ptyAdapter.processes[0]!;
        const emitAndWait = Effect.fnUntraced(function* (data: string) {
          const seen = yield* Deferred.make<number>();
          const stop = yield* manager.subscribe((event) =>
            event.type === "output" && event.data === data
              ? Deferred.succeed(seen, event.sequence ?? 0).pipe(Effect.asVoid)
              : Effect.void,
          );
          process.emitData(data);
          return yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
        });

        yield* emitAndWait("before");
        const seqPending = yield* emitAndWait("\u001b[3");
        const seqDone = yield* emitAndWait("1mred\n");

        const eventsPending: TerminalAttachStreamEvent[] = [];
        const stopPending = yield* manager.attachStream(
          { ...input, afterSequence: seqPending, sessionGeneration: gen },
          (event) => Effect.sync(() => eventsPending.push(event)),
        );
        stopPending();
        expect(eventsPending[0]).toMatchObject({
          type: "snapshot",
          snapshot: { history: "before\u001b[31mred\n" },
        });
        if (eventsPending[0]?.type === "snapshot") {
          expect(eventsPending[0].snapshot.incremental).toBeUndefined();
        }

        const eventsDone: TerminalAttachStreamEvent[] = [];
        const stopDone = yield* manager.attachStream(
          { ...input, afterSequence: seqDone, sessionGeneration: gen },
          (event) => Effect.sync(() => eventsDone.push(event)),
        );
        stopDone();
        expect(eventsDone[0]).toMatchObject({
          type: "snapshot",
          snapshot: { history: "", incremental: true, sequence: seqDone },
        });
      }),
  );

  it.effect(
    "replays missed output when activity bumps eventSequence and returns empty incremental delta once caught up on output",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const input = openInput();
        const opened = yield* manager.open(input);
        const gen = opened.sessionGeneration!;
        const process = ptyAdapter.processes[0]!;
        const emitAndWait = Effect.fnUntraced(function* (data: string) {
          const seen = yield* Deferred.make<number>();
          const stop = yield* manager.subscribe((event) =>
            event.type === "output" && event.data === data
              ? Deferred.succeed(seen, event.sequence ?? 0).pipe(Effect.asVoid)
              : Effect.void,
          );
          process.emitData(data);
          return yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
        });
        const attachOnce = Effect.fnUntraced(function* (afterSequence: number) {
          const events: TerminalAttachStreamEvent[] = [];
          const stop = yield* manager.attachStream(
            { ...input, afterSequence, sessionGeneration: gen },
            (event) => Effect.sync(() => events.push(event)),
          );
          stop();
          const first = events[0];
          if (first?.type !== "snapshot") throw new Error("Expected snapshot");
          return first.snapshot;
        });

        const seqBefore = yield* emitAndWait("before\n");
        const seqOutput = yield* emitAndWait("during-race\n");
        // Resize emits an activity event that advances session.eventSequence past seqOutput.
        yield* manager.resize({
          threadId: input.threadId,
          terminalId: input.terminalId,
          cols: 120,
          rows: 40,
        });

        // A client that kept afterSequence at seqBefore (ignoring activity) receives the missed output.
        const missed = yield* attachOnce(seqBefore);
        expect(missed.incremental).toBe(true);
        expect(missed.history).toBe("during-race\n");
        expect(missed.sequence).toBeGreaterThan(seqOutput);

        // A client that already received seqOutput (without advancing on activity) replays 0 bytes.
        const caughtUp = yield* attachOnce(seqOutput);
        expect(caughtUp.incremental).toBe(true);
        expect(caughtUp.history).toBe("");
        expect(caughtUp.sequence).toBe(missed.sequence);
      }),
>>>>>>> 48308f146c
  );
});
