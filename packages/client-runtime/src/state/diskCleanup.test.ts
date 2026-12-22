import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  RunId,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { TestClock } from "effect/testing";

import type { StartThreadTurnInput } from "../operations/commands.ts";
import { createDiskCleanupCommand } from "./diskCleanup.ts";
import {
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentShellStatus,
} from "./environmentShells.ts";
import { v2Project, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("env");
const input = { environmentId, creationSource: "web" } as const;
const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");
const running = { latestRunId: RunId.make("run"), status: "running" } as const;
const cleanup = (extra: Partial<OrchestrationV2ThreadShell>) => ({
  ...v2ThreadShell,
  id: ThreadId.make("disk-cleanup-earlier"),
  ...extra,
});

type Family = (
  id: ThreadId,
) => AsyncResult.AsyncResult<ReadonlyArray<OrchestrationV2ThreadShell>, string>;

/** `answer` is what the server does with a launch; by default the thread starts running. */
const setup = Effect.fn(function* (options: {
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly status?: EnvironmentShellStatus;
  readonly noModel?: boolean;
  readonly settings?: Partial<ServerConfig["settings"]>;
  readonly family?: Family;
  readonly answer?: (attempt: number) => Effect.Effect<void, OrchestrationV2ThreadLaunchError>;
}) {
  const launches: StartThreadTurnInput[] = [];
  const shellState = (
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ): EnvironmentShellState => ({
    ...EMPTY_SHELL_STATE,
    status: options.status ?? "live",
    snapshot: Option.some({ ...v2ShellSnapshot, threads }),
  });
  const shell = Atom.make(shellState(options.threads ?? [])).pipe(Atom.keepAlive);
  const config = {
    settings: { ...DEFAULT_SERVER_SETTINGS, ...options.settings },
    providers: options.noModel
      ? []
      : [codex, claude].map((instanceId) => ({
          instanceId,
          driver: instanceId,
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: ["model", "scratch-model"].map((slug) => ({
            slug,
            isDefault: slug === "model",
            isCustom: false,
            capabilities: null,
          })),
        })),
  } as unknown as ServerConfig;
  let randomCalls = 0;
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(++randomCalls)),
      ),
    ),
  );
  const command = createDiskCleanupCommand(runtime, {
    shellAtom: () => shell,
    threadFamilyAtom: ({ input }) =>
      Atom.make(
        AsyncResult.map(options.family!(input.threadId), (threads) => ({
          snapshotSequence: 0,
          threads,
        })),
      ),
    configValueAtom: () => Atom.make<ServerConfig | null>(config),
    openScratch: {
      label: "scratch",
      run: () => Effect.succeed({ ...v2Project, environmentId }),
    },
    startTurn: {
      label: "start",
      run: (registry, { input: turn }) =>
        Effect.suspend(() => {
          launches.push(turn);
          return (options.answer?.(launches.length) ?? Effect.void).pipe(
            Effect.andThen(
              Effect.sync(() =>
                registry.set(
                  shell,
                  shellState([
                    ...Option.getOrThrow(registry.get(shell).snapshot).threads,
                    { ...v2ThreadShell, ...running, id: turn.threadId },
                  ]),
                ),
              ),
            ),
          );
        }),
    },
  });
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
    Effect.sync(() => value.dispose()),
  );
  return { launches, start: command.run(registry, input) };
});

describe("createDiskCleanupCommand", () => {
  it.effect("starts one agent for two taps, and a later tap opens it", () =>
    Effect.gen(function* () {
      const answered = Latch.makeUnsafe();
      const { launches, start } = yield* setup({ answer: () => answered.await });
      const taps = yield* Effect.forkChild(
        Effect.all([start, start], { concurrency: "unbounded" }),
        { startImmediately: true },
      );
      answered.openUnsafe();
      const [first, second] = yield* Fiber.join(taps);
      const third = yield* start;
      expect(launches).toHaveLength(1);
      expect([second, third]).toEqual([first, first]);
      expect(first).toEqual({ environmentId, threadId: launches[0]!.threadId });
    }),
  );

  it.effect.each([
    ["is still running", running],
    [
      "ended its turn but still deletes in the background",
      {
        latestRunId: RunId.make("run"),
        status: "completed",
        pendingBackgroundTasks: [{ taskId: "delete", kind: "command" }],
      },
    ],
  ] as const)("opens a cleanup that %s", ([, state]) =>
    Effect.gen(function* () {
      const threads = [cleanup(state)];
      const { launches, start } = yield* setup({ threads });
      expect((yield* start).threadId).toBe(threads[0]!.id);
      expect(launches).toEqual([]);
    }),
  );

  it.effect("starts a new cleanup once the last one finished", () =>
    Effect.gen(function* () {
      const { launches, start } = yield* setup({
        threads: [cleanup({ latestRunId: RunId.make("run"), status: "completed" })],
      });
      yield* start;
      expect(launches).toHaveLength(1);
    }),
  );

  it.effect("starts nothing while the thread list is not live", () =>
    Effect.gen(function* () {
      const { launches, start } = yield* setup({ status: "cached" });
      const tap = yield* Effect.forkChild(Effect.exit(start), { startImmediately: true });
      yield* TestClock.adjust("10 seconds");
      expect((yield* Fiber.join(tap))._tag).toBe("Failure");
      expect(launches).toEqual([]);
    }),
  );

  /** Launches get no answer, then an error, then "that id is taken", as when the first one worked. */
  const afterLostLaunch = Effect.fn(function* (family: Family) {
    const failure = (threadIdTaken?: true) =>
      Effect.fail(
        new OrchestrationV2ThreadLaunchError({
          commandId: CommandId.make("launch"),
          projectId: v2Project.id,
          message: "Failed to launch thread",
          ...(threadIdTaken ? { threadIdTaken } : {}),
        }),
      );
    const app = yield* setup({
      family,
      answer: (attempt) => [Effect.never, failure(), failure(true)][attempt - 1] ?? Effect.void,
    });
    const tap = yield* Effect.forkChild(Effect.exit(app.start), { startImmediately: true });
    yield* TestClock.adjust("60 seconds");
    expect((yield* Fiber.join(tap))._tag).toBe("Failure");
    expect((yield* Effect.exit(app.start))._tag).toBe("Failure");
    const last = yield* Effect.forkChild(Effect.exit(app.start), { startImmediately: true });
    yield* TestClock.adjust("2 seconds");
    const [first, second, third, ...fresh] = app.launches.map((launch) => launch.threadId);
    expect([second, third]).toEqual([first, first]);
    expect(new Set(app.launches.map((launch) => launch.commandId)).size).toBe(app.launches.length);
    return { first, fresh, last: yield* Fiber.join(last) };
  });

  it.effect("opens the agent that a launch without an answer did start", () =>
    Effect.gen(function* () {
      const { first, fresh, last } = yield* afterLostLaunch((id) =>
        AsyncResult.success([cleanup({ ...running, id })]),
      );
      expect(last).toEqual(Exit.succeed({ environmentId, threadId: first }));
      expect(fresh).toEqual([]);
    }),
  );

  it.effect("starts a new cleanup when that agent's chat was archived or deleted since", () =>
    Effect.gen(function* () {
      const { first, fresh, last } = yield* afterLostLaunch(() => AsyncResult.success([]));
      expect(fresh).toHaveLength(1);
      expect(fresh[0]).not.toBe(first);
      expect(last).toEqual(Exit.succeed({ environmentId, threadId: fresh[0] }));
    }),
  );

  it.effect("starts nothing when it cannot find out whether that agent still runs", () =>
    Effect.gen(function* () {
      const { fresh, last } = yield* afterLostLaunch(() => AsyncResult.fail("offline"));
      expect(last._tag).toBe("Failure");
      expect(fresh).toEqual([]);
    }),
  );

  it.effect("uses the machine's model and mode over the scratch project's", () =>
    Effect.gen(function* () {
      const { launches, start } = yield* setup({
        settings: {
          defaultRuntimeMode: "approval-required",
          defaultModelSelection: { instanceId: claude, model: "model" },
          projectSettingsOverrides: {
            [v2Project.id]: {
              defaultRuntimeMode: "full-access",
              defaultModelSelection: { instanceId: codex, model: "scratch-model" },
            },
          },
        },
      });
      yield* start;
      const expected = {
        runtimeMode: "approval-required",
        modelSelection: { instanceId: claude, model: "model" },
      };
      expect(launches[0]).toMatchObject(expected);
      expect(launches[0]!.bootstrap!.createThread).toMatchObject(expected);
    }),
  );

  it.effect("names the folders of busy side chats, which the agent cannot list", () =>
    Effect.gen(function* () {
      const chat = (id: string, extra: Partial<OrchestrationV2ThreadShell>, sideChat = true) => ({
        ...v2ThreadShell,
        ...running,
        id: ThreadId.make(id),
        lineage: { ...v2ThreadShell.lineage, sideChat },
        ...extra,
      });
      const { launches, start } = yield* setup({
        threads: [
          chat("busy", { worktreePath: "/busy" }),
          chat("in-project", {}),
          chat("watching", {
            worktreePath: "/watching",
            status: "completed",
            pendingBackgroundTasks: [{ taskId: "watch", kind: "monitor" }],
          }),
          chat("archived", { worktreePath: "/archived", archivedAt: v2ThreadShell.updatedAt }),
          chat("idle", { worktreePath: "/idle", status: "completed" }),
          chat("listed", { worktreePath: "/listed" }, false),
        ],
      });
      yield* start;
      const { text } = launches[0]!.message;
      expect(text).toContain(JSON.stringify(["/busy", v2Project.workspaceRoot, "/watching"]));
      expect(text).not.toMatch(/\/archived|\/idle|\/listed/);
    }),
  );

  it.effect("skips a provider that is off for threads without a project", () =>
    Effect.gen(function* () {
      const { launches, start } = yield* setup({
        settings: {
          defaultModelSelection: { instanceId: codex, model: "model" },
          projectSettingsOverrides: {
            [v2Project.id]: { providerInstances: { [codex]: { enabled: false } } },
          },
        },
      });
      yield* start;
      expect(launches[0]!.modelSelection).toEqual({ instanceId: claude, model: "model" });
    }),
  );

  it.effect("starts nothing without a usable model", () =>
    Effect.gen(function* () {
      const { launches, start } = yield* setup({ noModel: true });
      expect((yield* Effect.exit(start))._tag).toBe("Failure");
      expect(launches).toEqual([]);
    }),
  );
});
