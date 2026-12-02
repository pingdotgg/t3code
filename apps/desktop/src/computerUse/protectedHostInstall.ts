// @effect-diagnostics nodeBuiltinImport:off -- Preflight with macOS system tools before loading any bundled native code.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const sysExec = { env: {}, timeout: 5_000 };

// Electron's patched fs reports app.asar as a virtual directory with synthetic ownership.
export const physicalInstallFs = (
  process.getBuiltinModule("original-fs") as typeof import("original-fs") | undefined
)?.promises;

// Node does not expose Darwin ACLs. Use the system scripting runtime to call libSystem,
// distinguishing an absent ACL from one we cannot read. Constants are from sys/acl.h.
const aclCheck = `
  ObjC.import("Foundation");
  ObjC.bindFunction("__error", ["int*", []]);
  // Unsigned long has the pointer ABI on arm64 and lets JXA distinguish a null pointer.
  ObjC.bindFunction("acl_get_link_np", ["unsigned long", ["char*", "int"]]);
  ObjC.bindFunction("acl_get_entry", ["int", ["unsigned long", "int", "void**"]]);
  ObjC.bindFunction("acl_get_tag_type", ["int", ["void*", "int*"]]);
  ObjC.bindFunction("acl_get_permset", ["int", ["void*", "void**"]]);
  ObjC.bindFunction("acl_get_perm_np", ["int", ["void*", "int"]]);
  ObjC.bindFunction("acl_free", ["int", ["unsigned long"]]);
  function run(paths) {
    const errno = $.__error();
    for (const path of paths) {
      errno[0] = 0;
      const acl = $.acl_get_link_np(path, 0x100); // ACL_TYPE_EXTENDED
      if (String(acl) === "0") {
        if (errno[0] === 2 || errno[0] === 93) continue; // ENOENT / ENOATTR
        return false;
      }
      try {
        const entry = Ref();
        const tag = Ref();
        const permissions = Ref();
        let index = 0; // ACL_FIRST_ENTRY, then ACL_NEXT_ENTRY
        for (;;) {
          errno[0] = 0;
          if ($.acl_get_entry(acl, index, entry) !== 0) {
            if (errno[0] !== 22) return false; // EINVAL: no more entries
            break;
          }
          index = -1;
          if ($.acl_get_tag_type(entry[0], tag) !== 0) return false;
          if (tag[0] === 2) continue; // ACL_EXTENDED_DENY
          if (tag[0] !== 1 || $.acl_get_permset(entry[0], permissions) !== 0) return false;
          for (const bit of [2, 4, 5, 6, 8, 10, 12, 13]) {
            if ($.acl_get_perm_np(permissions[0], 1 << bit) !== 0) return false;
          }
        }
      } finally {
        $.acl_free(acl);
      }
    }
    return true;
  }
`;

async function noMutationACL(paths: string[], signal?: AbortSignal) {
  const { stdout } = await exec(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", aclCheck, ...paths],
    {
      ...sysExec,
      signal,
    },
  );
  return stdout === "true\n";
}

export async function protectedHostInstall(desktop: string, signal?: AbortSignal) {
  try {
    const fs = physicalInstallFs;
    if (!fs) return false;
    const uid = process.getuid?.();
    if (!uid || uid !== process.geteuid?.() || desktop !== (await fs.realpath(desktop)))
      return false;
    const check = async (path: string, directory = false) => {
      signal?.throwIfAborted();
      if (path.includes("\uFFFD")) return false;
      const stat = await fs.lstat(path);
      if (stat.uid !== 0 || (directory && !stat.isDirectory())) return false;
      if (stat.isSymbolicLink()) {
        const destination = await fs.readlink(path);
        if (NodePath.isAbsolute(destination)) return false;
        let current = NodePath.dirname(path);
        let descended = false;
        for (const part of destination.split("/")) {
          if (part === "..") {
            if (descended || current === desktop) return false;
            current = NodePath.dirname(current);
          } else if (part && part !== ".") descended = true;
        }
        if (!(await fs.realpath(path)).startsWith(`${desktop}/`)) return false;
      } else if ((stat.mode & 0o022) !== 0 || (!stat.isDirectory() && !stat.isFile())) {
        return false;
      }
      return stat;
    };
    const checkDirectory = async (path: string) =>
      (await check(path, true)) &&
      (await noMutationACL([path], signal)) &&
      (await check(path, true));
    const ancestors = NodePath.dirname(desktop).split("/").slice(1).filter(Boolean);
    if (!(await checkDirectory("/"))) return false;
    if (NodePath.dirname(desktop) === "/Applications") {
      const stat = await fs.lstat("/Applications");
      if (stat.uid !== 0 || !stat.isDirectory()) return false;
      // st_flags is not exposed by Node's fs. UF_IMMUTABLE is Darwin's 0x00000002.
      const { stdout } = await exec("/usr/bin/stat", ["-f", "%f", desktop], { ...sysExec, signal });
      if (!/^\d+\n$/u.test(stdout) || (Number(stdout) & 2) === 0) return false;
    } else {
      let parent = "/";
      for (const part of ancestors) {
        parent = NodePath.join(parent, part);
        if (!(await checkDirectory(parent))) return false;
      }
    }
    if (!(await checkDirectory(desktop))) return false;
    let directories = [desktop];
    while (directories.length > 0) {
      const children: string[] = [];
      for (const dir of directories) {
        for (const name of await fs.readdir(dir)) children.push(NodePath.join(dir, name));
      }
      directories = [];
      for (let i = 0; i < children.length; i += 64) {
        const batch = children.slice(i, i + 64);
        if (!(await noMutationACL(batch, signal))) return false;
        for (const child of batch) {
          const stat = await check(child);
          if (!stat) return false;
          if (stat.isDirectory()) directories.push(child);
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}
