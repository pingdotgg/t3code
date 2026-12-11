// @effect-diagnostics nodeBuiltinImport:off - explicit V8 GC needs node:v8 and node:vm.
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";

type V8Gc = (options?: {
  readonly type?: "major" | "minor" | undefined;
  readonly execution?: "sync" | "async" | undefined;
  readonly flavor?: "regular" | "last-resort" | undefined;
}) => void;

let cachedV8Gc: V8Gc | null | undefined;

/** V8's `gc`, exposed at runtime when the process did not start with `--expose-gc`. */
function getExposedGc(): V8Gc | null {
  if (cachedV8Gc !== undefined) return cachedV8Gc;
  try {
    NodeV8.setFlagsFromString("--expose_gc");
    const candidate: unknown = NodeVM.runInNewContext("gc");
    cachedV8Gc = typeof candidate === "function" ? (candidate as V8Gc) : null;
  } catch {
    cachedV8Gc = null;
  }
  return cachedV8Gc;
}

/** One synchronous regular major GC; a no-op where explicit GC is unavailable. */
export function runMajorGc(): void {
  const gc = getExposedGc();
  if (gc === null) return;
  try {
    gc({ type: "major", execution: "sync", flavor: "regular" });
  } catch {
    try {
      gc();
    } catch {
      // Ignore runtimes where explicit GC rejects options or is unavailable.
    }
  }
}
