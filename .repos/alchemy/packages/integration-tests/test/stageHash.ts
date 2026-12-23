/**
 * A 6-character hex hash of a test stage, for explicit names a test or a
 * deployed fixture builds from the stage: the same on every run, distinct
 * per user and worktree, and short enough for any cloud's name limit.
 * Dependency-free so fixtures can bundle it.
 */
export const stageHash = (stage: string): string => {
  // FNV-1a: deterministic and dependency-free.
  let hash = 0x811c9dc5;
  for (let i = 0; i < stage.length; i++) {
    hash ^= stage.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 6);
};
