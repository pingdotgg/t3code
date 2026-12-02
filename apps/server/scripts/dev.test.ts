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

const launch = (files: Record<string, string>, preload?: string) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-dev-watch-"));
  for (const [file, content] of Object.entries({ ...files, "package.json": '{"type":"module"}' })) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, file), content);
  }
  NodeFS.mkdirSync(NodePath.join(root, "scripts"));
  NodeFS.copyFileSync(
    NodeURL.fileURLToPath(new URL("./dev.ts", import.meta.url)),
    NodePath.join(root, "scripts", "dev.ts"),
  );
  const dev = NodeChildProcess.spawn(
    process.execPath,
    [...(preload ? ["--import", preload] : []), "scripts/dev.ts"],
    { cwd: root, stdio: ["ignore", "pipe", "inherit", "ipc"] },
  );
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
  if (dev.stdout === null) throw new Error("Dev launcher stdout is not piped");
  const lines = NodeReadline.createInterface({ input: dev.stdout })[Symbol.asyncIterator]();
  return { root, nextLine: async () => (await lines.next()).value, send: dev.send.bind(dev) };
};

const bootScript = (marker: string) =>
  `console.log(${JSON.stringify(marker)});\nsetInterval(() => {}, 1000);\n`;

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "follows a same-name nested source directory replacement",
  async () => {
    const { root, nextLine, send } = launch(
      {
        "src/bin.ts": `import { readFileSync } from "node:fs";
console.log("BOOT " + readFileSync("src/nested/value", "utf8"));
setInterval(() => {}, 1000);
`,
        "src/nested/value": "original",
        "replacement/value": "replacement",
        "swap.mjs": `import { appendFileSync, renameSync, writeFileSync } from "node:fs";
process.on("message", (command) => {
  if (command === "swap") {
    renameSync("src/nested", "removed");
    renameSync("replacement", "src/nested");
  } else {
    writeFileSync("removed/stale-only", "ignored");
  }
  appendFileSync("src/bin.ts", "\\n");
});
process.channel.unref();
`,
      },
      "./swap.mjs",
    );
    expect(await nextLine()).toBe("BOOT original");
    send("swap");
    expect(await nextLine()).toBe("[dev] Restarting 'src/bin.ts': src/nested changed");
    expect(await nextLine()).toBe("BOOT replacement");
    NodeFS.writeFileSync(NodePath.join(root, "src", "nested", "value"), "second-edit");
    expect(await nextLine()).toBe("[dev] Restarting 'src/bin.ts': src/nested/value changed");
    expect(await nextLine()).toBe("BOOT second-edit");
    send("edit removed");
    expect(await nextLine()).toBe("[dev] Restarting 'src/bin.ts': src/bin.ts changed");
    expect(await nextLine()).toBe("BOOT second-edit");
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "restarts when a source symlink's external file target changes",
  async () => {
    const { root, nextLine } = launch(
      {
        "src/bin.ts": `import { readFileSync } from "node:fs";
console.log("BOOT " + readFileSync("src/shared.ts", "utf8"));
setInterval(() => {}, 1000);
`,
        "external/value.ts": "original",
        "external/unreadable.ts": "ignored",
        "link.mjs": `import { chmodSync, symlinkSync } from "node:fs";
chmodSync("external/unreadable.ts", 0);
symlinkSync("../external/unreadable.ts", "src/ignored.ts");
symlinkSync("../external/value.ts", "src/shared.ts");
`,
      },
      "./link.mjs",
    );
    expect(await nextLine()).toBe("BOOT original");
    NodeFS.writeFileSync(NodePath.join(root, "external", "value.ts"), "edited");
    expect(await nextLine()).toBe("[dev] Restarting 'src/bin.ts': src/shared.ts changed");
    expect(await nextLine()).toBe("BOOT edited");
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "restarts when a source file changes through an external hard link",
  async () => {
    const { nextLine, send } = launch(
      {
        "src/bin.ts": `import { readFileSync } from "node:fs";
console.log("BOOT " + readFileSync("src/shared.ts", "utf8"));
setInterval(() => {}, 1000);
`,
        "src/shared.ts": "original",
        "link.mjs": `import { appendFileSync, linkSync, writeFileSync } from "node:fs";
linkSync("src/shared.ts", "external.ts");
process.on("message", () => {
  writeFileSync("external.ts", "edited");
  appendFileSync("src/bin.ts", "\\n");
});
process.channel.unref();
`,
      },
      "./link.mjs",
    );
    expect(await nextLine()).toBe("BOOT original");
    send("edit");
    expect(await nextLine()).toBe("[dev] Restarting 'src/bin.ts': src/shared.ts changed");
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
