/* oxlint-disable effecttsgo/node-builtin-import -- Linux /proc/self/fd descriptor walk uses Node fs syscalls directly */
/**
 * A routed project's working tree, read on the host as data its VM wrote (fork/adr/0006). The VM may swap a folder for a
 * link meanwhile, so each name is opened relative to its folder's descriptor (/proc/self/fd: Node has no openat); no link
 * is followed, only regular files are opened, never waited on, each file and the walk bounded, and nothing written.
 */
import * as NodeFS from "node:fs";

export interface WorkTreeBounds {
  /** The most one file may hold: a larger one refuses the walk. */
  readonly fileBytes: number;
  /** The most entries the walk may meet: files, links, folders and what it skips. */
  readonly entries: number;
  /** The most bytes the walk may read in all. */
  readonly totalBytes: number;
  /** The most folders it may hold open at once, one for each on its way down: DEPTH when left out. */
  readonly depth?: number;
}

const DEPTH = 128;

export type WorkTreeEntry =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly executable: boolean;
      readonly content: Buffer;
    }
  | { readonly kind: "link"; readonly path: string; readonly target: Buffer };

export type WorkTreeRead =
  | {
      readonly kind: "read";
      readonly entries: ReadonlyArray<WorkTreeEntry>;
      readonly skipped: ReadonlyArray<{ readonly path: string; readonly why: string }>;
    }
  | { readonly kind: "refused"; readonly reason: string };

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_NOCTTY } = NodeFS.constants;
// Linux's O_PATH, which fs.constants leaves out (asm-generic's value, x86-64's and arm64's): a descriptor of what a name
// is that opens nothing, so no device's driver runs and no FIFO is joined before the walk knows what it found.
const O_PATH = 0o10000000;
const FOLDER = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK;
const LOOK = O_PATH | O_NOFOLLOW;
const READ = O_RDONLY | O_NOCTTY | O_NONBLOCK;

/** `name` in the folder open as `fd`: only `name` is looked up, and the folder is the one opened, whatever its path is now. */
const under = (fd: number, name: Buffer) =>
  Buffer.concat([Buffer.from(`/proc/self/fd/${fd}/`), name]);

const kindOf = (stat: NodeFS.Stats) =>
  stat.isFIFO()
    ? "a FIFO"
    : stat.isSocket()
      ? "a socket"
      : stat.isCharacterDevice() || stat.isBlockDevice()
        ? "a device"
        : stat.isSymbolicLink()
          ? "a link"
          : stat.isDirectory()
            ? "a folder"
            : "not a file, folder or link";

/** Why `name`, from a folder's listing, is no single name in it, or null: never one to open, whatever a listing says. */
export const entryNameRefusal = (name: string) =>
  name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")
    ? `${JSON.stringify(name)} is no name of one entry in a folder`
    : null;

// Git's names for .git (and, for a link, .gitmodules) on HFS+ and NTFS, which it refuses in a tree whatever the platform
// it runs on may say (verify_path with core.protectHFS and core.protectNTFS on), and newer git's fast-import refuses.
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;
const NTFS_GIT = /^(?:\.git|git~1)[. ]*(?:$|[:\\])/i;
const NTFS_GITMODULES =
  /^(?:\.gitmodules|gitmod~[1-4]|~[1-9]\d{6}|g~[1-9]\d{5}|gi~[1-9]\d{4}|gi7~[1-9]\d{3}|gi7e~[1-9]\d{2}|gi7eb~[1-9]\d|gi7eba~[1-9])[. ]*(?:$|:)/i;

/** Whether git refuses `name`, one entry's, in a tree: a form of .git, or, for a link, of .gitmodules. */
export const gitRefusesName = (name: string, link: boolean) => {
  const hfs = name.replace(HFS_IGNORED, "");
  // To NTFS a backslash separates: what follows each is a name of its own too.
  const tails = [name, ...[...name.matchAll(/\\/g)].map((match) => name.slice(match.index + 1))];
  return (
    /^\.git$/i.test(hfs) ||
    tails.some((tail) => NTFS_GIT.test(tail)) ||
    (link && (/^\.gitmodules$/i.test(hfs) || tails.some((tail) => NTFS_GITMODULES.test(tail))))
  );
};

const problem = (error: unknown) =>
  error instanceof Error && "code" in error ? String(error.code) : String(error);

// What the walk meets when the VM changes a name under it, which it skips; any other failure refuses the walk, so what
// it can't read is never left out in silence.
const RACED = new Set(["ENOENT", "ELOOP", "ENOTDIR"]);
const raced = (error: unknown) => RACED.has(problem(error));

// The most of a file one read asks for, so a walk in steps stops between a large file's pieces too.
const PIECE = 4 * 1024 * 1024;

/**
 * The working tree under `root`, a real path, as data: its files' contents and its links' targets, never what a link
 * names. `leaveOut` names what the caller leaves out (a path relative to `root`, and whether it's a folder); a
 * repository's own git (`.git`, anywhere, in any case) is never read. Refused, saying why, past a bound, off Linux, or
 * where names it would keep aren't UTF-8, which it can't take as their bytes yet: counted, never lost in silence.
 */
export function readWorkTree(
  root: string,
  bounds: WorkTreeBounds,
  options: WorkTreeOptions,
): WorkTreeRead {
  const walk = walkWorkTree(root, bounds, options);
  for (;;) {
    const step = walk.next();
    if (step.done) return step.value;
  }
}

export interface WorkTreeOptions {
  readonly platform: NodeJS.Platform;
  readonly leaveOut?: (path: string, folder: boolean) => boolean;
}

/**
 * readWorkTree's walk in steps: it stops at each `yield`, holding its descriptors, for a caller that lets other work
 * run between steps. Ended early by return(), it closes every descriptor it opened.
 */
export function* walkWorkTree(
  root: string,
  bounds: WorkTreeBounds,
  options: WorkTreeOptions,
): Generator<void, WorkTreeRead, void> {
  const leaveOut = options.leaveOut ?? (() => false);
  if (options.platform !== "linux") {
    return {
      kind: "refused",
      reason: "a routed project's working tree is read on Linux alone, through /proc/self/fd",
    };
  }
  const refused = (reason: string): WorkTreeRead => ({ kind: "refused", reason });
  let rootFd: number;
  try {
    rootFd = NodeFS.openSync(root, FOLDER);
  } catch (error) {
    return refused(`${root} isn't a folder that can be opened with no link: ${problem(error)}`);
  }
  // Each folder's descriptor, from its opening to the walk leaving it: closed with the rest if the walk is refused.
  const opened = new Set([rootFd]);
  const entries: Array<WorkTreeEntry> = [];
  const skipped: Array<{ readonly path: string; readonly why: string }> = [];
  let unspelled = 0;
  let met = 0;
  let total = 0;
  try {
    // The folders on the way down, each open: its own entries read, its folders still to walk, in its names' order.
    const way: Array<{
      readonly fd: number;
      readonly path: string;
      readonly below: Array<Buffer>;
    }> = [];
    /** `folder`, open: listed, its entries read, and its folders kept to walk; or why the walk is refused. */
    function* enter(folder: {
      readonly fd: number;
      readonly path: string;
    }): Generator<void, WorkTreeRead | null, void> {
      const names: Array<Buffer> = [];
      let listing: NodeFS.Dir | undefined;
      try {
        // A name at a time, counted as it's read: a folder past the walk's bound is refused before it's read whole.
        listing = NodeFS.opendirSync(`/proc/self/fd/${folder.fd}`, { encoding: "latin1" });
        for (let dirent = listing.readSync(); dirent !== null; dirent = listing.readSync()) {
          yield;
          met += 1;
          if (met > bounds.entries) {
            return refused(
              `${root} holds more than ${bounds.entries} entries, more than a walk may meet`,
            );
          }
          // latin1 gives each byte a code unit of its own: the name's bytes, whatever they are.
          names.push(Buffer.from(dirent.name, "latin1"));
        }
      } catch (error) {
        return refused(`${folder.path || root} can't be listed: ${problem(error)}`);
      } finally {
        listing?.closeSync();
      }
      names.sort(Buffer.compare);
      // Its folders are walked in its names' order, after its other entries, each opened only as the walk gets to it.
      const below: Array<Buffer> = [];
      for (const raw of names) {
        yield;
        const name = raw.toString("utf8");
        const unnamed = entryNameRefusal(name);
        if (unnamed !== null) return refused(`${folder.path || root} lists ${unnamed}`);
        const path = folder.path === "" ? name : `${folder.path}/${name}`;
        if (name.toLowerCase() === ".git") {
          skipped.push({ path, why: "a repository's own git" });
          continue;
        }
        if (gitRefusesName(name, false)) {
          skipped.push({ path, why: "a name git takes for .git, which it refuses in a tree" });
          continue;
        }
        const here = under(folder.fd, raw);
        let stat: NodeFS.Stats;
        try {
          stat = NodeFS.lstatSync(here);
        } catch (error) {
          if (!raced(error)) return refused(`${path} can't be looked at: ${problem(error)}`);
          skipped.push({ path, why: `gone while read: ${problem(error)}` });
          continue;
        }
        // Spelled by the same decoding as the caller's paths are, so it's left out as they are, or counted.
        if (!Buffer.from(name, "utf8").equals(raw)) {
          const kept = stat.isFile() || stat.isSymbolicLink() || stat.isDirectory();
          if (kept && !leaveOut(path, stat.isDirectory())) unspelled += 1;
          continue;
        }
        if (stat.isSymbolicLink()) {
          if (gitRefusesName(name, true)) {
            skipped.push({ path, why: "a link named as .gitmodules, which git refuses in a tree" });
            continue;
          }
          // Git checks a link's whole path: one in a folder named as .gitmodules is refused too, where a file isn't.
          if (path.split("/").some((part) => gitRefusesName(part, true))) {
            skipped.push({
              path,
              why: "a link in a folder named as .gitmodules, which git refuses in a tree",
            });
            continue;
          }
          if (leaveOut(path, false)) continue;
          let target: Buffer;
          try {
            target = NodeFS.readlinkSync(here, { encoding: "buffer" });
          } catch (error) {
            // EINVAL: what the name is now isn't a link.
            if (!raced(error) && problem(error) !== "EINVAL") {
              return refused(`${path} can't be read as a link: ${problem(error)}`);
            }
            skipped.push({ path, why: `no longer a link: ${problem(error)}` });
            continue;
          }
          total += target.length;
          if (total > bounds.totalBytes) {
            return refused(
              `${root} holds more than ${bounds.totalBytes} bytes, more than a walk may read`,
            );
          }
          entries.push({ kind: "link", path, target });
          continue;
        }
        if (stat.isDirectory()) {
          if (!leaveOut(path, true)) below.push(raw);
          continue;
        }
        if (!stat.isFile()) {
          skipped.push({ path, why: kindOf(stat) });
          continue;
        }
        if (leaveOut(path, false)) continue;
        let looked: number;
        try {
          looked = NodeFS.openSync(here, LOOK);
        } catch (error) {
          if (!raced(error)) return refused(`${path} can't be looked at: ${problem(error)}`);
          skipped.push({ path, why: `gone while read: ${problem(error)}` });
          continue;
        }
        let fd: number | undefined;
        try {
          // What the name is now, looked at by a descriptor that opened nothing: a link, FIFO, socket or device swapped
          // in since is skipped unopened. A file is opened to be read through that descriptor, so it's the one looked at.
          const now = NodeFS.fstatSync(looked);
          if (!now.isFile()) {
            skipped.push({ path, why: `no longer a file: ${kindOf(now)}` });
            continue;
          }
          if (now.size > bounds.fileBytes) {
            return refused(
              `${path} holds more than ${bounds.fileBytes} bytes, more than a file may`,
            );
          }
          if (now.size > bounds.totalBytes - total) {
            return refused(
              `${root} holds more than ${bounds.totalBytes} bytes, more than a walk may read`,
            );
          }
          try {
            fd = NodeFS.openSync(`/proc/self/fd/${looked}`, READ);
          } catch (error) {
            return refused(`${path} can't be opened to be read: ${problem(error)}`);
          }
          // A byte more than may be kept, to see a file that grows past its bound after the check.
          const buffer = Buffer.alloc(now.size + 1);
          let read = 0;
          try {
            for (;;) {
              const got = NodeFS.readSync(
                fd,
                buffer,
                read,
                Math.min(buffer.length - read, PIECE),
                read,
              );
              if (got === 0) break;
              read += got;
              if (read === buffer.length) break;
              yield;
            }
          } catch (error) {
            return refused(`${path} can't be read: ${problem(error)}`);
          }
          // What was read is what fstat found, or the file changed while it was read: never kept as part of itself.
          if (read !== now.size) return refused(`${path} changed while it was read`);
          if (read > bounds.fileBytes) {
            return refused(
              `${path} holds more than ${bounds.fileBytes} bytes, more than a file may`,
            );
          }
          total += read;
          if (total > bounds.totalBytes) {
            return refused(
              `${root} holds more than ${bounds.totalBytes} bytes, more than a walk may read`,
            );
          }
          entries.push({
            kind: "file",
            path,
            executable: (now.mode & 0o100) !== 0,
            content: buffer.subarray(0, read),
          });
        } finally {
          if (fd !== undefined) NodeFS.closeSync(fd);
          NodeFS.closeSync(looked);
        }
      }
      way.push({ fd: folder.fd, path: folder.path, below });
      return null;
    }
    const first = yield* enter({ fd: rootFd, path: "" });
    if (first !== null) return first;
    while (way.length > 0) {
      yield;
      const top = way.at(-1)!;
      const raw = top.below.shift();
      if (raw === undefined) {
        // The walk leaves the folder: its descriptor goes, so it holds no more than one for each folder on its way.
        NodeFS.closeSync(top.fd);
        opened.delete(top.fd);
        way.pop();
        continue;
      }
      const name = raw.toString("utf8");
      const path = top.path === "" ? name : `${top.path}/${name}`;
      if (way.length >= (bounds.depth ?? DEPTH)) {
        return refused(
          `${path} is more than ${bounds.depth ?? DEPTH} folders deep, more than a walk may go`,
        );
      }
      let fd: number;
      try {
        // Opened by name through its folder's descriptor now, as the walk gets to it: a link swapped in since is refused.
        fd = NodeFS.openSync(under(top.fd, raw), FOLDER);
      } catch (error) {
        if (!raced(error)) return refused(`${path} can't be opened: ${problem(error)}`);
        skipped.push({ path, why: `no longer a folder with no link: ${problem(error)}` });
        continue;
      }
      opened.add(fd);
      const refusal = yield* enter({ fd, path });
      if (refusal !== null) return refusal;
    }
  } finally {
    for (const fd of opened) NodeFS.closeSync(fd);
  }
  if (unspelled > 0) {
    return refused(
      `${root} holds names that aren't UTF-8 (${unspelled}), which a capture can't take as their bytes yet: taken, it would lose them`,
    );
  }
  return { kind: "read", entries, skipped };
}
