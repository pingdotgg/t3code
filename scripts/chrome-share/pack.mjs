// Build an unpacked extension and companion host without registering either.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export function pack(destination) {
  const target = NodePath.resolve(destination);
  const source = new URL("./", import.meta.url);
  const broker = "../../apps/server/src/mcp/toolkits/previewControls/ChromeShare.ts";
  const bridge = NodeFS.readFileSync(new URL("bridge.mjs", source), "utf8");
  if (!bridge.includes(broker)) throw Error("Missing ChromeShare import");
  const implementation = NodeModule.stripTypeScriptTypes(
    NodeFS.readFileSync(new URL(broker, source), "utf8"),
  );
  NodeFS.mkdirSync(target, { mode: 0o700 });
  NodeFS.mkdirSync(NodePath.join(target, "extension"));
  for (const file of ["manifest.json", "share.html", "share.js", "worker.js", "outline.js"]) {
    NodeFS.copyFileSync(
      new URL("extension/" + file, source),
      NodePath.join(target, "extension", file),
    );
  }
  NodeFS.writeFileSync(NodePath.join(target, "ChromeShare.mjs"), implementation);
  const host = NodePath.join(target, "bridge.mjs");
  NodeFS.writeFileSync(host, bridge.replace(broker, "./ChromeShare.mjs"), { mode: 0o700 });
  return host;
}
if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (!process.argv[2]) throw Error("Pass a new output directory");
  console.log(pack(process.argv[2]));
}
