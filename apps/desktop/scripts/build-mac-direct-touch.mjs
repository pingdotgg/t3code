import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

// oxlint-disable-next-line t3code/no-global-process-runtime -- The compiler targets the actual host; this script has no Effect runtime.
const hostArch = process.arch;
// oxlint-disable-next-line t3code/no-global-process-runtime -- AppKit exists only in the macOS SDK.
const hostPlatform = process.platform;

const { values } = NodeUtil.parseArgs({
  options: { output: { type: "string" }, arch: { type: "string", default: hostArch } },
});
const packaging = values.output !== undefined;

if (hostPlatform !== "darwin") {
  if (packaging) throw new Error("The macOS direct touch library can only be built on macOS.");
} else {
  const targets = { arm64: ["arm64"], x64: ["x86_64"], universal: ["arm64", "x86_64"] }[
    values.arch
  ];
  if (targets === undefined) throw new Error(`Unsupported macOS architecture: ${values.arch}`);
  const root = NodeURL.fileURLToPath(new URL("../../../native/mac-direct-touch/", import.meta.url));
  const sources = ["DirectTouch.m", "DirectTouch.h"].map((file) => NodePath.resolve(root, file));
  const output =
    values.output ?? NodePath.resolve(root, "build", values.arch, "t3-direct-touch.dylib");
  // A packaged output path can hold a library from another architecture, so it always rebuilds.
  let current = false;
  try {
    current =
      !packaging &&
      NodeFS.statSync(output).mtimeMs >=
        Math.max(
          ...sources.map((source) => NodeFS.statSync(source).mtimeMs),
          NodeFS.statSync(NodeURL.fileURLToPath(import.meta.url)).mtimeMs,
        );
  } catch {}
  if (!current) {
    NodeFS.mkdirSync(NodePath.dirname(output), { recursive: true });
    // The linker's ad-hoc signature takes its identifier from the file name, so build under the final name.
    const temporaryDirectory = `${output}.${process.pid}.tmp`;
    const temporary = NodePath.join(temporaryDirectory, NodePath.basename(output));
    NodeFS.mkdirSync(temporaryDirectory, { recursive: true });
    try {
      NodeChildProcess.execFileSync(
        "xcrun",
        [
          "clang",
          ...targets.flatMap((target) => ["-arch", target]),
          "-fobjc-arc",
          "-dynamiclib",
          "-O2",
          "-Wall",
          "-Wextra",
          "-Werror",
          "-mmacosx-version-min=12.0",
          "-framework",
          "AppKit",
          sources[0],
          "-o",
          temporary,
        ],
        { stdio: "inherit" },
      );
      NodeFS.renameSync(temporary, output);
    } catch (cause) {
      if (packaging) throw new Error("Building the macOS direct touch library failed.", { cause });
      console.warn(
        "Skipping the macOS direct touch library; touchscreen input in the 3D Device panel is unavailable in this build.",
      );
    } finally {
      NodeFS.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  }
}
