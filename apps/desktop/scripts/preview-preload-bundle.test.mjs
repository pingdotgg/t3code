import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { JSDOM } from "jsdom";
import { build } from "vite-plus/pack";
import { assert, it } from "vite-plus/test";

import desktopConfig from "../vite.config.ts";

/** Builds one preload and returns what it hands to `contextBridge.executeInMainWorld`. */
const pageWorldExecution = async (name) => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-preview-preload-"));
  try {
    assert.ok(Array.isArray(desktopConfig.pack));
    const packConfig = desktopConfig.pack.find(
      (config) => Array.isArray(config.entry) && config.entry.includes(`src/${name}.ts`),
    );
    assert.ok(packConfig);
    await build({
      ...packConfig,
      config: false,
      cwd: NodePath.join(import.meta.dirname, ".."),
      outDir: directory,
      sourcemap: false,
      logLevel: "silent",
    });
    const source = await NodeFSP.readFile(NodePath.join(directory, `${name}.cjs`), "utf8");

    const executions = [];
    const electron = {
      contextBridge: {
        executeInMainWorld: (execution) => {
          executions.push(execution);
          return { elementContext: async () => null };
        },
      },
      ipcRenderer: { on: () => {}, off: () => {}, send: () => {}, sendToHost: () => {} },
    };
    const preload = new JSDOM("<!doctype html>", { runScripts: "outside-only" });
    NodeVM.runInContext(
      source,
      Object.assign(preload.getInternalVMContext(), {
        process: { argv: [] },
        require: (specifier) => {
          assert.equal(specifier, "electron");
          return electron;
        },
      }),
    );
    assert.equal(executions.length, 1);
    return executions[0];
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
};

it("gives the page's world a function that runs without the preload's scope", async () => {
  const execution = await pageWorldExecution("preview-pick-preload");

  // Electron compiles the function's source text in the page, where nothing of the preload exists.
  const page = new JSDOM('<!doctype html><button id="target">Pay</button>', {
    runScripts: "outside-only",
    // React Grab binds requestAnimationFrame while it loads.
    pretendToBeVisual: true,
  });
  const install = NodeVM.runInContext(`(${execution.func})`, page.getInternalVMContext());
  const context = await install(...execution.args).elementContext(
    page.window.document.getElementById("target"),
  );
  assert.equal(context.selector, "#target");
});

it("gives the page's world the chrome object Google's sign-in expects of Chrome", async () => {
  const execution = await pageWorldExecution("preview-session-preload");

  const page = new JSDOM("<!doctype html>", { runScripts: "outside-only" });
  NodeVM.runInContext(`(${execution.func})()`, page.getInternalVMContext());
  const { chrome } = page.window;
  assert.deepEqual(Object.keys(chrome), ["loadTimes", "csi", "app"]);
  assert.equal(chrome.app.runningState(), "cannot_run");
});
