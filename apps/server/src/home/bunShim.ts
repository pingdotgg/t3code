// oxlint-disable effecttsgo/node-builtin-import -- the shim is a file beside the `t3` command ForkExec links.
/**
 * A `bun` in `~/.local/bin`, beside `t3`, that sends a plain, large `bun test` from an agent to
 * `t3 fork-exec` on a host with worktree forks, and runs everything else with the real bun. A
 * user's own `bun` is moved aside to `.bun.t3-real` and put back when the shim is removed.
 *
 * @module bunShim
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { shellQuote } from "./forkExecProtocol.ts";

const MARKER = "# t3-bun-shim 1";
const REAL = ".bun.t3-real";
/**
 * The most test files a run may name, with no directory, and still stay on the host while it is
 * calm. Anything bigger fans out over many cores for minutes, which one calm reading cannot see.
 */
const LOCAL_FIRST_MAX_FILES = 4;
/** The T3 home whose server wrote the shim; only that server removes it. */
const ownerLine = (owner: string) => `# t3-home ${owner}`;

export interface BunShimSettings {
  readonly skipWhenSet: ReadonlyArray<string>;
  readonly minTestFiles: number;
}

/**
 * Routes `bun test` from an agent when every other word is an existing path or a flag that writes
 * nothing, and the files named plus the test files in directories reach `minTestFiles`. Up to
 * LOCAL_FIRST_MAX_FILES named files, no directory: `bun-shim`, local while calm; else always a copy.
 */
const script = (binDir: string, owner: string, settings: BunShimSettings) => `#!/bin/sh
${MARKER}
${ownerLine(owner)}
# Written by T3 Code for worktree forks: sends a large \`bun test\` run to \`t3 fork-exec\` and
# runs everything else with the real bun. T3 removes it, and restores any bun it moved aside to
# ${REAL}, when worktree forks or this shim are turned off.
shim=${shellQuote(NodePath.join(binDir, "bun"))}
real=${shellQuote(NodePath.join(binDir, REAL))}
t3=${shellQuote(NodePath.join(binDir, "t3"))}
skip_vars=${shellQuote(settings.skipWhenSet.join(" "))}
min_test_files=${settings.minTestFiles}
local_first_max_files=${LOCAL_FIRST_MAX_FILES}
if ! [ -x "$real" ]; then
  real=
  old_ifs=$IFS
  IFS=:
  for dir in $PATH; do
    # Skip every copy of this shim, wherever it is mounted, or two copies exec each other forever.
    if [ -n "$dir" ] && [ -f "$dir/bun" ] && [ -x "$dir/bun" ] && ! [ "$dir/bun" -ef "$shim" ] && ! [ "$dir/bun" -ef "$0" ] && ! head -c 64 "$dir/bun" 2>/dev/null | grep -q 't3-bun-shim'; then
      real=$dir/bun
      break
    fi
  done
  IFS=$old_ifs
  if [ -z "$real" ]; then
    echo "bun: T3's shim at $shim found no other bun on PATH" >&2
    exit 127
  fi
fi
# Bun's default test file names, outside node_modules and dot directories.
test_files() {
  case $1 in /*) start=$1 ;; *) start=./$1 ;; esac
  find "$start" -type d \\( -name node_modules -o -name '.?*' \\) -prune -o -type f \\( \\
    -name '*[._]test.[jt]s' -o -name '*[._]test.[jt]sx' -o -name '*[._]test.[cm]js' -o \\
    -name '*[._]spec.[jt]s' -o -name '*[._]spec.[jt]sx' -o -name '*[._]spec.[cm]js' \\) \\
    -print 2>/dev/null | head -n "$2" | wc -l
}
# A copy holds only this checkout, so a path outside it stays here.
inside() {
  [ -n "$top" ] || top=$(git rev-parse --show-toplevel 2>/dev/null) || return 1
  if [ -d "$1" ]; then dir=$1; else dir=$(dirname "$1"); fi
  dir=$(cd "$dir" 2>/dev/null && pwd -P) || return 1
  case $dir/ in "$top"/*) return 0 ;; *) return 1 ;; esac
}
routable() {
  [ "\${1-}" = test ] || return 1
  [ -n "\${T3CODE_HOME-}" ] && [ -S "$T3CODE_HOME/fork.sock" ] || return 1
  for name in $skip_vars; do
    eval "[ -z \\"\\\${$name-}\\" ]" || return 1
  done
  [ -x "$t3" ] || return 1
  shift
  paths=0
  found=0
  dirs=0
  top=
  while [ $# -gt 0 ]; do
    case $1 in
      --bail | --bail=* | --only | --todo | --concurrent | --randomize | --pass-with-no-tests) ;;
      --isolate | --no-isolate | --parallel | --dots | --reporter=dots | --only-failures | --no-orphans | --no-env-file) ;;
      --timeout=* | --rerun-each=* | --max-concurrency=* | --seed=* | --shard=* | --test-name-pattern=*) ;;
      --retry=* | --parallel=* | --parallel-delay=* | --path-ignore-patterns=*) ;;
      --timeout | --rerun-each | --max-concurrency | --seed | --shard | --test-name-pattern | -t | \
        --retry | --parallel-delay | --path-ignore-patterns)
        [ $# -ge 2 ] || return 1
        shift
        ;;
      -*) return 1 ;;
      *)
        paths=1
        inside "$1" || return 1
        if [ -f "$1" ]; then
          found=$((found + 1))
        elif [ -d "$1" ]; then
          dirs=1
          if [ "$found" -lt "$min_test_files" ]; then
            found=$((found + $(test_files "$1" $((min_test_files - found)))))
          fi
        else
          return 1
        fi
        ;;
    esac
    shift
  done
  [ "$paths" -eq 0 ] || [ "$found" -ge "$min_test_files" ]
}
if routable "$@"; then
  # Only a few named files stay local-first; a suite, a directory or a long list always gets a copy.
  if [ "$paths" -eq 1 ] && [ "$dirs" -eq 0 ] && [ "$found" -le "$local_first_max_files" ]; then
    T3CODE_FORK_CALLER=bun-shim "$t3" fork-exec -- bun "$@"
  else
    env -u T3CODE_FORK_CALLER "$t3" fork-exec -- bun "$@"
  fi
  code=$?
  [ "$code" -eq 75 ] || exit "$code"
fi
exec "$real" "$@"
`;

export type BunShimChange = "installed" | "moved_aside" | "conflict" | "removed" | "restored";

/** What `path` is to the T3 home `owner`: missing, its shim, another T3 home's shim, or not a shim. */
const observe = (path: string, owner: string) => {
  try {
    NodeFS.lstatSync(path);
  } catch {
    return "absent" as const;
  }
  try {
    const [, marker, home] = NodeFS.readFileSync(path, "utf8").split("\n", 3);
    if (marker !== MARKER) return "foreign" as const;
    return home === ownerLine(owner) ? ("ours" as const) : ("another home's" as const);
  } catch {
    return "foreign" as const;
  }
};

/**
 * Makes `binDir/bun` the shim of the T3 home `owner` (`want` set) or not (null), from what is on
 * disk now. Each step leaves a state the next run recognizes, so a crash between renames is
 * repaired at the next start. A foreign `bun` with a `.bun.t3-real` beside it is ambiguous and left
 * alone, as is a shim another T3 home installed.
 */
export const reconcileBunShim = (
  binDir: string,
  owner: string,
  want: BunShimSettings | null,
): ReadonlyArray<BunShimChange> => {
  const bun = NodePath.join(binDir, "bun");
  const real = NodePath.join(binDir, REAL);
  const current = observe(bun, owner);
  const hasReal = observe(real, owner) !== "absent";
  const changes: Array<BunShimChange> = [];
  if (want === null) {
    if (current === "ours") {
      NodeFS.rmSync(bun);
      changes.push("removed");
    }
    if ((current === "ours" || current === "absent") && hasReal) {
      NodeFS.renameSync(real, bun);
      changes.push("restored");
    }
    return changes;
  }
  if (current === "foreign") {
    if (hasReal) return ["conflict"];
    NodeFS.renameSync(bun, real);
    changes.push("moved_aside");
  }
  NodeFS.mkdirSync(binDir, { recursive: true });
  const staged = NodePath.join(binDir, `.bun.t3-staged.${process.pid}`);
  NodeFS.writeFileSync(staged, script(binDir, owner, want), { mode: 0o755 });
  NodeFS.renameSync(staged, bun);
  changes.push("installed");
  return changes;
};
