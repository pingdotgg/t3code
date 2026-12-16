import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

// Builds the Safari app extension the macOS app carries in Contents/PlugIns, so Safari lists
// T3 Code under Settings > Extensions with no Xcode project and no converter.

// oxlint-disable-next-line t3code/no-global-process-runtime -- The Swift compiler targets the actual host; this script has no Effect runtime.
const hostArch = process.arch;
// oxlint-disable-next-line t3code/no-global-process-runtime -- Safari app extensions exist only on macOS.
const hostPlatform = process.platform;

const root = NodeURL.fileURLToPath(new URL("../../../native/safari-extension/", import.meta.url));
const repoRoot = NodePath.resolve(root, "../..");
const desktopPackage = JSON.parse(
  NodeFS.readFileSync(NodePath.join(repoRoot, "apps/desktop/package.json"), "utf8"),
);

const { values } = NodeUtil.parseArgs({
  options: {
    output: { type: "string" },
    arch: { type: "string", default: hostArch },
    extension: {
      type: "string",
      default: NodePath.join(repoRoot, "apps/browser-extension/dist-safari"),
    },
    version: { type: "string", default: desktopPackage.version },
    "bundle-id": { type: "string", default: "com.t3tools.t3code.safari-extension" },
  },
});

if (hostPlatform !== "darwin") throw new Error("The Safari extension can only be built on macOS.");
const targets = { arm64: ["arm64"], x64: ["x86_64"], universal: ["arm64", "x86_64"] }[values.arch];
if (targets === undefined) throw new Error(`Unsupported macOS architecture: ${values.arch}`);
if (!NodeFS.existsSync(NodePath.join(values.extension, "manifest.json"))) {
  throw new Error(
    `No Safari build of the browser extension at ${values.extension}. Run \`vp run build:desktop\` first.`,
  );
}

const output =
  values.output ?? NodePath.join(root, "build", values.arch, "T3SafariExtension.appex");
const temporary = `${output}.${process.pid}.tmp`;
const contents = NodePath.join(temporary, "Contents");
const executable = NodePath.join(contents, "MacOS", "T3SafariExtension");
const run = (command, args) => NodeChildProcess.execFileSync(command, args, { stdio: "inherit" });

NodeFS.rmSync(temporary, { recursive: true, force: true });
NodeFS.mkdirSync(NodePath.dirname(executable), { recursive: true });
try {
  const sdk = NodeChildProcess.execFileSync("xcrun", ["--show-sdk-path", "--sdk", "macosx"], {
    encoding: "utf8",
  }).trim();
  const slices = targets.map((target) => `${executable}.${target}`);
  targets.forEach((target, index) =>
    run("xcrun", [
      "swiftc",
      "-O",
      "-parse-as-library",
      "-application-extension",
      "-module-name",
      "T3SafariExtension",
      "-target",
      `${target}-apple-macos12.0`,
      "-sdk",
      sdk,
      "-framework",
      "SafariServices",
      // An app extension starts in NSExtensionMain, which hands requests to the principal class.
      "-Xlinker",
      "-e",
      "-Xlinker",
      "_NSExtensionMain",
      NodePath.join(root, "SafariWebExtensionHandler.swift"),
      "-o",
      slices[index],
    ]),
  );
  if (slices.length === 1) NodeFS.renameSync(slices[0], executable);
  else run("xcrun", ["lipo", "-create", ...slices, "-output", executable]);
  for (const slice of slices) NodeFS.rmSync(slice, { force: true });

  const infoPlist = NodePath.join(contents, "Info.plist");
  NodeFS.copyFileSync(NodePath.join(root, "Info.plist"), infoPlist);
  for (const [key, value] of [
    ["CFBundleIdentifier", values["bundle-id"]],
    ["CFBundleShortVersionString", values.version],
    ["CFBundleVersion", values.version],
  ]) {
    run("plutil", ["-replace", key, "-string", value, infoPlist]);
  }
  NodeFS.cpSync(values.extension, NodePath.join(contents, "Resources"), { recursive: true });

  // Release signing replaces this. An unsigned build still needs the sandbox entitlement
  // for Safari to load the extension once "Allow unsigned extensions" is on.
  run("codesign", [
    "--force",
    "--sign",
    "-",
    "--options",
    "runtime",
    "--entitlements",
    NodePath.join(root, "T3SafariExtension.entitlements"),
    temporary,
  ]);

  NodeFS.rmSync(output, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.dirname(output), { recursive: true });
  NodeFS.renameSync(temporary, output);
} finally {
  NodeFS.rmSync(temporary, { recursive: true, force: true });
}
