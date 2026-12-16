// oxlint-disable effecttsgo/node-builtin-import -- writes the fake sidecar executable the adapter spawns.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as NodePtyAdapter from "./NodePtyAdapter.ts";
import * as SidecarPtyAdapter from "./SidecarPtyAdapter.ts";

// Answers a Spawn with one write: Spawned, "aé" with "é" split across two frames, and exit 7.
// The reply carries no device, as a sidecar that predates the field would send.
const FAKE_SIDECAR = `#!${process.execPath}
const frame = (type, payload) => {
  const out = Buffer.alloc(5 + payload.length);
  out.writeUInt32LE(payload.length + 1, 0);
  out[4] = type;
  payload.copy(out, 5);
  return out;
};
const data = (id, bytes) => {
  const payload = Buffer.alloc(4 + bytes.length);
  payload.writeUInt32LE(id, 0);
  Buffer.from(bytes).copy(payload, 4);
  return frame(67, payload);
};
let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 5 && pending.length >= 4 + pending.readUInt32LE(0)) {
    const length = pending.readUInt32LE(0);
    const type = pending[4];
    const payload = pending.subarray(5, 4 + length);
    pending = pending.subarray(4 + length);
    if (type !== 1) continue;
    const { id, env } = JSON.parse(payload.toString());
    // FAKE_PID names a real process so the adapter can find its terminal device.
    const pid = env.FAKE_PID === undefined ? 4242 : Number(env.FAKE_PID);
    const exit = Buffer.alloc(12);
    exit.writeUInt32LE(id, 0);
    exit.writeInt32LE(7, 4);
    // One write, so the adapter reads Spawned, the output and the exit in a single chunk.
    process.stdout.write(
      Buffer.concat([
        frame(65, Buffer.from(JSON.stringify({ id, pid }))),
        data(id, [0x61, 0xc3]),
        data(id, [0xa9]),
        frame(68, exit),
      ]),
      () => process.exit(0),
    );
  }
});
`;

const spawnThroughFakeSidecar = (env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pty-sidecar-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
    const sidecar = NodePath.join(dir, "ptylib-sidecar");
    NodeFS.writeFileSync(sidecar, FAKE_SIDECAR, { mode: 0o755 });
    vi.stubEnv("T3_PTY_SIDECAR", sidecar);
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    const adapter = yield* PtyAdapter.PtyAdapter.pipe(Effect.provide(SidecarPtyAdapter.layer));
    return yield* adapter.spawn({ shell: "/bin/sh", cwd: dir, cols: 80, rows: 24, env });
  });

it.effect(
  "keeps output sent with the spawn reply and decodes a character split across frames",
  () =>
    Effect.gen(function* () {
      const pty = yield* spawnThroughFakeSidecar({});
      assert.strictEqual(pty.pid, 4242);

      let output = "";
      pty.onData((text) => {
        output += text;
      });
      const exit = yield* Effect.promise(
        () => new Promise<PtyAdapter.PtyExitEvent>((resolve) => pty.onExit(resolve)),
      );
      assert.strictEqual(output, "aé");
      assert.strictEqual(exit.exitCode, 7);
    }).pipe(Effect.scoped),
);

// The terminal manager holds long writes until this device's shell reads raw input.
it.effect("reports the terminal device of the shell the sidecar started", () =>
  Effect.gen(function* () {
    // /proc and /dev/pts are Linux's.
    if ((yield* HostProcess.Platform) !== "linux") return;
    const nodePtyAdapter = yield* PtyAdapter.PtyAdapter.pipe(
      Effect.provide(NodePtyAdapter.layer.pipe(Layer.provide(NodeServices.layer))),
    );
    const shell = yield* nodePtyAdapter.spawn({
      shell: "/bin/sh",
      args: ["-c", "sleep 30"],
      cwd: NodeOS.tmpdir(),
      cols: 80,
      rows: 24,
      env: { PATH: "/usr/bin:/bin" },
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => shell.kill("SIGKILL")));
    assert.match(shell.device ?? "", /^\/dev\/pts\//);

    const pty = yield* spawnThroughFakeSidecar({ FAKE_PID: String(shell.pid) });
    assert.strictEqual(pty.device, shell.device);
  }).pipe(Effect.scoped),
);
