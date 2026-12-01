// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { afterEach, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "restarts when a populated directory is moved into src",
  async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-dev-watch-"));
    NodeFS.mkdirSync(NodePath.join(root, "scripts"));
    NodeFS.mkdirSync(NodePath.join(root, "src"));
    NodeFS.mkdirSync(NodePath.join(root, "incoming"));
    NodeFS.copyFileSync(
      NodeURL.fileURLToPath(new URL("./dev.ts", import.meta.url)),
      NodePath.join(root, "scripts", "dev.ts"),
    );
    NodeFS.writeFileSync(NodePath.join(root, "package.json"), '{"type":"module"}');
    NodeFS.writeFileSync(
      NodePath.join(root, "src", "bin.ts"),
      `import * as fs from "node:fs";
console.log("BOOT " + fs.existsSync(new URL("./incoming/module.ts", import.meta.url)));
setInterval(() => {}, 1000);
`,
    );
    NodeFS.writeFileSync(NodePath.join(root, "incoming", "module.ts"), "export {};\n");

    const dev = NodeChildProcess.spawn(process.execPath, ["scripts/dev.ts"], {
      cwd: root,
      stdio: ["ignore", "pipe", "inherit"],
    });
    const done = new Promise((resolve) => {
      dev.once("close", resolve);
      dev.once("error", resolve);
    });
    cleanups.push(async () => {
      try {
        dev.kill("SIGTERM");
        await done;
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    });
    const lines = NodeReadline.createInterface({ input: dev.stdout })[Symbol.asyncIterator]();
    expect((await lines.next()).value).toBe("BOOT false");
    NodeFS.renameSync(NodePath.join(root, "incoming"), NodePath.join(root, "src", "incoming"));
    expect((await lines.next()).value).toBe("[dev] Restarting 'src/bin.ts': src/incoming changed");
    expect((await lines.next()).value).toBe("BOOT true");
  },
);
