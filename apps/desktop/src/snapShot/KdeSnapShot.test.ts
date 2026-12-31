// oxlint-disable effecttsgo/node-builtin-import -- Isolated helper installation fixtures, never the user's data directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const execute = vi.hoisted(() => vi.fn());
const startEffects = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: execute }));
vi.mock("./NativeCaptureFeedback.ts", () => ({ startNativeCaptureFeedback: startEffects }));
vi.mock("electron", () => ({
  nativeImage: {
    createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 2, height: 1 }) }),
  },
}));
import { KdeCaptureSetup, captureKdeWindow } from "./KdeSnapShot.ts";

let directory: string;
let paths: { bundle: string; dataHome: string };
let setup: KdeCaptureSetup;
let denial = false;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
const window = {
  title: "Document",
  appName: "Kate",
  appIdentifier: "org.kde.kate",
  processId: 123,
  bounds: { x: 20, y: 10, width: 800, height: 600 },
  clientBounds: { x: 20, y: 39, width: 800, height: 571 },
};

beforeEach(async () => {
  directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-kde-test-"));
  paths = {
    bundle: NodePath.join(directory, "bundled-helper"),
    dataHome: NodePath.join(directory, "user data"),
  };
  await NodeFSP.writeFile(paths.bundle, "bundled executable");
  setup = new KdeCaptureSetup(paths);
  denial = false;
  startEffects.mockReset();
  startEffects.mockResolvedValue(undefined);
  execute.mockReset();
  execute.mockImplementation(
    (
      executable: string,
      args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (args[0] === "capture") {
        void NodeFSP.writeFile(NodePath.join(args[1]!, "capture.png"), png).then(() =>
          callback(null, JSON.stringify({ window }), ""),
        );
      } else if (args[0] === "check" && denial)
        callback(new Error("Denied"), "", "org.kde.KWin.ScreenShot2.Error.NoAuthorized");
      else
        callback(
          null,
          executable === "kbuildsycoca6" ? "" : '{"ready":true,"feedbackAvailable":true}',
          "",
        );
    },
  );
});
afterEach(async () => {
  await NodeFSP.rm(directory, { recursive: true, force: true });
});

it("does not mistake installed files for KDE authorization, or fall back to a picker on denial", async () => {
  await setup.perform("install-kde-helper");
  denial = true;
  expect(await setup.state()).toMatchObject({
    status: "error",
    message: expect.stringContaining("Reinstall"),
  });
  await expect(captureKdeWindow(paths)).rejects.toThrow("Settings → SnapShots");
  expect(execute.mock.calls.some(([, args]) => args[0] === "capture")).toBe(false);
});

it("detects a bundled update, updates explicitly, and removes only capture's registration", async () => {
  await setup.perform("install-kde-helper");
  const unrelated = NodePath.join(paths.dataHome, "applications", "another-app.desktop");
  await NodeFSP.writeFile(unrelated, "keep me");
  await NodeFSP.writeFile(paths.bundle, "updated helper");
  expect((await setup.state()).status).toBe("update-required");
  await setup.perform("install-kde-helper");
  expect((await setup.state()).status).toBe("ready");
  await setup.perform("remove-kde-helper");
  expect((await setup.state()).status).toBe("not-installed");
  expect(await NodeFSP.readFile(unrelated, "utf8")).toBe("keep me");
});

it("updates a helper left stale by an app update before capturing", async () => {
  await setup.perform("install-kde-helper");
  await NodeFSP.writeFile(paths.bundle, "updated helper");
  const result = await captureKdeWindow(paths);
  expect(result.png).toEqual(png);
  expect(
    await NodeFSP.readFile(
      NodePath.join(paths.dataHome, "t3code/kde-capture/t3-kde-snap-shot"),
      "utf8",
    ),
  ).toBe("updated helper");
  result.feedback?.close();
});

it("fails closed when the KDE helper is not installed", async () => {
  await expect(captureKdeWindow(paths)).rejects.toThrow("Settings → SnapShots");
  expect(execute.mock.calls.some(([, args]) => args[0] === "capture")).toBe(false);
});

it("captures with verified identity, cleans private files, and activates only the owning T3 PID/title", async () => {
  await setup.perform("install-kde-helper");
  const capture = await captureKdeWindow(paths);
  expect(capture.png).toEqual(png);
  expect(capture.window).toEqual(window);
  expect(capture.feedback?.animationStarted).toBe(false);
  const [, args] = execute.mock.calls.find(([, args]) => args[0] === "capture")!;
  await expect(NodeFSP.stat(args[1])).rejects.toMatchObject({ code: "ENOENT" });
  await capture.feedback?.activate('My "Draft"');
  const [, activation] = execute.mock.calls.find(([, args]) => args[0] === "activate")!;
  expect(activation.slice(2)).toEqual([String(process.pid), 'My "Draft"']);
  await expect(NodeFSP.stat(activation[1])).rejects.toMatchObject({ code: "ENOENT" });
  capture.feedback?.close();
});
