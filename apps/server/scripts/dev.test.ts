// oxlint-disable effecttsgo/node-builtin-import -- The dev runner test drives Node processes, filesystem, and readline.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { afterEach, expect, it } from "@effect/vitest";
import * as HostProcess from "@t2code/shared/HostProcess";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const launch = (files: Record<string, string>) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-dev-watch-"));
  for (const [file, content] of Object.entries({ ...files, "package.json": '{"type":"module"}' })) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, file), content);
  }
  NodeFS.mkdirSync(NodePath.join(root, "scripts"));
  NodeFS.copyFileSync(
    NodeURL.fileURLToPath(new URL("./dev.ts", import.meta.url)),
    NodePath.join(root, "scripts", "dev.ts"),
  );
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
  return { root, nextLine: async () => (await lines.next()).value };
};

const bootScript = (marker: string) =>
  `console.log(${JSON.stringify(marker)});\nsetInterval(() => {}, 1000);\n`;

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "follows a same-name nested source directory replacement",
  async () => {
    const { root, nextLine } = launch({
      "src/bin.ts": `import { readFileSync } from "node:fs";
console.log("BOOT " + readFileSync("src/nested/value", "utf8"));
setInterval(() => {}, 1000);
`,
      "src/nested/value": "original",
      "replacement/value": "replacement",
    });
    const at = (...parts: string[]) => NodePath.join(root, ...parts);
    expect(await nextLine()).toBe("BOOT original");
    NodeFS.renameSync(at("src", "nested"), at("removed"));
    NodeFS.renameSync(at("replacement"), at("src", "nested"));
    expect(await nextLine()).toBe("[dev] Restarting 'src/bin.ts': src/nested changed");
    expect(await nextLine()).toBe("BOOT replacement");
    NodeFS.writeFileSync(at("src", "nested", "value"), "edited");
    expect(await nextLine()).toBe("[dev] Restarting 'src/bin.ts': src/nested/value changed");
    expect(await nextLine()).toBe("BOOT edited");
    // The moved-away tree must not count; the src/bin.ts edit shows the watcher is still live.
    NodeFS.writeFileSync(at("removed", "value"), "stale");
    NodeFS.appendFileSync(at("src", "bin.ts"), "\n");
    expect(await nextLine()).toBe("[dev] Restarting 'src/bin.ts': src/bin.ts changed");
    expect(await nextLine()).toBe("BOOT edited");
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "restarts when a populated directory is moved into src",
  async () => {
    const { root, nextLine } = launch({
      "src/bin.ts": `import * as fs from "node:fs";
console.log("BOOT " + fs.existsSync(new URL("./incoming/module.ts", import.meta.url)));
setInterval(() => {}, 1000);
`,
      "incoming/module.ts": "export {};\n",
    });
    expect(await nextLine()).toBe("BOOT false");
    NodeFS.renameSync(NodePath.join(root, "incoming"), NodePath.join(root, "src", "incoming"));
    expect(await nextLine()).toBe("[dev] Restarting 'src/bin.ts': src/incoming changed");
    expect(await nextLine()).toBe("BOOT true");
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "restarts and keeps watching when the src root is replaced",
  async () => {
    const { root, nextLine } = launch({
      "src/bin.ts": bootScript("BOOT original"),
      "incoming/bin.ts": bootScript("BOOT replacement"),
    });
    expect(await nextLine()).toBe("BOOT original");
    NodeFS.renameSync(NodePath.join(root, "src"), NodePath.join(root, "old"));
    NodeFS.renameSync(NodePath.join(root, "incoming"), NodePath.join(root, "src"));
    expect(await nextLine()).toBe("[dev] Restarting 'src/bin.ts': src changed");
    expect(await nextLine()).toBe("BOOT replacement");
    NodeFS.writeFileSync(NodePath.join(root, "src", "bin.ts"), bootScript("BOOT second-edit"));
    expect(await nextLine()).toBe("[dev] Restarting 'src/bin.ts': src/bin.ts changed");
    expect(await nextLine()).toBe("BOOT second-edit");
  },
);
