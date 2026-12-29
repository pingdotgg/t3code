// `> NUL` in a POSIX shell creates a real file on Windows that Git can neither open nor remove,
// which fails all of `git add` and `git clean`. Git matches a pathspec against every path, so
// exclude these files only after staging has failed on one.

/** Keep the wildcard: add fails on an ignored path that a literal pathspec names, even to exclude it.
 * Combine it only with a pathspec for the whole folder Git runs in: next to a deeper one, Git can
 * leave out files that do not match. */
export const EXCLUDE_NUL_FILES = ":(exclude,icase,glob)**/nul";

export const isNulFile = (file: string, platform: NodeJS.Platform) =>
  platform === "win32" && /(?:^|\/)nul$/i.test(file);

export const isNulFileFailure = (stderr: string, platform: NodeJS.Platform) =>
  platform === "win32" && /["'/]nul["']/i.test(stderr);
