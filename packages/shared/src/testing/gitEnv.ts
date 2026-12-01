import * as HostProcess from "../HostProcess.ts";
import { unsetInheritedGitRepositoryEnv } from "./gitRepositoryEnv.ts";

// A test run started from `git bisect run`, `git rebase --exec` or a hook inherits GIT_DIR. Every git
// command a test or the code under test starts would then write into that repository.
for (const name of Object.keys(
  unsetInheritedGitRepositoryEnv(process.env, HostProcess.Platform.defaultValue()),
)) {
  delete process.env[name];
}

process.env.GIT_CONFIG_GLOBAL =
  HostProcess.Platform.defaultValue() === "win32" ? "NUL" : "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
