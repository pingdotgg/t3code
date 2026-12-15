// oxlint-disable effecttsgo/node-builtin-import -- Plays latchd's agent socket over a real Unix socket.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ThreadId, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as LatchRevocation from "./LatchRevocation.ts";

/** latchd's agent socket: records each request line and answers with `reply`, raw if a string. */
const fakeLatchd = Effect.fn("test.fakeLatchd")(function* (
  reply: (request: { readonly id: string }) => object | string | null = (request) => ({
    v: 1,
    id: request.id,
    code: "ok",
    payload: { kind: "session_revoked", revoked: 0 },
  }),
) {
  // `/tmp`, not `os.tmpdir()`: a long TMPDIR pushes the path past the socket limit.
  const dir = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp("/tmp/t3-latch-")),
    (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
  );
  const path = NodePath.join(dir, "agent.sock");
  const received = yield* Queue.unbounded<Record<string, unknown>>();
  const server = NodeNet.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end === -1) return;
      const request = JSON.parse(buffer.slice(0, end));
      Queue.offerUnsafe(received, request);
      const answer = reply(request);
      if (answer === null) socket.end();
      else if (typeof answer === "string") socket.write(answer);
      else socket.write(`${JSON.stringify(answer)}\n`);
    });
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(path, () => resume(Effect.void));
    }),
    () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  return { dir, path, received };
});

const threadId = ThreadId.make("thread:latch");

describe("latchRevokeSockets", () => {
  const home = "/Users/me";
  const sockets = (
    env: Readonly<Record<string, string>>,
    platform: NodeJS.Platform,
  ): ReadonlyArray<LatchRevocation.LatchRevokeSocket> =>
    LatchRevocation.latchRevokeSockets({ env, platform, home });

  it("takes the revoke, then the agent, then the admin socket from the environment", () => {
    const all = {
      LATCH_REVOKE_SOCKET: "/run/revoke.sock",
      LATCH_AGENT_SOCKET: "/run/latch/agent.sock",
      LATCH_ADMIN_SOCKET: "/run/latch/admin.sock",
    };
    assert.deepStrictEqual(sockets(all, "darwin"), [
      { path: "/run/revoke.sock", ownedBySelf: false },
    ]);
    assert.deepStrictEqual(sockets({ ...all, LATCH_REVOKE_SOCKET: " " }, "linux"), [
      { path: "/run/latch/agent.sock", ownedBySelf: false },
    ]);
    assert.deepStrictEqual(sockets({ LATCH_ADMIN_SOCKET: "/run/latch/admin.sock" }, "win32"), [
      { path: "/run/latch/admin.sock", ownedBySelf: false },
    ]);
  });

  it("falls back to latch's agent socket per platform", () => {
    assert.deepStrictEqual(sockets({}, "darwin"), [
      { path: "/Users/me/Library/Caches/latch/agent.sock", ownedBySelf: true },
    ]);
    assert.deepStrictEqual(sockets({ XDG_RUNTIME_DIR: "/run/user/1000" }, "linux"), [
      { path: "/run/latch/agent.sock", ownedBySelf: false },
      { path: "/run/user/1000/latch/agent.sock", ownedBySelf: true },
    ]);
    assert.deepStrictEqual(sockets({}, "linux"), [
      { path: "/run/latch/agent.sock", ownedBySelf: false },
    ]);
    assert.deepStrictEqual(sockets({}, "win32"), []);
  });
});

describe("replyLineReader", () => {
  it("decodes a character split across chunks whole", () => {
    const line = Buffer.from(`{"v":1,"note":"é"}\n`);
    const split = line.indexOf(0xc3) + 1;
    const read = LatchRevocation.replyLineReader();
    assert.isUndefined(read(line.subarray(0, split)));
    assert.strictEqual(read(line.subarray(split)), `{"v":1,"note":"é"}`);
  });

  it("gives up on a line longer than the cap, counted in bytes", () => {
    assert.strictEqual(LatchRevocation.replyLineReader(4)(Buffer.from("éé\n")), "éé");
    assert.isNull(LatchRevocation.replyLineReader(4)(Buffer.from("ééé\n")));
    const read = LatchRevocation.replyLineReader(4);
    assert.isUndefined(read(Buffer.from("ab")));
    assert.isNull(read(Buffer.from("cde")));
  });
});

describe("revokesLeases", () => {
  it("narrows only when the thread stops", () => {
    for (const type of ["thread.settled", "thread.archived", "thread.deleted"] as const) {
      assert.isTrue(LatchRevocation.revokesLeases({ type }), type);
    }
    for (const type of ["thread.unsettled", "thread.unarchived", "run.updated"] as const) {
      assert.isFalse(LatchRevocation.revokesLeases({ type }), type);
    }
  });
});

describe("revokeThread", () => {
  it.effect("sends one unsigned session_revoke line and reads latchd's answer", () =>
    Effect.gen(function* () {
      const latchd = yield* fakeLatchd();
      const socket = [{ path: latchd.path, ownedBySelf: false }];
      assert.strictEqual(
        yield* LatchRevocation.revokeThread(socket, threadId, undefined),
        "revoked",
      );
      const request = yield* Queue.take(latchd.received);
      assert.deepStrictEqual(Object.keys(request), ["v", "id", "op", "session_id"]);
      assert.deepStrictEqual(
        { ...request, id: "" },
        { v: 1, id: "", op: "session_revoke", session_id: threadId },
      );
    }).pipe(Effect.scoped),
  );

  const outcomeFor = (reply: (request: { readonly id: string }) => object | string) =>
    Effect.gen(function* () {
      const latchd = yield* fakeLatchd(reply);
      return yield* LatchRevocation.revokeThread(
        [{ path: latchd.path, ownedBySelf: false }],
        threadId,
        0,
      );
    });

  it.effect("accepts agent.sock's and admin.sock's success replies", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* outcomeFor(({ id }) => ({
          v: 1,
          id,
          code: "ok",
          payload: { kind: "session_revoked", revoked: 3 },
        })),
        "revoked",
      );
      assert.strictEqual(
        yield* outcomeFor(({ id }) => ({
          v: 1,
          id,
          ok: true,
          code: "ok",
          message: "thread leases revoked",
          details: { revoked_count: 3 },
        })),
        "revoked",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refuses error codes and malformed or contradictory replies", () =>
    Effect.gen(function* () {
      const payload = { kind: "session_revoked", revoked: 1 };
      const replies: ReadonlyArray<(request: { readonly id: string }) => object | string> = [
        ({ id }) => ({ v: 1, id, code: "forbidden", message: "no" }),
        ({ id }) => ({ v: 1, id, ok: false, code: "denied", message: "no" }),
        ({ id }) => ({ v: 1, id, code: "ok" }),
        ({ id }) => ({ v: 1, id, code: "ok", payload: { ...payload, kind: "lease_revoked" } }),
        ({ id }) => ({ v: 1, id, code: "ok", payload: { ...payload, revoked: -1 } }),
        ({ id }) => ({ v: 1, id, code: "ok", payload: { ...payload, revoked: 1.5 } }),
        ({ id }) => ({ v: 1, id, code: "ok", payload: { ...payload, revoked: "1" } }),
        ({ id }) => ({ v: 1, id, code: "ok", ok: false, payload }),
        ({ id }) => ({ v: 1, id, ok: true }),
        () => ({ v: 1, id: "someone-else", code: "ok", payload }),
        ({ id }) => [{ v: 1, id, code: "ok", payload }],
        () => "not json\n",
      ];
      for (const [index, reply] of replies.entries()) {
        assert.strictEqual(yield* outcomeFor(reply), "refused", `reply ${index}`);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("reports a closed or missing socket without failing", () =>
    Effect.gen(function* () {
      const closing = yield* fakeLatchd(() => null);
      assert.strictEqual(
        yield* LatchRevocation.revokeThread(
          [{ path: closing.path, ownedBySelf: false }],
          threadId,
          0,
        ),
        "unreachable",
      );
      assert.strictEqual(
        yield* LatchRevocation.revokeThread(
          [{ path: NodePath.join(closing.dir, "missing.sock"), ownedBySelf: false }],
          threadId,
          0,
        ),
        "unreachable",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("gives up on a reply longer than the cap", () =>
    Effect.gen(function* () {
      const latchd = yield* fakeLatchd(() => `${"x".repeat(65537)}\n`);
      assert.strictEqual(
        yield* LatchRevocation.revokeThread(
          [{ path: latchd.path, ownedBySelf: false }],
          threadId,
          0,
        ),
        "unreachable",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("uses a configured or shared socket another uid owns", () =>
    Effect.gen(function* () {
      const latchd = yield* fakeLatchd();
      const uid = NodeOS.userInfo().uid;
      assert.strictEqual(
        yield* LatchRevocation.revokeThread(
          [{ path: latchd.path, ownedBySelf: false }],
          threadId,
          uid + 1,
        ),
        "revoked",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("skips a link to a socket and a socket every user can write", () =>
    Effect.gen(function* () {
      const latchd = yield* fakeLatchd();
      const link = NodePath.join(latchd.dir, "link.sock");
      yield* Effect.promise(() => NodeFSP.symlink(latchd.path, link));
      assert.strictEqual(
        yield* LatchRevocation.revokeThread([{ path: link, ownedBySelf: false }], threadId, 0),
        "unreachable",
      );
      yield* Effect.promise(() => NodeFSP.chmod(latchd.path, 0o777));
      assert.strictEqual(
        yield* LatchRevocation.revokeThread(
          [{ path: latchd.path, ownedBySelf: false }],
          threadId,
          0,
        ),
        "unreachable",
      );
      assert.strictEqual(yield* Queue.size(latchd.received), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("tries each socket in order and uses the first usable one", () =>
    Effect.gen(function* () {
      const latchd = yield* fakeLatchd();
      const missing = { path: NodePath.join(latchd.dir, "missing.sock"), ownedBySelf: false };
      assert.strictEqual(
        yield* LatchRevocation.revokeThread(
          [missing, { path: latchd.path, ownedBySelf: false }],
          threadId,
          0,
        ),
        "revoked",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("uses a per-user default only when it is this user's own socket", () =>
    Effect.gen(function* () {
      const latchd = yield* fakeLatchd();
      const socket = [{ path: latchd.path, ownedBySelf: true }];
      const uid = NodeOS.userInfo().uid;
      assert.strictEqual(
        yield* LatchRevocation.revokeThread(socket, threadId, uid + 1),
        "unreachable",
      );
      assert.strictEqual(yield* Queue.size(latchd.received), 0);
      assert.strictEqual(yield* LatchRevocation.revokeThread(socket, threadId, uid), "revoked");
    }).pipe(Effect.scoped),
  );
});

describe("LatchRevocation", () => {
  it.effect("revokes a thread's leases when it settles, is archived or is deleted", () =>
    Effect.gen(function* () {
      const latchd = yield* fakeLatchd();
      const events = (
        [
          "run.updated",
          "thread.settled",
          "thread.unsettled",
          "thread.archived",
          "thread.deleted",
        ] as const
      ).map(
        (type, index) =>
          ({
            type,
            threadId: ThreadId.make(`thread:${index}`),
          }) as unknown as OrchestrationV2DomainEvent,
      );
      yield* Effect.gen(function* () {
        const revoke = yield* LatchRevocation.ThreadLeaseRevocation;
        yield* revoke(ThreadId.make("explicit-stop"));
        yield* LatchRevocation.start(Stream.fromIterable(events));
        const revoked = new Set<unknown>();
        for (let index = 0; index < 4; index++) {
          revoked.add((yield* Queue.take(latchd.received)).session_id);
        }
        assert.deepStrictEqual(
          revoked,
          new Set(["explicit-stop", "thread:1", "thread:3", "thread:4"]),
        );
      }).pipe(
        Effect.provide(LatchRevocation.layer),
        Effect.provideService(HostProcess.Environment, { LATCH_AGENT_SOCKET: latchd.path }),
      );
    }).pipe(Effect.scoped),
  );
});
