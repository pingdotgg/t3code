import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

const require = NodeModule.createRequire(import.meta.url);

// The patched behavior lives in module-private functions of the native bundle; expose the named
// ones from a fresh copy evaluated as the given platform.
export function loadPatchedListInternals<Internals extends object>(
  names: ReadonlyArray<keyof Internals & string>,
  os: "android" | "ios" = "ios",
): Internals {
  const webBundlePath = require.resolve("@legendapp/list/react-native");
  const bundlePath = NodePath.join(NodePath.dirname(webBundlePath), "react-native.js");
  const source = `${NodeFS.readFileSync(bundlePath, "utf8")}\nmodule.exports.internals = { ${names.join(", ")} };`;
  const inert: object = new Proxy(function () {}, {
    get: (_target, key) => (key === Symbol.toPrimitive ? () => "" : inert),
    apply: () => inert,
    construct: () => inert,
  });
  const withInertFallback = (target: object) =>
    new Proxy(target, {
      get: (object, key) => (key in object ? Reflect.get(object, key) : inert),
    });
  // Updates run synchronously, so list passes such as calculateItemsInView really run.
  const reactNative = withInertFallback({
    Platform: withInertFallback({ OS: os }),
    unstable_batchedUpdates: (run: () => void) => run(),
  });
  const module = { exports: {} as { internals?: Internals } };
  NodeVM.compileFunction(source, ["exports", "require", "module"], { filename: bundlePath })(
    module.exports,
    (id: string) => (id === "react-native" ? reactNative : inert),
    module,
  );
  const internals = module.exports.internals;
  if (!internals) throw new Error(`list internals not found in ${bundlePath}`);
  return internals;
}
