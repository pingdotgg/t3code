/** Under the T3 home: the runtimes the desktop app stages for its WSL backend. */
export const WSL_RUNTIME_CACHE_DIRECTORY = "wsl-runtime";
export const WSL_RUNTIME_READY_MARKER = ".t3code-wsl-runtime-ready";
export const WSL_RUNTIME_SELECTED_MARKER = ".t3code-wsl-runtime-selected";
const WSL_RUNTIME_SELECTION_GRACE_MINUTES = 5;
/** Under the runtime parent: a link to the runtime the backend last started, for the t3 command. */
export const WSL_RUNTIME_CURRENT_LINK = "current";

// Two hours exceeds cold-install time while bounding orphan retention.
const ORPHANED_RUNTIME_SCRATCH_MAX_AGE_MINUTES = 120;

export const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export const sanitizeWslRuntimeId = (value: string): string =>
  value.replace(/[^A-Za-z0-9._-]/g, "_");

export const wslRuntimeParentAssignment = (t3Home: string | null): string =>
  t3Home === null
    ? `runtime_parent="$HOME/.t3/${WSL_RUNTIME_CACHE_DIRECTORY}"`
    : `runtime_parent=${shellQuote(`${t3Home}/${WSL_RUNTIME_CACHE_DIRECTORY}`)}`;

// Without a runtime id, as on a server that did not stage the cache: the linked runtime, else
// the one selected last. Caches staged before the link existed have none.
const RESOLVE_CURRENT_RUNTIME = [
  'current_runtime=""',
  `linked_runtime=$(readlink "$runtime_parent/${WSL_RUNTIME_CURRENT_LINK}" 2>/dev/null || true)`,
  'case "$linked_runtime" in',
  "  */*) ;;",
  "  sha256-*)",
  `    [ ! -f "$runtime_parent/$linked_runtime/${WSL_RUNTIME_READY_MARKER}" ] || current_runtime="$runtime_parent/$linked_runtime"`,
  "    ;;",
  "esac",
  'if [ -z "$current_runtime" ]; then',
  '  current_stamp=""',
  '  for candidate in "$runtime_parent"/sha256-*; do',
  '    [ -d "$candidate" ] || continue',
  `    [ -f "$candidate/${WSL_RUNTIME_READY_MARKER}" ] || continue`,
  `    candidate_stamp="$candidate/${WSL_RUNTIME_SELECTED_MARKER}"`,
  '    [ -f "$candidate_stamp" ] || candidate_stamp="$candidate"',
  '    if [ -z "$current_stamp" ] || [ "$candidate_stamp" -nt "$current_stamp" ]; then',
  '      current_runtime="$candidate"',
  '      current_stamp="$candidate_stamp"',
  "    fi",
  "  done",
  "fi",
];

/**
 * Keeps the current runtime, the newest other ready one, and any a live process runs, an install
 * holds, or a backend selected within the grace period. Runs under `sh`.
 */
export const buildWslRuntimePruneScript = (
  runtimeId: string | null,
  t3Home: string | null,
): string =>
  [
    "set -eu",
    wslRuntimeParentAssignment(t3Home),
    '[ -d "$runtime_parent" ] || exit 0',
    // Serialize pruning so backends cannot select and delete different previous caches.
    'prune_lock="$runtime_parent/.prune.lock"',
    'exec 8> "$prune_lock"',
    "flock -x 8",
    // Without /proc, retention cannot distinguish caches used by live backends.
    "[ -d /proc/1 ] || exit 0",
    ...(runtimeId === null
      ? RESOLVE_CURRENT_RUNTIME
      : [`current_runtime="$runtime_parent/${sanitizeWslRuntimeId(runtimeId)}"`]),
    // A backend started through another spelling of a symlinked T3 home runs from the real path.
    'real_parent=$(cd -P "$runtime_parent" && pwd -P)',
    "runtime_in_use() {",
    '  grep -qF -e "$1/" -e "$real_parent/${1##*/}/" /proc/[0-9]*/cmdline 2>/dev/null',
    "}",
    'previous_runtime=""',
    'for candidate in "$runtime_parent"/sha256-*; do',
    '  [ -d "$candidate" ] || continue',
    '  [ "$candidate" != "$current_runtime" ] || continue',
    `  [ -f "$candidate/${WSL_RUNTIME_READY_MARKER}" ] || continue`,
    '  if [ -z "$previous_runtime" ] || [ "$candidate" -nt "$previous_runtime" ]; then',
    '    previous_runtime="$candidate"',
    "  fi",
    "done",
    'for candidate in "$runtime_parent"/sha256-*; do',
    '  [ -d "$candidate" ] || continue',
    '  [ "$candidate" != "$current_runtime" ] || continue',
    '  [ "$candidate" != "$previous_runtime" ] || continue',
    '  ! runtime_in_use "$candidate" || continue',
    "  candidate_name=${candidate##*/}",
    '  candidate_lock="$runtime_parent/.${candidate_name}.install.lock"',
    '  exec 9> "$candidate_lock"',
    "  flock -n 9 || continue",
    `  selected_marker="$candidate/${WSL_RUNTIME_SELECTED_MARKER}"`,
    `  if [ -f "$selected_marker" ] && find "$selected_marker" -maxdepth 0 -mmin -${String(WSL_RUNTIME_SELECTION_GRACE_MINUTES)} -print -quit | grep -q .; then`,
    "    flock -u 9",
    "    continue",
    "  fi",
    '  rm -rf -- "$candidate"',
    '  rm -f -- "$candidate_lock"',
    "  flock -u 9",
    "done",
    // An install holds its lock before its runtime directory exists, so only an idle lock goes.
    'for install_lock in "$runtime_parent"/.sha256-*.install.lock; do',
    '  [ -f "$install_lock" ] || continue',
    "  locked_runtime=${install_lock##*/.}",
    '  locked_runtime="$runtime_parent/${locked_runtime%.install.lock}"',
    '  [ ! -e "$locked_runtime" ] || continue',
    '  exec 9< "$install_lock"',
    "  flock -n 9 || continue",
    '  [ -e "$locked_runtime" ] || rm -f -- "$install_lock"',
    "  flock -u 9",
    "done",
    'for scratch in "$runtime_parent"/.*.tmp.* "$runtime_parent"/.*.stale.*; do',
    '  [ -d "$scratch" ] || continue',
    `  find "$scratch" -maxdepth 0 -mmin +${String(ORPHANED_RUNTIME_SCRATCH_MAX_AGE_MINUTES)} -print -quit | grep -q . || continue`,
    '  rm -rf -- "$scratch"',
    "done",
  ].join("\n");

export const WSL_RUNTIME_CACHE_IN_USE_EXIT_CODE = 3;
export const WSL_RUNTIME_CACHE_LINKED_KEPT_EXIT_CODE = 4;

/**
 * Removes the cache the desktop app stages for its WSL backend, leaving what is in use: nothing
 * goes while a process runs from it, and a runtime stays while an install holds its lock or a
 * backend selected it within the grace period. The desktop's `t3` command runs the linked
 * runtime, so that one and the link stay. Runs under `sh`.
 */
export const buildWslRuntimeRemoveScript = (t3Home: string): string =>
  [
    "set -eu",
    wslRuntimeParentAssignment(t3Home),
    '[ -d "$runtime_parent" ] || exit 0',
    `[ -d /proc/1 ] || exit ${String(WSL_RUNTIME_CACHE_IN_USE_EXIT_CODE)}`,
    'exec 8> "$runtime_parent/.prune.lock"',
    "flock -x 8",
    'real_parent=$(cd -P "$runtime_parent" && pwd -P)',
    'if grep -qF -e "$runtime_parent/" -e "$real_parent/" /proc/[0-9]*/cmdline 2>/dev/null; then',
    `  exit ${String(WSL_RUNTIME_CACHE_IN_USE_EXIT_CODE)}`,
    "fi",
    `linked_runtime=$(readlink "$runtime_parent/${WSL_RUNTIME_CURRENT_LINK}" 2>/dev/null || true)`,
    'case "$linked_runtime" in',
    "  */*) linked_runtime= ;;",
    '  sha256-*) [ -d "$runtime_parent/$linked_runtime" ] || linked_runtime= ;;',
    "  *) linked_runtime= ;;",
    "esac",
    "in_use=0",
    // Each runtime goes under its own install lock, as in pruning: one descriptor holds one lock.
    'for candidate in "$runtime_parent"/sha256-*; do',
    '  [ -d "$candidate" ] || continue',
    "  candidate_name=${candidate##*/}",
    '  [ "$candidate_name" != "$linked_runtime" ] || continue',
    '  candidate_lock="$runtime_parent/.${candidate_name}.install.lock"',
    '  exec 9> "$candidate_lock"',
    "  if ! flock -n 9; then",
    "    in_use=1",
    "    continue",
    "  fi",
    `  selected_marker="$candidate/${WSL_RUNTIME_SELECTED_MARKER}"`,
    `  if [ -f "$selected_marker" ] && find "$selected_marker" -maxdepth 0 -mmin -${String(WSL_RUNTIME_SELECTION_GRACE_MINUTES)} -print -quit | grep -q .; then`,
    "    flock -u 9",
    "    in_use=1",
    "    continue",
    "  fi",
    '  rm -rf -- "$candidate"',
    '  rm -f -- "$candidate_lock"',
    "  flock -u 9",
    "done",
    // An install holds its lock before its runtime directory exists.
    'for install_lock in "$runtime_parent"/.sha256-*.install.lock; do',
    '  [ -f "$install_lock" ] || continue',
    "  locked_runtime=${install_lock##*/.}",
    '  locked_runtime="$runtime_parent/${locked_runtime%.install.lock}"',
    '  [ ! -e "$locked_runtime" ] || continue',
    '  exec 9< "$install_lock"',
    "  if ! flock -n 9; then",
    "    in_use=1",
    "    continue",
    "  fi",
    '  [ -e "$locked_runtime" ] || rm -f -- "$install_lock"',
    "  flock -u 9",
    "done",
    `[ "$in_use" = 0 ] || exit ${String(WSL_RUNTIME_CACHE_IN_USE_EXIT_CODE)}`,
    `[ -z "$linked_runtime" ] || exit ${String(WSL_RUNTIME_CACHE_LINKED_KEPT_EXIT_CODE)}`,
    'rm -rf -- "$runtime_parent"',
  ].join("\n");
