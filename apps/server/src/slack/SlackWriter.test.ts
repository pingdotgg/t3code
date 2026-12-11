import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HttpClient } from "effect/http";

import * as ProcessRunner from "../processRunner.ts";
import * as SlackGatewayCli from "./SlackGatewayCli.ts";
import * as SlackWriter from "./SlackWriter.ts";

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

// No HOME in config means no credentials file, so every call goes through the CLI.
const cliOnly = Layer.mergeAll(
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected gateway HTTP request")),
  ),
  FileSystem.layerNoop({}),
  ConfigProvider.layer(ConfigProvider.fromUnknown({})),
);

const channelId = "C0000000001";
const threadTs = "1700000000.000001";
const ts = "1700000001.000002";
const permalink = "https://example.slack.com/archives/C0000000001/p1700000001000002";
const text = '<@U0000000001> Please review.\n--timeout 0 "quoted" \\ $HOME';
const message = { channelId, text };
const command = Effect.succeed("custom gateway");

const fakeWriter = (
  result: Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
) =>
  Effect.gen(function* () {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    const writer = yield* SlackWriter.SlackWriter.pipe(
      Effect.provide(SlackWriter.layer({ command }).pipe(Layer.provide(cliOnly))),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: (input) => Effect.sync(() => calls.push(input)).pipe(Effect.andThen(result)),
      }),
    );
    return { writer, calls };
  });

describe("SlackWriter", () => {
  it("allowlists only the five supported tools", () => {
    expect(SlackWriter.SLACK_WRITE_TOOLS).toEqual([
      "slack_post_message",
      "slack_reply_to_thread",
      "slack_draft_message",
      "slack_open_dm",
      "slack_find_user",
    ]);
  });

  it.effect.each(["slack_search", "slack_post_message ", "", "constructor"])(
    "rejects an unsupported tool before invoking ProcessRunner: %j",
    (tool) =>
      Effect.gen(function* () {
        const calls: ProcessRunner.ProcessRunInput[] = [];
        const run = yield* SlackGatewayCli.makeProcess({
          command,
          tools: SlackWriter.SLACK_WRITE_TOOLS,
        }).pipe(
          Effect.provide(cliOnly),
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.sync(() => {
                calls.push(input);
                return output(0, "{}");
              }),
          }),
        );
        expect(yield* Effect.flip(run(tool, { channel_id: channelId }))).toMatchObject({
          _tag: "SlackError",
          reason: "failed",
        });
        expect(calls).toEqual([]);
      }),
  );

  it.effect.each([
    output(0, '{"ok":false,"error":"attached_draft_exists"}'),
    output(1, "", 'gateway notice\n{"ok":false,"error":"attached_draft_exists"}\n'),
  ])("reports an attached draft from a gateway error body without retrying", (result) =>
    Effect.gen(function* () {
      const { writer, calls } = yield* fakeWriter(Effect.succeed(result));
      expect(yield* Effect.flip(writer.draftMessage(message))).toBeInstanceOf(
        SlackWriter.SlackDraftExists,
      );
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect.each([
    ['{"ok":false,"error":"attached_draft_exists_extra"}', "failed"],
    ['{"ok":false,"error":"missing_scope","needed":"chat:write"}', "missing-scope"],
    ['{"ok":false}', "failed"],
    ['{"ok":false,"error":null}', "failed"],
    ['{"error":"attached_draft_exists"}', "unavailable"],
    ["", "unavailable"],
    ["{", "unavailable"],
  ] as const)("keeps other draft failures in SlackError for %j", ([body, reason]) =>
    Effect.gen(function* () {
      const { writer, calls } = yield* fakeWriter(Effect.succeed(output(0, body)));
      expect(yield* Effect.flip(writer.draftMessage(message))).toMatchObject({
        _tag: "SlackError",
        reason,
      });
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect.each([
    [-1, "unavailable"],
    [1, "unavailable"],
    [2, "unauthenticated"],
    [3, "not-found"],
    [4, "unavailable"],
    [5, "unavailable"],
    [6, "unavailable"],
    [null, "unavailable"],
  ] as const)("maps exit %s with no Slack error body to %s", ([code, reason]) =>
    Effect.gen(function* () {
      const { writer, calls } = yield* fakeWriter(
        Effect.succeed(output(code, JSON.stringify({ ok: true, ts, permalink }))),
      );
      expect(yield* Effect.flip(writer.postMessage(message))).toMatchObject({
        _tag: "SlackError",
        reason,
      });
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect.each([
    [
      new ProcessRunner.ProcessSpawnError({
        command: "custom gateway",
        argumentCount: 8,
        cause: PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
        }),
      }),
      "missing-tool",
    ],
    [
      new ProcessRunner.ProcessTimeoutError({
        command: "custom gateway",
        argumentCount: 8,
        timeoutMs: 25_000,
      }),
      "unavailable",
    ],
    [
      new ProcessRunner.ProcessStdinError({
        command: "custom gateway",
        argumentCount: 8,
        stdinBytes: 10,
        cause: new Error("closed stdin"),
      }),
      "unavailable",
    ],
    [
      new ProcessRunner.ProcessReadError({
        command: "custom gateway",
        argumentCount: 8,
        stream: "stdout",
        cause: new Error("broken pipe"),
      }),
      "unavailable",
    ],
    [
      new ProcessRunner.ProcessSpawnError({
        command: "custom gateway",
        argumentCount: 8,
        cause: PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "ChildProcess",
          method: "spawn",
        }),
      }),
      "failed",
    ],
  ] as const)("maps %s to %s with one attempt", ([failure, reason]) =>
    Effect.gen(function* () {
      const { writer, calls } = yield* fakeWriter(Effect.fail(failure));
      expect(yield* Effect.flip(writer.postMessage(message))).toMatchObject({
        _tag: "SlackError",
        reason,
      });
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect.each([
    [{ ok: true, ts, permalink }, permalink],
    [{ ok: true, ts, permalink: `<untrusted source="slack">${permalink}</untrusted>` }, permalink],
    [{ ok: true, ts }, null],
    [{ ok: true, ts, permalink: null }, null],
  ] as const)("returns the exact posted timestamp and permalink from %j", ([body, expectedLink]) =>
    Effect.gen(function* () {
      const { writer } = yield* fakeWriter(Effect.succeed(output(0, JSON.stringify(body))));
      expect(yield* writer.postMessage(message)).toEqual({ ts, permalink: expectedLink });
    }),
  );

  it.effect.each([
    "",
    "{",
    "null",
    '{"ok":true,"permalink":null}',
    '{"ok":true,"ts":42}',
    '{"ok":true,"ts":"","permalink":null}',
    '{"ok":true,"ts":"1700000001.000002","permalink":false}',
  ])("reports a post result it cannot read as an unknown outcome: %j", (body) =>
    Effect.gen(function* () {
      const { writer } = yield* fakeWriter(Effect.succeed(output(0, body)));
      for (const write of [
        writer.postMessage(message),
        writer.replyToThread({ ...message, threadTs }),
      ]) {
        expect(yield* Effect.flip(write)).toMatchObject({
          _tag: "SlackError",
          reason: "unavailable",
        });
      }
    }),
  );

  it.effect("reports a confirmed rejection, or an unread DM open, as failed", () =>
    Effect.gen(function* () {
      const rejected = yield* fakeWriter(
        Effect.succeed(output(0, '{"ok":false,"ts":"1700000001.000002"}')),
      );
      expect(yield* Effect.flip(rejected.writer.postMessage(message))).toMatchObject({
        reason: "failed",
      });
      const unread = yield* fakeWriter(Effect.succeed(output(0, "{")));
      expect(yield* Effect.flip(unread.writer.openDm({ userId: "U0000000001" }))).toMatchObject({
        reason: "failed",
      });
    }),
  );

  it.effect.each([
    ["shell-like", text],
    ["empty", ""],
    ["4,000-character", "x".repeat(4_000)],
    ["4,001-character", "x".repeat(4_001)],
  ] as const)("passes arguments through stdin with fixed argv for %s text", ([, text]) =>
    Effect.gen(function* () {
      const message = { channelId, text };
      const body = JSON.stringify({
        ok: true,
        ts,
        permalink,
        channel: { id: "D0000000001" },
        user: {
          id: "U0000000001",
          real_name: '<untrusted source="slack">Example Person</untrusted>',
          name: "example",
        },
      });
      const { writer, calls } = yield* fakeWriter(Effect.succeed(output(0, body)));
      expect(yield* writer.postMessage(message)).toEqual({ ts, permalink });
      expect(yield* writer.replyToThread({ ...message, threadTs })).toEqual({ ts, permalink });
      expect(yield* writer.draftMessage(message)).toBeUndefined();
      expect(yield* writer.draftMessage({ ...message, threadTs })).toBeUndefined();
      expect(yield* writer.openDm({ userId: "U0000000001" })).toEqual({ channelId: "D0000000001" });
      expect(yield* writer.findUserByEmail({ email: "reviewer+test@example.com" })).toEqual({
        slackUserId: "U0000000001",
        name: "Example Person",
      });
      const invocations = [
        ["slack_post_message", { channel_id: channelId, text }],
        ["slack_reply_to_thread", { channel_id: channelId, thread_ts: threadTs, text }],
        ["slack_draft_message", { channel_id: channelId, text }],
        ["slack_draft_message", { channel_id: channelId, thread_ts: threadTs, text }],
        ["slack_open_dm", { user_id: "U0000000001" }],
        ["slack_find_user", { email: "reviewer+test@example.com" }],
      ] as const;
      const actual = calls.map(({ command, args, stdin }) => ({
        command,
        args,
        input: JSON.parse(stdin!),
      }));
      expect(actual).toEqual(
        invocations.map(([tool, input]) => ({
          command: "custom gateway",
          args: ["call", tool, "--json", "-", "--max-output", "0", "--timeout", "20s"],
          input,
        })),
      );
    }),
  );

  it.effect("runs each repeated post and returns the corresponding gateway result", () =>
    Effect.gen(function* () {
      const calls: ProcessRunner.ProcessRunInput[] = [];
      const writer = yield* SlackWriter.SlackWriter.pipe(
        Effect.provide(SlackWriter.layer({ command }).pipe(Layer.provide(cliOnly))),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.sync(() => {
              calls.push(input);
              return calls.length === 1
                ? output(0, '{"ok":true,"ts":"1700000001.000002"}')
                : output(0, '{"ok":true,"ts":"1700000002.000003"}');
            }),
        }),
      );
      expect(yield* writer.postMessage(message)).toEqual({
        ts: "1700000001.000002",
        permalink: null,
      });
      expect(yield* writer.postMessage(message)).toEqual({
        ts: "1700000002.000003",
        permalink: null,
      });
      expect(calls).toHaveLength(2);
    }),
  );

  it.effect("builds the writer on a supplied call port and reads its raw bodies", () =>
    Effect.gen(function* () {
      const calls: Array<readonly [string, unknown]> = [];
      const bodies: Record<string, unknown> = {
        slack_post_message: { ok: true, ts, permalink },
        slack_reply_to_thread: { ok: true, ts: "not a ts" },
        slack_draft_message: { ok: true },
        slack_open_dm: { ok: true, channel: {} },
        slack_find_user: { ok: false, error: "users_not_found" },
      };
      const writer = yield* SlackWriter.make((tool, args) =>
        Effect.sync(() => {
          calls.push([tool, args]);
          return bodies[tool];
        }),
      );
      expect(yield* writer.postMessage(message)).toEqual({ ts, permalink });
      expect(yield* Effect.flip(writer.replyToThread({ ...message, threadTs }))).toMatchObject({
        _tag: "SlackError",
        reason: "unavailable",
      });
      expect(yield* writer.draftMessage({ ...message, threadTs })).toBeUndefined();
      expect(yield* Effect.flip(writer.openDm({ userId: "U0000000001" }))).toMatchObject({
        _tag: "SlackError",
        reason: "failed",
      });
      expect(yield* writer.findUserByEmail({ email: "missing@example.com" })).toBeNull();
      expect(calls).toEqual([
        ["slack_post_message", { channel_id: channelId, text }],
        ["slack_reply_to_thread", { channel_id: channelId, thread_ts: threadTs, text }],
        ["slack_draft_message", { channel_id: channelId, thread_ts: threadTs, text }],
        ["slack_open_dm", { user_id: "U0000000001" }],
        ["slack_find_user", { email: "missing@example.com" }],
      ]);
    }),
  );

  it.effect.each([
    output(0, '{"ok":true,"user":null}'),
    output(3, '{"ok":false,"error":"users_not_found"}'),
  ])("returns null for a confirmed email miss", (result) =>
    Effect.gen(function* () {
      const { writer } = yield* fakeWriter(Effect.succeed(result));
      expect(yield* writer.findUserByEmail({ email: "missing@example.com" })).toBeNull();
    }),
  );

  it.effect("queues one-past-four writes and releases the permit after a failure", () =>
    Effect.gen(function* () {
      const releaseFirst = yield* Deferred.make<void>();
      const releaseRest = yield* Deferred.make<void>();
      const fifthStarted = yield* Deferred.make<void>();
      const starts: number[] = [];
      const writer = yield* SlackWriter.SlackWriter.pipe(
        Effect.provide(SlackWriter.layer({ command }).pipe(Layer.provide(cliOnly))),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.gen(function* () {
              const { text } = JSON.parse(input.stdin!) as { text: string };
              const index = Number(text);
              starts.push(index);
              if (index === 5) yield* Deferred.succeed(fifthStarted, undefined);
              yield* Deferred.await(index === 1 ? releaseFirst : releaseRest);
              return index === 1 ? output(2) : output(0, '{"ok":true}');
            }),
        }),
      );
      const fibers = yield* Effect.forEach([1, 2, 3, 4, 5], (index) =>
        writer
          .draftMessage({ channelId, text: String(index) })
          .pipe(Effect.result, Effect.forkChild({ startImmediately: true })),
      );
      expect(starts).toEqual([1, 2, 3, 4]);
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Deferred.await(fifthStarted);
      expect(starts).toEqual([1, 2, 3, 4, 5]);
      yield* Deferred.succeed(releaseRest, undefined);
      const [first, ...rest] = yield* Fiber.joinAll(fibers);
      expect(first).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "SlackError", reason: "unauthenticated" },
      });
      expect(rest.map(({ _tag }) => _tag)).toEqual(["Success", "Success", "Success", "Success"]);
    }),
  );
});
