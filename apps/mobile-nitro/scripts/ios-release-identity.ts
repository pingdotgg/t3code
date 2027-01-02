// oxlint-disable effecttsgo/node-builtin-import -- a build step script, not app code.
// Names what a Release iOS build is made from: the native fingerprint, and the JavaScript exactly
// as the project's "Bundle JavaScript" phase emits it (bytecode, the framework compiled to C, and
// image assets), without the commit that About shows. Two checkouts with the same identity build
// the same app, which lets CD leave TestFlight alone when a push did not change this app. Run
// after `vp run prepare:native`:
//   node scripts/ios-release-identity.ts
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { hashTree, nativeFingerprint } from "./native-fingerprint.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const output = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nitro-release-identity-"));
try {
  NodeChildProcess.execFileSync(
    NodePath.join(root, "node_modules/.bin/nitro-ui"),
    ["bundle", "--root", root, "--xcode"],
    {
      cwd: root,
      // The build settings the phase reads; only the identity goes to stdout.
      env: {
        ...process.env,
        T3_BUILD_COMMIT: "",
        CONFIGURATION: "Release",
        TARGET_BUILD_DIR: output,
        UNLOCALIZED_RESOURCES_FOLDER_PATH: "app",
        DERIVED_FILE_DIR: NodePath.join(output, "derived"),
      },
      stdio: ["ignore", process.stderr, "inherit"],
    },
  );
  const identity = NodeCrypto.createHash("sha256")
    .update(nativeFingerprint("ios", NodePath.resolve(root, "../..")))
    .update(hashTree(output));
  console.log(identity.digest("hex"));
} finally {
  NodeFS.rmSync(output, { recursive: true, force: true });
}
