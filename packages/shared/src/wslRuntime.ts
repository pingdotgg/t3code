export const WSL_RUNTIME_READY_MARKER = ".t3code-wsl-runtime-ready";
export const WSL_RUNTIME_SELECTED_MARKER = ".t3code-wsl-runtime-selected";
const WSL_RUNTIME_SELECTION_GRACE_MINUTES = 5;
/** Under the runtime parent: a link to the runtime the backend last started, for the t3 command. */
export const WSL_RUNTIME_CURRENT_LINK = "current";

// The desktop passes the runtime it just started. A service has no such selection,
// so keep the two newest ready caches and protect the CLI link in either case.
export const WSL_RUNTIME_PRUNE_SCRIPT = [
  '[ -d "$runtime_parent" ] && [ ! -L "$runtime_parent" ] || exit 0',
  // Serialize pruning so backends cannot select and delete different previous caches.
  'prune_lock="$runtime_parent/.prune.lock"',
  '[ ! -L "$prune_lock" ] || exit 0',
  'exec 8>> "$prune_lock"',
  "flock -x 8",
  // Without /proc, retention cannot distinguish caches used by live backends.
  "[ -r /proc/1/cmdline ] && [ -e /proc/self/exe ] || exit 0",
  "runtime_in_use() {",
  // A process started through a symlink may only have "t3" in its command line.
  "  for exe in /proc/[0-9]*/exe; do",
  '    [ "$exe" -ef "$1/t3" ] && return 0',
  "  done",
  // A PID can exit between glob and read. Retry once, and keep the cache on read errors.
  "  for attempt in 1 2; do",
  '    grep -qF -- "$1/" /proc/[0-9]*/cmdline 2>/dev/null && return 0',
  '    [ "$?" -eq 1 ] && return 1',
  "  done",
  "  return 0",
  "}",
  // Snapshot candidates so an install published between passes waits for the next prune.
  "set --",
  'previous_runtime=""',
  'second_runtime=""',
  'for candidate in "$runtime_parent"/sha256-*; do',
  '  [ -d "$candidate" ] && [ ! -L "$candidate" ] || continue',
  '  [ "$candidate" != "$current_runtime" ] || continue',
  `  ready_marker="$candidate/${WSL_RUNTIME_READY_MARKER}"`,
  '  [ ! -L "$ready_marker" ] || continue',
  '  if [ -z "$current_runtime" ]; then',
  '    [ -f "$ready_marker" ] || continue',
  "    digest=${candidate##*/sha256-}",
  '    [ "${#digest}" -eq 64 ] || continue',
  '    case "$digest" in *[!0-9a-f]*) continue ;; esac',
  "  fi",
  '  set -- "$@" "$candidate"',
  '  [ -f "$ready_marker" ] || continue',
  '  if [ -z "$previous_runtime" ] || [ "$candidate" -nt "$previous_runtime" ]; then',
  '    second_runtime="$previous_runtime"',
  '    previous_runtime="$candidate"',
  '  elif [ -z "$second_runtime" ] || [ "$candidate" -nt "$second_runtime" ]; then',
  '    second_runtime="$candidate"',
  "  fi",
  "done",
  "for candidate do",
  '  [ "$candidate" != "$previous_runtime" ] || continue',
  '  [ -n "$current_runtime" ] || [ "$candidate" != "$second_runtime" ] || continue',
  "  candidate_name=${candidate##*/}",
  '  candidate_lock="$runtime_parent/.${candidate_name}.install.lock"',
  '  [ ! -L "$candidate_lock" ] || continue',
  // Keep the lock inode in place: an installer may already have it open while waiting.
  "  (",
  "    flock -n 9 || exit 0",
  '    [ -d "$candidate" ] && [ ! -L "$candidate" ] || exit 0',
  `    ready_marker="$candidate/${WSL_RUNTIME_READY_MARKER}"`,
  '    [ ! -L "$ready_marker" ] || exit 0',
  '    [ -n "$current_runtime" ] || [ -f "$ready_marker" ] || exit 0',
  `    [ ! "$candidate" -ef "$runtime_parent/${WSL_RUNTIME_CURRENT_LINK}" ] || exit 0`,
  '    ! runtime_in_use "$candidate" || exit 0',
  `    selected_marker="$candidate/${WSL_RUNTIME_SELECTED_MARKER}"`,
  '    [ ! -L "$selected_marker" ] || exit 0',
  '    if [ -f "$selected_marker" ]; then',
  `      find "$selected_marker" -maxdepth 0 ! -mmin -${String(WSL_RUNTIME_SELECTION_GRACE_MINUTES)} -print -quit | grep -q . || exit 0`,
  "    fi",
  // An interrupted removal must not leave a partial cache that still passes the ready check.
  '    stale=$(mktemp -d "$runtime_parent/.${candidate_name}.stale.XXXXXX")',
  // Older coreutils can fall back to copying and deleting on EXDEV. Use rename directly there.
  "    if mv --no-copy --version >/dev/null 2>&1; then",
  '      mv -T --no-copy -- "$candidate" "$stale"',
  "    elif LC_ALL=C rename --version 2>/dev/null | grep -q '^rename from util-linux '; then",
  '      rename -- "$candidate" "$stale" "$candidate"',
  "    else",
  `      perl -e 'rename $ARGV[0], $ARGV[1] or die $!' -- "$candidate" "$stale"`,
  '    fi || { rmdir -- "$stale"; exit 1; }',
  '    rm -rf -- "$stale"',
  '  ) 9>> "$candidate_lock"',
  "done",
].join("\n");
