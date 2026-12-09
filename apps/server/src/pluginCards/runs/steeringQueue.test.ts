import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { PluginRunMessage, PluginRunSendInput } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../../processRunner.ts";
import { makeSteeringQueue } from "./steeringQueue.ts";

const services = Layer.provideMerge(ProcessRunner.layer, NodeServices.layer);
const slug = "alpha-refactor";
const now = "2026-11-30T12:00:00.000Z";
const createdAt = "2026-11-29T12:00:00.000Z";
const retired = {
  status: "failed",
  reason: "refused",
  detail: "Terminal steering was retired. Open the pair's sessions to message them.",
  updatedAt: now,
} as const;

const storedMessage = (
  id: string,
  status: PluginRunMessage["status"],
  fields: Partial<PluginRunMessage> = {},
) => ({
  id,
  slug,
  to: "supervisor",
  text: id,
  sentText: id,
  filePath: null,
  attachmentCount: 0,
  status,
  reason: null,
  detail: null,
  targetSessionId: null,
  attempts: 0,
  createdAt,
  updatedAt: createdAt,
  deliveredAt: null,
  ...fields,
  clientRequestId: `req-${id}`,
  epoch: 1,
});

const ref = (messageId: string) => ({ slug, messageId });

const setup = Effect.fn("SteeringQueueTest.setup")(function* (contents?: string) {
  yield* TestClock.setTime(Date.parse(now));
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-steering-" });
  const statePath = `${root}/steering.json`;
  const dp = `${root}/dp`;
  yield* fs.copyFile(`${import.meta.dirname}/fixtures/fake-dp.sh`, dp);
  yield* fs.chmod(dp, 0o755);
  if (contents !== undefined) yield* fs.writeFileString(statePath, contents);

  let failSave = false;
  let renames = 0;
  const make = () =>
    makeSteeringQueue({ statePath, initiativesRoot: root }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        rename: (from, to) =>
          Effect.suspend(() => {
            if (failSave) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "WriteZero",
                  module: "FileSystem",
                  method: "rename",
                }),
              );
            }
            renames++;
            return fs.rename(from, to);
          }),
      }),
      Effect.provideService(HostProcess.HomeDirectory, root),
      Effect.provideService(HostProcess.Environment, {
        PATH: `${root}:/usr/bin:/bin`,
        FAKE_DP_DIR: root,
      }),
    );

  return {
    make,
    failSave: () => {
      failSave = true;
    },
    renames: () => renames,
    persisted: fs
      .readFileString(statePath)
      .pipe(Effect.map((text) => JSON.parse(text) as { v: number; messages: PluginRunMessage[] })),
    exists: fs.exists(statePath),
    calls: fs.readFileString(`${root}/calls.log`).pipe(Effect.orElseSucceed(() => "")),
  };
});

const state = (...messages: ReturnType<typeof storedMessage>[]) =>
  JSON.stringify({ v: 1, messages });

const sendInput = (fields: Partial<PluginRunSendInput> = {}): PluginRunSendInput => ({
  slug,
  to: "supervisor",
  text: "Pause after this wave",
  clientRequestId: "req-original",
  ...fields,
});

const attachment = (bytes: number) => ({
  fileName: "note.txt",
  mediaType: "text/plain",
  bytes: new Uint8Array(bytes),
});

it.layer(services)("steering queue", (it) => {
  it.effect.each([
    ["a supervisor message", sendInput()],
    ["a driver message", sendInput({ to: "driver" })],
    ["empty text", sendInput({ text: "" })],
    ["a slash command", sendInput({ text: "/help" })],
    ["a shell command", sendInput({ text: "! pwd" })],
    ["text at the old length limit", sendInput({ text: "x".repeat(65_536) })],
    ["text over the old length limit", sendInput({ text: "x".repeat(65_537) })],
    ["an empty attachment list", sendInput({ attachments: [] })],
    ["a zero-byte attachment", sendInput({ attachments: [attachment(0)] })],
    ["an attachment at the old byte limit", sendInput({ attachments: [attachment(5_242_880)] })],
    ["an attachment over the old byte limit", sendInput({ attachments: [attachment(5_242_881)] })],
    [
      "the old attachment count limit",
      sendInput({ attachments: Array.from({ length: 4 }, () => attachment(1)) }),
    ],
    [
      "more than the old attachment count limit",
      sendInput({ attachments: Array.from({ length: 5 }, () => attachment(1)) }),
    ],
    ["an unknown run", sendInput({ slug: "unknown" })],
  ] as const)("refuses %s before doing any work", ([, input]) =>
    Effect.gen(function* () {
      const h = yield* setup();
      const queue = yield* h.make();
      const error = yield* Effect.flip(queue.send(input));
      expect([error.reason, error.detail]).toEqual(["steering-unavailable", undefined]);
      expect(yield* queue.messagesFor(input.slug)).toEqual([]);
      expect(yield* h.exists).toBe(false);
      expect(yield* h.calls).toBe("");
    }),
  );

  it.effect("refuses concurrent duplicates without changing the original message", () =>
    Effect.gen(function* () {
      const original = storedMessage("original", "delivered");
      const h = yield* setup(state(original));
      const queue = yield* h.make();
      const errors = yield* Effect.all(
        [Effect.flip(queue.send(sendInput())), Effect.flip(queue.send(sendInput()))],
        { concurrency: "unbounded" },
      );
      expect(errors.map(({ reason, detail }) => [reason, detail])).toEqual([
        ["steering-unavailable", undefined],
        ["steering-unavailable", undefined],
      ]);
      expect((yield* queue.messagesFor(slug)).map(({ id, status }) => [id, status])).toEqual([
        ["original", "delivered"],
      ]);
      expect(yield* h.persisted).toEqual({ v: 1, messages: [original] });
      expect(yield* h.calls).toBe("");
    }),
  );

  it.effect.each([
    ["failed supervisor message", "failed", "supervisor"],
    ["failed driver message", "failed", "driver"],
    ["stuck message", "stuck", "supervisor"],
    ["delivered message", "delivered", "driver"],
    ["unknown message", null, "driver"],
  ] as const)("refuses retry for a %s without changing history", ([, status, to]) =>
    Effect.gen(function* () {
      const messages = status === null ? [] : [storedMessage("retry", status, { to })];
      const h = yield* setup(state(...messages));
      const queue = yield* h.make();
      const error = yield* Effect.flip(queue.retry(ref("retry")));
      expect([error.reason, error.detail]).toEqual(["steering-unavailable", undefined]);
      expect(yield* h.persisted).toEqual({ v: 1, messages });
      expect(yield* h.calls).toBe("");
    }),
  );

  it.effect.each(["queued", "sending", "unconfirmed"] as const)(
    "settles a persisted %s message once and preserves its history",
    (status) =>
      Effect.gen(function* () {
        const pending = storedMessage("pending", status, {
          to: "driver",
          reason: "ambiguous",
          detail: "Previous detail",
          targetSessionId: "driver-session",
          attempts: 1,
        });
        const delivered = storedMessage("delivered", "delivered", { deliveredAt: createdAt });
        const h = yield* setup(state(delivered, pending));
        const queue = yield* h.make();
        const { clientRequestId: _pendingRequest, epoch: _pendingEpoch, ...pendingWire } = pending;
        const {
          clientRequestId: _deliveredRequest,
          epoch: _deliveredEpoch,
          ...deliveredWire
        } = delivered;
        const migrated = { ...pendingWire, ...retired };
        expect(yield* queue.messagesFor(slug)).toEqual([deliveredWire, migrated]);
        expect(yield* queue.messagesFor("unknown")).toEqual([]);
        expect(yield* h.persisted).toMatchObject({ v: 1, messages: [deliveredWire, migrated] });
        expect(h.renames()).toBe(1);
        yield* TestClock.adjust("31 seconds");
        const reopened = yield* h.make();
        expect(yield* reopened.messagesFor(slug)).toEqual([deliveredWire, migrated]);
        expect(h.renames()).toBe(1);
        expect(yield* h.calls).toBe("");
      }),
  );

  it.effect("settles all pending messages together even above the settled history limit", () =>
    Effect.gen(function* () {
      const pending = Array.from({ length: 21 }, (_, index) =>
        storedMessage(`pending-${index + 1}`, "queued"),
      );
      const h = yield* setup(state(...pending));
      const queue = yield* h.make();
      expect(
        (yield* queue.messagesFor(slug)).map(({ id, status, reason }) => [id, status, reason]),
      ).toEqual(pending.map(({ id }) => [id, "failed", "refused"]));
      expect((yield* h.persisted).messages).toHaveLength(21);
      expect(h.renames()).toBe(1);
      expect(yield* h.calls).toBe("");
    }),
  );

  it.effect("shows a retired message even when startup cannot save it", () =>
    Effect.gen(function* () {
      const pending = storedMessage("pending", "queued");
      const h = yield* setup(state(pending));
      h.failSave();
      const queue = yield* h.make();
      expect(yield* queue.messagesFor(slug)).toMatchObject([{ id: "pending", ...retired }]);
      expect(yield* h.persisted).toEqual({ v: 1, messages: [pending] });
      expect(yield* h.calls).toBe("");
    }),
  );

  it.effect("keeps the newest twenty settled messages per run within seven days", () =>
    Effect.gen(function* () {
      const history = Array.from({ length: 21 }, (_, index) =>
        storedMessage(`delivered-${index + 1}`, "delivered"),
      );
      const h = yield* setup(
        state(
          ...history,
          storedMessage("expired", "cancelled", {
            slug: "other",
            updatedAt: "2026-11-23T11:59:59.999Z",
          }),
          storedMessage("boundary", "failed", {
            slug: "other",
            updatedAt: "2026-11-23T12:00:00.000Z",
          }),
        ),
      );
      const queue = yield* h.make();
      expect((yield* queue.messagesFor(slug)).map(({ id }) => id)).toEqual(
        history.slice(1).map(({ id }) => id),
      );
      expect((yield* queue.messagesFor("other")).map(({ id }) => id)).toEqual(["boundary"]);
      expect(h.renames()).toBe(0);
      expect(yield* h.calls).toBe("");
    }),
  );

  it.effect.each([
    ["missing", undefined],
    ["empty history", '{"v":1,"messages":[]}'],
    ["empty file", ""],
    ["malformed JSON", "{"],
    ["missing messages", '{"v":1}'],
    ["incompatible version", '{"v":2,"messages":[]}'],
    ["malformed message", '{"v":1,"messages":[{"id":"bad","status":"queued"}]}'],
  ] as const)("loads %s as empty history without rewriting it", ([, contents]) =>
    Effect.gen(function* () {
      const h = yield* setup(contents);
      const queue = yield* h.make();
      expect(yield* queue.messagesFor(slug)).toEqual([]);
      expect(h.renames()).toBe(0);
      expect(yield* h.calls).toBe("");
    }),
  );

  it.effect.each(["failed", "queued", "stuck"] as const)(
    "cancels a message persisted as %s and publishes the saved change",
    (status) =>
      Effect.gen(function* () {
        const h = yield* setup(state(storedMessage("cancel", status)));
        const queue = yield* h.make();
        const changed = yield* Stream.runHead(queue.changes).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* queue.cancel(ref("cancel"));
        expect(yield* Fiber.join(changed)).toMatchObject({ _tag: "Some" });
        expect(yield* queue.messagesFor(slug)).toMatchObject([
          { id: "cancel", status: "cancelled", updatedAt: now },
        ]);
        expect((yield* h.persisted).messages).toMatchObject([
          { id: "cancel", status: "cancelled", updatedAt: now },
        ]);
        expect((yield* Effect.flip(queue.cancel(ref("cancel")))).reason).toBe(
          "message-not-cancellable",
        );
        expect(yield* h.calls).toBe("");
      }),
  );

  it.effect.each([
    ["wrong run", { slug: "other", messageId: "cancel" }, "message-not-found"],
    ["unknown message", ref("unknown"), "message-not-found"],
    ["delivered message", ref("delivered"), "message-not-cancellable"],
  ] as const)("refuses to cancel a %s", ([, input, reason]) =>
    Effect.gen(function* () {
      const messages = [storedMessage("cancel", "failed"), storedMessage("delivered", "delivered")];
      const h = yield* setup(state(...messages));
      const queue = yield* h.make();
      expect((yield* Effect.flip(queue.cancel(input))).reason).toBe(reason);
      expect(yield* h.persisted).toEqual({ v: 1, messages });
      expect(h.renames()).toBe(0);
    }),
  );

  it.effect("persists one cancellation when two callers cancel the same message", () =>
    Effect.gen(function* () {
      const h = yield* setup(state(storedMessage("cancel", "failed")));
      const queue = yield* h.make();
      const results = yield* Effect.all(
        [Effect.result(queue.cancel(ref("cancel"))), Effect.result(queue.cancel(ref("cancel")))],
        { concurrency: "unbounded" },
      );
      expect(
        results
          .map((result) => (result._tag === "Success" ? "cancelled" : result.failure.reason))
          .sort(),
      ).toEqual(["cancelled", "message-not-cancellable"]);
      expect((yield* h.persisted).messages).toMatchObject([{ id: "cancel", status: "cancelled" }]);
      expect(h.renames()).toBe(1);
    }),
  );

  it.effect("preserves a failed message when its cancellation cannot be saved", () =>
    Effect.gen(function* () {
      const message = storedMessage("cancel", "failed");
      const h = yield* setup(state(message));
      const queue = yield* h.make();
      h.failSave();
      expect((yield* Effect.flip(queue.cancel(ref("cancel")))).reason).toBe("unavailable");
      expect(yield* queue.messagesFor(slug)).toMatchObject([
        { id: "cancel", status: "failed", updatedAt: createdAt },
      ]);
      expect(yield* h.persisted).toEqual({ v: 1, messages: [message] });
    }),
  );
});
