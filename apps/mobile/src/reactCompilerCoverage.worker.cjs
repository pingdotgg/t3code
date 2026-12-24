"use strict";

const NodeModule = require("node:module");
const NodePath = require("node:path");
const { isMainThread, parentPort, workerData } = require("node:worker_threads");

// Use Metro's iOS release flags; experiments.reactCompiler enables supportsReactCompiler.
const METRO_CALLER = {
  name: "metro",
  bundler: "metro",
  platform: "ios",
  isDev: false,
  isServer: false,
  isNodeModule: false,
  supportsStaticESM: true,
  supportsReactCompiler: true,
};

function formatBailouts(events) {
  return events
    .filter((event) => event.kind === "CompileError" || event.kind === "CompileSkip")
    .map(
      (event) =>
        `line ${(event.detail?.options?.loc ?? event.detail?.options?.details?.[0]?.loc)?.start?.line ?? "?"}: ${event.detail?.options?.category ?? event.kind} ${event.detail?.options?.reason ?? ""}`,
    );
}

// babel.config.js is the file Metro loads; the logger rides on the preset's
// own react-compiler option so the plugin runs with Metro's exact settings.
function createMetroCompiler(mobileRoot) {
  const requireFromMobile = NodeModule.createRequire(NodePath.join(mobileRoot, "package.json"));
  const babel = requireFromMobile("@babel/core");
  const babelConfig = requireFromMobile("./babel.config.js")({ cache: () => {} });
  let activeEvents = null;
  const presets = babelConfig.presets.map(([name, options]) =>
    name === "babel-preset-expo"
      ? [
          requireFromMobile.resolve(name),
          {
            ...options,
            "react-compiler": {
              logger: {
                logEvent: (_, event) => {
                  activeEvents?.push(event);
                },
              },
            },
          },
        ]
      : [name, options],
  );
  const baseOptions = {
    babelrc: false,
    configFile: false,
    cwd: mobileRoot,
    plugins: babelConfig.plugins,
    presets,
    caller: METRO_CALLER,
    code: false,
  };

  function compileLikeMetro(file, events, output) {
    activeEvents = events;
    try {
      return babel.transformFileSync(NodePath.join(mobileRoot, file), {
        ...baseOptions,
        ...output,
      });
    } finally {
      activeEvents = null;
    }
  }

  function compilerBailouts(file) {
    const events = [];
    compileLikeMetro(file, events);
    return formatBailouts(events);
  }

  return { compileLikeMetro, compilerBailouts };
}

if (
  require.main === module &&
  !isMainThread &&
  parentPort &&
  workerData?.kind === "react-compiler-coverage"
) {
  const send = (message) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads MessagePort has no targetOrigin.
    parentPort.postMessage(message);
  };
  const { mobileRoot, files, nextIndexBuffer } = workerData;
  const { compilerBailouts } = createMetroCompiler(mobileRoot);
  const nextIndex = new Int32Array(nextIndexBuffer);
  while (true) {
    const index = Atomics.add(nextIndex, 0, 1);
    if (index >= files.length) break;
    const file = files[index];
    try {
      send({ file, bailouts: compilerBailouts(file) });
    } catch (error) {
      send({
        file,
        error:
          error instanceof Error
            ? { message: error.message, stack: error.stack }
            : { message: String(error) },
      });
    }
  }
  send({ done: true });
}

module.exports = { createMetroCompiler };
