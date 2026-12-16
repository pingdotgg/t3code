import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { JSDOM } from "jsdom";
import { build } from "vite-plus/pack";
import { assert, it } from "vite-plus/test";

import desktopConfig from "../vite.config.ts";

/** Builds one preload and returns everything it hands to `contextBridge.executeInMainWorld`. */
const pageWorldExecutions = async (name) => {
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
    return executions;
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
};

it("gives the page's world a function that runs without the preload's scope", async () => {
  const executions = await pageWorldExecutions("preview-pick-preload");
  assert.equal(executions.length, 1);
  const [execution] = executions;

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

it("gives every preview page Chrome's chrome object and holds passkey requests nobody asked for", async () => {
  const executions = await pageWorldExecutions("preview-session-preload");

  const page = new JSDOM("<!doctype html>", { runScripts: "outside-only" });
  const context = page.getInternalVMContext();
  // Stands in for the browser's credential API; each call records what reached the security key.
  NodeVM.runInContext(
    `globalThis.reachedKey = [];
    globalThis.CredentialsContainer = class { get(options) { reachedKey.push(options.mediation ?? "modal"); return Promise.resolve("assertion"); } create() {} };
    globalThis.PublicKeyCredential = class { static isConditionalMediationAvailable() { return Promise.resolve(true); } };`,
    context,
  );
  for (const execution of executions) NodeVM.runInContext(`(${execution.func})()`, context);

  // Google refuses sign-in when a Chrome User-Agent comes with an empty `chrome`.
  const { chrome } = page.window;
  assert.deepEqual(Object.keys(chrome), ["loadTimes", "csi", "app"]);
  assert.equal(chrome.app.runningState(), "cannot_run");

  // A page that loads must not reach the key; a person's click still does.
  const credentials = NodeVM.runInContext("new CredentialsContainer()", context);
  const controller = new page.window.AbortController();
  const conditional = credentials.get({
    publicKey: {},
    mediation: "conditional",
    signal: controller.signal,
  });
  assert.equal(await credentials.get({ publicKey: {} }), "assertion");
  controller.abort();
  await conditional.then(
    () => assert.fail("a conditional request resolved"),
    (error) => assert.equal(error.name, "AbortError"),
  );
  assert.deepEqual([...NodeVM.runInContext("reachedKey", context)], ["modal"]);
  assert.equal(await page.window.PublicKeyCredential.isConditionalMediationAvailable(), false);
});
