/* oxlint-disable effecttsgo/node-builtin-import -- descriptor walk test creates symlinks, FIFOs, and temp trees on disk */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  entryNameRefusal,
  gitRefusesName,
  readWorkTree,
  type WorkTreeBounds,
  type WorkTreeRead,
} from "./vmWorkTree.ts";

const ROOMY: WorkTreeBounds = { fileBytes: 1 << 20, entries: 1000, totalBytes: 8 << 20 };
const LINUX = HostProcess.Platform.defaultValue() === "linux";
const ON_LINUX = { platform: "linux" } as const;
// python3's path, asked on Linux alone, where the tests that use it run: none where there's no sh to ask either.
const PYTHON = LINUX
  ? (
      NodeChildProcess.spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout ??
      ""
    ).trim()
  : "";
// Root alone makes a device node, and a container may not let even root: tried once, in a folder of its own.
const MKNOD =
  LINUX &&
  NodeOS.userInfo().uid === 0 &&
  (() => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vm-tree-mknod-"));
    try {
      return (
        NodeChildProcess.spawnSync("mknod", [NodePath.join(dir, "null"), "c", "1", "3"]).status ===
        0
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  })();

// The names opened in a folder, by inotify's IN_OPEN: a look by O_PATH opens nothing and makes none.
const WATCH = `import ctypes, json, os, struct, sys
libc = ctypes.CDLL(None, use_errno=True)
fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
if fd < 0 or libc.inotify_add_watch(fd, os.fsencode(sys.argv[1]), 0x20) < 0:
    sys.exit("inotify: " + os.strerror(ctypes.get_errno()))
print("watching", flush=True)
sys.stdin.readline()
names = []
while True:
    try:
        data = os.read(fd, 65536)
    except BlockingIOError:
        break
    at = 0
    while at < len(data):
        size = struct.unpack_from("iIII", data, at)[3]
        names.append(data[at + 16 : at + 16 + size].rstrip(b"\\0").decode("utf-8", "replace"))
        at += 16 + size
print(json.dumps(names), flush=True)
`;

/** What `run` opened in `folder`, by name, as inotify saw it: each open is queued before the open returns. */
async function openedWhile(folder: string, run: () => void): Promise<ReadonlyArray<string>> {
  const watcher = NodeChildProcess.spawn(PYTHON, ["-I", "-c", WATCH, folder], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  let out = "";
  const ended = new Promise<number | null>((resolve) => watcher.on("close", resolve));
  await new Promise<void>((resolve, reject) => {
    watcher.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.startsWith("watching\n")) resolve();
    });
    void ended.then((code) => reject(new Error(`the watcher ended first (${code})`)));
  });
  try {
    run();
  } finally {
    watcher.stdin.end("\n");
  }
  assert.equal(await ended, 0);
  return JSON.parse(out.slice("watching\n".length)) as ReadonlyArray<string>;
}

/** A project's folder, as its VM would leave it, beside a folder outside it that holds what no read may reach. */
function world() {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vm-tree-")));
  const project = NodePath.join(root, "project");
  const outside = NodePath.join(root, "outside");
  NodeFS.mkdirSync(NodePath.join(project, "src"), { recursive: true });
  NodeFS.mkdirSync(outside);
  NodeFS.writeFileSync(NodePath.join(project, "src", "main.ts"), "export {};\n");
  NodeFS.writeFileSync(NodePath.join(outside, "secret.txt"), "SECRET\n");
  return { root, project, outside };
}

const read = (walk: WorkTreeRead) => {
  assert.equal(walk.kind, "read", walk.kind === "refused" ? walk.reason : "");
  return walk.kind === "read" ? walk : { entries: [], skipped: [] };
};

const contents = (walk: WorkTreeRead) =>
  read(walk).entries.map((entry) =>
    entry.kind === "file" ? `${entry.path}: ${entry.content.toString("utf8")}` : entry.path,
  );

/** Each path under `folder` with what it is, its mode, size, times and content: what a read must leave as it was. */
function snapshot(folder: string): Record<string, string> {
  const seen: Record<string, string> = {};
  for (const path of NodeFS.readdirSync(folder, { recursive: true, encoding: "utf8" })) {
    const full = NodePath.join(folder, path);
    const stat = NodeFS.lstatSync(full);
    const content = stat.isFile()
      ? NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(full)).digest("hex")
      : stat.isSymbolicLink()
        ? NodeFS.readlinkSync(full)
        : "";
    seen[path] = [stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs, content].join(" ");
  }
  const top = NodeFS.lstatSync(folder);
  seen["."] = [top.mode, top.mtimeMs, top.ctimeMs].join(" ");
  return seen;
}

describe.runIf(LINUX)("a routed project's working tree, read as data", () => {
  it("a link is read as a link, its target as text: never what it names, file or folder", () => {
    const w = world();
    NodeFS.symlinkSync(
      NodePath.join(w.outside, "secret.txt"),
      NodePath.join(w.project, "file-link"),
    );
    NodeFS.symlinkSync(w.outside, NodePath.join(w.project, "folder-link"));
    const walk = read(readWorkTree(w.project, ROOMY, ON_LINUX));
    assert.deepStrictEqual(
      walk.entries.map((entry) =>
        entry.kind === "link" ? [entry.path, entry.target.toString("utf8")] : [entry.path, "file"],
      ),
      [
        ["file-link", NodePath.join(w.outside, "secret.txt")],
        ["folder-link", w.outside],
        ["src/main.ts", "file"],
      ],
    );
    assert.notInclude(contents(readWorkTree(w.project, ROOMY, ON_LINUX)).join("\n"), "SECRET");
  });

  it("a link's target is kept as its bytes, whatever they are, never decoded", () => {
    const w = world();
    const raw = Buffer.from([0x2f, 0x74, 0xff, 0xfe, 0x0a, 0x78]);
    NodeFS.symlinkSync(raw, NodePath.join(w.project, "odd-link"));
    const link = read(readWorkTree(w.project, ROOMY, ON_LINUX)).entries.find(
      (entry) => entry.path === "odd-link",
    );
    assert.isTrue(
      link?.kind === "link" && Buffer.isBuffer(link.target) && link.target.equals(raw),
      `read as ${JSON.stringify(link)}`,
    );
  });

  it("a folder past the walk's entries is refused as its names are read, never read whole", () => {
    const w = world();
    const many = NodePath.join(w.project, "many");
    NodeFS.mkdirSync(many);
    for (let index = 0; index < 2000; index++) {
      NodeFS.writeFileSync(NodePath.join(many, `f${index}`), "");
    }
    // How many names fs hands out, however the walk asks: its own functions, each passed through and counted.
    const fs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
    const { readdirSync } = fs;
    const { readSync } = fs.Dir.prototype;
    let named = 0;
    fs.readdirSync = ((...args: ReadonlyArray<unknown>) => {
      const listed = (readdirSync as (...given: ReadonlyArray<unknown>) => Array<unknown>)(...args);
      named += listed.length;
      return listed;
    }) as typeof readdirSync;
    fs.Dir.prototype.readSync = function (this: NodeFS.Dir) {
      const one = readSync.call(this);
      if (one !== null) named += 1;
      return one;
    };
    NodeModule.syncBuiltinESMExports();
    let walk: WorkTreeRead;
    try {
      walk = readWorkTree(w.project, { ...ROOMY, entries: 10 }, ON_LINUX);
    } finally {
      fs.readdirSync = readdirSync;
      fs.Dir.prototype.readSync = readSync;
      NodeModule.syncBuiltinESMExports();
    }
    assert.deepStrictEqual(walk, {
      kind: "refused",
      reason: `${w.project} holds more than 10 entries, more than a walk may meet`,
    });
    // The project's two names, then nine of "many"'s 2000: the eleventh is past the bound.
    assert.equal(named, 11);
  });

  it("a name git refuses in a tree is skipped, so no one name can fail every capture", () => {
    const w = world();
    for (const name of [".git.", "git~1", "a\\.git"]) {
      NodeFS.writeFileSync(NodePath.join(w.project, name), "x\n");
    }
    NodeFS.symlinkSync("target", NodePath.join(w.project, ".gitmodules"));
    NodeFS.writeFileSync(NodePath.join(w.project, "src", ".gitmodules"), "[submodule]\n");
    NodeFS.mkdirSync(NodePath.join(w.project, "vendor", ".GITMODULES"), { recursive: true });
    NodeFS.symlinkSync("target", NodePath.join(w.project, "vendor", ".GITMODULES", "link"));
    NodeFS.writeFileSync(NodePath.join(w.project, "vendor", ".GITMODULES", "file.txt"), "f\n");
    const walk = read(readWorkTree(w.project, ROOMY, ON_LINUX));
    assert.deepStrictEqual(walk.skipped, [
      { path: ".git.", why: "a name git takes for .git, which it refuses in a tree" },
      { path: ".gitmodules", why: "a link named as .gitmodules, which git refuses in a tree" },
      { path: "a\\.git", why: "a name git takes for .git, which it refuses in a tree" },
      { path: "git~1", why: "a name git takes for .git, which it refuses in a tree" },
      {
        path: "vendor/.GITMODULES/link",
        why: "a link in a folder named as .gitmodules, which git refuses in a tree",
      },
    ]);
    assert.deepStrictEqual(
      walk.entries.map((entry) => entry.path),
      ["src/.gitmodules", "src/main.ts", "vendor/.GITMODULES/file.txt"],
    );
  });

  it("a file that grows while it's read refuses the walk, never captured as part of itself", () => {
    const w = world();
    const grows = NodePath.join(w.project, "grows.txt");
    NodeFS.writeFileSync(grows, "a");
    // It grows just after the walk looked at its size, as a VM writing it meanwhile would make it.
    const fs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
    const { fstatSync } = fs;
    fs.fstatSync = ((fd: number, ...rest: ReadonlyArray<unknown>) => {
      const stat = (fstatSync as (...given: ReadonlyArray<unknown>) => NodeFS.Stats)(fd, ...rest);
      if (stat.size === 1 && fs.readlinkSync(`/proc/self/fd/${fd}`) === grows) {
        NodeFS.appendFileSync(grows, "bcdef");
      }
      return stat;
    }) as typeof fstatSync;
    NodeModule.syncBuiltinESMExports();
    let walk: WorkTreeRead;
    try {
      walk = readWorkTree(w.project, ROOMY, ON_LINUX);
    } finally {
      fs.fstatSync = fstatSync;
      NodeModule.syncBuiltinESMExports();
    }
    assert.deepStrictEqual(walk, {
      kind: "refused",
      reason: "grows.txt changed while it was read",
    });
  });

  it("a file past what's left of the walk's bytes is refused before any of it is read", () => {
    const w = world();
    NodeFS.writeFileSync(NodePath.join(w.project, "big.bin"), Buffer.alloc(1 << 20, 1));
    // How many bytes fs reads for the walk: its own readSync, passed through and counted.
    const fs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
    const { readSync } = fs;
    let read = 0;
    fs.readSync = ((...args: ReadonlyArray<unknown>) => {
      const got = (readSync as (...given: ReadonlyArray<unknown>) => number)(...args);
      read += got;
      return got;
    }) as typeof readSync;
    NodeModule.syncBuiltinESMExports();
    let walk: WorkTreeRead;
    try {
      walk = readWorkTree(w.project, { ...ROOMY, fileBytes: 1 << 20, totalBytes: 100 }, ON_LINUX);
    } finally {
      fs.readSync = readSync;
      NodeModule.syncBuiltinESMExports();
    }
    assert.deepStrictEqual(walk, {
      kind: "refused",
      reason: `${w.project} holds more than 100 bytes, more than a walk may read`,
    });
    assert.equal(read, 0);
  });

  it("a folder's descriptor is closed once it's walked: a deep tree is read under a low descriptor limit", () => {
    const w = world();
    // 150 folders, each holding one with a file in it: 301 descriptors at once, kept to the walk's end.
    for (let index = 0; index < 150; index++) {
      NodeFS.mkdirSync(NodePath.join(w.project, `d${index}`, "s"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(w.project, `d${index}`, "s", "f.txt"), "f\n");
    }
    const script = `const { readWorkTree } = await import(process.argv[1]);
const walk = readWorkTree(process.argv[2], { fileBytes: 1024, entries: 1000, totalBytes: 1 << 20 }, { platform: "linux" });
console.log(JSON.stringify(walk.kind === "read" ? walk.entries.length : walk.reason));`;
    const ran = NodeChildProcess.spawnSync(
      "sh",
      [
        "-c",
        'ulimit -n 256 && exec "$0" "$@"',
        process.execPath,
        "--input-type=module",
        "-e",
        script,
        NodePath.join(import.meta.dirname, "vmWorkTree.ts"),
        w.project,
      ],
      { encoding: "utf8" },
    );
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(JSON.parse(ran.stdout), 151);
  });

  it("a wide folder is walked under a low descriptor limit: a folder is opened only as the walk gets to it", () => {
    const w = world();
    // 400 folders side by side, each with a file: all open at once, were each opened when its folder was listed.
    for (let index = 0; index < 400; index++) {
      NodeFS.mkdirSync(NodePath.join(w.project, "wide", `d${index}`), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(w.project, "wide", `d${index}`, "f.txt"), "f\n");
    }
    const script = `const { readWorkTree } = await import(process.argv[1]);
const walk = readWorkTree(process.argv[2], { fileBytes: 1024, entries: 2000, totalBytes: 1 << 20 }, { platform: "linux" });
console.log(JSON.stringify(walk.kind === "read" ? walk.entries.length : walk.reason));`;
    const ran = NodeChildProcess.spawnSync(
      "sh",
      [
        "-c",
        'ulimit -n 256 && exec "$0" "$@"',
        process.execPath,
        "--input-type=module",
        "-e",
        script,
        NodePath.join(import.meta.dirname, "vmWorkTree.ts"),
        w.project,
      ],
      { encoding: "utf8" },
    );
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(JSON.parse(ran.stdout), 401);
  });

  it("a walk deeper than its bound is refused, never holding more folders open than that", () => {
    const w = world();
    NodeFS.mkdirSync(NodePath.join(w.project, "a", "b", "c", "d", "e"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(w.project, "a", "b", "c", "d", "e", "deep.txt"), "deep\n");
    assert.deepStrictEqual(readWorkTree(w.project, { ...ROOMY, depth: 5 }, ON_LINUX), {
      kind: "refused",
      reason: "a/b/c/d/e is more than 5 folders deep, more than a walk may go",
    });
    assert.deepStrictEqual(contents(readWorkTree(w.project, { ...ROOMY, depth: 6 }, ON_LINUX)), [
      "a/b/c/d/e/deep.txt: deep\n",
      "src/main.ts: export {};\n",
    ]);
  });

  it("a FIFO, a socket or a repository's own git is skipped, and a FIFO never waited on", () => {
    const w = world();
    NodeChildProcess.execFileSync("mkfifo", [NodePath.join(w.project, "pipe")]);
    NodeFS.mkdirSync(NodePath.join(w.project, ".git"));
    NodeFS.writeFileSync(NodePath.join(w.project, ".git", "config"), "[core]\n");
    NodeFS.mkdirSync(NodePath.join(w.project, "vendor", ".GIT"), { recursive: true });
    const walk = read(readWorkTree(w.project, ROOMY, ON_LINUX));
    assert.deepStrictEqual(walk.skipped, [
      { path: ".git", why: "a repository's own git" },
      { path: "pipe", why: "a FIFO" },
      { path: "vendor/.GIT", why: "a repository's own git" },
    ]);
    assert.deepStrictEqual(contents(readWorkTree(w.project, ROOMY, ON_LINUX)), [
      "src/main.ts: export {};\n",
    ]);
  });

  it("a file past its bound refuses the walk, as does a walk past its entries or its bytes", () => {
    const w = world();
    NodeFS.writeFileSync(NodePath.join(w.project, "big.bin"), Buffer.alloc(4096, 1));
    const refusal = (bounds: WorkTreeBounds) => {
      const walk = readWorkTree(w.project, bounds, ON_LINUX);
      return walk.kind === "refused" ? walk.reason : "read";
    };
    assert.match(refusal({ ...ROOMY, fileBytes: 4095 }), /big\.bin holds more than 4095 bytes/);
    assert.equal(refusal({ ...ROOMY, fileBytes: 4096 }), "read");
    assert.match(refusal({ ...ROOMY, entries: 2 }), /holds more than 2 entries/);
    assert.match(
      refusal({ ...ROOMY, totalBytes: 4100 }),
      /holds more than 4100 bytes, more than a walk may read/,
    );
  });

  it("a folder the VM swaps for a link while the walk is in it is read as it was, never through the link", () => {
    const w = world();
    // Walked in names' order: "b" is open by the time its first file's turn makes the swap; the rest is read after.
    NodeFS.mkdirSync(NodePath.join(w.project, "b", "c"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(w.project, "b", "a.txt"), "a\n");
    NodeFS.writeFileSync(NodePath.join(w.project, "b", "z.txt"), "z\n");
    NodeFS.writeFileSync(NodePath.join(w.project, "b", "c", "kept.txt"), "kept\n");
    let swapped = false;
    const walk = readWorkTree(w.project, ROOMY, {
      ...ON_LINUX,
      leaveOut: (path) => {
        if (path === "b/a.txt") {
          NodeFS.renameSync(NodePath.join(w.project, "b"), NodePath.join(w.root, "b-moved"));
          NodeFS.symlinkSync(w.outside, NodePath.join(w.project, "b"));
          swapped = true;
        }
        return false;
      },
    });
    assert.isTrue(swapped);
    assert.deepStrictEqual(contents(walk), [
      "b/a.txt: a\n",
      "b/z.txt: z\n",
      "b/c/kept.txt: kept\n",
      "src/main.ts: export {};\n",
    ]);
  });

  it("a folder or a file the VM swaps for a link between its listing and its opening is refused, never followed", () => {
    const w = world();
    NodeFS.mkdirSync(NodePath.join(w.project, "b"));
    NodeFS.writeFileSync(NodePath.join(w.project, "b", "kept.txt"), "kept\n");
    NodeFS.writeFileSync(NodePath.join(w.project, "c.txt"), "c\n");
    // Asked about each once it's listed and lstat'd, just before it's opened: the swap's moment.
    const swap = (name: string) => {
      NodeFS.renameSync(NodePath.join(w.project, name), NodePath.join(w.root, `${name}-moved`));
      NodeFS.symlinkSync(
        name === "b" ? w.outside : NodePath.join(w.outside, "secret.txt"),
        NodePath.join(w.project, name),
      );
    };
    const walk = read(
      readWorkTree(w.project, ROOMY, {
        ...ON_LINUX,
        leaveOut: (path) => {
          if (path === "b" || path === "c.txt") swap(path);
          return false;
        },
      }),
    );
    assert.deepStrictEqual(
      walk.skipped.map(({ path, why }) => [path, why.replace(/: \w+$/, "")]),
      // A file is opened as its folder is read, a folder as the walk gets to it: so "b" is found swapped after "c.txt".
      [
        ["c.txt", "no longer a file: a link"],
        ["b", "no longer a folder with no link"],
      ],
    );
    assert.deepStrictEqual(
      walk.entries.map((entry) => entry.path),
      ["src/main.ts"],
    );
  });

  it.runIf(PYTHON !== "")(
    "a FIFO swapped in after the walk looked, for a file or a folder, is skipped and never opened",
    async () => {
      const w = world();
      NodeFS.writeFileSync(NodePath.join(w.project, "c.txt"), "c\n");
      NodeFS.mkdirSync(NodePath.join(w.project, "d"));
      let walk: WorkTreeRead | undefined;
      // No writer is waiting: a FIFO opened to be read without O_NONBLOCK would hold the walk for good.
      const opened = await openedWhile(w.project, () => {
        walk = readWorkTree(w.project, ROOMY, {
          ...ON_LINUX,
          leaveOut: (path) => {
            if (path === "c.txt" || path === "d") {
              NodeFS.renameSync(NodePath.join(w.project, path), NodePath.join(w.root, path));
              NodeChildProcess.execFileSync("mkfifo", [NodePath.join(w.project, path)]);
            }
            return false;
          },
        });
      });
      assert.notInclude(opened, "c.txt");
      assert.notInclude(opened, "d");
      assert.deepStrictEqual(
        read(walk!).skipped.map(({ path, why }) => [path, why.replace(/: \w+$/, "")]),
        [
          ["c.txt", "no longer a file: a FIFO"],
          ["d", "no longer a folder with no link"],
        ],
      );
      assert.deepStrictEqual(contents(walk!), ["src/main.ts: export {};\n"]);
    },
  );

  // Only root makes a device node, where its container lets it: elsewhere this one is skipped.
  it.runIf(PYTHON !== "" && MKNOD)(
    "a device swapped in after the walk looked is skipped, its driver never asked to open it",
    async () => {
      const w = world();
      NodeFS.writeFileSync(NodePath.join(w.project, "d.txt"), "d\n");
      let walk: WorkTreeRead | undefined;
      const opened = await openedWhile(w.project, () => {
        walk = readWorkTree(w.project, ROOMY, {
          ...ON_LINUX,
          leaveOut: (path) => {
            if (path === "d.txt") {
              NodeFS.rmSync(NodePath.join(w.project, path));
              // The null device's numbers: whatever opens it is seen, and nothing else happens.
              NodeChildProcess.execFileSync("mknod", [
                NodePath.join(w.project, path),
                "c",
                "1",
                "3",
              ]);
            }
            return false;
          },
        });
      });
      assert.notInclude(opened, "d.txt");
      assert.deepStrictEqual(read(walk!).skipped, [
        { path: "d.txt", why: "no longer a file: a device" },
      ]);
    },
  );

  // Root reads what a mode forbids: this runs as any other user, as CI and Ultra's gate run it.
  it.runIf(NodeOS.userInfo().uid !== 0)(
    "a folder or a file the walk can't read refuses it, never left out in silence",
    () => {
      const w = world();
      const locked = NodePath.join(w.project, "locked");
      NodeFS.mkdirSync(locked);
      NodeFS.chmodSync(locked, 0o000);
      try {
        const walk = readWorkTree(w.project, ROOMY, ON_LINUX);
        assert.deepStrictEqual(walk, { kind: "refused", reason: "locked can't be opened: EACCES" });
      } finally {
        NodeFS.chmodSync(locked, 0o755);
      }
      const secret = NodePath.join(locked, "secret.txt");
      NodeFS.writeFileSync(secret, "s\n");
      NodeFS.chmodSync(secret, 0o000);
      const walk = readWorkTree(w.project, ROOMY, ON_LINUX);
      assert.deepStrictEqual(walk, {
        kind: "refused",
        reason: "locked/secret.txt can't be opened to be read: EACCES",
      });
    },
  );

  it("reads through /proc/self/fd: an opened folder's descriptor lists it, as it does under ProtectProc=invisible", () => {
    const w = world();
    const fd = NodeFS.openSync(w.project, NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY);
    try {
      assert.deepStrictEqual(
        NodeFS.readdirSync(`/proc/self/fd/${fd}`).toSorted(),
        NodeFS.readdirSync(w.project).toSorted(),
      );
    } finally {
      NodeFS.closeSync(fd);
    }
  });

  it("nothing is written into the project: every entry's mode, size, times and content are as they were", () => {
    const w = world();
    NodeChildProcess.execFileSync("mkfifo", [NodePath.join(w.project, "pipe")]);
    NodeFS.symlinkSync(w.outside, NodePath.join(w.project, "folder-link"));
    NodeFS.writeFileSync(NodePath.join(w.project, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    const before = snapshot(w.project);
    const walk = read(readWorkTree(w.project, ROOMY, ON_LINUX));
    assert.deepStrictEqual(snapshot(w.project), before);
    assert.deepStrictEqual(
      walk.entries.flatMap((entry) =>
        entry.kind === "file" ? [[entry.path, entry.executable]] : [],
      ),
      [
        ["run.sh", true],
        ["src/main.ts", false],
      ],
    );
  });
});

describe("a folder's listing", () => {
  it("names no entry that holds a /, is . or .., or is empty: each is refused before anything is opened", () => {
    for (const name of ["a/b", "/", ".", "..", "", "nul\0"]) {
      assert.match(entryNameRefusal(name) ?? "", /is no name of one entry in a folder/, name);
    }
    for (const name of ["main.ts", "..hidden", ".env", "a b", "line\nbreak"]) {
      assert.isNull(entryNameRefusal(name), name);
    }
  });
});

describe("a name git refuses in a tree", () => {
  it("is each form git takes for .git on HFS+ or NTFS and, for a link, for .gitmodules; never a name like them", () => {
    const refused = [".git", ".GIT", "git~1", "GIT~1", ".git.", ".git ", ".git. .", ".git:stream"];
    refused.push(".g\u200cit", "\ufeff.git", ".gi\u206at", "a\\.git", "a\\git~1", "a\\.git\\b");
    for (const name of refused) assert.isTrue(gitRefusesName(name, false), JSON.stringify(name));
    const links = [
      ".gitmodules",
      ".GITMODULES",
      ".gitmodules.",
      ".gitmodules:x",
      "gitmod~1",
      "GITMOD~4",
    ];
    for (const name of [...links, "gi7eba~1", "gi7eb~12", "~1234567", "a\\.gitmodules"]) {
      assert.isTrue(gitRefusesName(name, true), JSON.stringify(name));
      assert.isFalse(gitRefusesName(name, false), `${JSON.stringify(name)} as a file`);
    }
    const taken = ["git", ".gitx", ".github", "git~1x", "git~2", "a.git", "x.git ", ".gitignore"];
    for (const name of [...taken, "gitmod~5", "gi7eba~0", ".gitmodulesx", "a\\.gitmodules\\x"]) {
      assert.isFalse(gitRefusesName(name, true), JSON.stringify(name));
    }
  });
});

describe("off Linux", () => {
  it("a routed project's working tree is never read: there's no /proc/self/fd to read it through", () => {
    const w = world();
    const walk = readWorkTree(w.project, ROOMY, { platform: "darwin" });
    assert.deepStrictEqual(walk, {
      kind: "refused",
      reason: "a routed project's working tree is read on Linux alone, through /proc/self/fd",
    });
  });
});
