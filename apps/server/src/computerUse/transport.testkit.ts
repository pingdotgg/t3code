// @effect-diagnostics nodeBuiltinImport:off -- Exercise real Unix sockets.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import type * as NodeStream from "node:stream";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ComputerUsePermissionsState, ComputerUseTargetWindow } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ComputerUse from "./ComputerUseService.ts";
import { receive } from "./localSocket.ts";

export const target = {
  pid: 21,
  processStartTimeMs: 34100,
  bundleId: "example.editor",
  appName: "Editor",
  windowId: 52,
  title: "Document",
} satisfies ComputerUseTargetWindow;

export const permissions = {
  accessibility: true,
  screenRecording: true,
  responsibleBundleId: "example.host",
  responsiblePid: 22,
  checkedAt: "2026-01-01T00:00:00Z",
} satisfies ComputerUsePermissionsState;

export const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/RkAAAAASUVORK5CYII=";
export const label = "private-ax-d0cdc7eb";
export const typedText = "private-input-8b50b69f";
const button = {
  refId: "button-host",
  role: "AXButton",
  enabled: true,
  actionNames: ["AXPress"],
  editable: false,
};
const field = {
  refId: "field-host",
  role: "AXTextField",
  enabled: true,
  actionNames: [],
  editable: true,
  label,
};

export const layerFakeHost = (
  overrides: Partial<ComputerUse.ComputerUseHostBridge["Service"]> = {},
) =>
  ComputerUse.layer.pipe(
    Layer.provide(
      Layer.merge(
        Layer.succeed(HostProcess.Platform, "darwin"),
        Layer.succeed(ComputerUse.ComputerUseHostBridge, {
          checkPermissions: () => Effect.succeed(permissions),
          listWindows: () => Effect.succeed([target]),
          getWindowState: ({ screenshot }) =>
            Effect.succeed({
              snapshotId: "snapshot-host",
              elements: [button, field],
              target,
              ...(screenshot
                ? { screenshotBase64: png, screenshotMimeType: "image/png" as const }
                : {}),
            }),
          clickControl: () => Effect.succeed("confirmed"),
          enterText: () => Effect.succeed("unconfirmed"),
          stop: () => Effect.void,
          ...overrides,
        }),
      ),
    ),
  );

export const privateDirectory = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cu-"))),
  (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
);

export function connect(path: string) {
  return trackPeer(NodeNet.createConnection(path));
}

export function trackPeer<T extends NodeStream.Duplex>(socket: T) {
  const inbox: unknown[] = [];
  let waiting: ((value: unknown) => void) | undefined;
  const closed = new Promise<void>((resolve) => {
    socket.once("close", () => {
      waiting?.(undefined);
      resolve();
    });
  });
  socket.on("error", () => socket.destroy());
  receive(socket, 24 * 1024 * 1024, (frame) => {
    const listener = waiting;
    waiting = undefined;
    if (listener) listener(frame);
    else inbox.push(frame);
  });
  const next = (): Promise<unknown> =>
    inbox.length > 0
      ? Promise.resolve(inbox.shift())
      : socket.closed
        ? Promise.resolve(undefined)
        : new Promise((resolve) => {
            waiting = resolve;
          });
  return { socket, closed, next };
}
