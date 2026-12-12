// oxlint-disable effecttsgo/node-builtin-import -- Git fixtures need the native process environment.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// Override inherited autocrlf, signing and init-branch settings through env so every git child gets stable fixtures.
const entries: ReadonlyArray<readonly [key: string, value: string]> = [
  ["core.autocrlf", "false"],
  ["core.filemode", "false"],
  ["core.longpaths", "true"],
  ["commit.gpgsign", "false"],
  ["tag.gpgsign", "false"],
  ["init.defaultBranch", "main"],
];

const existing = Number(process.env.GIT_CONFIG_COUNT ?? "0");
process.env.GIT_CONFIG_COUNT = String(existing + entries.length);
entries.forEach(([key, value], index) => {
  process.env[`GIT_CONFIG_KEY_${existing + index}`] = key;
  process.env[`GIT_CONFIG_VALUE_${existing + index}`] = value;
});

// A developer's global config (a core.hooksPath above all) replaces fixture repos' own hooks; CI
// has none. Git for Windows rejects the null device as a config path, so point at an empty file.
if (process.env.GIT_CONFIG_GLOBAL === undefined) {
  const emptyConfig = NodePath.join(NodeOS.tmpdir(), "t3-server-tests-empty.gitconfig");
  NodeFS.writeFileSync(emptyConfig, "");
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
}
