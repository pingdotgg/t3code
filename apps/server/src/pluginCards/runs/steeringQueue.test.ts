import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { PluginRunMessage, PluginRunSendInput } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../../processRunner.ts";
import { makeSteeringQueue } from "./steeringQueue.ts";

const FAKE_DP = `${import.meta.dirname}/fixtures/fake-dp.sh`;
const SLUG = "alpha-refactor";
const FIXTURE_DIR = "/home/user/projects/alpha";
const DRIVER = "00000000-0000-4000-8000-000000000002";
const SUPERVISOR = "00000000-0000-4000-8000-000000000003";
const NEXT_SUPERVISOR = "00000000-0000-4000-8000-0000000000aa";

const services = Layer.provideMerge(ProcessRunner.layer, NodeServices.layer);

interface Reply {
  readonly out: string;
  readonly code?: number;
}

const SENT: Reply = {
  out: JSON.stringify({ v: 1, type: "tab-send", ok: true, duplicate: false, outcome: "submitted" }),
};
const refusal = (code: number, errorCode: string, reason: string): Reply => ({
  out: JSON.stringify({
    v: 1,
    type: "tab-error",
    ok: false,
    code: errorCode,
    reason,
    msg: `tab: ${reason}`,
  }),
  code,
});
const BUSY = refusal(21, "tab_refused", "busy");
const UNSETTLED = refusal(21, "tab_refused", "unsettled_send");
const UNCONFIRMED = refusal(22, "tab_unconfirmed", "submit_unconfirmed");

const sendInput = (
  text: string,
  clientRequestId: string,
  extra: Partial<PluginRunSendInput> = {},
): PluginRunSendInput => ({ slug: SLUG, to: "supervisor", text, clientRequestId, ...extra });

const setup = Effect.fnUntraced(function* (
  seed?: (checkout: string) => unknown,
  wrap: {
    readonly fileSystem?: (fs: FileSystem.FileSystem) => FileSystem.FileSystem;
    readonly runner?: (
      runner: ProcessRunner.ProcessRunner["Service"],
    ) => ProcessRunner.ProcessRunner["Service"];
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-steering-" });
  const fakeDir = path.join(root, "fake");
  const bin = path.join(root, "bin");
  const checkout = path.join(root, "checkout");
  const statePath = path.join(root, "state", "steering.json");
  for (const dir of [fakeDir, bin, checkout]) yield* fs.makeDirectory(dir, { recursive: true });
  const stateAtSend = path.join(root, "state-at-send.json");
  // Snapshots the queue's state file at the moment dp would type the text.
  yield* fs.writeFileString(
    path.join(bin, "dp"),
    `#!/bin/sh\nif [ "$1 $2" = "tab send" ]; then cp '${statePath}' '${stateAtSend}'; fi\nexec '${FAKE_DP}' "$@"\n`,
  );
  yield* fs.chmod(path.join(bin, "dp"), 0o755);
  yield* fs.writeFileString(path.join(fakeDir, "next"), "1\n");
  if (seed !== undefined) {
    yield* fs.makeDirectory(path.dirname(statePath), { recursive: true });
    yield* fs.writeFileString(statePath, JSON.stringify(seed(checkout)));
  }

  const fixture = (yield* fs.readFileString(
    `${import.meta.dirname}/fixtures/pair-status.json`,
  )).replaceAll(FIXTURE_DIR, checkout);
  const pair = (edit: (json: string) => string = (json) => json): Reply => ({
    out: edit(fixture),
  });

  let step = 1;
  const script = Effect.fnUntraced(function* (...replies: ReadonlyArray<Reply>) {
    for (const reply of replies) {
      yield* fs.writeFileString(path.join(fakeDir, `${step}.out`), reply.out);
      yield* fs.writeFileString(path.join(fakeDir, `${step}.code`), `${reply.code ?? 0}\n`);
      step++;
    }
  });
  const calls = fs.readFileString(path.join(fakeDir, "calls.log")).pipe(
    Effect.orElseSucceed(() => ""),
    Effect.map((log) =>
      log
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.split("\t")),
    ),
  );
  const tabSends = calls.pipe(
    Effect.map((all) => all.filter((args) => args[0] === "tab" && args[1] === "send")),
  );

  const hostEnv = yield* HostProcess.Environment;
  const runner = yield* ProcessRunner.ProcessRunner;
  const queue = yield* makeSteeringQueue({ statePath, initiativesRoot: root }).pipe(
    Effect.provideService(HostProcess.Environment, {
      ...hostEnv,
      PATH: `${bin}:${hostEnv.PATH ?? ""}`,
      FAKE_DP_DIR: fakeDir,
    }),
    Effect.provideService(FileSystem.FileSystem, wrap.fileSystem?.(fs) ?? fs),
    Effect.provideService(ProcessRunner.ProcessRunner, wrap.runner?.(runner) ?? runner),
  );
  const changed = yield* Queue.unbounded<void>();
  yield* Stream.runForEach(queue.changes, () => Queue.offer(changed, undefined)).pipe(
    Effect.forkScoped({ startImmediately: true }),
  );
  const message = (id: string) =>
    queue.messagesFor(SLUG).pipe(Effect.map((all) => all.find((entry) => entry.id === id)));
  const until = Effect.fnUntraced(function* (
    id: string,
    accept: (message: PluginRunMessage) => boolean,
  ) {
    while (true) {
      const current = yield* message(id);
      if (current !== undefined && accept(current)) return current;
      yield* Queue.take(changed);
    }
  });
  const untilStatus = (id: string, status: PluginRunMessage["status"]) =>
    until(id, (current) => current.status === status);
  const readState = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map(
        (text) =>
          JSON.parse(text) as {
            v: number;
            messages: Array<PluginRunMessage & { epoch: number }>;
          },
      ),
    );
  const persisted = readState(statePath);
  const persistedAtSend = readState(stateAtSend);

  return {
    queue,
    checkout,
    pair,
    script,
    calls,
    tabSends,
    message,
    until,
    untilStatus,
    persisted,
    persistedAtSend,
  };
});

const keyOf = (args: ReadonlyArray<string>) => args[args.indexOf("--key") + 1];
const textOf = (args: ReadonlyArray<string>) => args[args.indexOf("--text") + 1];

it.layer(services)("steering queue", (it) => {
  it.effect("queues a message, then delivers it flattened to the current supervisor", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.script(h.pair(), h.pair(), SENT);
      const { message } = yield* h.queue.send(sendInput("Look at part 3\nthen merge", "req-1"));
      expect(message).toMatchObject({
        slug: SLUG,
        to: "supervisor",
        text: "Look at part 3\nthen merge",
        sentText: "Look at part 3 ⏎ then merge",
        filePath: null,
        status: "queued",
        attempts: 0,
        deliveredAt: null,
      });
      const delivered = yield* h.untilStatus(message.id, "delivered");
      expect(delivered).toMatchObject({ targetSessionId: SUPERVISOR, attempts: 1, reason: null });
      expect(delivered.deliveredAt).not.toBeNull();
      expect((yield* h.persistedAtSend).messages).toMatchObject([
        { id: message.id, status: "sending", targetSessionId: SUPERVISOR, attempts: 1 },
      ]);
      expect(yield* h.calls).toEqual([
        ["pair", "status", SLUG, "--json"],
        ["pair", "status", SLUG, "--json"],
        [
          "tab",
          "send",
          SUPERVISOR,
          "--text",
          "Look at part 3 ⏎ then merge",
          "--key",
          `rucode:${message.id}:${SUPERVISOR}:1`,
          "--json",
        ],
      ]);
      expect((yield* h.persisted).messages.map((entry) => [entry.id, entry.status])).toEqual([
        [message.id, "delivered"],
      ]);
    }),
  );

  it.effect("persists a message as queued while its role is unbound, and cancels it", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const unbound = h.pair((json) =>
        json.replace(`"session_id": "${DRIVER}"`, `"session_id": ""`),
      );
      yield* h.script(unbound, unbound);
      const { message } = yield* h.queue.send(sendInput("status?", "req-1", { to: "driver" }));
      yield* h.until(message.id, (current) => current.reason === "role-unbound");
      expect((yield* h.persisted).messages).toMatchObject([
        { id: message.id, status: "queued", reason: "role-unbound", to: "driver" },
      ]);
      expect(yield* h.tabSends).toEqual([]);

      yield* h.queue.cancel({ slug: SLUG, messageId: message.id });
      expect((yield* h.message(message.id))?.status).toBe("cancelled");
      const again = yield* h.queue.cancel({ slug: SLUG, messageId: message.id }).pipe(Effect.flip);
      expect(again.reason).toBe("message-not-cancellable");
      const unknown = yield* h.queue.cancel({ slug: SLUG, messageId: "nope" }).pipe(Effect.flip);
      expect(unknown.reason).toBe("message-not-found");
    }),
  );

  it.effect("keeps a busy message queued and retries it on a nudge with the same key", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.script(h.pair(), h.pair(), BUSY, h.pair(), SENT);
      const { message } = yield* h.queue.send(sendInput("hello", "req-1"));
      const waiting = yield* h.until(message.id, (current) => current.reason === "busy");
      expect(waiting).toMatchObject({ status: "queued", detail: "tab: busy", attempts: 1 });
      yield* h.queue.nudge(SLUG);
      expect(yield* h.untilStatus(message.id, "delivered")).toMatchObject({ attempts: 2 });
      const key = `rucode:${message.id}:${SUPERVISOR}:1`;
      expect((yield* h.tabSends).map((args) => [args[2], keyOf(args)])).toEqual([
        [SUPERVISOR, key],
        [SUPERVISOR, key],
      ]);
    }),
  );

  it.effect("delivers to the supervisor that took over between attempts, under a new key", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const rolledOver = h.pair((json) => json.replaceAll(SUPERVISOR, NEXT_SUPERVISOR));
      yield* h.script(h.pair(), h.pair(), BUSY, rolledOver, SENT);
      const { message } = yield* h.queue.send(sendInput("hello", "req-1"));
      yield* h.until(message.id, (current) => current.reason === "busy");
      yield* h.queue.nudge(SLUG);
      expect(yield* h.untilStatus(message.id, "delivered")).toMatchObject({
        targetSessionId: NEXT_SUPERVISOR,
      });
      expect((yield* h.tabSends).map((args) => [args[2], keyOf(args)])).toEqual([
        [SUPERVISOR, `rucode:${message.id}:${SUPERVISOR}:1`],
        [NEXT_SUPERVISOR, `rucode:${message.id}:${NEXT_SUPERVISOR}:1`],
      ]);
    }),
  );

  it.effect("never resends an unconfirmed message on a nudge or the 30 s wake", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.script(h.pair(), h.pair(), UNCONFIRMED);
      const first = (yield* h.queue.send(sendInput("first", "req-1"))).message;
      expect(yield* h.untilStatus(first.id, "unconfirmed")).toMatchObject({
        reason: "ambiguous",
        detail: "tab: submit_unconfirmed",
      });
      yield* h.queue.nudge(SLUG);

      // A busy driver message keeps the 30 s wake armed, so the wake runs a real retry pass.
      yield* h.script(h.pair(), h.pair(), BUSY, h.pair(), SENT);
      const second = (yield* h.queue.send(sendInput("second", "req-2", { to: "driver" }))).message;
      yield* h.until(second.id, (current) => current.reason === "busy");
      yield* TestClock.adjust("30 seconds");
      yield* h.untilStatus(second.id, "delivered");

      expect((yield* h.message(first.id))?.status).toBe("unconfirmed");
      expect((yield* h.tabSends).map(keyOf)).toEqual([
        `rucode:${first.id}:${SUPERVISOR}:1`,
        `rucode:${second.id}:${DRIVER}:1`,
        `rucode:${second.id}:${DRIVER}:1`,
      ]);
    }),
  );

  it.effect("sends an unconfirmed message once more on retry, under the next epoch", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.script(h.pair(), h.pair(), UNCONFIRMED, h.pair(), SENT);
      const { message } = yield* h.queue.send(sendInput("hello", "req-1"));
      yield* h.untilStatus(message.id, "unconfirmed");
      const retried = yield* h.queue.retry({ slug: SLUG, messageId: message.id });
      expect(retried.message).toMatchObject({ id: message.id, status: "queued", reason: null });
      expect(yield* h.untilStatus(message.id, "delivered")).toMatchObject({ attempts: 2 });
      expect((yield* h.tabSends).map(keyOf)).toEqual([
        `rucode:${message.id}:${SUPERVISOR}:1`,
        `rucode:${message.id}:${SUPERVISOR}:2`,
      ]);
      const notRetryable = yield* h.queue
        .retry({ slug: SLUG, messageId: message.id })
        .pipe(Effect.flip);
      expect(notRetryable.reason).toBe("message-not-retryable");
    }),
  );

  it.effect("creates one message and one delivery for a repeated clientRequestId", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.script(h.pair(), h.pair(), SENT);
      const [first, second] = yield* Effect.all(
        [h.queue.send(sendInput("hello", "req-1")), h.queue.send(sendInput("hello", "req-1"))],
        { concurrency: "unbounded" },
      );
      expect(second.message.id).toBe(first.message.id);
      yield* h.untilStatus(first.message.id, "delivered");
      const later = yield* h.queue.send(sendInput("hello", "req-1"));
      expect(later.message).toMatchObject({ id: first.message.id, status: "delivered" });
      expect(yield* h.queue.messagesFor(SLUG)).toHaveLength(1);
      expect(yield* h.calls).toHaveLength(3);
      expect(yield* h.tabSends).toHaveLength(1);
    }),
  );

  it.effect("keeps both of two sends that wait for the queue together", () =>
    Effect.gen(function* () {
      const persistEntered = yield* Deferred.make<void>();
      const persistRelease = yield* Deferred.make<void>();
      let holdPersist = true;
      const lookupsDone = yield* Queue.unbounded<void>();
      const lookupRelease = yield* Deferred.make<void>();
      let holdLookups = false;
      const h = yield* setup(undefined, {
        // The queue persists only through renames, so this holds the first send inside the lock.
        fileSystem: (fs) => ({
          ...fs,
          rename: (from, to) =>
            Effect.suspend(() => {
              if (!holdPersist) return fs.rename(from, to);
              holdPersist = false;
              return Deferred.succeed(persistEntered, undefined).pipe(
                Effect.andThen(Deferred.await(persistRelease)),
                Effect.andThen(fs.rename(from, to)),
              );
            }),
        }),
        // Released after dp answers, so only synchronous work separates a send from the lock.
        runner: (runner) => ({
          run: (input) =>
            Effect.suspend(() =>
              holdLookups && input.args[0] === "pair"
                ? runner
                    .run(input)
                    .pipe(
                      Effect.tap(() =>
                        Queue.offer(lookupsDone, undefined).pipe(
                          Effect.andThen(Deferred.await(lookupRelease)),
                        ),
                      ),
                    )
                : runner.run(input),
            ),
        }),
      });

      const first = yield* h.queue.send(sendInput("first", "req-1")).pipe(Effect.forkScoped);
      yield* Deferred.await(persistEntered);
      holdLookups = true;
      const second = yield* h.queue.send(sendInput("second", "req-2")).pipe(Effect.forkScoped);
      const third = yield* h.queue.send(sendInput("third", "req-3")).pipe(Effect.forkScoped);
      yield* Queue.take(lookupsDone);
      yield* Queue.take(lookupsDone);
      holdLookups = false;
      yield* Deferred.succeed(lookupRelease, undefined);
      yield* Deferred.succeed(persistRelease, undefined);

      const sent = [
        (yield* Fiber.join(first)).message,
        (yield* Fiber.join(second)).message,
        (yield* Fiber.join(third)).message,
      ];
      const byText = (entries: ReadonlyArray<PluginRunMessage>) =>
        entries.map((entry) => [entry.text, entry.id]).sort();
      const expected = byText(sent);
      expect(expected.map(([text]) => text)).toEqual(["first", "second", "third"]);
      expect(byText(yield* h.queue.messagesFor(SLUG))).toEqual(expected);
      expect(byText((yield* h.persisted).messages)).toEqual(expected);
    }),
  );

  it.effect("reloads a message persisted mid-send as unconfirmed and never sends it", () =>
    Effect.gen(function* () {
      const stored = (id: string, status: string, epoch: number) => ({
        id,
        slug: SLUG,
        to: "supervisor",
        text: id,
        sentText: id,
        filePath: null,
        attachmentCount: 0,
        status,
        reason: null,
        detail: null,
        targetSessionId: status === "sending" ? SUPERVISOR : null,
        attempts: status === "sending" ? 1 : 0,
        createdAt: "1970-01-01T00:00:00.000Z",
        updatedAt: "1970-01-01T00:00:00.000Z",
        deliveredAt: null,
        clientRequestId: `req-${id}`,
        epoch,
      });
      const h = yield* setup(() => ({
        v: 1,
        messages: [stored("in-flight", "sending", 1), stored("behind", "queued", 1)],
      }));
      yield* h.script(h.pair(), SENT);
      yield* h.untilStatus("behind", "delivered");
      yield* h.queue.nudge(SLUG);
      expect(yield* h.message("in-flight")).toMatchObject({
        status: "unconfirmed",
        reason: "ambiguous",
      });
      expect((yield* h.persisted).messages.map((entry) => [entry.id, entry.status])).toEqual([
        ["in-flight", "unconfirmed"],
        ["behind", "delivered"],
      ]);
      expect((yield* h.tabSends).map(textOf)).toEqual(["behind"]);
    }),
  );

  it.effect("refuses slash and bang commands before calling dp", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const slash = yield* h.queue.send(sendInput("/model opus", "req-1")).pipe(Effect.flip);
      expect([slash.reason, slash.detail]).toEqual(["message-refused", "slash-command"]);
      const bang = yield* h.queue.send(sendInput("  !rm -rf .", "req-2")).pipe(Effect.flip);
      expect([bang.reason, bang.detail]).toEqual(["message-refused", "bang-command"]);
      const hidden = yield* h.queue.send(sendInput("\u0001!echo hi", "req-3")).pipe(Effect.flip);
      expect([hidden.reason, hidden.detail]).toEqual(["message-refused", "bang-command"]);
      expect(yield* h.queue.messagesFor(SLUG)).toEqual([]);
      expect(yield* h.calls).toEqual([]);
    }),
  );

  it.effect("refuses an unknown run and a closed run", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.script(h.pair(), h.pair());
      const unknown = yield* h.queue
        .send(sendInput("hello", "req-1", { slug: "no-such-run" }))
        .pipe(Effect.flip);
      expect(unknown.reason).toBe("run-not-found");
      const closed = yield* h.queue
        .send(sendInput("hello", "req-2", { slug: "gamma-docs" }))
        .pipe(Effect.flip);
      expect(closed.reason).toBe("run-closed");
      expect(yield* h.tabSends).toEqual([]);
    }),
  );

  it.effect("writes a long message to a file in the pair's checkout and sends Read <path>", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const h = yield* setup();
      yield* h.script(h.pair(), h.pair(), SENT);
      const text = `${"line of feedback\n".repeat(300)}end`;
      const { message } = yield* h.queue.send(sendInput(text, "req-1"));
      const dir = path.join(h.checkout, ".claude", "work", "rucode-messages", message.id);
      const file = path.join(dir, "message.md");
      expect(message).toMatchObject({ filePath: file, sentText: `Read ${file}` });
      expect(yield* fs.readFileString(file)).toContain(text);
      yield* h.untilStatus(message.id, "delivered");
      expect((yield* h.tabSends).map(textOf)).toEqual([`Read ${file}`]);
    }),
  );

  it.effect("writes attachments beside the message file and lists them in it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const h = yield* setup();
      yield* h.script(h.pair());
      const bytes = new Uint8Array([137, 80, 78, 71]);
      const { message } = yield* h.queue.send(
        sendInput("see screenshot", "req-1", {
          attachments: [{ fileName: "../../escape.png", mediaType: "image/png", bytes }],
        }),
      );
      const dir = path.join(h.checkout, ".claude", "work", "rucode-messages", message.id);
      expect(message).toMatchObject({
        attachmentCount: 1,
        filePath: path.join(dir, "message.md"),
      });
      const listed = (yield* fs.readFileString(path.join(dir, "message.md")))
        .split("\n")
        .filter((line) => line.startsWith("- "))
        .map((line) => line.slice(2));
      expect(listed).toHaveLength(1);
      expect(path.dirname(listed[0]!)).toBe(dir);
      expect([...(yield* fs.readFile(listed[0]!))]).toEqual([137, 80, 78, 71]);
    }),
  );

  it.effect("marks a message stuck on an unsettled send and allows cancel or retry", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.script(h.pair(), h.pair(), UNSETTLED);
      const first = (yield* h.queue.send(sendInput("first", "req-1"))).message;
      expect(yield* h.untilStatus(first.id, "stuck")).toMatchObject({ reason: "unsettled-send" });
      yield* h.queue.cancel({ slug: SLUG, messageId: first.id });
      expect((yield* h.message(first.id))?.status).toBe("cancelled");

      yield* h.script(h.pair(), h.pair(), UNSETTLED, h.pair(), SENT);
      const second = (yield* h.queue.send(sendInput("second", "req-2"))).message;
      yield* h.untilStatus(second.id, "stuck");
      yield* h.queue.retry({ slug: SLUG, messageId: second.id });
      yield* h.untilStatus(second.id, "delivered");
      expect((yield* h.tabSends).map(keyOf)).toEqual([
        `rucode:${first.id}:${SUPERVISOR}:1`,
        `rucode:${second.id}:${SUPERVISOR}:1`,
        `rucode:${second.id}:${SUPERVISOR}:2`,
      ]);
    }),
  );

  it.effect("holds a second message behind a waiting first one in the same lane", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.script(h.pair(), h.pair(), BUSY);
      const first = (yield* h.queue.send(sendInput("first", "req-1"))).message;
      yield* h.until(first.id, (current) => current.reason === "busy");

      yield* h.script(h.pair(), h.pair(), BUSY);
      const second = (yield* h.queue.send(sendInput("second", "req-2"))).message;
      yield* h.until(first.id, (current) => current.attempts === 2);
      expect(yield* h.message(second.id)).toMatchObject({ status: "queued", attempts: 0 });

      yield* h.script(h.pair(), SENT, SENT);
      yield* h.queue.nudge(SLUG);
      yield* h.untilStatus(second.id, "delivered");
      expect((yield* h.tabSends).map(textOf)).toEqual(["first", "first", "first", "second"]);
    }),
  );
});
