// oxlint-disable effecttsgo/node-builtin-import -- plain Node worker for reactCompilerCoverage.test.ts, with no Effect runtime
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

const mobileRoot = NodePath.resolve(import.meta.dirname, "..");
const requireFromMobile = NodeModule.createRequire(NodePath.join(mobileRoot, "package.json"));
const babel: {
  transformFileSync: (file: string, options: Record<string, unknown>) => unknown;
} = requireFromMobile("@babel/core");

// Use Metro's iOS release flags; experiments.reactCompiler enables supportsReactCompiler.
const metroCaller = {
  name: "metro",
  bundler: "metro",
  platform: "ios",
  isDev: false,
  isServer: false,
  isNodeModule: false,
  supportsStaticESM: true,
  supportsReactCompiler: true,
};

type CompilerLoc = { readonly start?: { readonly line?: number } } | null;

interface CompilerEvent {
  readonly kind: string;
  readonly detail?: {
    readonly options?: {
      readonly category?: string;
      readonly reason?: string;
      readonly loc?: CompilerLoc;
      readonly details?: readonly { readonly loc?: CompilerLoc }[];
    };
  };
}

let events: CompilerEvent[] = [];

// babel.config.js is the file Metro loads; the logger rides on the preset's
// own react-compiler option so the plugin runs with Metro's exact settings.
// One config for every file lets Babel reuse the loaded presets.
const babelConfig = requireFromMobile("./babel.config.js")({ cache: () => {} });
const presets = babelConfig.presets.map(([name, options]: [string, object]) =>
  name === "babel-preset-expo"
    ? [
        requireFromMobile.resolve(name),
        {
          ...options,
          "react-compiler": {
            logger: { logEvent: (_: string, event: CompilerEvent) => events.push(event) },
          },
        },
      ]
    : [name, options],
);

export function compileLikeMetro(file: string, output: Record<string, unknown> = {}) {
  return babel.transformFileSync(NodePath.join(mobileRoot, file), {
    babelrc: false,
    configFile: false,
    cwd: mobileRoot,
    plugins: babelConfig.plugins,
    presets,
    caller: metroCaller,
    code: false,
    ...output,
  });
}

function compilerBailouts(file: string): string[] {
  events = [];
  compileLikeMetro(file);
  return events
    .filter((event) => event.kind === "CompileError" || event.kind === "CompileSkip")
    .map(
      (event) =>
        `line ${(event.detail?.options?.loc ?? event.detail?.options?.details?.[0]?.loc)?.start?.line ?? "?"}: ${event.detail?.options?.category ?? event.kind} ${event.detail?.options?.reason ?? ""}`,
    );
}

// The test also imports this module, and its own process may be a worker thread.
export const COMPILER_WORKER = "react-compiler-coverage";
if (NodeWorkerThreads.workerData === COMPILER_WORKER) {
  const { parentPort } = NodeWorkerThreads;
  parentPort?.on("message", (file: string) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
    parentPort.postMessage(compilerBailouts(file));
  });
}
