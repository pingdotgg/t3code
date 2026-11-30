import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Tracer from "effect/Tracer";

import * as ProcessRunner from "../processRunner.ts";
import type { SlackReadTool } from "./SlackGateway.ts";
import * as SlackGatewayCli from "./SlackGatewayCli.ts";

const expectedSearchArgv = [
  "call",
  "slack_search",
  "--json",
  "-",
  "--max-output",
  "0",
  "--timeout",
  "20s",
];

const output = (code: number | null, stdout = "", stderr = ""): ProcessRunner.ProcessRunOutput => ({
  code: code === null ? null : ChildProcessSpawner.ExitCode(code),
  stdout,
  stderr,
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

function fakeGateway(
  result: Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
  command = Effect.succeed("gateway cli"),
) {
  return Effect.gen(function* () {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    const gateway = yield* SlackGatewayCli.make({ command }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: (input) => Effect.sync(() => calls.push(input)).pipe(Effect.andThen(result)),
      }),
    );
    return { gateway, calls };
  });
}

function searchError(result: ProcessRunner.ProcessRunOutput) {
  return Effect.gen(function* () {
    const { gateway } = yield* fakeGateway(Effect.succeed(result));
    return yield* Effect.flip(gateway.call("slack_search", { query: "deploy" }));
  });
}

describe("SlackGatewayCli", () => {
  it.effect.each([
    ["NotFound", "missing-tool"],
    ["PermissionDenied", "failed"],
  ] as const)("maps a spawn error with platform reason %s to %s", ([tag, reason]) =>
    Effect.gen(function* () {
      const { gateway, calls } = yield* fakeGateway(
        Effect.fail(
          new ProcessRunner.ProcessSpawnError({
            command: "gateway cli",
            argumentCount: 8,
            cause: PlatformError.systemError({
              _tag: tag,
              module: "ChildProcess",
              method: "spawn",
            }),
          }),
        ),
      );
      const error = yield* Effect.flip(gateway.call("slack_search", { query: "deploy" }));
      expect(error).toMatchObject({ _tag: "SlackError", reason });
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect("maps a process timeout to unavailable", () =>
    Effect.gen(function* () {
      const { gateway } = yield* fakeGateway(
        Effect.fail(
          new ProcessRunner.ProcessTimeoutError({
            command: "gateway cli",
            argumentCount: 8,
            timeoutMs: 25_000,
          }),
        ),
      );
      const error = yield* Effect.flip(gateway.call("slack_search", { query: "deploy" }));
      expect(error.reason).toBe("unavailable");
    }),
  );

  it.effect("maps a reported timeout before inspecting output or exit code", () =>
    Effect.gen(function* () {
      const error = yield* searchError({
        ...output(2, '{"ok":false,"error":"channel_not_found"}'),
        timedOut: true,
      });
      expect(error.reason).toBe("unavailable");
    }),
  );

  it.effect.each([
    [1, "failed"],
    [2, "unauthenticated"],
    [3, "not-found"],
    [4, "failed"],
    [5, "unavailable"],
    [6, "failed"],
    [null, "failed"],
  ] as const)("maps exit %s without a Slack error body to %s", ([code, reason]) =>
    Effect.gen(function* () {
      const error = yield* searchError(output(code));
      expect(error).toMatchObject({ _tag: "SlackError", reason });
    }),
  );

  it.effect.each([
    ['{"ok":false,"error":"ratelimited","retry_after":42}', 42],
    ['{"ok":false,"error":"ratelimited","retry_after":0}', 0],
    ['{"ok":false,"error":"ratelimited","retry_after":9007199254740991}', 9_007_199_254_740_991],
    ['{"ok":false,"error":"ratelimited","retry_after":9007199254740992}', 30],
    ['{"ok":false,"error":"ratelimited","retry_after":-1}', 30],
    ['{"ok":false,"error":"ratelimited","retry_after":1.5}', 30],
    ['{"ok":false,"error":"ratelimited","retry_after":"42"}', 30],
    ['{"ok":false,"error":"ratelimited","retry_after":null}', 30],
    ['{"ok":false,"error":"ratelimited"}', 30],
  ] as const)("reads the retry delay from %s as %s seconds", ([body, retryAfterSeconds]) =>
    Effect.gen(function* () {
      const error = yield* searchError(output(2, body));
      expect(error).toMatchObject({ reason: "rate-limited", retryAfterSeconds });
    }),
  );

  it.effect.each([
    ['{"ok":false,"error":"channel_not_found"}', "not-found"],
    ['{"ok":false,"error":"not_authed"}', "unauthenticated"],
    ['{"ok":false,"error":"invalid_auth"}', "unauthenticated"],
    ['{"ok":false,"error":"token_revoked"}', "unauthenticated"],
    ['{"ok":false,"error":"account_inactive"}', "unauthenticated"],
    ['{"ok":false,"error":"other"}', "failed"],
    ['{"ok":false}', "failed"],
    ['{"ok":false,"error":42}', "failed"],
    ['{"ok":true,"error":"channel_not_found"}', "unauthenticated"],
    ['{"ok":"false","error":"ratelimited"}', "unauthenticated"],
    ['{"error":"missing_scope","needed":"mpim:read"}', "unauthenticated"],
    ['[{"ok":false,"error":"channel_not_found"}]', "unauthenticated"],
    ["null", "unauthenticated"],
    ["{", "unauthenticated"],
  ] as const)("maps stdout %s with exit 2 to %s", ([body, reason]) =>
    Effect.gen(function* () {
      expect((yield* searchError(output(2, body))).reason).toBe(reason);
    }),
  );

  it.effect.each([
    ['{"ok":false,"error":"missing_scope","needed":"mpim:read"}', "mpim:read"],
    ['{"ok":false,"error":"missing_scope","needed":""}', ""],
    ['{"ok":false,"error":"missing_scope","needed":42}', undefined],
    ['{"ok":false,"error":"missing_scope"}', undefined],
  ] as const)("reads the needed scope from %s as %s", ([body, neededScope]) =>
    Effect.gen(function* () {
      const error = yield* searchError(output(0, body));
      expect(error.reason).toBe("missing-scope");
      expect(error.neededScope).toBe(neededScope);
    }),
  );

  it.effect.each([
    [
      "{",
      'progress\r\n{"ok":false,"error":"ratelimited","retry_after":42}\r\n \r\n',
      "rate-limited",
    ],
    ['{"ok":false,"error":"channel_not_found"}', '{"ok":false,"error":"ratelimited"}', "not-found"],
    ['{"ok":false,"error":"other"}', '{"ok":false,"error":"channel_not_found"}', "failed"],
    ["", '{"ok":false,"error":"channel_not_found"}\ntrailing log', "unauthenticated"],
    ["", '{"ok":true,"error":"missing_scope"}', "unauthenticated"],
  ] as const)(
    "checks stdout %j and the last non-empty stderr line %j in order",
    ([stdout, stderr, reason]) =>
      Effect.gen(function* () {
        const error = yield* searchError(output(2, stdout, stderr));
        expect(error.reason).toBe(reason);
        if (reason === "rate-limited") expect(error.retryAfterSeconds).toBe(42);
      }),
  );

  it.effect.each(["", "{", "null", '{"results":{"messages":[{"channel_id":123}]}}'])(
    "rejects invalid successful stdout %j",
    (body) =>
      Effect.gen(function* () {
        expect((yield* searchError(output(0, body))).reason).toBe("failed");
      }),
  );

  it.effect("decodes stdout using the selected tool schema", () =>
    Effect.gen(function* () {
      const { gateway } = yield* fakeGateway(
        Effect.succeed(
          output(0, '{"ok":true,"members":[{"id":"U001","name":"ada","ignored":true}]}'),
        ),
      );
      expect(yield* gateway.call("slack_get_users", {})).toStrictEqual({
        members: [{ id: "U001", name: "ada" }],
      });
    }),
  );

  it.effect("keeps stdout and stderr content out of diagnostics and annotates only the tool", () =>
    Effect.gen(function* () {
      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const error = yield* searchError(
        output(4, '{"ticket":"private-ticket"}', "private-message"),
      ).pipe(Effect.withTracer(tracer));
      expect(error.message).toContain("slack_search");
      expect(error.message).toMatch(/exit (?:code )?4\b/);
      expect(error.message).not.toMatch(/private-ticket|private-message/);
      expect(spans.map((span) => [span.name, Object.fromEntries(span.attributes)])).toEqual([
        ["SlackGatewayCli.make", {}],
        ["SlackGatewayCli.call", { "slack.tool": "slack_search" }],
      ]);
    }),
  );

  it.effect("reads the command on each call and sends arguments only as JSON stdin", () =>
    Effect.gen(function* () {
      let command = "gateway cli";
      const { gateway, calls } = yield* fakeGateway(
        Effect.succeed(output(0, "{}")),
        Effect.sync(() => command),
      );
      const args = { query: "-a --dry-run", channel_types: ["im", "mpim"], limit: 0 } as const;
      yield* gateway.call("slack_search", args);
      command = "another gateway";
      yield* gateway.call("slack_search", args);
      yield* gateway.call("slack_get_users", {});
      expect(calls).toEqual([
        {
          command: "gateway cli",
          args: expectedSearchArgv,
          stdin: '{"query":"-a --dry-run","channel_types":["im","mpim"],"limit":0}',
          timeout: "25 seconds",
          maxOutputBytes: 8_388_608,
          outputMode: "error",
        },
        {
          command: "another gateway",
          args: expectedSearchArgv,
          stdin: '{"query":"-a --dry-run","channel_types":["im","mpim"],"limit":0}',
          timeout: "25 seconds",
          maxOutputBytes: 8_388_608,
          outputMode: "error",
        },
        {
          command: "another gateway",
          args: ["call", "slack_get_users", "--json", "-", "--max-output", "0", "--timeout", "20s"],
          stdin: "{}",
          timeout: "25 seconds",
          maxOutputBytes: 8_388_608,
          outputMode: "error",
        },
      ]);
    }),
  );

  it.effect.each(["slack_send_message", "slack_search ", "", "constructor"])(
    "refuses a tool outside the read allowlist before spawning: %j",
    (tool) =>
      Effect.gen(function* () {
        const { gateway, calls } = yield* fakeGateway(Effect.succeed(output(0, "{}")));
        const error = yield* Effect.flip(gateway.call(tool as SlackReadTool, { query: "deploy" }));
        expect(error.reason).toBe("failed");
        expect(calls).toEqual([]);
      }),
  );

  it.effect.each([
    { name: "missing", args: undefined },
    { name: "unserializable", args: { query: "deploy", limit: 1n } },
  ])("refuses $name arguments before spawning", ({ args }) =>
    Effect.gen(function* () {
      const { gateway, calls } = yield* fakeGateway(Effect.succeed(output(0, "{}")));
      const error = yield* Effect.flip(gateway.call("slack_search", args as never));
      expect(error.reason).toBe("failed");
      expect(calls).toEqual([]);
    }),
  );

  it.effect("queues a fifth call until one of the four running calls exits", () =>
    Effect.gen(function* () {
      const releaseFirst = yield* Deferred.make<void>();
      const releaseRest = yield* Deferred.make<void>();
      const fifthStarted = yield* Deferred.make<void>();
      const starts: string[] = [];
      const gateway = yield* SlackGatewayCli.make({ command: Effect.succeed("gateway cli") }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.gen(function* () {
              starts.push(input.stdin ?? "");
              if (input.stdin === '{"query":"fifth"}')
                yield* Deferred.succeed(fifthStarted, undefined);
              yield* Deferred.await(
                input.stdin === '{"query":"first"}' ? releaseFirst : releaseRest,
              );
              return output(0, "{}");
            }),
        }),
      );
      const calls = yield* Effect.forEach(
        ["first", "second", "third", "fourth", "fifth"],
        (query) =>
          gateway
            .call("slack_search", { query })
            .pipe(Effect.forkChild({ startImmediately: true })),
      );
      expect(starts).toEqual([
        '{"query":"first"}',
        '{"query":"second"}',
        '{"query":"third"}',
        '{"query":"fourth"}',
      ]);
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Deferred.await(fifthStarted);
      expect(starts.at(-1)).toBe('{"query":"fifth"}');
      yield* Deferred.succeed(releaseRest, undefined);
      yield* Fiber.joinAll(calls);
      expect(starts).toHaveLength(5);
    }),
  );

  it.effect.each([
    { command: "gateway", resolved: "C:\\bin\\gateway.CMD", spawn: "gateway" },
    { command: "gateway", resolved: "C:\\bin\\gateway.bat", spawn: "gateway" },
    { command: "gateway", resolved: "C:\\bin\\gateway.exe", spawn: "C:\\bin\\gateway.exe" },
    { command: "C:\\bin\\gateway.cmd", resolved: "C:\\bin\\gateway.cmd", spawn: null },
    { command: "gateway.BAT", resolved: "C:\\bin\\gateway.BAT", spawn: null },
    { command: "C:\\bin\\gateway.cmd\\", resolved: "C:\\bin\\gateway.cmd\\", spawn: null },
  ])(
    "uses only a direct Windows spawn for $command resolved to $resolved",
    ({ command, resolved, spawn }) =>
      Effect.gen(function* () {
        const invocations: unknown[] = [];
        const spawner = ChildProcessSpawner.make((input) =>
          Effect.suspend(() => {
            if (input._tag !== "StandardCommand") return Effect.die("Expected a single command");
            invocations.push({
              command: input.command,
              args: input.args,
              shell: input.options.shell,
            });
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
              }),
            );
          }),
        );
        const error = yield* Effect.gen(function* () {
          const gateway = yield* SlackGatewayCli.make({ command: Effect.succeed(command) });
          return yield* Effect.flip(gateway.call("slack_search", { query: "-a --dry-run" }));
        }).pipe(
          Effect.provide(
            ProcessRunner.layer.pipe(
              Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
            ),
          ),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(SpawnExecutableResolution, () => resolved),
        );
        expect(error.reason).toBe("missing-tool");
        expect(invocations).toEqual(
          spawn === null ? [] : [{ command: spawn, args: expectedSearchArgv, shell: false }],
        );
      }),
  );

  it.live("passes the exact argv and stdin to a real process with the inherited home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({
        directory: yield* HostProcess.WorkingDirectory,
        prefix: ".slack-gateway-cli-",
      });
      const platform = yield* HostProcess.Platform;
      const environment = yield* HostProcess.Environment;
      const home = environment.HOME ?? environment.USERPROFILE;
      const launcher = writeFakeCli({
        directory,
        name: "gateway cli",
        platform,
        source: [
          'import { readFileSync } from "node:fs";',
          ...(platform === "win32"
            ? [
                'import { basename } from "node:path";',
                "const args = JSON.stringify([basename(process.argv[1]), ...process.argv.slice(2)]);",
              ]
            : ["const args = JSON.stringify(process.argv.slice(2));"]),
          'const stdin = readFileSync(0, "utf8");',
          "process.stdout.write(JSON.stringify({ results: { messages: [{",
          '  channel_id: "C001", message_ts: "1.000000", content: stdin,',
          "  channel_name: args, author_name: process.env.HOME ?? process.env.USERPROFILE,",
          "}] } }));",
        ].join("\n"),
      });
      const gateway = yield* platform === "win32"
        ? Effect.gen(function* () {
            // Node can run the fixture directly when the launcher requires cmd.exe.
            yield* fs.writeFileString(
              path.join(directory, "call"),
              'import "./gateway cli-stub.mjs";',
            );
            const runner = yield* ProcessRunner.ProcessRunner;
            return yield* SlackGatewayCli.make({ command: HostProcess.ExecutablePath }).pipe(
              Effect.provideService(ProcessRunner.ProcessRunner, {
                run: (input) => runner.run({ ...input, spawnCwd: directory }),
              }),
            );
          })
        : SlackGatewayCli.make({ command: Effect.succeed(launcher) });
      expect(yield* gateway.call("slack_search", { query: "-a --dry-run" })).toStrictEqual({
        results: {
          messages: [
            {
              channel_id: "C001",
              message_ts: "1.000000",
              content: '{"query":"-a --dry-run"}',
              channel_name: JSON.stringify(expectedSearchArgv),
              ...(home === undefined ? {} : { author_name: home }),
            },
          ],
        },
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
  );
});
