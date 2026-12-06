// electron-builder's afterPack in a copy that is built (fork/reword.mjs points the packaging here): upstream's own, then, for
// the Mac, the name macOS shows the app by (display-name.sh). It runs before the app is signed, zipped or put in an image.
const NodeChildProcess = require("node:child_process");
const NodePath = require("node:path");

const upstream = require("../../scripts/prepare-server-compile-cache.cjs");

module.exports = async (context) => {
  await upstream(context);
  if (context.electronPlatformName !== "darwin") return;
  const app = NodePath.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  NodeChildProcess.execFileSync(NodePath.join(__dirname, "display-name.sh"), [app], {
    stdio: "inherit",
  });
};
