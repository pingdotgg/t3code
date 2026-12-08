import type * as Path from "effect/Path";

const TEMP_DIRECTORY_NAME = "t3code-tmp";

/** Inside the repository's git folder, so git never lists what is put there as untracked. */
export const gitTempDirectory = (path: Path.Path, gitCommonDir: string) =>
  path.join(gitCommonDir, TEMP_DIRECTORY_NAME);
