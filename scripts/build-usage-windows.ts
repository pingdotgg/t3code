// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone Windows release build and manifest writer.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

const version = process.env.T3_USAGE_VERSION ?? "";
const repository = process.env.GITHUB_REPOSITORY ?? "";
if (!/^0\.0\.\d+$/.test(version) || !/^[\w.-]+\/[\w.-]+$/.test(repository)) {
  throw new Error("Set T3_USAGE_VERSION to 0.0.<build> and GITHUB_REPOSITORY to owner/repo.");
}
if (Effect.runSync(HostProcess.Platform) !== "win32") throw new Error("Run this build on Windows.");
const directory = NodePath.resolve(".t3", "usage-windows");
const output = NodePath.join(directory, version, "output");
await NodeFSP.mkdir(directory, { recursive: true });
const config = NodePath.join(directory, "local-updates.json");
await NodeFSP.writeFile(
  config,
  JSON.stringify({ feed: `https://github.com/${repository}/releases/latest/download` }),
);
await new Promise<void>((resolve, reject) => {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      "scripts/build-desktop-artifact.ts",
      "--platform",
      "win",
      "--target",
      "nsis",
      "--arch",
      "x64",
      "--build-version",
      version,
      "--output-dir",
      output,
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        T3CODE_DESKTOP_SIGNED: "false",
        T3CODE_DESKTOP_LOCAL_UPDATE_CONFIG: config,
      },
    },
  );
  child.once("error", reject);
  child.once("exit", (code) =>
    code === 0 ? resolve() : reject(new Error(`Windows build exited ${code}.`)),
  );
});
const installer = (await NodeFSP.readdir(output)).find((name) => name.endsWith(".exe"));
if (!installer) throw new Error("The Windows build produced no installer.");
const artifact = `T3-Code-Usage-Build-${version}-x64.exe`;
await NodeFSP.copyFile(NodePath.join(output, installer), NodePath.join(directory, artifact));
const hash = NodeCrypto.createHash("sha256");
for await (const bytes of NodeFS.createReadStream(NodePath.join(directory, artifact)))
  hash.update(bytes);
await NodeFSP.writeFile(
  NodePath.join(directory, "latest-win-x64.json"),
  JSON.stringify({
    version,
    artifact,
    sha256: hash.digest("hex"),
    changes: ["Latest Usage Build for Windows"],
  }),
);
console.log(`Windows release files: ${directory}`);
