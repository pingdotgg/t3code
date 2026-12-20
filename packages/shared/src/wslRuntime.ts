export const WSL_RUNTIME_READY_MARKER = ".t3code-wsl-runtime-ready";
export const WSL_RUNTIME_SELECTED_MARKER = ".t3code-wsl-runtime-selected";
const WSL_RUNTIME_SELECTION_GRACE_MINUTES = 5;
/** Under the runtime parent: a link to the runtime the backend last started, for the t3 command. */
export const WSL_RUNTIME_CURRENT_LINK = "current";

// The desktop passes the runtime it just started. A service has no such selection,
// so keep the two newest ready caches and protect the CLI link in either case.
export const WSL_RUNTIME_PRUNE_SCRIPT = [
  '[ -d "$runtime_parent" ] || exit 0',
  // Serialize pruning so backends cannot select and delete different previous caches.
  'prune_lock="$runtime_parent/.prune.lock"',
  'exec 8>> "$prune_lock"',
  "flock -x 8",
  // Without /proc, retention cannot distinguish caches used by live backends.
  "[ -d /proc/1 ] || exit 0",
  "runtime_in_use() {",
  // A process started through a symlink may only have "t3" in its command line.
  "  for exe in /proc/[0-9]*/exe; do",
  '    [ "$exe" -ef "$1/t3" ] && return 0',
  "  done",
  '  grep -qF -- "$1/" /proc/[0-9]*/cmdline 2>/dev/null',
  "}",
  'previous_runtime=""',
  'second_runtime=""',
  'for candidate in "$runtime_parent"/sha256-*; do',
  '  [ -d "$candidate" ] && [ ! -L "$candidate" ] || continue',
  '  [ "$candidate" != "$current_runtime" ] || continue',
  `  [ -f "$candidate/${WSL_RUNTIME_READY_MARKER}" ] || continue`,
  '  if [ -z "$previous_runtime" ] || [ "$candidate" -nt "$previous_runtime" ]; then',
  '    second_runtime="$previous_runtime"',
  '    previous_runtime="$candidate"',
  '  elif [ -z "$second_runtime" ] || [ "$candidate" -nt "$second_runtime" ]; then',
  '    second_runtime="$candidate"',
  "  fi",
  "done",
  'for candidate in "$runtime_parent"/sha256-*; do',
  '  [ -d "$candidate" ] && [ ! -L "$candidate" ] || continue',
  '  [ "$candidate" != "$current_runtime" ] || continue',
  '  [ "$candidate" != "$previous_runtime" ] || continue',
  '  if [ -z "$current_runtime" ]; then',
  '    [ "$candidate" != "$second_runtime" ] || continue',
  `    [ -f "$candidate/${WSL_RUNTIME_READY_MARKER}" ] || continue`,
  "  fi",
  "  candidate_name=${candidate##*/}",
  '  candidate_lock="$runtime_parent/.${candidate_name}.install.lock"',
  // Keep the lock inode in place: an installer may already have it open while waiting.
  "  (",
  "    flock -n 9 || exit 0",
  `    [ ! "$candidate" -ef "$runtime_parent/${WSL_RUNTIME_CURRENT_LINK}" ] || exit 0`,
  '    ! runtime_in_use "$candidate" || exit 0',
  `    selected_marker="$candidate/${WSL_RUNTIME_SELECTED_MARKER}"`,
  '    if [ -f "$selected_marker" ]; then',
  `      find "$selected_marker" -maxdepth 0 ! -mmin -${String(WSL_RUNTIME_SELECTION_GRACE_MINUTES)} -print -quit | grep -q . || exit 0`,
  "    fi",
  '    rm -rf -- "$candidate"',
  '  ) 9>> "$candidate_lock"',
  "done",
].join("\n");
