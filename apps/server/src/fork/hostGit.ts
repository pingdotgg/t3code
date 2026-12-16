/* oxlint-disable effecttsgo/node-builtin-import -- host git boundary inspects paths and spawns hardened git directly */
/**
 * The host's git in a repository whose agents run in its microVM (sandbox step 2b; fork/adr/0005). The VM writes the
 * project as the zone's user: all of .git but the config, hooks and info the broker pins read-only. So the host's git
 * there finds its repository by what was checked here, never by a .git file or commondir; refuses what the VM could have
 * pointed elsewhere or made config of; and runs nothing a config file or an attribute there names.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { GitCommandError, VcsProcessExitError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  inside,
  linkedIn,
  loadRoutes,
  real,
  RouteOwner,
  RouteTop,
  small,
  type Routed,
} from "./vmScope.ts";

const REFUSED = 78;
// What a probe of the host's own git (its version, its config, a repository's object format or hooks) may take: past
// it, git is killed and the call it places refused.
const PROBE_DEADLINE_MS = 30_000;
// A call's deadline where its caller names none, VcsProcess's own: its placement and its run both within it.
export const CALL_DEADLINE_MS = 30_000;

/**
 * Over every config file (as `-c`), for each git the host runs in a routed repository. Its credential helpers and ssh
 * command are the host's own besides (`hostOwnConfig`): never the repository's.
 */
const HARDENED_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["diff.external", ""],
  ["gpg.program", "false"],
  ["protocol.ext.allow", "never"],
];

// Attributes from the empty tree, not the worktree: no merge driver, filter or textconv the VM's .gitattributes name.
const EMPTY_TREE = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};
// GIT_ATTR_SOURCE's first release; an older git ignores it and reads the worktree's (2.40 only taught `check-attr` a
// source: with it set, 2.40.4 still ran a filter a worktree's .gitattributes named).
const ATTR_SOURCE_SINCE = [2, 41] as const;

/** Git's own options before its command that name where it works or which repository: `-C`, `--git-dir` and the rest. */
const TAKES_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--attr-source",
  "--config-env",
]);
const SELECTORS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"] as const;

export interface GitInput {
  readonly operation: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs?: number | undefined;
}

type ConfigEnv = (
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
  platform: NodeJS.Platform,
) => NodeJS.ProcessEnv;

export type HostGitPlace =
  | { readonly kind: "unrouted" }
  | { readonly kind: "refused"; readonly reason: string }
  | {
      readonly kind: "routed";
      readonly gitDir: string;
      readonly commonDir: string;
      readonly workTree: string;
    };

const exists = (path: string) => {
  try {
    NodeFS.lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** The folder at or above `at` that holds a `.git`, and what that `.git` is, or null where there's none. */
function repositoryOf(at: string) {
  for (let folder = at; ; folder = NodePath.dirname(folder)) {
    try {
      const stat = NodeFS.lstatSync(NodePath.join(folder, ".git"));
      const kind = stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "folder" : "file";
      return { root: folder, kind } as const;
    } catch {
      // None here: git looks in the folder above.
    }
    if (folder === "/") return null;
  }
}

/**
 * The gitdir a `.git` file names, read as text: its `..` normalised, no link in or under any `.git` followed (the VM
 * writes a routed project's), only the folder holding that `.git` resolved. Null where it names none.
 */
function gitdirOf(root: string) {
  const named = /^gitdir: (.+)$/m.exec(small(NodePath.join(root, ".git")) ?? "")?.[1]?.trim();
  if (named === undefined) return null;
  const parts = NodePath.resolve(root, named).split("/");
  const index = parts.indexOf(".git");
  if (index < 0) return parts.join("/");
  const holder = real(parts.slice(0, index).join("/") || "/");
  return holder === null ? parts.join("/") : NodePath.join(holder, ...parts.slice(index));
}

/** Why `path`, in the project's .git, isn't a folder of its own there, or null. */
const notAFolder = (path: string) => {
  try {
    const stat = NodeFS.lstatSync(path);
    return stat.isSymbolicLink()
      ? `${path} is a symlink`
      : stat.isDirectory()
        ? null
        : `${path} isn't a folder`;
  } catch {
    return `${path} isn't there`;
  }
};

/** Each submodule's own git under `modules`, as git names its folder there, to a depth no repository needs. */
function submodulesIn(modules: string, prefix = "", depth = 0): ReadonlyArray<string> {
  if (depth > 8) return [`${prefix}…`];
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(modules, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const folder = NodePath.join(modules, entry.name);
    const name = `${prefix}${entry.name}`;
    if (["config", "hooks", "HEAD"].some((part) => exists(NodePath.join(folder, part)))) {
      found.push(name);
      found.push(...submodulesIn(NodePath.join(folder, "modules"), `${name}/modules/`, depth + 1));
    } else {
      found.push(...submodulesIn(folder, `${name}/`, depth + 1));
    }
  }
  return found;
}

// More than a repository's .git holds, loose objects aside, and few enough to walk before each git call.
const GIT_ENTRIES_MAX = 20_000;

/**
 * Why `git`, a .git folder, holds what host git would follow out of the project or wait on, a link or a FIFO, or null.
 * Checked before git starts, which a VM writing .git meanwhile can race (fork/adr/0005). Loose objects' files aren't
 * listed, there being many.
 */
function oddIn(git: string): string | null {
  let seen = 0;
  const folders = [git];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(folder, { withFileTypes: true });
    } catch {
      return `${folder} can't be read`;
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > GIT_ENTRIES_MAX) {
        return `${git} holds more than ${GIT_ENTRIES_MAX} entries, too many to check`;
      }
      const path = NodePath.join(folder, entry.name);
      if (entry.isSymbolicLink()) {
        return `${path} is a symlink, which host git would follow out of the project`;
      }
      if (!entry.isDirectory()) {
        if (!entry.isFile()) return `${path} is neither a file nor a folder`;
      } else if (!(NodePath.basename(folder) === "objects" && /^[0-9a-f]{2}$/.test(entry.name))) {
        folders.push(path);
      }
    }
  }
  return null;
}

/**
 * The git dir of `root`, whose `.git` is `kind`, as `route`'s project or a worktree git made for its repository: or why
 * it's neither.
 */
function worktreeOf(root: string, kind: "link" | "folder" | "file", route: Routed) {
  if (kind === "link") return { refused: `${root}/.git is a symlink` };
  if (kind === "folder") {
    if (root !== route.project || NodePath.join(root, ".git") !== route.git) {
      return { refused: `${root} is a repository of its own in ${route.project}'s folders` };
    }
    return { gitDir: route.git };
  }
  const gitdir = gitdirOf(root);
  if (gitdir === null || NodePath.dirname(gitdir) !== NodePath.join(route.git, "worktrees")) {
    return {
      refused: `${root}/.git names ${gitdir ?? "nothing"}, not one of ${route.project}'s worktrees`,
    };
  }
  // The admin folder a folder of its own, as git made it: a link there takes git wherever the VM pointed it.
  const linked = notAFolder(NodePath.join(route.git, "worktrees")) ?? notAFolder(gitdir);
  if (linked !== null) return { refused: linked };
  // GIT_COMMON_DIR rules config and objects, but git (2.39 to 2.55) still takes refs from the commondir file: one
  // naming another repository, as text, is refused, not just outranked.
  const common = small(NodePath.join(gitdir, "commondir"))?.trim();
  const named = common === undefined ? null : NodePath.resolve(gitdir, common);
  if (named !== route.git) {
    return { refused: `${gitdir}/commondir names ${named ?? "nothing"}, not ${route.git}` };
  }
  return { gitDir: gitdir };
}

/** Whether `folder` is the top of `route`'s project, or of a worktree git made for its repository. */
export function isWorktreeOf(folder: string, route: Routed) {
  const repository = repositoryOf(folder);
  return (
    repository !== null &&
    repository.root === folder &&
    "gitDir" in worktreeOf(folder, repository.kind, route)
  );
}

/** Where `at`, a real path, is for the host's git: in no routed repository, refused, or the repository it checked. */
function placeOf(at: string, routes: ReadonlyArray<Routed>): HostGitPlace {
  const repository = repositoryOf(at);
  const byFolder = routes.find(
    ({ project, worktrees }) => inside(at, project) || inside(at, worktrees),
  );
  const gitdir = repository?.kind === "file" ? gitdirOf(repository.root) : null;
  const route =
    byFolder ??
    routes.find(
      (one) =>
        (gitdir !== null && inside(gitdir, one.git)) ||
        (repository?.kind === "folder" && NodePath.join(repository.root, ".git") === one.git),
    );
  if (route === undefined) return { kind: "unrouted" };
  const refused = (reason: string): HostGitPlace => ({ kind: "refused", reason });
  // A main repository has none; git takes refs from one there whatever GIT_COMMON_DIR says.
  if (exists(NodePath.join(route.git, "commondir"))) {
    return refused(
      `${route.git}/commondir is there: a project's own repository has none, and git would take its refs from where it names`,
    );
  }
  // Another repository's objects, which git reads as this one's: what a push of a ref naming them would send.
  const alternates = ["alternates", "http-alternates"]
    .map((name) => NodePath.join(route.git, "objects", "info", name))
    .find(exists);
  if (alternates !== undefined) {
    return refused(
      `${alternates} is there: git would read objects from where it names as ${route.project}'s own`,
    );
  }
  // Where git keeps its worktrees' admin folders, made by it: a link there has it make or read them where the VM chose.
  const admins = NodePath.join(route.git, "worktrees");
  const linkedAdmins = exists(admins) ? notAFolder(admins) : null;
  if (linkedAdmins !== null) return refused(linkedAdmins);
  if (repository === null)
    return refused(`${at} is in ${route.project}'s folders but in none of its worktrees`);
  const { root } = repository;
  const worktree = worktreeOf(root, repository.kind, route);
  if ("refused" in worktree) return refused(worktree.refused);
  const { gitDir } = worktree;
  if (!route.gitAllow.worktreeConfig) {
    const own = [gitDir, route.git]
      .map((folder) => NodePath.join(folder, "config.worktree"))
      .find(exists);
    if (own !== undefined) {
      return refused(
        `${own} is a worktree's own config, which its VM could write: the route allows it with "gitAllow": {"worktreeConfig": true}`,
      );
    }
  }
  for (const folder of new Set([route.git, gitDir])) {
    const modules = NodePath.join(folder, "modules");
    const linkedModules = exists(modules) ? notAFolder(modules) : null;
    if (linkedModules !== null) return refused(linkedModules);
    const unlisted = submodulesIn(modules).find(
      (name) => !route.gitAllow.submodules.includes(name),
    );
    if (unlisted !== undefined) {
      return refused(
        `${modules}/${unlisted} is a submodule's own git, which its VM could write: the route names it in "gitAllow": {"submodules": ["${unlisted}"]}`,
      );
    }
  }
  const odd = oddIn(route.git);
  if (odd !== null) return refused(odd);
  return { kind: "routed", gitDir, commonDir: route.git, workTree: root };
}

// Where git writes or reads besides its repository: its index, its objects, and the objects it borrows.
const ELSEWHERE = [
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

// unquote_c_style's one-letter escapes (git's quote.c); three octal digits, the first 0-3, are a byte.
const C_ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  "\\": 92,
  '"': 34,
};

/** unquote_c_style on `raw` from the quote at `from`: the bytes, and where the closing quote ends. Null if it's broken. */
const unquotedAt = (raw: Buffer, from: number) => {
  const bytes: Array<number> = [];
  for (let index = from + 1; index < raw.length;) {
    const byte = raw[index]!;
    if (byte === 0x22) return { bytes: Buffer.from(bytes), end: index + 1 };
    if (byte !== 0x5c) {
      bytes.push(byte);
      index += 1;
      continue;
    }
    const escape = String.fromCharCode(raw[index + 1] ?? 0);
    const octal = /^[0-3][0-7]{2}$/.exec(raw.toString("latin1", index + 1, index + 4));
    if (Object.hasOwn(C_ESCAPES, escape)) {
      bytes.push(C_ESCAPES[escape]!);
      index += 2;
    } else if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8));
      index += 4;
    } else return null;
  }
  return null;
};

/**
 * GIT_ALTERNATE_OBJECT_DIRECTORIES's entries as git reads its bytes (parse_alt_odb_entry): separated, one starting `#` a
 * comment, one starting `"` unquoted, the byte after its closing quote skipped. Null where git would take a quoted one as
 * it is (its quoting broken), or an entry holds a NUL, where git's path ends, or isn't UTF-8: what git reads can't be told.
 */
const alternatesOf = (value: string, platform: NodeJS.Platform) => {
  const raw = Buffer.from(value, "utf8");
  const separator = platform === "win32" ? 0x3b : 0x3a;
  const entries: Array<string> = [];
  let at = 0;
  while (at < raw.length) {
    let bytes: Buffer;
    if (raw[at] === 0x22) {
      const quoted = unquotedAt(raw, at);
      if (quoted === null) return null;
      bytes = quoted.bytes;
      at = quoted.end + 1;
    } else {
      const next = raw.indexOf(separator, at);
      const end = next < 0 ? raw.length : next;
      bytes = raw[at] === 0x23 ? Buffer.alloc(0) : raw.subarray(at, end);
      at = end + 1;
    }
    const entry = bytes.toString("utf8");
    if (bytes.includes(0) || !Buffer.from(entry, "utf8").equals(bytes)) return null;
    if (entry !== "") entries.push(entry);
  }
  return entries;
};

/** `path` resolved as far as it's there: a file git would make is named by its folder's real path. */
const resolvedAt = (path: string): string => {
  const found = real(path);
  if (found !== null) return found;
  const parent = NodePath.dirname(path);
  return parent === path ? path : NodePath.join(resolvedAt(parent), NodePath.basename(path));
};

/**
 * Why a call's index, objects or borrowed objects, by its environment, are in a routed project's folders, which its VM
 * writes, a link there taking git's write or read wherever it points: or null. Whatever folder the call works in.
 */
function writtenIn(input: GitInput, platform: NodeJS.Platform, routes: ReadonlyArray<Routed>) {
  for (const name of ELSEWHERE) {
    const value = input.env?.[name];
    if (value === undefined || value === "") continue;
    const paths =
      name === "GIT_ALTERNATE_OBJECT_DIRECTORIES" ? alternatesOf(value, platform) : [value];
    if (paths === null) {
      return `${name} is ${value}, where git reads what this check can't tell: quoting git takes as it is, a NUL, or bytes that aren't UTF-8`;
    }
    for (const one of paths) {
      // git takes a relative one from its worktree's top, not from the folder the call names.
      if (!NodePath.isAbsolute(one)) {
        return `${name} names ${one}, a relative path, which git reads from a folder this check can't tell`;
      }
      const at = resolvedAt(one);
      const route = routes.find(
        ({ project, worktrees, git }) =>
          inside(at, project) || inside(at, worktrees) || inside(at, git),
      );
      if (route !== undefined) {
        return `${name} names ${one}, in ${route.project}'s folders, which its VM writes`;
      }
    }
  }
  return null;
}

/** `value` from `folder`, joined as written: a `..` in it is still there for linkedIn to see. */
const joined = (folder: string, value: string) =>
  NodePath.isAbsolute(value) ? value : `${folder}/${value}`;

/** Where a git call works, after its own `-C`s, and the repositories its options or environment name for it. */
function wherever(input: GitInput) {
  const named = SELECTORS.flatMap((name) => {
    const value = input.env?.[name];
    return value === undefined || value === "" ? [] : [joined(input.cwd, value)];
  });
  if (input.command !== "git") return { folder: input.cwd, named, explicit: named.length > 0 };
  let folder = input.cwd;
  let explicit = named.length > 0;
  for (let index = 0; index < input.args.length; index++) {
    const arg = input.args[index]!;
    if (!arg.startsWith("-")) break;
    const equals = arg.indexOf("=");
    const option = equals < 0 ? arg : arg.slice(0, equals);
    const attached = equals < 0 ? undefined : arg.slice(equals + 1);
    const value = TAKES_VALUE.has(option) ? (attached ?? input.args[++index] ?? "") : attached;
    if (option === "-C") folder = joined(folder, value ?? "");
    if (option === "--git-dir" || option === "--work-tree") {
      named.push(joined(folder, value ?? ""));
      explicit = true;
    }
    if (option === "--bare") explicit = true;
  }
  return { folder, named, explicit };
}

const versionOf = (text: string) =>
  /git version (\d+)\.(\d+)/.exec(text)?.slice(1, 3).map(Number) ?? null;
const atLeast = (version: ReadonlyArray<number>, [major, minor]: readonly [number, number]) =>
  version[0]! > major || (version[0] === major && version[1]! >= minor);
// Git 2.54 and later also run the hooks a config names (`hook.<name>.command`), whatever core.hooksPath says.
const CONFIGURED_HOOKS_SINCE = [2, 54] as const;
// What a routed capture needs of git: 2.32 opens a worktree's .gitignore with no link followed (an older one takes what a
// link there names for the project's own patterns), and 2.36 brought core.fsync, which its writes rely on.
const CAPTURE_SINCE = [2, 36] as const;

interface Probed {
  readonly code: number | null;
  readonly stdout: string;
  readonly failure: string;
}

// Its deadline on Effect's clock: past it, the probe is interrupted, which kills its git.
const execGit = (args: ReadonlyArray<string>, options: NodeChildProcess.ExecFileOptions = {}) =>
  Effect.callback<Probed>((resume) => {
    const child = NodeChildProcess.execFile(
      "git",
      [...args],
      { ...options, encoding: "utf8", maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        resume(Effect.succeed({ code, stdout, failure: error === null ? "" : String(error) }));
      },
    );
    return Effect.sync(() => child.kill("SIGKILL"));
  }).pipe(
    Effect.timeoutOption(Duration.millis(PROBE_DEADLINE_MS)),
    Effect.map(
      Option.getOrElse((): Probed => ({
        code: null,
        stdout: "",
        failure: `git gave no answer in ${PROBE_DEADLINE_MS / 1000} s, so it was stopped`,
      })),
    ),
  );

/**
 * What a git, by its `git --version`, can do in a routed repository: why it can't, whether it runs config's hooks, and
 * why it can't capture a routed project's checkpoint (hostCheckpoints.ts).
 */
export const gitVersionVerdict = (text: string) => {
  const version = versionOf(text);
  const unread = `git's version can't be read from "${text}"`;
  const [needMajor, needMinor] = ATTR_SOURCE_SINCE;
  const [captureMajor, captureMinor] = CAPTURE_SINCE;
  return {
    tooOld:
      version === null
        ? unread
        : atLeast(version, ATTR_SOURCE_SINCE)
          ? null
          : `this host's git, ${text}, reads a worktree's attributes whatever it's told: it needs git ${needMajor}.${needMinor} or later`,
    configuredHooks: version !== null && atLeast(version, CONFIGURED_HOOKS_SINCE),
    captureTooOld:
      version === null
        ? unread
        : atLeast(version, CAPTURE_SINCE)
          ? null
          : `this host's git, ${text}, can't capture a routed checkpoint: it needs git ${captureMajor}.${captureMinor} or later, which opens a worktree's .gitignore with no link followed (2.32) and syncs what a checkpoint writes (core.fsync, 2.36)`,
    writeTooOld:
      version === null
        ? unread
        : atLeast(version, CAPTURE_SINCE)
          ? null
          : `this host's git, ${text}, can't write a routed checkpoint so it outlives a crash: it needs git ${captureMajor}.${captureMinor} or later (core.fsync)`,
  };
};

/**
 * `git args` with `env` from an empty folder of its own, no further than which git looks for a repository: one at / or
 * any folder above isn't read. As execGit, or a failure where no such folder can be made.
 */
const execGitNowhere = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      try {
        return NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "invz-git-probe-")),
        );
      } catch (error) {
        return { failure: String(error) };
      }
    }),
    (empty) =>
      typeof empty === "string"
        ? execGit(args, {
            cwd: empty,
            env: { ...env, GIT_CEILING_DIRECTORIES: NodePath.dirname(empty) },
          })
        : Effect.succeed({ code: null, stdout: "", failure: empty.failure }),
    (empty) =>
      Effect.sync(() => {
        if (typeof empty === "string") NodeFS.rmSync(empty, { recursive: true, force: true });
      }),
  );

// What this host's git is, for a routed repository: asked until it answers, the first time one is placed. A probe that
// read no version refuses its call alone.
let asked: ReturnType<typeof gitVersionVerdict> | undefined;
const hostGitVersion = Effect.suspend(() =>
  asked !== undefined
    ? Effect.succeed(asked)
    : Effect.map(execGit(["--version"]), ({ stdout, failure }) => {
        const verdict = gitVersionVerdict(stdout.trim() || failure);
        if (versionOf(stdout) !== null) asked = verdict;
        return verdict;
      }),
);

// The config of the host's own that a routed repository's git keeps: its credential helpers and its ssh command, as git
// reads them for that repository as the call is placed, from the system's, the user's and the server's environment's
// config, never the repository's own. Read for each call: an include can hang on what changes anywhere (a file it
// names, made later; the repository's remotes, which an includeIf "hasconfig:" reads).
const OWN_KEYS = /^(credential\..*helper|core\.sshcommand)$/;
// Git takes an includeIf "onbranch:" by the branch the repository's HEAD names, which the VM writes: one in that config
// would have the VM choose which of the host's own config its git takes (a deploy key, say), so it refuses the call.
const BY_BRANCH = /^includeif\.onbranch:/i;
const ownScopes = new Set(["system", "global", "command"]);
type HostOwn =
  | { readonly config: ReadonlyArray<readonly [string, string]> }
  | { readonly refused: string };

/** git's own ssh command where no config names one: `GIT_SSH`, as a command line, or ssh. */
const sshDefault = () => {
  const named = process.env.GIT_SSH;
  return named === undefined || named === "" ? "ssh" : `'${named.replaceAll("'", "'\\''")}'`;
};

interface ConfigRecord {
  readonly scope: string;
  readonly origin: string;
  readonly name: string;
  readonly value: string;
}

/** Where a record came from: its file, or the server's environment for git's command line. */
const originOf = ({ origin }: ConfigRecord) =>
  origin.startsWith("file:") ? origin.slice("file:".length) : "this server's environment";

/**
 * The host's own config records, as git reads them for the repository at `gitDir`, the first include the repository's
 * own config makes and the first remote a worktree's config names, or why git can't read them.
 */
const ownRecords = (gitDir: string, commonDir: string) =>
  Effect.map(
    execGitNowhere(["config", "--list", "--includes", "--show-scope", "--show-origin", "--null"], {
      ...process.env,
      GIT_DIR: gitDir,
      GIT_COMMON_DIR: commonDir,
      GIT_WORK_TREE: undefined,
      GIT_CONFIG: undefined,
    }),
    ({ code, stdout, failure }) => {
      if (code !== 0) return { failure: failure || `exit ${code}` } as const;
      const records: Array<ConfigRecord> = [];
      let includes: ConfigRecord | undefined;
      let worktreeRemote: ConfigRecord | undefined;
      const tokens = stdout.split("\0");
      for (let index = 0; index + 2 < tokens.length; index += 3) {
        const record = tokens[index + 2]!;
        const end = record.indexOf("\n");
        const one = {
          scope: tokens[index]!,
          origin: tokens[index + 1]!,
          name: end < 0 ? record : record.slice(0, end),
          value: end < 0 ? "" : record.slice(end + 1),
        };
        if (ownScopes.has(one.scope)) records.push(one);
        else if (/^include(?:if)?\./i.test(one.name)) includes ??= one;
        else if (one.scope === "worktree" && /^remote\./i.test(one.name)) worktreeRemote ??= one;
      }
      return { records, includes, worktreeRemote } as const;
    },
  );

const hostOwnConfig = (place: { readonly gitDir: string; readonly commonDir: string }) =>
  Effect.map(
    // Read for the project's own .git, never a worktree's folder under .git/worktrees: whoever made the worktree named
    // that, the VM too, and an includeIf "gitdir:" would match the name. A worktree's is read for its folder as well,
    // as its git reads it: where the two differ, its folder's name would choose what the call takes.
    Effect.all(
      [
        ownRecords(place.commonDir, place.commonDir),
        place.gitDir === place.commonDir
          ? Effect.succeed(null)
          : ownRecords(place.gitDir, place.commonDir),
      ],
      { concurrency: "unbounded" },
    ),
    ([project, worktree]): HostOwn => {
      const unreadable = (why: string) => ({
        refused: `the host's own git config can't be read: ${why}`,
      });
      if ("failure" in project) return unreadable(project.failure);
      if (worktree !== null && "failure" in worktree) return unreadable(worktree.failure);
      // Every remote git reads for the call is then one the host wrote, in the .git/config the VM can't: the remotes
      // an includeIf "hasconfig:" of the host's own matches.
      const includes = project.includes ?? worktree?.includes;
      if (includes !== undefined) {
        return {
          refused: `${originOf(includes)} includes other files (${includes.name}), which its VM could write or choose: git would read the repository's config from them, its remotes too`,
        };
      }
      // A config.worktree a route allows is the VM's to write.
      const worktreeRemote = project.worktreeRemote ?? worktree?.worktreeRemote;
      if (worktreeRemote !== undefined) {
        return {
          refused: `${originOf(worktreeRemote)} names ${worktreeRemote.name}, a remote its VM wrote, which an includeIf "hasconfig:" of the host's own would match`,
        };
      }
      const byBranch = project.records.find(({ name }) => BY_BRANCH.test(name));
      if (byBranch !== undefined) {
        return {
          refused: `${originOf(byBranch)} has ${byBranch.name}, an include git takes by the branch checked out: the VM writes the repository's HEAD, so it would choose which of the host's own config its git takes`,
        };
      }
      if (
        worktree !== null &&
        JSON.stringify(worktree.records) !== JSON.stringify(project.records)
      ) {
        return {
          refused: `the host's own git config isn't the same for ${place.gitDir} as for ${place.commonDir}: an includeIf "gitdir:" tells the project's worktrees apart by their folders' names, which the VM can choose, and git in this one would take it so`,
        };
      }
      // The helpers cleared first, then the host's own put back in their order; the ssh command the last one named.
      const config: Array<readonly [string, string]> = [["credential.helper", ""]];
      let ssh: string | undefined;
      for (const { name, value } of project.records) {
        if (!OWN_KEYS.test(name)) continue;
        if (name === "core.sshcommand") ssh = value;
        else config.push([name, value]);
      }
      return { config: [...config, ["core.sshCommand", ssh ?? sshDefault()]] };
    },
  );

type RoutedCall = Extract<HostGitPlace, { readonly kind: "routed" }> & {
  readonly env: NodeJS.ProcessEnv;
};

// The repository's hash, as git's own parser reads its config file alone: sha1 where it names none, null where git
// can't read it or it names one git doesn't know. A comment after the value is git's to drop, not a regex's.
export const objectFormatOf = (commonDir: string) =>
  Effect.map(
    execGitNowhere(
      ["config", "--file", NodePath.join(commonDir, "config"), "--get", "extensions.objectformat"],
      {
        ...process.env,
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_COMMON_DIR: undefined,
        GIT_CONFIG: undefined,
      },
    ),
    ({ code, stdout }) => {
      if (code === 1 && stdout.trim() === "") return "sha1" as const;
      const named = code === 0 ? stdout.trim().toLowerCase() : null;
      return named === "sha1" || named === "sha256" ? named : null;
    },
  );

/** The names of the hooks git's config defines for `place`, or null where they can't be read. */
const configuredHooksOf = (place: RoutedCall) =>
  Effect.map(
    execGit(
      [
        "-c",
        "core.hooksPath=/dev/null",
        "config",
        "--null",
        "--get-regexp",
        "^hook\\..+\\.(command|event)$",
      ],
      {
        cwd: place.workTree,
        env: {
          ...process.env,
          ...place.env,
          GIT_INDEX_FILE: undefined,
          GIT_OBJECT_DIRECTORY: undefined,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
          GIT_DIR: place.gitDir,
          GIT_COMMON_DIR: place.commonDir,
          GIT_WORK_TREE: place.workTree,
          // `git config` alone reads only the file GIT_CONFIG names; every other git reads them all.
          GIT_CONFIG: undefined,
        },
      },
    ),
    ({ code, stdout }) => {
      // Git exits 1 where no key matches.
      if (code === 1 && stdout === "") return [];
      if (code !== 0) return null;
      const names = new Set<string>();
      for (const record of stdout.split("\0")) {
        if (record === "") continue;
        const key = /^hook\.(.+)\.(?:command|event)$/.exec(record.split("\n", 1)[0]!);
        if (key === null) return null;
        names.add(key[1]!);
      }
      return [...names];
    },
  );

export type HostGitCall =
  | { readonly kind: "unrouted" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "routed"; readonly env: NodeJS.ProcessEnv };
const unrouted: HostGitCall = { kind: "unrouted" };
const refused = (reason: string): HostGitCall => ({ kind: "refused", reason });

interface Placing {
  readonly routeFile: string | null;
  readonly owner: number;
  readonly top: string;
  readonly platform: NodeJS.Platform;
  readonly configEnv: ConfigEnv;
}

/**
 * A call's place for the host's git, by the route file: as it is where no route names its repository; else refused,
 * saying why, or run with `env`: told its repository as checked, its config over every file's, every hook its config
 * names off, attributes from the empty tree. Its caller turns hooks off on git's command line too, which outranks all.
 */
const placementOf = Effect.fnUntraced(function* (input: GitInput, options: Placing) {
  const { routeFile, owner, top, platform, configEnv } = options;
  if (routeFile === null) return unrouted;
  const routes = loadRoutes(routeFile, owner, top);
  if (routes.kind === "off") return unrouted;
  if (routes.kind === "refused") return refused(routes.reason);
  const { folder, named, explicit } = wherever(input);
  const written = writtenIn(input, platform, routes.routes);
  if (written !== null) return refused(written);
  // A link the VM made in a route's folders would place the call outside every route, as though none named it.
  for (const path of [folder, ...named]) {
    const linked = linkedIn(path, routes.routes);
    if (linked !== null) return refused(linked);
  }
  const places = [folder, ...named].map((path) => placeOf(resolvedAt(path), routes.routes));
  const refusal = places.find((place) => place.kind === "refused");
  if (refusal?.kind === "refused") return refused(refusal.reason);
  const place = places.find((one) => one.kind === "routed");
  if (place?.kind !== "routed") return unrouted;
  const git = yield* hostGitVersion;
  if (git.tooOld !== null) return refused(git.tooOld);
  let env: NodeJS.ProcessEnv = { ...input.env };
  const hardened = (key: string, value: string) => {
    const added = configEnv({ ...process.env, ...env }, key, value, platform);
    env = { ...env, ...added };
    return Object.keys(added).length > 0;
  };
  // Git itself is told where its repository is, as checked; other commands' gits find it, hardened all the same.
  if (!explicit && input.command === "git") {
    env = {
      ...env,
      GIT_DIR: place.gitDir,
      GIT_COMMON_DIR: place.commonDir,
      GIT_WORK_TREE: place.workTree,
    };
  }
  const countless = "GIT_CONFIG_COUNT in this server's environment isn't a count";
  const own = yield* hostOwnConfig(place);
  if ("refused" in own) return refused(own.refused);
  for (const [key, value] of [...HARDENED_GIT_CONFIG, ...own.config]) {
    if (!hardened(key, value)) return refused(countless);
  }
  if (git.configuredHooks) {
    const hooks = yield* configuredHooksOf({ ...place, env });
    if (hooks === null) {
      return refused(
        `the hooks ${place.commonDir}'s config names can't be read, so they can't be turned off`,
      );
    }
    for (const name of hooks) {
      if (!hardened(`hook.${name}.enabled`, "false")) return refused(countless);
    }
  }
  const format = yield* objectFormatOf(place.commonDir);
  if (format === null) {
    return refused(
      `${place.commonDir}/config names an object format git can't read here, so no empty tree can be its attributes`,
    );
  }
  const routed: HostGitCall = {
    kind: "routed",
    env: { ...env, GIT_ATTR_SOURCE: EMPTY_TREE[format] },
  };
  return routed;
});

/**
 * `args` with hooks off on git's command line, which outranks every config file and variable: after git's own options,
 * so it's the last `-c` for them and wins over one the caller gave (the driver's approved hooks, say). A diff runs no
 * external diff: `diff.external` is empty here, which git would try to run.
 */
const routedArgs = (args: ReadonlyArray<string>) => {
  let index = 0;
  while (index < args.length && args[index]!.startsWith("-")) {
    index += TAKES_VALUE.has(args[index]!) ? 2 : 1;
  }
  const command =
    args[index] === "diff"
      ? ["diff", "--no-ext-diff", ...args.slice(index + 1)]
      : args.slice(index);
  return [...args.slice(0, index), "-c", "core.hooksPath=/dev/null", ...command];
};

/**
 * `run`, VcsProcess's own, with each call placed by the route file: as it is, refused, or run hardened. The call's
 * deadline covers its placement too: placed past it, refused; placed within it, run in what's left of it.
 */
export function routedRun<I extends GitInput, A, E>(
  run: (input: I) => Effect.Effect<A, E>,
  options: Omit<Placing, "owner" | "top"> & { readonly owner?: number; readonly top?: string },
): (input: I) => Effect.Effect<A, E | VcsProcessExitError> {
  if (options.routeFile === null) return run;
  const placing = { ...options, owner: options.owner ?? 0, top: options.top ?? "/" };
  return (input) =>
    Effect.gen(function* () {
      const deadline = input.timeoutMs ?? CALL_DEADLINE_MS;
      const started = yield* Clock.monotonicTimeNanos;
      const placement = yield* placementOf(input, placing).pipe(
        Effect.timeoutOption(Duration.millis(deadline)),
      );
      // What's left of it once placed: none where placing ran on past it in work its timer couldn't interrupt.
      const elapsed = Number((yield* Clock.monotonicTimeNanos) - started) / 1_000_000;
      const timeoutMs = Math.floor(deadline - elapsed);
      const refuse = (reason: string) =>
        new VcsProcessExitError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          argumentCount: input.args.length,
          exitCode: REFUSED,
          detail: `invz-vm: ${reason}`,
        });
      if (Option.isNone(placement) || timeoutMs <= 0) {
        return yield* refuse(`it wasn't placed within ${deadline} ms, its deadline`);
      }
      const placed = placement.value;
      if (placed.kind === "refused") return yield* refuse(placed.reason);
      if (placed.kind === "unrouted") return yield* run({ ...input, timeoutMs });
      const args = input.command === "git" ? routedArgs(input.args) : input.args;
      return yield* run({ ...input, args, env: placed.env, timeoutMs });
    });
}

const placingHere = Effect.fnUntraced(function* (configEnv: ConfigEnv) {
  const named = (yield* HostProcess.Environment).INVAPP_VM_ROUTE?.trim();
  return {
    routeFile: named === undefined || named === "" ? null : named,
    owner: yield* RouteOwner,
    top: yield* RouteTop,
    platform: yield* HostProcess.Platform,
    configEnv,
  };
});

/** VcsProcess's `run`, routed by the route file the zone's unit names (INVAPP_VM_ROUTE). */
export const routing = Effect.fn("HostGit.routing")(function* <I extends GitInput, A, E>(
  run: (input: I) => Effect.Effect<A, E>,
  configEnv: ConfigEnv,
) {
  return routedRun(run, yield* placingHere(configEnv));
});

/**
 * GitVcsDriver's own git (it spawns git itself: commits from the UI, `git worktree add`, …), placed as VcsProcess's
 * calls are, over whatever hooks policy the driver chose: in a routed repository, no hook runs, approved ones included.
 */
export const placeDriverCall = Effect.fnUntraced(function* (
  context: { readonly operation: string; readonly cwd: string; readonly argumentCount: number },
  spawn: { readonly args: ReadonlyArray<string>; readonly env: NodeJS.ProcessEnv },
  configEnv: ConfigEnv,
) {
  const placing = yield* placingHere(configEnv);
  if (placing.routeFile === null) return spawn;
  const placed = yield* placementOf(
    {
      operation: context.operation,
      command: "git",
      args: spawn.args,
      cwd: context.cwd,
      env: spawn.env,
    },
    placing,
  );
  if (placed.kind === "unrouted") return spawn;
  if (placed.kind === "refused") {
    return yield* new GitCommandError({
      ...context,
      command: "git",
      exitCode: REFUSED,
      detail: `invz-vm: ${placed.reason}`,
    });
  }
  return { args: routedArgs(spawn.args), env: placed.env };
});
