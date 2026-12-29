// oxlint-disable effecttsgo/node-builtin-import -- the worker under test runs on plain node:fs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { removeWorktreeContents } from "./worktreeContentsWorker.ts";

const BTRFS_MAGIC = 0x9123683e;
const EXT4_MAGIC = 0xef53;
let root = "";
let worktree = "";
let packages = "";

const write = (file: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};

/** The worker's note of an unfinished removal; its caller keeps it outside the worktree. */
const markOf = () => `${root}.mark`;
const removeContents = () => removeWorktreeContents(worktree, markOf(), process.pid);

/** Every file below `folder` with its text, so nothing can go or change unnoticed. */
const contents = (folder: string) =>
  Object.fromEntries(
    NodeFS.readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => NodePath.join(entry.parentPath, entry.name))
      .toSorted()
      .map((file) => [NodePath.relative(folder, file), NodeFS.readFileSync(file, "utf8")]),
  );

const isWindows = HostProcess.Platform.defaultValue() === "win32";
const skipPosixPerm = isWindows || process.getuid?.() === 0;

beforeEach(() => {
  root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "worktree-contents-")),
  );
  worktree = NodePath.join(root, "my tree");
  packages = NodePath.join(worktree, "app", "node_modules");
  write(NodePath.join(worktree, ".git"), "gitdir: elsewhere\n");
  write(NodePath.join(worktree, "a", "work.ts"), "not committed");
  // Many entries, so a deletion that stops at `pkg` has already lost some, in whatever order the disk lists them.
  for (const name of ["pkg/lib", ...Array.from({ length: 20 }, (_, index) => `package-${index}`)])
    write(NodePath.join(packages, name, "index.js"), name);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const entry of NodeFS.readdirSync(root, { recursive: true, withFileTypes: true }))
    if (entry.isDirectory()) NodeFS.chmodSync(NodePath.join(entry.parentPath, entry.name), 0o755);
  NodeFS.rmSync(root, { recursive: true, force: true });
  NodeFS.rmSync(markOf(), { force: true });
});

/** Makes `app/node_modules` look as a Btrfs subvolume does: its own device, and no file leaves it by a rename. */
function asSnapshot(
  options: {
    readonly inode?: number;
    readonly fsMagic?: number;
    readonly mounts?: ReadonlyArray<string> | (() => ReadonlyArray<string>);
    readonly rename?: (from: string, to: string) => void;
    readonly renameAny?: (from: string, to: string) => void;
    readonly remove?: (target: string) => void;
    readonly removeRest?: () => void;
  } = {},
) {
  const isPackages = (target: string) => target.endsWith(NodePath.join("app", "node_modules"));
  const isInside = (target: string) => target.includes(NodePath.join("app", "node_modules"));
  const statSync = (target: string, how?: { readonly throwIfNoEntry: false }) => {
    const stat = NodeFS.lstatSync(target, how);
    if (stat === undefined) return stat;
    if (isInside(target)) stat.dev += 1;
    if (isPackages(target)) stat.ino = options.inode ?? 256;
    return stat;
  };
  const fs = {
    ...NodeFS,
    existsSync: (file: string) => file === "/proc/self/mountinfo" || NodeFS.existsSync(file),
    statSync,
    lstatSync: statSync,
    statfsSync: () => ({ type: options.fsMagic ?? BTRFS_MAGIC }),
    readFileSync: (file: string) =>
      file === "/proc/self/mountinfo"
        ? [
            "/",
            "/dev/shm",
            ...(typeof options.mounts === "function" ? options.mounts() : (options.mounts ?? [])),
          ]
            .map((mount) => `36 35 0:31 / ${mount.replaceAll(" ", "\\040")} rw - ext4 disk rw`)
            .join("\n")
        : NodeFS.readFileSync(file, "utf8"),
    renameSync: (from: string, to: string) => {
      if (isPackages(from)) return (options.rename ?? NodeFS.renameSync)(from, to);
      if (isInside(from))
        throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
      return (options.renameAny ?? NodeFS.renameSync)(from, to);
    },
    unlinkSync: (target: string) => {
      if (isInside(target)) options.remove?.(target);
      return NodeFS.unlinkSync(target);
    },
    rmSync: (target: string, how: NodeFS.RmOptions) => {
      if (target !== markOf()) options.removeRest?.();
      return NodeFS.rmSync(target, how);
    },
  };
  vi.spyOn(process, "getBuiltinModule").mockImplementation(((name: string) =>
    name === "node:fs" ? fs : undefined) as typeof process.getBuiltinModule);
}

const stays = (reason: string) => {
  const before = contents(worktree);
  expect(() => removeContents()).toThrow(reason);
  // The checkout is whole, and nothing is left beside it.
  expect(contents(worktree)).toEqual(before);
  expect(NodeFS.readdirSync(root)).toEqual(["my tree"]);
};

describe.skipIf(isWindows)("a worktree containing a Btrfs subvolume snapshot", () => {
  it("is removed", () => {
    asSnapshot();
    removeContents();
    expect(NodeFS.readdirSync(root)).toEqual([]);
  });

  it("stays when something is mounted inside the snapshot", () => {
    asSnapshot({ mounts: [NodePath.join(packages, "pkg", "lib")] });
    stays("is a mount point");
  });

  it("stays when the folder is itself a mount", () => {
    asSnapshot({ mounts: [packages] });
    stays("is a mount point");
  });

  // Between the look and the move there is time for somebody else to change things.
  it("stays when something is mounted in the snapshot while the worktree moves", () => {
    let now = "";
    asSnapshot({
      rename: (from, to) => {
        now = to;
        NodeFS.renameSync(from, to);
      },
      mounts: () => (now === "" ? [] : [NodePath.join(now, "pkg", "lib")]),
      remove: () => expect.unreachable("deleted a file although something is mounted"),
    });
    stays("is a mount point");
  });

  it.skipIf(skipPosixPerm)(
    "stays when a folder in the snapshot is locked while the worktree moves",
    () => {
      asSnapshot({
        rename: (from, to) => {
          NodeFS.renameSync(from, to);
          if (to.includes(".removing-")) NodeFS.chmodSync(NodePath.join(to, "pkg", "lib"), 0o555);
        },
        remove: () => expect.unreachable("deleted a file although one folder is locked"),
      });
      stays("EACCES");
    },
  );

  it("does not take a mount beside it, or one with a longer name, for one inside", () => {
    asSnapshot({ mounts: [`${packages}-cache`, NodePath.join(root, "other")] });
    removeContents();
    expect(NodeFS.readdirSync(root)).toEqual([]);
  });

  it.skipIf(skipPosixPerm)("stays when a folder in the snapshot cannot be emptied", () => {
    NodeFS.chmodSync(NodePath.join(packages, "pkg", "lib"), 0o555);
    asSnapshot();
    stays("EACCES");
  });

  it("stays when the snapshot cannot move", () => {
    asSnapshot({
      rename: () => {
        throw new Error("EBUSY: resource busy");
      },
    });
    stays("EBUSY");
  });

  it("keeps everything else when the snapshot still resists its deletion", () => {
    asSnapshot({
      remove: () => {
        throw new Error("ENOTEMPTY: directory not empty");
      },
    });
    stays("ENOTEMPTY");
  });

  it("rolls back cleanly when ENOSPC happens after moving a snapshot out", () => {
    let snapshotMoved = false;
    asSnapshot({
      rename: (from, to) => {
        if (to.includes(".removing-")) snapshotMoved = true;
        NodeFS.renameSync(from, to);
      },
      renameAny: (from, to) => {
        if (snapshotMoved && NodePath.basename(from) === ".git" && to.includes(".removing-"))
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        return NodeFS.renameSync(from, to);
      },
    });
    stays("ENOSPC");
  });

  it("leaves an older snapshot aside when a newer folder took its place before rollback", () => {
    asSnapshot({
      rename: (from, to) => {
        NodeFS.renameSync(from, to);
        if (to.includes(".removing-")) {
          write(NodePath.join(packages, "fresh.js"), "newer");
        }
      },
      remove: () => {
        throw new Error("EBUSY: resource busy");
      },
    });
    expect(() => removeContents()).toThrow("older copies are in");
    expect(NodeFS.readFileSync(NodePath.join(packages, "fresh.js"), "utf8")).toBe("newer");
    const aside = NodeFS.readdirSync(root).find((name) => name.startsWith("my tree.removing-"))!;
    expect(
      NodeFS.readFileSync(
        NodePath.join(root, aside, "app", "node_modules", "pkg", "lib", "index.js"),
        "utf8",
      ),
    ).toBe("pkg/lib");
  });

  // A server that stops during the way back leaves the rest to `undoStoppedRemoval`, which reads the note.
  it.skipIf(skipPosixPerm).each([
    ["a check refuses", { lock: true }],
    ["the first file refuses", { lock: false }],
  ])("keeps the note until everything is back, when %s", (_, { lock }) => {
    const notes: string[] = [];
    let aside = "";
    asSnapshot({
      rename: (from, to) => {
        if (to.includes(".removing-")) {
          aside = to.slice(0, to.indexOf(NodePath.join("/app", "node_modules")));
          NodeFS.renameSync(from, to);
          if (lock) NodeFS.chmodSync(NodePath.join(to, "pkg", "lib"), 0o555);
          return;
        }
        notes.push(NodeFS.readFileSync(markOf(), "utf8"));
        NodeFS.renameSync(from, to);
      },
      remove: () => {
        expect(NodeFS.existsSync(markOf()), "nobody may undo it from here on").toBe(false);
        throw new Error("EBUSY: resource busy");
      },
    });
    stays(lock ? "EACCES" : "EBUSY");
    expect(notes).toEqual([aside]);
    expect(NodeFS.existsSync(markOf())).toBe(false);
  });

  /** Lets the first file go and refuses the second. */
  const refuseSecond = () => {
    let files = 0;
    return () => {
      if (++files === 2) throw new Error("EIO: i/o error");
    };
  };

  it("never comes back with only some of its packages", () => {
    asSnapshot({ remove: refuseSecond() });
    removeContents();
    expect(NodeFS.readdirSync(root)).toEqual([]);
  });

  it("reports packages that resist to the end, without putting them back", () => {
    asSnapshot({
      remove: refuseSecond(),
      removeRest: () => {
        throw new Error("EIO: still there");
      },
    });
    expect(() => removeContents()).toThrow("EIO: still there");
    expect(NodeFS.existsSync(worktree)).toBe(false);
  });

  it("neither puts back nor deletes the rest when a mount appears once the deletion has begun", () => {
    const mounts: string[] = [];
    asSnapshot({
      mounts: () => mounts,
      remove: (target) => {
        if (mounts.length > 0) throw new Error("EBUSY: resource busy");
        mounts.push(NodePath.join(target.split("node_modules")[0]!, "node_modules", "mounted"));
      },
      removeRest: () => expect.unreachable("deleted into a mount"),
    });
    expect(() => removeContents()).toThrow("is a mount point");
    // Half of the packages must not look like an installed worktree; everything else is still there.
    expect(NodeFS.existsSync(markOf()), "nobody may undo it later").toBe(false);
    expect(NodeFS.existsSync(worktree)).toBe(false);
    const [aside] = NodeFS.readdirSync(root);
    expect(aside).toMatch(/^my tree\.removing-/);
    const rest = NodePath.join(root, aside!);
    expect(NodeFS.readFileSync(NodePath.join(rest, "a", "work.ts"), "utf8")).toBe("not committed");
    expect(NodeFS.readdirSync(rest)).toContain(".git");
  });

  it("never moves a non-subvolume inode on another device as one", () => {
    const moved = vi.fn();
    asSnapshot({ inode: 2, rename: moved });
    stays("EXDEV");
    expect(moved).not.toHaveBeenCalled();
  });

  it("never moves another filesystem type as one even with inode 256", () => {
    const moved = vi.fn();
    asSnapshot({ fsMagic: EXT4_MAGIC, rename: moved });
    stays("EXDEV");
    expect(moved).not.toHaveBeenCalled();
  });
});

it.skipIf(skipPosixPerm)(
  "leaves a normal worktree as it was when one of its folders cannot be emptied",
  () => {
    NodeFS.chmodSync(NodePath.join(packages, "pkg", "lib"), 0o555);
    stays("EACCES");
  },
);
