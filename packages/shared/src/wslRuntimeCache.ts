/** Shell scripts for the WSL runtime cache the desktop stages under `<T3 home>/wsl-runtime`. */

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export const WSL_RUNTIME_READY_MARKER = ".t3code-wsl-runtime-ready";
export const WSL_RUNTIME_SELECTED_MARKER = ".t3code-wsl-runtime-selected";
const WSL_RUNTIME_SELECTION_GRACE_MINUTES = 5;
/** Under the runtime parent: a link to the runtime the backend last started, for the t3 command. */
export const WSL_RUNTIME_CURRENT_LINK = "current";

export const sanitizeWslRuntimeId = (value: string): string =>
  value.replace(/[^A-Za-z0-9._-]/g, "_");

export const runtimeParentAssignment = (t3Home: string | null): string =>
  t3Home === null
    ? 'runtime_parent="$HOME/.t3/wsl-runtime"'
    : `runtime_parent=${shellQuote(`${t3Home}/wsl-runtime`)}`;

// Two hours exceeds cold-install time while bounding orphan retention.
const ORPHANED_RUNTIME_SCRATCH_MAX_AGE_MINUTES = 120;

export const buildWslRuntimePruneScript = (runtimeId: string, t3Home: string | null): string => {
  const safeRuntimeId = sanitizeWslRuntimeId(runtimeId);
  return [
    "set -eu",
    runtimeParentAssignment(t3Home),
    `current_runtime="$runtime_parent/${safeRuntimeId}"`,
    '[ -d "$runtime_parent" ] || exit 0',
    // Serialize pruning so backends cannot select and delete different previous caches.
    'prune_lock="$runtime_parent/.prune.lock"',
    'exec 8> "$prune_lock"',
    "flock -x 8",
    // Without /proc, retention cannot distinguish caches used by live backends.
    "[ -d /proc/1 ] || exit 0",
    "runtime_in_use() {",
    '  grep -qF -- "$1/" /proc/[0-9]*/cmdline 2>/dev/null',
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
    "  flock -u 9",
    "done",
    'for lock in "$runtime_parent"/.sha256-*.install.lock; do',
    '  [ -f "$lock" ] || continue',
    "  lock_name=${lock##*/.}",
    '  lock_runtime="$runtime_parent/${lock_name%.install.lock}"',
    '  [ ! -e "$lock_runtime" ] || continue',
    '  exec 9> "$lock"',
    "  flock -n 9 || continue",
    '  [ -e "$lock_runtime" ] || rm -f -- "$lock"',
    "  flock -u 9",
    "done",
    'for scratch in "$runtime_parent"/.*.tmp.* "$runtime_parent"/.*.stale.*; do',
    '  [ -d "$scratch" ] || continue',
    `  find "$scratch" -maxdepth 0 -mmin +${String(ORPHANED_RUNTIME_SCRATCH_MAX_AGE_MINUTES)} -print -quit | grep -q . || continue`,
    '  rm -rf -- "$scratch"',
    "done",
  ].join("\n");
};
