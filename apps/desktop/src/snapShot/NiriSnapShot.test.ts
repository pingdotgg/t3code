// oxlint-disable effecttsgo/node-builtin-import -- Private Unix sockets exercise the real compositor transport.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("electron", () => ({
  nativeImage: {
    createFromBuffer: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 800, height: 600 }),
    }),
  },
}));
import { captureNiriWindow } from "./NiriSnapShot.ts";
import { captureLinuxWindow, getLinuxCaptureSupport } from "./LinuxSnapShot.ts";

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
const window = {
  id: 42,
  title: "Editor",
  app_id: "org.example.Editor",
  pid: 123,
  layout: { window_size: [800, 600] },
};
type Request =
  | string
  | { Action: { ScreenshotWindow?: { id: number; path: string }; FocusWindow?: { id: number } } };
let directory: string;
let socketPath: string;
let server: NodeNet.Server;
let sockets: Set<NodeNet.Socket>;
let events: NodeNet.Socket[];
let calls: Request[];
let handler: (request: Request, socket: NodeNet.Socket) => Promise<void>;
let focused: typeof window | null;
let windows: (typeof window)[];
let capturePath: string | undefined;
let version: string;
const send = (socket: NodeNet.Socket, value: unknown) => socket.write(`${JSON.stringify(value)}\n`);

beforeEach(async () => {
  directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-niri-test-"));
  socketPath = NodePath.join(directory, "ipc");
  sockets = new Set();
  events = [];
  calls = [];
  focused = window;
  windows = [window];
  capturePath = undefined;
  version = "26.04 (v26.04)";
  handler = async (request, socket) => {
    if (request === "EventStream") {
      events.push(socket);
      send(socket, { Ok: "Handled" });
      send(socket, { WindowsChanged: { windows } });
    } else if (request === "Version") send(socket, { Ok: { Version: version } });
    else if (request === "FocusedWindow") send(socket, { Ok: { FocusedWindow: focused } });
    else if (request === "Windows") send(socket, { Ok: { Windows: windows } });
    else if (typeof request !== "string" && request.Action.ScreenshotWindow) {
      const screenshot = request.Action.ScreenshotWindow;
      capturePath = screenshot.path;
      focused = { ...window, id: 99, title: "Another app" };
      await NodeFSP.writeFile(screenshot.path, png);
      for (const event of events) {
        send(event, { ScreenshotCaptured: { path: "/another-app.png" } });
        send(event, { ScreenshotCaptured: { path: screenshot.path } });
      }
      send(socket, { Ok: "Handled" });
    } else send(socket, { Ok: "Handled" });
  };
  server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.setEncoding("utf8");
    let pending = "";
    socket.on("data", (chunk: string) => {
      pending += chunk;
      let end: number;
      while ((end = pending.indexOf("\n")) !== -1) {
        const request = JSON.parse(pending.slice(0, end)) as Request;
        pending = pending.slice(end + 1);
        calls.push(request);
        void handler(request, socket).catch((error: unknown) =>
          socket.destroy(error instanceof Error ? error : undefined),
        );
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  vi.stubEnv("NIRI_SOCKET", socketPath);
  vi.stubEnv("XDG_CURRENT_DESKTOP", "niri");
  vi.stubEnv("FLATPAK_ID", "");
  vi.stubEnv("SNAP", "");
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await NodeFSP.rm(directory, { recursive: true, force: true });
});

it("selects the native adapter without needing a portal or GNOME extension", async () => {
  expect(await getLinuxCaptureSupport("com.t3tools.T3Code")).toEqual({
    linuxBackend: "niri",
    linuxFeedbackAvailable: false,
  });
  const snapshot = await captureLinuxWindow("com.t3tools.T3Code");
  expect(snapshot?.png).toEqual(png);
  expect(snapshot?.window).toMatchObject({
    processId: 123,
    title: "Editor",
    accessibilityBoundsReliable: false,
  });
  expect(calls).toContainEqual({
    Action: {
      ScreenshotWindow: { id: 42, path: capturePath, write_to_disk: true, show_pointer: false },
    },
  });
  expect(snapshot?.feedback?.animationStarted).toBe(false);
  expect(await NodeFSP.stat(NodePath.dirname(capturePath!)).catch(() => undefined)).toBeUndefined();
});

it.each([{ Err: "Window list unavailable" }, { Ok: { Windows: [{ id: 42 }] } }])(
  "keeps only the image when the final window lookup fails with %j",
  async (reply) => {
    const handle = handler;
    handler = async (request, socket) => {
      if (request === "Windows") send(socket, reply);
      else await handle(request, socket);
    };

    const snapshot = await captureLinuxWindow("com.t3tools.T3Code");
    expect(snapshot?.png).toEqual(png);
    expect(snapshot?.window).toBeUndefined();
  },
);

it("does not activate T3 until requested, then matches PID and title", async () => {
  const snapshot = await captureNiriWindow(socketPath);
  expect(calls.some((call) => typeof call !== "string" && call.Action.FocusWindow)).toBe(false);
  windows = [
    { ...window, id: 1, pid: 999, title: "T3 Code" },
    { ...window, id: 2, pid: process.pid, title: "Other T3" },
    { ...window, id: 3, pid: process.pid, title: "T3 Code" },
  ];
  await snapshot.feedback!.activate("T3 Code");
  expect(calls).toContainEqual({ Action: { FocusWindow: { id: 3 } } });
});
