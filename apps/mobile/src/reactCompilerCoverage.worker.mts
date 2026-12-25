// oxlint-disable effecttsgo/node-builtin-import -- a plain worker thread that compiles source files on disk, with no Effect runtime.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

export const mobileRoot = NodePath.resolve(import.meta.dirname, "..");
export const requireFromMobile = NodeModule.createRequire(
  NodePath.join(mobileRoot, "package.json"),
);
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
// Babel caches presets by options identity, so every file shares these objects.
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

export function compilerBailouts(file: string): string[] {
  events = [];
  compileLikeMetro(file);
  return events
    .filter((event) => event.kind === "CompileError" || event.kind === "CompileSkip")
    .map(
      (event) =>
        `line ${(event.detail?.options?.loc ?? event.detail?.options?.details?.[0]?.loc)?.start?.line ?? "?"}: ${event.detail?.options?.category ?? event.kind} ${event.detail?.options?.reason ?? ""}`,
    );
}

export interface CompilerWorkerData {
  readonly kind: "react-compiler-coverage";
  readonly files: readonly string[];
  readonly nextIndex: Int32Array<SharedArrayBuffer>;
}

export type CompilerWorkerMessage =
  | { readonly file: string; readonly bailouts: readonly string[] }
  | { readonly file: string; readonly error: unknown };

// The test imports this module too, and may itself run in a Vitest worker thread.
const { parentPort } = NodeWorkerThreads;
const workerData: CompilerWorkerData | null = NodeWorkerThreads.workerData;
if (parentPort && workerData?.kind === "react-compiler-coverage") {
  const { files, nextIndex } = workerData;
  const send = (message: CompilerWorkerMessage) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads MessagePort has no targetOrigin.
    parentPort.postMessage(message);
  };
  for (;;) {
    const file = files[Atomics.add(nextIndex, 0, 1)];
    if (file === undefined) break;
    try {
      send({ file, bailouts: compilerBailouts(file) });
    } catch (error) {
      send({ file, error });
    }
  }
}
