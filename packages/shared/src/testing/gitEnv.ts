import { unsetInheritedGitRepositoryEnv } from "./gitRepositoryEnv.ts";

// A test run started from `git bisect run`, `git rebase --exec` or a hook inherits GIT_DIR. Every git
// command a test or the code under test starts would then write into that repository.
// oxlint-disable-next-line t3code/no-global-process-runtime -- test bootstrap needs the real host before Effect is loaded.
const inherited = unsetInheritedGitRepositoryEnv(process.env, process.platform);
for (const name of Object.keys(inherited)) {
  delete process.env[name];
}

// Hooks, URL rewrites and excludes in the developer's global or system config would reach every fixture.
// Git for Windows special-cases the literal "/dev/null", so it is safer there than `NUL` or `os.devNull`.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
