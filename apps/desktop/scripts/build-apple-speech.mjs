import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

// oxlint-disable-next-line t3code/no-global-process-runtime -- The Swift compiler targets the actual host; this script has no Effect runtime.
const hostArch = process.arch;
// oxlint-disable-next-line t3code/no-global-process-runtime -- The Speech framework exists only in the macOS SDK.
const hostPlatform = process.platform;

const { values } = NodeUtil.parseArgs({
  options: {
    "global-output": { type: "string" },
    output: { type: "string" },
    arch: { type: "string", default: hostArch },
  },
});
// Packaging passes --output and must not ship without the helper; dev builds only lose the option.
const required = values.output !== undefined;

if (hostPlatform !== "darwin") {
  if (required) throw new Error("The Apple Speech helper can only be built on macOS.");
} else {
  const targets = { arm64: ["arm64"], x64: ["x86_64"], universal: ["arm64", "x86_64"] }[
    values.arch
  ];
  if (targets === undefined) throw new Error(`Unsupported macOS architecture: ${values.arch}`);
  const helpers = [
    {
      directory: "apple-speech",
      files: ["AppleSpeech.swift", "AppleSpeechEngine.swift"],
      minimumVersion: "26.0",
      output: values.output,
    },
    {
      directory: "global-dictation",
      files: ["GlobalDictation.swift"],
      minimumVersion: "14.0",
      output: values["global-output"],
    },
  ];
  for (const helper of helpers) {
    const root = NodeURL.fileURLToPath(
      new URL(`../../../native/${helper.directory}/`, import.meta.url),
    );
    const sources = helper.files.map((file) => NodePath.resolve(root, file));
    const output =
      helper.output ?? NodePath.resolve(root, "build", values.arch, `t3-${helper.directory}`);
    let current = false;
    try {
      current =
        NodeFS.statSync(output).mtimeMs >=
        Math.max(
          ...sources.map((source) => NodeFS.statSync(source).mtimeMs),
          NodeFS.statSync(NodeURL.fileURLToPath(import.meta.url)).mtimeMs,
        );
    } catch {}
    if (!current) {
      NodeFS.mkdirSync(NodePath.dirname(output), { recursive: true });
      const temporary = `${output}.${process.pid}.tmp`;
      const slices = targets.map((target) => `${temporary}.${target}`);
      try {
        targets.forEach((target, index) =>
          NodeChildProcess.execFileSync(
            "xcrun",
            [
              "swiftc",
              "-O",
              "-swift-version",
              "5",
              "-parse-as-library",
              "-target",
              `${target}-apple-macos${helper.minimumVersion}`,
              ...sources,
              "-o",
              slices[index],
            ],
            { stdio: "inherit" },
          ),
        );
        NodeChildProcess.execFileSync(
          "xcrun",
          ["lipo", "-create", ...slices, "-output", temporary],
          {
            stdio: "inherit",
          },
        );
        NodeFS.renameSync(temporary, output);
      } catch (cause) {
        if (required)
          throw new Error(`Could not build the macOS ${helper.directory} helper.`, { cause });
        console.warn(`Skipping the ${helper.directory} helper after a compiler failure.`);
      } finally {
        for (const file of [temporary, ...slices]) NodeFS.rmSync(file, { force: true });
      }
    }
  }
}
