import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

const MOBILE_ROOT = NodeURL.fileURLToPath(new URL("../../", import.meta.url));

function runMobileNode(script: string, env?: NodeJS.ProcessEnv): string {
  return NodeChildProcess.execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: MOBILE_ROOT,
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
  }).trim();
}

describe("uniwind, @react-native-menu/menu, and @expo/ui patches", () => {
  it("interns Uniwind ScopedVariables cache keys and caches createVarGetter color parsing", () => {
    const raw = runMobileNode(`
      import { createRequire } from "node:module";
      import path from "node:path";
      import { pathToFileURL } from "node:url";
      const mobileReq = createRequire(process.cwd() + "/package.json");
      const uniwindDir = path.dirname(mobileReq.resolve("uniwind/package.json"));
      const { buildScopedVariablesContext } = await import(
        pathToFileURL(path.join(uniwindDir, "dist/module/components/ScopedVariables/utils.js")).href
      );
      const { createVarGetter } = await import(
        pathToFileURL(path.join(uniwindDir, "dist/module/core/native/native-utils.js")).href
      );

      const parent = { scopedTheme: null, rtl: null, variables: null };
      const ctxA = buildScopedVariablesContext(parent, { "--color-a": "#ffffff", "--color-b": "#000000" });
      const ctxB = buildScopedVariablesContext(parent, { "--color-b": "#000000", "--color-a": "#ffffff" });
      const ctxC = buildScopedVariablesContext(parent, { "--color-a": "#111111" });

      const getter = createVarGetter("rgba(255, 0, 0, 0.5)");
      const numGetter = createVarGetter(16);

      console.log(JSON.stringify({
        keyA: ctxA.variables.__uniwindVariablesCacheKey,
        keyB: ctxB.variables.__uniwindVariablesCacheKey,
        keyC: ctxC.variables.__uniwindVariablesCacheKey,
        colorFirst: getter(),
        colorSecond: getter(),
        num: numGetter(),
      }));
    `);

    expect(JSON.parse(raw)).toEqual({
      keyA: "v1",
      keyB: "v1",
      keyC: "v2",
      colorFirst: "#ff000080",
      colorSecond: "#ff000080",
      num: 16,
    });
  });

  it("memoizes processedActions and actionsHash together on [actions] in @react-native-menu/menu", () => {
    const raw = runMobileNode(`
      import { createRequire, registerHooks } from "node:module";
      import path from "node:path";
      import { pathToFileURL } from "node:url";

      const mobileReq = createRequire(process.cwd() + "/package.json");
      const menuDir = path.dirname(mobileReq.resolve("@react-native-menu/menu/package.json"));
      const React = mobileReq("react");

      const rnMock = "data:text/javascript," + encodeURIComponent(\`
        export let colorCalls = 0;
        export const processColor = (v) => { colorCalls += 1; return v; };
        export const requireNativeComponent = () => () => null;
        export const findNodeHandle = () => null;
        export const UIManager = { getViewManagerConfig: () => ({ Commands: { show: 0 } }), dispatchViewManagerCommand: () => {} };
      \`);
      const uiMenuMock = "data:text/javascript," + encodeURIComponent(\`
        export const seen = [];
        export default function UIMenuView(props) {
          seen.push({ actions: props.actions, hash: props.actionsHash });
          return null;
        }
      \`);

      const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === "react-native") return { url: rnMock, shortCircuit: true };
          if (specifier === "./UIMenuView" && context.parentURL?.includes("@react-native-menu")) {
            return { url: uiMenuMock, shortCircuit: true };
          }
          if (specifier === "./utils" && context.parentURL?.includes("@react-native-menu")) {
            return nextResolve("./utils.js", context);
          }
          return nextResolve(specifier, context);
        },
      });
      const { MenuView } = await import(pathToFileURL(path.join(menuDir, "lib/module/index.js")).href);
      const uiMod = await import(uiMenuMock);
      const rnMod = await import(rnMock);
      hooks.deregister();

      const actions = [{ id: "a", title: "Open", imageColor: "#fff" }];
      const { JSDOM } = mobileReq("jsdom");
      const dom = new JSDOM("<!doctype html><div id='root'></div>");
      globalThis.window = dom.window;
      globalThis.document = dom.window.document;
      globalThis.IS_REACT_ACT_ENVIRONMENT = true;
      const { createRoot } = mobileReq("react-dom/client");
      const root = createRoot(document.getElementById("root"));
      function Harness({ tick }) {
        return React.createElement(MenuView, { actions, title: "Menu " + tick });
      }
      React.act(() => root.render(React.createElement(Harness, { tick: 1 })));
      const colorCallsAfterFirst = rnMod.colorCalls;
      React.act(() => root.render(React.createElement(Harness, { tick: 2 })));
      const colorCallsAfterSecond = rnMod.colorCalls;
      React.act(() => root.unmount());

      console.log(JSON.stringify({
        sameProcessedRef: uiMod.seen[0].actions === uiMod.seen[1].actions,
        sameHash: uiMod.seen[0].hash === uiMod.seen[1].hash && uiMod.seen[0].hash.length > 0,
        noReprocessOnSameActions: colorCallsAfterSecond === colorCallsAfterFirst,
      }));
    `);

    expect(JSON.parse(raw)).toEqual({
      sameProcessedRef: true,
      sameHash: true,
      noReprocessOnSameActions: true,
    });
  });

  it("defers @expo/ui installOnUIRuntime until ensureExpoUIWorkletsInstalled or useNativeState is called", () => {
    const raw = runMobileNode(`
      import { createRequire, registerHooks } from "node:module";
      import path from "node:path";
      import { pathToFileURL } from "node:url";

      const mobileReq = createRequire(process.cwd() + "/package.json");
      const expoUiDir = path.dirname(mobileReq.resolve("@expo/ui/package.json"));
      const stateDir = path.join(expoUiDir, "build/State");

      const expoMock = "data:text/javascript," + encodeURIComponent(\`
        export let installCalls = 0;
        export const installedHolders = [];
        export function installOnUIRuntime(holder) {
          installCalls += 1;
          installedHolders.push(holder);
        }
        export function requireNativeModule(name) {
          return {
            ObservableState: class ObservableState {
              constructor(init) { this._v = init.value; }
              getValue() { return this._v; }
              setValue(next) { this._v = next.value; }
              setOnChange() {}
            },
            WorkletCallback: class WorkletCallback {},
          };
        }
        export function useReleasingSharedObject(factory) { return factory(); }
        export function useReleasingSharedObjectWithLifecycle({ factory }) { return factory(); }
      \`);
      const workletsMock = "data:text/javascript," + encodeURIComponent(\`
        export const uiRuntimeHolder = { id: "ui-runtime-holder" };
        export let serializerCalls = 0;
        export const worklets = {
          getUIRuntimeHolder: () => uiRuntimeHolder,
          registerCustomSerializable: () => { serializerCalls += 1; },
          isWorkletFunction: () => true,
          createSerializable: (fn) => fn,
        };
      \`);
      const reactMock = "data:text/javascript," + encodeURIComponent(\`
        export function useRef(initial) { return { current: initial }; }
      \`);

      const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === "expo") return { url: expoMock, shortCircuit: true };
          if (specifier === "react") return { url: reactMock, shortCircuit: true };
          if (specifier === "./optionalWorklets" && context.parentURL?.includes("/@expo/ui/build/State/")) {
            return { url: workletsMock, shortCircuit: true };
          }
          if (specifier.startsWith("./") && context.parentURL?.includes("/@expo/ui/build/State/") && !specifier.endsWith(".js")) {
            return nextResolve(specifier + ".js", context);
          }
          return nextResolve(specifier, context);
        },
      });

      const expoMod = await import(expoMock);
      const workletsMod = await import(workletsMock);
      const stateMod = await import(pathToFileURL(path.join(stateDir, "index.js")).href);

      const callsAfterImport = {
        install: expoMod.installCalls,
        serializer: workletsMod.serializerCalls,
      };

      const state = stateMod.useNativeState("hello");
      const callsAfterUseNativeState = {
        install: expoMod.installCalls,
        serializer: workletsMod.serializerCalls,
        holderMatched: expoMod.installedHolders[0] === workletsMod.uiRuntimeHolder,
        initialValue: state.get(),
      };

      state.set("world");
      stateMod.ensureExpoUIWorkletsInstalled();
      stateMod.ensureExpoUIWorkletsInstalled();
      const callsAfterExplicitEnsure = {
        install: expoMod.installCalls,
        serializer: workletsMod.serializerCalls,
        updatedValue: state.value,
      };

      hooks.deregister();

      console.log(JSON.stringify({
        callsAfterImport,
        callsAfterUseNativeState,
        callsAfterExplicitEnsure,
      }));
    `);

    expect(JSON.parse(raw)).toEqual({
      callsAfterImport: { install: 0, serializer: 0 },
      callsAfterUseNativeState: {
        install: 1,
        serializer: 1,
        holderMatched: true,
        initialValue: "hello",
      },
      callsAfterExplicitEnsure: {
        install: 1,
        serializer: 1,
        updatedValue: "world",
      },
    });
  });
});
