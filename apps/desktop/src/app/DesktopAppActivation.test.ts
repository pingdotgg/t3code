// oxlint-disable effecttsgo/node-builtin-import -- This adapter test binds a real local socket or Windows named pipe and verifies its cleanup.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopAppActivationRequest,
  DesktopAppActivationResponse,
} from "@t3tools/contracts/desktopAppActivation";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect } from "vite-plus/test";
import { startDesktopAppControlServer } from "./DesktopAppActivation.ts";

const openServers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()));
});

function makeTarget(stateDir: string, platform: NodeJS.Platform, userId: number | undefined) {
  return resolveDesktopAppControlAddress({
    stateDir,
    platform,
    tempDir: NodeOS.tmpdir(),
    userId,
    joinPath: NodePath.join,
  });
}

function request(requestId: string, platform: NodeJS.Platform): DesktopAppActivationRequest {
  return {
    version: 1,
    requestId,
    type: "open-workspace",
    workspaceRoot: NodePath.join(NodeOS.tmpdir(), "project"),
    platform: platform === "win32" ? "win32" : platform === "darwin" ? "darwin" : "linux",
  };
}

function startOkServer(
  target: ReturnType<typeof makeTarget>,
  userId: number | undefined,
  platform: NodeJS.Platform,
) {
  return startDesktopAppControlServer({
    ...target,
    platform,
    userId,
    handle: async (input) => ({
      version: 1,
      requestId: input.requestId,
      ok: true,
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make("thread-1"),
    }),
    cancel: () => undefined,
    onReclaimError: () => undefined,
  }).then((server) => {
    openServers.push(server);
    return server;
  });
}

function exchange(address: string, payload: DesktopAppActivationRequest) {
  return new Promise<DesktopAppActivationResponse>((resolve, reject) => {
    const socket = NodeNet.createConnection(address);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.once("error", reject);
    socket.once("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      socket.destroy();
      resolve(JSON.parse(buffer.slice(0, newline)) as DesktopAppActivationResponse);
    });
  });
}

describe("desktop app control server", () => {
  it.effect("keeps a newer app's socket when an older app on the same state dir quits", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const userId = yield* HostProcess.UserId;
      if (platform === "win32") return;
      yield* Effect.promise(async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-app-takeover-test-"));
        const target = makeTarget(NodePath.join(root, "userdata"), platform, userId);
        const older = await startOkServer(target, userId, platform);
        await startOkServer(target, userId, platform);

        await older.close();

        await expect(
          exchange(target.address, request("after-quit", platform)),
        ).resolves.toMatchObject({ ok: true, requestId: "after-quit" });
        await NodeFSP.rm(root, { recursive: true, force: true });
      });
    }),
  );

  it.effect("restores the watcher after replacing the socket directory", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (platform === "win32" || platform === "darwin") return;
      yield* Effect.promise(async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-app-watch-test-"));
        const target = makeTarget(NodePath.join(root, "userdata"), platform, undefined);
        const replaced = `${target.directory!}-replaced`;
        const server = await startOkServer(target, undefined, platform);
        const waitForSocket = () =>
          new Promise<void>((resolve) => {
            const watcher = NodeFS.watch(target.directory!, (_, filename) => {
              if (filename?.toString() !== NodePath.basename(target.address)) return;
              void NodeFSP.stat(target.address).then(
                () => {
                  watcher.close();
                  resolve();
                },
                () => undefined,
              );
            });
            void NodeFSP.stat(target.address).then(
              () => {
                watcher.close();
                resolve();
              },
              () => undefined,
            );
          });
        try {
          await NodeFSP.rename(target.directory!, replaced);
          await NodeFSP.mkdir(target.directory!, { mode: 0o700, recursive: true });
          await waitForSocket();
          await NodeFSP.unlink(target.address);
          await waitForSocket();
          await expect(
            exchange(target.address, request("after-directory-replace", platform)),
          ).resolves.toMatchObject({ ok: true });
        } finally {
          await server.close();
          await NodeFSP.rm(root, { recursive: true, force: true });
          await NodeFSP.rm(replaced, { recursive: true, force: true });
        }
      });
    }),
  );
});
