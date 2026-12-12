// oxlint-disable effecttsgo/node-builtin-import -- Writes fake executables and reads what they recorded.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { untilChanged } from "./untilChanged.ts";

const lines = (file: string) =>
  NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];

/**
 * `btrfs` and `cp` that act out a Btrfs volume on any filesystem: a subvolume is a folder, a
 * snapshot is a copy, and the returned FileSystem's `lstat` gives each subvolume inode 256.
 * Subvolumes are known by inode, so one keeps being a subvolume when it is renamed.
 * Pass `env` to commands and `fileSystem` to code that checks for subvolumes.
 */
export const fakeBtrfs = Effect.fn("fakeBtrfs")(function* (options: {
  readonly directory: string;
  /** "noDelete" fails `subvolume delete`, as a volume without `user_subvol_rm_allowed` does. */
  readonly btrfs: "full" | "noDelete" | "missing";
  /** Whether `cp --reflink=always` succeeds. */
  readonly reflink: boolean;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* HostProcess.Environment;
  const bin = NodePath.join(options.directory, "bin");
  const log = NodePath.join(options.directory, "commands");
  const subvolumes = NodePath.join(options.directory, "subvolumes");
  const deletesFail = NodePath.join(options.directory, "deletes-fail");
  const broken = NodePath.join(options.directory, "broken");
  const snapshotDelay = NodePath.join(options.directory, "snapshot-delay");
  const snapshotted = NodePath.join(options.directory, "snapshotted");
  const slowPids = NodePath.join(options.directory, "slow-pids");
  NodeFS.mkdirSync(bin, { recursive: true });
  const realCp = NodeChildProcess.execFileSync("sh", ["-c", "command -v cp"], {
    encoding: "utf8",
  }).trim();
  const script = (name: string, body: string) =>
    NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

  script(
    "cp",
    `echo "cp $*" >> '${log}'
no_target=0
for arg do
  shift
  if [ "$arg" = --reflink=always ]; then ${options.reflink ? "continue" : "exit 1"}; fi
  if [ "$arg" = --no-target-directory ]; then no_target=1; continue; fi
  set -- "$@" "$arg"
done
if [ "$no_target" = 1 ]; then
  eval 'dest=$'"{$#}"
  [ ! -e "$dest" ] || exit 1
fi
exec '${realCp}' "$@"`,
  );
  if (options.btrfs !== "missing") {
    script(
      "btrfs",
      `# Like the ioctl, a slow snapshot finishes even after SIGTERM; ignored before it is logged.
if [ "$1 $2" = "subvolume snapshot" ] && [ -e '${snapshotDelay}' ]; then
  trap '' TERM
  echo $$ >> '${slowPids}'
fi
echo "btrfs $*" >> '${log}'
[ -e '${broken}' ] && exit 1
inode() { ls -di "$1" | awk '{print $1}'; }
listed() { [ -e "$1" ] && grep -qxF "$(inode "$1")" '${subvolumes}' 2>/dev/null; }
case "$1 $2" in
  "subvolume create") mkdir "$3" && inode "$3" >> '${subvolumes}' ;;
  "subvolume snapshot")
    if [ -e '${snapshotDelay}' ]; then sleep "$(cat '${snapshotDelay}')"; fi
    listed "$3" && [ ! -e "$4" ] && '${realCp}' -a "$3" "$4" && inode "$4" >> '${subvolumes}' &&
      echo "$4" >> '${snapshotted}' ;;
  "subvolume delete")
    ${options.btrfs === "noDelete" ? "exit 1" : ""}
    [ -e '${deletesFail}' ] && exit 1
    shift 2
    for target do listed "$target" || exit 1; done
    for target do
      node=$(inode "$target")
      rm -rf "$target"
      grep -vxF "$node" '${subvolumes}' > '${subvolumes}.next'; mv '${subvolumes}.next' '${subvolumes}'
    done ;;
  *) exit 1 ;;
esac`,
    );
  }

  const wrapped: FileSystem.FileSystem = {
    ...fileSystem,
    lstat: (target) =>
      fileSystem.lstat(target).pipe(
        Effect.map((info) =>
          Option.match(info.ino, {
            onNone: () => info,
            onSome: (ino) =>
              lines(subvolumes).includes(String(ino)) ? { ...info, ino: Option.some(256n) } : info,
          }),
        ),
      ),
  };
  return {
    env: { ...environment, PATH: `${bin}:${environment.PATH ?? ""}` },
    fileSystem: wrapped,
    /** Every `btrfs` and `cp` command run so far. */
    commands: () => lines(log),
    markSubvolume: (target: string) =>
      NodeFS.appendFileSync(subvolumes, `${NodeFS.lstatSync(target).ino}\n`),
    failDeletes: () => NodeFS.writeFileSync(deletesFail, ""),
    /** While broken, every `btrfs` command fails, as when the tool fails for a moment. */
    setBroken: (isBroken: boolean) =>
      isBroken ? NodeFS.writeFileSync(broken, "") : NodeFS.rmSync(broken, { force: true }),
    /** Each snapshot first waits this long, ignoring SIGTERM meanwhile. */
    slowSnapshots: (seconds: number) => NodeFS.writeFileSync(snapshotDelay, String(seconds)),
    /** Every snapshot finished so far, by destination. */
    snapshotted: () => lines(snapshotted),
    /** Slow snapshot commands that have not exited yet. */
    slowRunning: () =>
      lines(slowPids).filter((pid) => {
        try {
          process.kill(Number(pid), 0);
          return true;
        } catch {
          return false;
        }
      }),
    /** Waits until `condition` holds, checked whenever a command records something. */
    until: (condition: () => boolean) => untilChanged(options.directory, condition),
  };
});
