/**
 * Append after inherited entries without changing argv or the user's config.
 * Windows env keys ignore case: read the last spelling of the count so command overrides win,
 * then update every spelling because Node may keep any one.
 * Leave invalid counts untouched so Git reports them.
 */
const gitConfigEntriesEnv = (
  env: NodeJS.ProcessEnv,
  entries: ReadonlyArray<readonly [string, string]>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  if (entries.length === 0) return {};
  const isWin = platform === "win32";
  let countKey: string | undefined;
  let extraCountKeys: string[] | undefined;
  for (const name in env) {
    if (isWin ? name.toUpperCase() === "GIT_CONFIG_COUNT" : name === "GIT_CONFIG_COUNT") {
      if (countKey !== undefined) {
        extraCountKeys ??= [countKey];
        extraCountKeys.push(name);
      }
      countKey = name;
    }
  }
  const resolvedCountKey = countKey ?? "GIT_CONFIG_COUNT";
  const inherited = countKey === undefined ? undefined : env[countKey];
  if (
    inherited !== undefined &&
    inherited !== "" &&
    // Match Git's strtoul count syntax, including whitespace, signs and non-negative -0.
    /^[ \t\r\n\v\f]*(?:\+?\d+|-0+)/.exec(inherited)?.[0] !== inherited
  ) {
    return {};
  }
  const count = inherited === undefined || inherited === "" ? 0 : Number.parseInt(inherited, 10);
  const nextCount = String(count + entries.length);
  const result: NodeJS.ProcessEnv = {};
  if (extraCountKeys !== undefined) {
    for (const name of extraCountKeys) {
      result[name] = nextCount;
    }
  } else {
    result[resolvedCountKey] = nextCount;
  }
  for (let i = 0; i < entries.length; i++) {
    const [key, value] = entries[i]!;
    result[`GIT_CONFIG_KEY_${count + i}`] = key;
    result[`GIT_CONFIG_VALUE_${count + i}`] = value;
  }
  return result;
};

export const gitConfigEnv = (
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => gitConfigEntriesEnv(env, [[key, value]], platform);

// A failing `gc --auto` (say, missing objects) reruns after every fetch and strands a full-size
// `tmp_pack_*` each time, so T3's frequent background Git calls could fill the disk.
// Reading an index can start a worktree's fsmonitor daemon and block Git until it responds.
const SERVER_GIT_CONFIG = [
  ["safe.bareRepository", "explicit"],
  ["maintenance.auto", "false"],
  ["gc.auto", "0"],
  ["core.fsmonitor", "false"],
] as const;

export const serverGitConfigEnv = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
  gitConfigEntriesEnv(env, SERVER_GIT_CONFIG, platform);
