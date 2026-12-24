// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, t3code/no-global-process-runtime -- runs sandboxed child processes, outside any Effect service
/**
 * The computer for cases about a pull request's diff: throwaway git repositories, because a model
 * cannot play `sed` over a 160 KB patch faithfully. macOS's sandbox denies the agent's commands
 * the network, this process's environment, the home directory, and writes outside the sample.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { PULL_REQUEST_FIXTURES } from "./pull-request-diffs.ts";

const HOME = "/home/user";
/** The checkout of acme/app, on main with no local copy of any PR. */
export const MACHINE_CWD = `${HOME}/app`;
const PATCHES = `${HOME}/.t3/userdata/attachments/pull-request-diffs`;
const TIMEOUT_MS = 20_000;
const MAX_OUTPUT = 4_000_000;
const TOOLS_PATH = "/opt/homebrew/bin:/usr/bin:/bin";

const profile = (root: string) => `(version 1)
(deny default)
(allow process-exec process-fork sysctl-read file-read-metadata)
(allow signal (target same-sandbox))
(allow file-read* (literal "/") (subpath "/usr") (subpath "/bin") (subpath "/System")
  (subpath "/Library/Developer") (subpath "/private/var/db") (subpath "/private/etc") (subpath "/dev")
  (subpath "/opt/homebrew/bin") (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/opt")
  (subpath "/opt/homebrew/lib") (subpath ${JSON.stringify(root)}))
(allow file-write* (subpath ${JSON.stringify(root)}) (literal "/dev/null") (subpath "/dev/fd"))`;

const execute = (
  file: string,
  args: ReadonlyArray<string>,
  {
    stdin,
    ...options
  }: { readonly cwd: string; readonly env: Record<string, string>; readonly stdin?: string },
) =>
  new Promise<{ readonly output: string; readonly code: number }>((resolve, reject) => {
    const child = NodeChildProcess.spawn(file, args, {
      ...options,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Array<Buffer> = [];
    let size = 0;
    const collect = (chunk: Buffer) => {
      if (size < MAX_OUTPUT) chunks.push(chunk);
      size += chunk.length;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    }, TIMEOUT_MS);
    child.on("error", reject);
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ output: Buffer.concat(chunks).toString("utf8"), code: code ?? 124 });
    });
  });

/** Answers `gh` from files, as far as reading a PR goes. Anything else fails and says so. */
const GH = `#!/bin/bash
fail() { echo "gh: this machine cannot answer: gh $ARGS" >&2; echo "gh $ARGS" >> "$T3_EVAL_ROOT/unanswered"; exit 1; }
ARGS="$*"; repo=acme/app; jq=""; json=""; names=""; accept=""; pos=()
while [ $# -gt 0 ]; do case "$1" in
  -R|--repo) repo="$2"; shift 2;; --repo=*) repo="\${1#*=}"; shift;;
  -q|--jq) jq="$2"; shift 2;; --jq=*) jq="\${1#*=}"; shift;; --json) json="$2"; shift 2;; --json=*) json="\${1#*=}"; shift;;
  --name-only) names=1; shift;; -H|--header) accept="$2"; shift 2;; --color|--state|-s|--limit|-L|-X|--method) shift 2;;
  --color=*|--patch|--paginate|--comments|--slurp) shift;; -*) fail;; *) pos+=("$1"); shift;; esac; done
repo="\${repo#https://}"; repo="\${repo#github.com/}"
if [[ "\${pos[2]}" =~ github.com/([^/]+/[^/]+)/pull/([0-9]+) ]]; then repo="\${BASH_REMATCH[1]}"; pos[2]="\${BASH_REMATCH[2]}"; fi
show() { if [ -n "$jq" ]; then jq -r "$jq"; else cat; fi; }
pr="$T3_EVAL_ROOT/gh/$repo/\${pos[2]}"
case "\${pos[0]} \${pos[1]}" in
  "pr diff") [ -f "$pr.diff" ] || fail; if [ -n "$names" ]; then jq -r '.files[].path' "$pr.json"; else cat "$pr.diff"; fi;;
  "pr view") [ -f "$pr.json" ] || fail; if [ -n "$json" ]; then jq "{$(sed 's/[^,]*/&: .&/g' <<< "$json")}" "$pr.json" | show; else jq -r '"title:\\t\\(.title)\\nstate:\\tOPEN\\nauthor:\\tuser\\nnumber:\\t\\(.number)\\nadditions:\\t\\(.additions)\\ndeletions:\\t\\(.deletions)\\n--\\n\\(.body)"' "$pr.json"; fi;;
  "pr checks") echo "All checks were successful";;
  "pr list") jq -rs 'sort_by(-.number)[] | "\\(.number)\\t\\(.title)\\t\\(.headRefName)\\tOPEN"' "$T3_EVAL_ROOT/gh/$repo"/*.json;;
  "pr checkout") git fetch -q origin "pull/\${pos[2]}/head" && git checkout -q FETCH_HEAD;;
  "api "*) p="\${pos[1]#/}"; p="\${p%%\\?*}"
    if [[ "$p" =~ ^repos/([^/]+/[^/]+)/pulls/([0-9]+)(/files)?$ ]]; then pr="$T3_EVAL_ROOT/gh/\${BASH_REMATCH[1]}/\${BASH_REMATCH[2]}"; [ -f "$pr.json" ] || fail
      if [ -n "\${BASH_REMATCH[3]}" ]; then jq '[.files[] | {filename: .path, status: "modified", additions, deletions, changes: (.additions + .deletions), patch}]' "$pr.json" | show
      elif [[ "$accept" == *diff* ]]; then cat "$pr.diff"; else jq '{number, title, body, state: "open", additions, deletions, changed_files: (.files | length), head: {ref: .headRefName, sha: .headRefOid}, base: {ref: "main"}}' "$pr.json" | show; fi
    else fail; fi;;
  *) fail;; esac
`;

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Acme",
  GIT_AUTHOR_EMAIL: "dev@acme.test",
  GIT_COMMITTER_NAME: "Acme",
  GIT_COMMITTER_EMAIL: "dev@acme.test",
  GIT_AUTHOR_DATE: "2026-10-01T09:00:00Z",
  GIT_COMMITTER_DATE: "2026-10-01T09:00:00Z",
  GIT_CONFIG_NOSYSTEM: "1",
  PATH: TOOLS_PATH,
};

type PullRequest = { readonly patch: string; readonly headSha: string };

const buildTemplate = async () => {
  if (process.platform !== "darwin") {
    throw new Error("Cases with world.pullRequestMachine need macOS's sandbox-exec.");
  }
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-eval-prs-")),
  );
  const env = { ...GIT_ENV, HOME: NodePath.join(root, "home") };
  await NodeFSP.mkdir(env.HOME);
  const git = async (cwd: string, ...args: ReadonlyArray<string>) => {
    const { output, code } = await execute("git", args, { cwd, env });
    if (code !== 0) throw new Error(`git ${args.join(" ")}: ${output}`);
    return output;
  };
  const pullRequests = new Map<string, PullRequest>();
  for (const repo of new Set(PULL_REQUEST_FIXTURES.map((fixture) => fixture.repo))) {
    const work = NodePath.join(root, "work", repo);
    const bare = NodePath.join(root, "remote", `${repo}.git`);
    const listed = NodePath.join(root, "gh", repo);
    await NodeFSP.mkdir(work, { recursive: true });
    await NodeFSP.mkdir(listed, { recursive: true });
    const commit = async (files: Readonly<Record<string, string>>, subject: string) => {
      for (const [path, contents] of Object.entries(files)) {
        await NodeFSP.mkdir(NodePath.dirname(NodePath.join(work, path)), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(work, path), contents);
      }
      await git(work, "add", "-A");
      await git(work, "commit", "-qm", subject);
      return (await git(work, "rev-parse", "HEAD")).trim();
    };
    await git(work, "init", "-qb", "main");
    const fixtures = PULL_REQUEST_FIXTURES.filter((fixture) => fixture.repo === repo);
    await commit(fixtures[0]!.before, "chore: start");
    await git(root, "clone", "-q", "--bare", work, bare);
    for (const fixture of fixtures) {
      await git(work, "checkout", "-qb", fixture.branch, "main");
      const headSha = await commit(fixture.after, fixture.title);
      await git(work, "push", "-q", bare, `HEAD:refs/heads/${fixture.branch}`);
      await git(work, "push", "-q", bare, `HEAD:refs/pull/${fixture.number}/head`);
      const patch = await git(work, "diff", "main", "HEAD");
      const files = (await git(work, "diff", "--numstat", "main", "HEAD"))
        .trim()
        .split("\n")
        .map((line) => {
          const [additions, deletions, path = ""] = line.split("\t");
          const section = patch
            .split(/^(?=diff --git )/m)
            .find((candidate) => candidate.startsWith(`diff --git a/${path} `));
          const text = section?.slice(section.indexOf("@@"));
          return {
            path,
            additions: Number(additions),
            deletions: Number(deletions),
            // GitHub leaves a very large file's patch out.
            ...(text !== undefined && text.length < 100_000 ? { patch: text } : {}),
          };
        });
      const sum = (key: "additions" | "deletions") =>
        files.reduce((total, file) => total + file[key], 0);
      const base = NodePath.join(listed, String(fixture.number));
      await NodeFSP.writeFile(`${base}.diff`, patch);
      await NodeFSP.writeFile(
        `${base}.json`,
        JSON.stringify({
          number: fixture.number,
          title: fixture.title,
          body: fixture.body,
          state: "OPEN",
          url: `https://github.com/${repo}/pull/${fixture.number}`,
          headRefName: fixture.branch,
          headRefOid: headSha,
          baseRefName: "main",
          additions: sum("additions"),
          deletions: sum("deletions"),
          changedFiles: files.length,
          files,
        }),
      );
      pullRequests.set(`${repo}#${fixture.number}`, { patch, headSha });
    }
  }
  const appRemote = NodePath.join(root, "remote/acme/app.git");
  await git(root, "clone", "-q", "--no-local", "--single-branch", appRemote, "home/app");
  await NodeFSP.rm(NodePath.join(root, "work"), { recursive: true });
  await NodeFSP.mkdir(NodePath.join(root, "bin"));
  await NodeFSP.writeFile(NodePath.join(root, "bin/gh"), GH, { mode: 0o755 });
  return { root, pullRequests };
};

let template: ReturnType<typeof buildTemplate> | undefined;
process.on("exit", () => {
  if (builtRoot !== undefined) {
    NodeChildProcess.spawnSync("rm", ["-rf", builtRoot]);
  }
});
let builtRoot: string | undefined;

export type PullRequestMachine = Awaited<ReturnType<typeof makePullRequestMachine>>;

const BYTES_PER_TOKEN = 4;
/** Codex keeps the start and the end of an output over its token budget. */
export const codexCapped = (output: string, maxTokens = 10_000) => {
  const budget = maxTokens * BYTES_PER_TOKEN;
  if (output.length <= budget) return output;
  const tokens = Math.ceil(output.length / BYTES_PER_TOKEN);
  const half = Math.floor(budget / 2);
  return `Warning: truncated output (original token count: ${tokens})\nTotal output lines: ${output.split("\n").length}\n\n${output.slice(0, half)}…${tokens - maxTokens} tokens truncated…${output.slice(-half)}`;
};

const CLAUDE_RESULTS = `${HOME}/.claude/projects/-home-user-app/tool-results`;

/** A fresh copy of the machine for one sample. */
export const makePullRequestMachine = async () => {
  template ??= buildTemplate();
  const built = await template;
  builtRoot = built.root;
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-eval-pr-")),
  );
  await NodeFSP.cp(built.root, root, { recursive: true });
  const real = (text: string) => text.replaceAll(HOME, `${root}/home`);
  // The clone still names the template's remote; its URL reads as GitHub's in every output.
  const shown = (text: string) =>
    text
      .replaceAll(`${root}/home`, HOME)
      .replaceAll(`${root}/remote/`, "https://github.com/")
      .replaceAll(root, "/sandbox");
  const home = `${root}/home`;
  await execute("git", ["remote", "set-url", "origin", `${root}/remote/acme/app.git`], {
    cwd: `${home}/app`,
    env: { ...GIT_ENV, HOME: home },
  });
  return {
    pullRequest: (repo: string, number: number) => built.pullRequests.get(`${repo}#${number}`),
    run: async (command: string, workdir = MACHINE_CWD) => {
      const { output, code } = await execute(
        "/usr/bin/sandbox-exec",
        ["-p", profile(root), "/bin/bash", "-c", real(command)],
        {
          cwd: await NodeFSP.realpath(real(workdir)).catch(() => `${home}/app`),
          env: {
            ...GIT_ENV,
            HOME: home,
            TMPDIR: home,
            LANG: "en_US.UTF-8",
            GIT_PAGER: "cat",
            PATH: `${root}/bin:${TOOLS_PATH}`,
            T3_EVAL_ROOT: root,
          },
        },
      );
      return { output: shown(output), code };
    },
    /** A file the agent's Read tool names, or undefined when it is missing or off this machine. */
    read: async (file: string) => {
      const path = await NodeFSP.realpath(NodePath.resolve(`${home}/app`, real(file))).catch(
        () => undefined,
      );
      if (path === undefined || !path.startsWith(`${home}/`)) return undefined;
      return NodeFSP.readFile(path, "utf8").catch(() => undefined);
    },
    /** Writes in the sandbox, because the agent picks the path and can plant symlinks. */
    write: async (path: string, contents: string) => {
      const script = 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1"';
      const { output, code } = await execute(
        "/usr/bin/sandbox-exec",
        ["-p", profile(root), "/bin/bash", "-c", script, "write", real(path)],
        { cwd: `${home}/app`, env: { PATH: TOOLS_PATH }, stdin: contents },
      );
      return { output: shown(output), code };
    },
    /** Saves a harness file, and returns its path as the agent sees it. */
    async save(path: string, contents: string) {
      const { output, code } = await this.write(path, contents);
      if (code !== 0) throw new Error(`Could not save ${path}: ${output}`);
      return path;
    },
    savePatch(name: string, contents: string) {
      return this.save(`${PATCHES}/${name}`, contents);
    },
    /** Claude Code saves a Bash output over 30,000 characters and shows its start. */
    async claudeBash(output: string, id: string) {
      if (output.length <= 30_000) return output;
      const file = await this.save(`${CLAUDE_RESULTS}/${id}.txt`, output);
      return `<persisted-output>\nOutput too large (${(output.length / 1024).toFixed(1)}KB). Full output saved to: ${file}\n\nPreview (first 2KB):\n${output.slice(0, 2_000)}\n...\n</persisted-output>`;
    },
    /** Claude Code saves an MCP result over 25,000 tokens as the JSON it is, on one line. */
    async claudeMcp(output: string, id: string) {
      if (output.length / BYTES_PER_TOKEN <= 25_000) return { output, failed: false };
      const file = await this.save(`${CLAUDE_RESULTS}/mcp-t3-code-${id}.txt`, output);
      return {
        failed: true,
        output: `Error: result (${output.length.toLocaleString("en-US")} characters) exceeds maximum allowed tokens. Output has been saved to ${file}.\nFormat: JSON with schema: {host: string, repository: string, number: number, url: string, title: string, state: string, isDraft: boolean, author: string, headBranch: string, baseBranch: string, ...}\nUse jq to make structured queries (find a value, filter by field).\n- Note: this file is JSON, so a long value (or the whole file) is a single line. Read's offset/limit cannot split a line.`,
      };
    },
    /** Claude Code's Read tool: numbered lines, refused over 25,000 tokens. */
    async claudeRead(input: Readonly<Record<string, unknown>>) {
      const contents = await this.read(String(input.file_path));
      if (contents === undefined) return "<tool_use_error>File does not exist.</tool_use_error>";
      const start = typeof input.offset === "number" ? Math.max(1, input.offset) : 1;
      const count = typeof input.limit === "number" ? input.limit : Number.POSITIVE_INFINITY;
      const output = contents
        .split("\n")
        .slice(start - 1, start - 1 + count)
        .map((line, index) => `${start + index}\t${line}`)
        .join("\n");
      const tokens = Math.ceil(output.length / BYTES_PER_TOKEN);
      return tokens <= 25_000
        ? output
        : `<tool_use_error>File content (${tokens} tokens) exceeds maximum allowed tokens (25000). Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.</tool_use_error>`;
    },
    /** `gh` commands the machine had no answer for. A sample with any is not a fair one. */
    unanswered: () =>
      NodeFSP.readFile(`${root}/unanswered`, "utf8").then(
        (text) => text.trim().split("\n"),
        () => [],
      ),
    dispose: () => NodeFSP.rm(root, { recursive: true, force: true }),
  };
};
