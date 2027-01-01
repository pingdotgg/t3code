import type {
  FileSystem as SdkFileSystem,
  FSGrepQuery,
  FSGrepResult,
  LocalAgentOptions,
  RunResult,
  SDKCustomTool,
  SDKCustomToolResult,
  SDKJsonValue,
  SDKModel,
  ToolName,
} from "@cursor/sdk";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { CursorAgentSdkRunnerError } from "./CursorAgentSdk.ts";

type OutputSchema = Record<string, SDKJsonValue>;

/** What a text generation run needs to investigate a checkout. Crosses the worker boundary. */
export interface CheckoutInvestigationRequest {
  readonly checkout: string;
  readonly outputSchema: OutputSchema;
  readonly enforceOutputSchema: boolean;
}

// The SDK holds replies to `outputSchema` only for these families. It refuses others after
// about 15 seconds of retries, so they are not asked.
const OUTPUT_SCHEMA_MODEL = /^(?:claude|gpt|grok)-/i;

export function checkoutInvestigationRequest(input: {
  readonly checkout: string;
  readonly outputSchema: Schema.Top;
  readonly modelId: string;
  readonly sdkModels: ReadonlyArray<SDKModel>;
}): CheckoutInvestigationRequest {
  const listed =
    input.sdkModels.find((model) => model.id === input.modelId) ??
    input.sdkModels.find((model) => model.aliases?.includes(input.modelId));
  return {
    checkout: input.checkout,
    outputSchema: toJsonSchemaObject(input.outputSchema) as OutputSchema,
    enforceOutputSchema: OUTPUT_SCHEMA_MODEL.test(listed?.id ?? input.modelId),
  };
}

// The SDK keeps `/tmp` of its tree for spilled tool output, so the checkout gets its own folder.
const MOUNT = "/repo";
const GIT_TIMEOUT = "60 seconds";
const MAX_CONCURRENT_GIT = 4;
const MAX_TOOL_OUTPUT_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 4 * 1024;
const MAX_TREE_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
// The backend pages through results and reports truncation itself, so it gets every match up
// to this many. A broader search fails and asks for a narrower one.
const MAX_GREP_RESULTS = 10_000;
const MAX_GREP_LINE_BYTES = 500;
const GREP_BYTES_BEFORE_MATCH = 100;
// Windows caps a command line at 32,767 characters.
const MAX_GREP_PATHSPEC_CHARS = 24_000;
const MAX_ARGS = 100;
const MAX_ARG_CHARS = 1_000;

const INSTRUCTIONS = [
  "How to investigate here:",
  '- There is no shell. Run every git command through the `git` tool of the `custom-user-tools` MCP server, passing its arguments as a list. For `git diff --stat abc123...HEAD -- src/a.ts` pass {"args": ["diff", "--stat", "abc123...HEAD", "--", "src/a.ts"]}.',
  `- The checkout is mounted read-only at ${MOUNT} for your file tools. In your answer, write paths relative to the repository root exactly as git prints them, without the ${MOUNT}/ prefix.`,
].join("\n");

// Git config can name programs to run and reshape output. Pin what these read commands consult.
const GIT_CONFIG_ARGS = [
  "--no-pager",
  "--no-optional-locks",
  ...[
    "safe.bareRepository=explicit",
    "core.fsmonitor=false",
    "core.hooksPath=/dev/null",
    "core.quotePath=false",
    "maintenance.auto=false",
    "gc.auto=0",
    "submodule.recurse=false",
    "log.showSignature=false",
    "log.diffMerges=separate",
    "diff.relative=false",
    "diff.suppressBlankEmpty=false",
  ].flatMap((setting) => ["-c", setting]),
];

const DIFF_ARGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
  "--ignore-submodules=none",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

const LOG_ARGS = ["--no-show-signature", "--no-decorate", "--no-notes", "--encoding=UTF-8"];

// Inherited variables that would point git at another repository, run an external diff, change
// how paths and output are read, or write trace files. The rest stays, so a partial clone can
// still fetch the objects a diff needs from its own remote.
const DROPPED_GIT_ENV =
  /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|EXTERNAL_DIFF|DIFF_OPTS|DIFF_PATH_COUNTER|DIFF_PATH_TOTAL|GLOB_PATHSPECS|NOGLOB_PATHSPECS|ICASE_PATHSPECS|LITERAL_PATHSPECS|ATTR_SOURCE|TRACE.*|REDIRECT_STD.*)$/i;

function gitEnvironment(host: NodeJS.ProcessEnv) {
  const env: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(host)) {
    if (!DROPPED_GIT_ENV.test(name)) env[name] = value;
  }
  return { ...env, GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", LANGUAGE: "C" };
}

const REVISION = String.raw`(?:@|[A-Za-z0-9_][A-Za-z0-9_./+@-]*)(?:[~^]\d*|\^\{(?:commit|tree)?\})*`;
const SINGLE_REVISION = new RegExp(`^${REVISION}$`);
const REVISION_RANGE = new RegExp(`^(${REVISION})?(\\.{2,3})(${REVISION})?$`);

const isRevision = (value: string) => !value.includes("..") && SINGLE_REVISION.test(value);

/** `a..b` or `a...b` with both ends spelled out. */
function revisionRange(value: string) {
  const match = REVISION_RANGE.exec(value);
  if (match === null) return undefined;
  const [, from = "HEAD", dots = "..", to = "HEAD"] = match;
  return isRevision(from) && isRevision(to) ? `${from}${dots}${to}` : undefined;
}

function revision(value: string) {
  if (isRevision(value)) return value;
  throw new Error(
    `"${value}" is not a supported revision. Use a commit, a branch or a range such as abc123...HEAD, and put paths after --.`,
  );
}

/** A path inside the repository, `""` for its root. Accepts the absolute form file tools show. */
function repositoryPath(value: string) {
  if (value === MOUNT || value === `${MOUNT}/`) return "";
  const path = (value.startsWith(`${MOUNT}/`) ? value.slice(MOUNT.length + 1) : value).replace(
    /^(?:\.\/)+/,
    "",
  );
  if (path === "" && value.startsWith("./")) return "";
  if (
    path === "" ||
    /^[/\\:]|^[A-Za-z]:/.test(path) ||
    path.includes("\0") ||
    path.split(/[\\/]/).includes("..")
  ) {
    throw new Error(`"${value}" is not a path inside the repository.`);
  }
  return path;
}

const IGNORED_FLAGS = new Set(["--no-pager", "--no-color", "--color=never"]);
const OUTPUT_FLAGS = new Map([
  // Wide enough that long paths stay whole.
  ["--stat", "--stat=240,200"],
  ["--shortstat", "--shortstat"],
  ["--numstat", "--numstat"],
  ["--name-only", "--name-only"],
  ["--name-status", "--name-status"],
  ["-p", "-p"],
  ["--patch", "-p"],
  ["-s", "-s"],
  ["--no-patch", "-s"],
  ["-w", "-w"],
  ["--ignore-all-space", "-w"],
  ["--no-renames", "--no-renames"],
]);
const LOG_FLAGS = new Set(["--reverse", "--no-merges", "--merges", "--first-parent"]);
const SUPPORTED_FLAGS =
  "--stat, --shortstat, --numstat, --name-only, --name-status, -p, -s, -U<n>, -w, --no-renames, --diff-filter=<AMDR>; for log and show --oneline; for log -n <n>, --reverse, --no-merges, --merges, --first-parent";

/**
 * Builds the git command line for what a model asked. Every flag comes from a fixed list and
 * every diff compares two commits, so git never writes a file, runs a configured program or
 * reads the working tree.
 */
function gitToolArgs(input: ReadonlyArray<string>) {
  if (input.length > MAX_ARGS || input.some((arg) => arg.length > MAX_ARG_CHARS)) {
    throw new Error("Too many or too long arguments.");
  }
  const args = input[0] === "git" ? input.slice(1) : [...input];
  while (args[0] === "--no-pager") args.shift();
  const command = args.shift();
  if (command !== "diff" && command !== "log" && command !== "show") {
    throw new Error("Only git diff, git log and git show are available.");
  }

  const flags: Array<string> = [];
  const revisions: Array<string> = [];
  let paths: Array<string> = [];
  let format = "--format=medium";

  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      paths = args.slice(index + 1).map((path) => repositoryPath(path) || ".");
      break;
    }
    if (!arg.startsWith("-")) {
      revisions.push(arg);
      continue;
    }
    if (IGNORED_FLAGS.has(arg)) continue;
    const output = OUTPUT_FLAGS.get(arg);
    const context = /^(?:-U|--unified=)(\d{1,3})$/.exec(arg)?.[1];
    const limit =
      command !== "log"
        ? undefined
        : arg === "-n" || arg === "--max-count"
          ? (args[++index] ?? "")
          : /^(?:-n|--max-count=|-)(\d+)$/.exec(arg)?.[1];
    if (output !== undefined) {
      flags.push(output);
    } else if (context !== undefined) {
      flags.push(`--unified=${context}`);
    } else if (/^--diff-filter=[ACDMRT]{1,6}$/i.test(arg)) {
      flags.push(arg);
    } else if (command !== "diff" && arg === "--oneline") {
      format = "--oneline";
    } else if (command === "log" && LOG_FLAGS.has(arg)) {
      flags.push(arg);
    } else if (limit !== undefined && /^\d{1,6}$/.test(limit)) {
      flags.push(`--max-count=${limit}`);
    } else {
      throw new Error(`Unsupported option ${arg}. Supported: ${SUPPORTED_FLAGS}.`);
    }
  }

  // The trailing `--` stops git from treating revisions as paths or comparing files on disk.
  if (command === "diff") {
    const [from, to, ...rest] = revisions;
    if (from === undefined || rest.length > 0) {
      throw new Error("git diff needs a range such as abc123...HEAD, or two commits.");
    }
    const range = to === undefined ? revisionRange(from) : undefined;
    const compared = range === undefined ? [revision(from), revision(to ?? "HEAD")] : [range];
    return ["diff", ...DIFF_ARGS, ...flags, ...compared, "--", ...paths];
  }
  if (command === "log") {
    return [
      "log",
      ...DIFF_ARGS,
      ...LOG_ARGS,
      format,
      ...flags,
      ...revisions.map((value) => revisionRange(value) ?? revision(value)),
      "--",
      ...paths,
    ];
  }
  return [
    "show",
    ...DIFF_ARGS,
    ...LOG_ARGS,
    format,
    ...flags,
    ...(revisions.length === 0 ? ["HEAD"] : revisions).map((value) => {
      const colon = value.indexOf(":");
      if (colon === -1) return revision(value);
      const path = value.slice(colon + 1);
      return `${revision(value.slice(0, colon))}:${path === "" ? "" : repositoryPath(path)}`;
    }),
    "--",
    ...paths,
  ];
}

const literalPathspec = (path: string) => (path === "/" ? [] : [`:(literal)${path.slice(1)}`]);

/**
 * Pathspecs covering at least the given files. A long list becomes the folder and extensions
 * its files share, and the caller drops matches outside the list.
 */
function grepPathspecs(files: ReadonlyArray<string>) {
  const exact = files.flatMap(literalPathspec);
  if (exact.reduce((total, spec) => total + spec.length + 1, 0) <= MAX_GREP_PATHSPEC_CHARS) {
    return exact;
  }
  let folder = files[0]!.slice(0, files[0]!.lastIndexOf("/"));
  const extensions = new Set<string>();
  let plain = true;
  for (const file of files) {
    while (folder !== "" && !file.startsWith(`${folder}/`)) {
      folder = folder.slice(0, folder.lastIndexOf("/"));
    }
    const extension = /\.[\w-]+$/.exec(file)?.[0];
    if (extension === undefined) plain = false;
    else extensions.add(extension);
  }
  if (!plain || extensions.size > 20 || /[*?[]/.test(folder)) {
    return literalPathspec(folder || "/");
  }
  // Without glob magic, `*` in a pathspec also crosses folders.
  return Array.from(extensions, (extension) => `:(top)${folder.slice(1)}*${extension}`);
}

const POSIX_SHORTHANDS = new Map([
  ["d", "0-9"],
  ["w", "[:alnum:]_"],
  ["s", "[:space:]"],
]);

/** The POSIX form of a `[...]` class. POSIX reads `\` inside one as itself. */
function posixClass(token: string) {
  const negation = token[1] === "^" ? "^" : "";
  let inner = "";
  let moved = "";
  for (const [item, escaped] of token.slice(1 + negation.length, -1).matchAll(/\\(.)|./gs)) {
    const shorthand = POSIX_SHORTHANDS.get(escaped ?? "");
    const char = escaped === "t" ? "\t" : (escaped ?? item);
    if (shorthand !== undefined) inner += shorthand;
    else if (escaped !== undefined && /[0-9A-Za-z]/.test(escaped)) return undefined;
    else if ("][".includes(char) || escaped === "-") moved += char;
    else inner += char;
  }
  // POSIX reads these as themselves only at the ends of a class.
  if (moved.includes("]")) inner = `]${inner}`;
  if (moved.includes("[")) inner += "[";
  if (moved.includes("-") && !inner.endsWith("-")) inner += "-";
  if (inner === "" || (negation === "" && inner.startsWith("^"))) return undefined;
  return `[${negation}${inner}]`;
}

const isOpen = (token: string) => token === "(" || token === "(?:";
const isQuantifier = (token: string) => /^(?:[*+?]|\{\d)/.test(token);
const isWordLike = (token = "") => /^(?:\w|\\[dw]|\[(?:\w|\\[dw]))/.test(token);

/**
 * `git grep` arguments that run a Perl-style pattern on a git built without PCRE. Plain text is
 * searched as a fixed string and the rest as a POSIX extended expression. Undefined when that
 * dialect cannot express the pattern.
 */
function posixGrepArgs(input: string, ignoreCase: boolean, bsdWordEdges: boolean) {
  const folded = input.startsWith("(?i)");
  const pattern = folded ? input.slice(4) : input;
  const flags = ignoreCase || folded ? ["--ignore-case"] : [];
  if (/^(?:[^\\.^$[\]()|*+?{}]|\\[^0-9A-Za-z])*$/.test(pattern)) {
    return [...flags, "--fixed-strings", "-e", pattern.replace(/\\(.)/gs, "$1")];
  }

  const tokens =
    pattern.match(/\\.?|\[(?:\\.|[^\\\]])*\]|\(\?:?|(?:[*+?]|\{\d+(?:,\d*)?\})\??|./gs) ?? [];
  let source = "";
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    const escaped = token.startsWith("\\") ? token.slice(1) : undefined;
    const shorthand = POSIX_SHORTHANDS.get(escaped?.toLowerCase() ?? "");
    if (isOpen(token)) {
      depth++;
      source += "(";
    } else if (token === ")") {
      if (--depth < 0) return undefined;
      source += token;
    } else if (token === "[" || token === "(?") {
      return undefined;
    } else if (token.startsWith("[")) {
      const rewritten = posixClass(token);
      if (rewritten === undefined) return undefined;
      source += rewritten;
    } else if (isQuantifier(token)) {
      // A lazy quantifier moves only the end of a match, and whole lines are returned.
      source += token.length > 1 ? token.replace(/\?$/, "") : token;
    } else if (escaped === undefined) {
      source += "{}]".includes(token) ? `\\${token}` : token;
    } else if (shorthand !== undefined) {
      source += `[${escaped === escaped.toLowerCase() ? "" : "^"}${shorthand}]`;
    } else if (escaped === "b") {
      if (!bsdWordEdges) {
        source += token;
        continue;
      }
      // BSD engines, macOS among them, read `\b` as the letter b and name each edge of a word.
      const after = tokens.slice(index + 1).find((next) => !isOpen(next));
      const before = tokens
        .slice(0, index)
        .findLast((previous) => previous !== ")" && !isQuantifier(previous));
      if (isWordLike(after)) source += "[[:<:]]";
      else if (isWordLike(before)) source += "[[:>:]]";
      else return undefined;
    } else if (escaped === "t") {
      source += "\t";
    } else if (/^[0-9A-Za-z]?$/.test(escaped)) {
      return undefined;
    } else {
      source += /[\\.^$[\]()|*+?{}]/.test(escaped) ? token : escaped;
    }
  }
  return depth === 0 ? [...flags, "--extended-regexp", "-e", source] : undefined;
}

/**
 * Reads `git grep --line-number --column --null` output as it streams. Of a long line, such as
 * minified code, it keeps only the part around the match.
 */
function grepOutputReader(
  onMatch: (match: { name: string; lineNumber: number; line: string }) => boolean,
) {
  let header: Array<Buffer> = [];
  let headerFields = 0;
  let name = "";
  let lineNumber = 0;
  let start = 0;
  let seen = 0;
  let kept: Array<Buffer> = [];

  const read = (piece: Buffer) => {
    let text = piece;
    if (headerFields < 3) {
      let end = 0;
      while (headerFields < 3) {
        const separator = piece.indexOf(0, end);
        if (separator === -1) {
          header.push(Buffer.from(piece));
          return;
        }
        headerFields++;
        end = separator + 1;
      }
      header.push(piece.subarray(0, end));
      const [file = "", line, column] = Buffer.concat(header).toString("utf8").split("\0");
      name = file;
      lineNumber = Number(line);
      // Columns count bytes from 1.
      const match = Number(column) - 1;
      start =
        match < MAX_GREP_LINE_BYTES - GREP_BYTES_BEFORE_MATCH ? 0 : match - GREP_BYTES_BEFORE_MATCH;
      text = piece.subarray(end);
    }
    const from = Math.max(start - seen, 0);
    const to = Math.min(start + MAX_GREP_LINE_BYTES - seen, text.length);
    if (from < to) kept.push(Buffer.from(text.subarray(from, to)));
    seen += text.length;
  };

  return (chunk: Uint8Array) => {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    for (let offset = 0; offset < bytes.length;) {
      // A file name can hold a newline, so a record ends at the first one after its header.
      let content = offset;
      for (let field = headerFields; field < 3 && content !== -1; field++) {
        const separator = bytes.indexOf(0, content);
        content = separator === -1 ? -1 : separator + 1;
      }
      const newline = content === -1 ? -1 : bytes.indexOf(10, content);
      if (newline === -1) {
        read(bytes.subarray(offset));
        break;
      }
      read(bytes.subarray(offset, newline));
      offset = newline + 1;
      const text = Buffer.concat(kept).toString("utf8");
      const line = `${start > 0 ? "…" : ""}${text}${seen > start + MAX_GREP_LINE_BYTES ? "…" : ""}`;
      header = [];
      headerFields = 0;
      seen = 0;
      kept = [];
      if (!onMatch({ name, lineNumber, line })) return false;
    }
    return true;
  };
}

const decodeGitToolInput = Schema.decodeUnknownOption(
  Schema.Struct({ args: Schema.Array(Schema.String) }),
);

const toolError = (text: string): SDKCustomToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

// Regular files only: symlinks and submodules are left out of the tree.
const TREE_ENTRY = /^100[0-7]{3} blob ([0-9a-f]+)\t([^\\]+)$/s;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const isSchemaMismatch = (result: RunResult) =>
  result.status === "error" && result.error?.code?.startsWith("structured_output_") === true;

const isSchemaRefused = (result: RunResult) =>
  result.status === "error" &&
  result.error?.code === "invalid_argument" &&
  /outputSchema/i.test(result.error.message);

/**
 * Prepares one read-only investigation of a checkout. The agent's file tools run on an SDK tree
 * of the committed files, which gives it no host shell and no host disk access, and its only
 * other tool runs fixed git reads. Closing the scope stops any git process still running.
 */
export const makeCheckoutInvestigation = Effect.fn("makeCheckoutInvestigation")(function* (input: {
  readonly sdk: typeof import("@cursor/sdk");
  readonly request: CheckoutInvestigationRequest;
  /** An empty folder to start git in, so a `git` binary planted in the checkout never runs. */
  readonly scratch: string;
}) {
  const { sdk, request } = input;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = gitEnvironment(yield* HostProcess.Environment);
  const git = yield* resolveSpawnCommand("git", [], { env });
  const unavailable = (cause: unknown) =>
    new CursorAgentSdkRunnerError({ method: "textGenerate.checkout", cause });
  if (git.shell) return yield* unavailable(new Error("git resolves to a shell script."));

  const permits = yield* Semaphore.make(MAX_CONCURRENT_GIT);
  const signal = yield* Effect.abortSignal;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  // Untraced: one call per tool use inside the investigation's span.
  // `consume` returns false to stop git early.
  const spawnGit = Effect.fnUntraced(
    function* (args: ReadonlyArray<string>, consume: (chunk: Uint8Array) => boolean) {
      const child = yield* spawner.spawn(
        ChildProcess.make(
          git.command,
          [...git.args, "-C", request.checkout, ...GIT_CONFIG_ARGS, ...args],
          { cwd: input.scratch, env, stdin: "ignore", forceKillAfter: "1 second" },
        ),
      );
      let stopped = false;
      const [, stderr] = yield* Effect.all(
        [
          child.stdout.pipe(
            Stream.runForEachWhile((chunk) =>
              Effect.sync(() => {
                stopped = !consume(chunk);
                return !stopped;
              }),
            ),
            Effect.andThen(() => (stopped ? Effect.ignore(child.kill()) : Effect.void)),
          ),
          collectUint8StreamText({ stream: child.stderr, maxBytes: MAX_STDERR_BYTES }),
        ],
        { concurrency: "unbounded" },
      );
      return {
        stopped,
        stderr: stderr.text.trim(),
        exitCode: stopped ? 0 : Number(yield* child.exitCode),
      };
    },
    Effect.scoped,
    Effect.timeout(GIT_TIMEOUT),
    permits.withPermits(1),
  );

  const runGit = (args: ReadonlyArray<string>, maxBytes: number) =>
    Effect.suspend(() => {
      const chunks: Array<Uint8Array> = [];
      let bytes = 0;
      return spawnGit(args, (chunk) => {
        chunks.push(chunk);
        bytes += chunk.byteLength;
        return bytes <= maxBytes;
      }).pipe(
        Effect.map(({ stopped, ...result }) => ({
          ...result,
          stdout: Buffer.concat(chunks, Math.min(bytes, maxBytes)),
          truncated: stopped,
        })),
      );
    });

  const run = <A, E>(effect: Effect.Effect<A, E>, callSignal?: AbortSignal) =>
    runPromise(effect, {
      signal: callSignal === undefined ? signal : AbortSignal.any([signal, callSignal]),
    });
  const callGit = (args: ReadonlyArray<string>, maxBytes: number, callSignal?: AbortSignal) =>
    run(runGit(args, maxBytes), callSignal);

  const readSetup = (args: ReadonlyArray<string>) =>
    runGit(args, MAX_TREE_BYTES).pipe(
      Effect.mapError(unavailable),
      Effect.flatMap((result) =>
        result.exitCode === 0 && !result.truncated
          ? Effect.succeed(result.stdout.toString("utf8"))
          : Effect.fail(unavailable(new Error(result.stderr || "git output is too large."))),
      ),
    );

  const [prefix, head = ""] = (yield* readSetup([
    "rev-parse",
    "--show-prefix",
    "--verify",
    "HEAD^{commit}",
  ])).split("\n");
  if (prefix !== "" || head === "") {
    return yield* unavailable(new Error("The checkout is not the root of a git repository."));
  }

  const blobs = new Map<string, string>();
  for (const entry of (yield* readSetup(["ls-tree", "-r", "-z", "--full-tree", head])).split(
    "\0",
  )) {
    const [, blob, path] = TREE_ENTRY.exec(entry) ?? [];
    // TREE_ENTRY skips backslashes, which the SDK tree would read as separators.
    if (blob !== undefined && path !== undefined) blobs.set(`/${path}`, blob);
  }

  // The SDK's in-memory tree does listing and globbing. Its placeholder content lets its grep
  // pick the files a glob selects.
  const index = sdk.readOnlyFs(
    sdk.tempFs(Object.fromEntries(Array.from(blobs.keys(), (path) => [path, "x"]))),
  );

  let hasPcre = true;
  let bsdWordEdges: boolean | undefined;
  const grep = async (query: FSGrepQuery) => {
    const scope = query.path || "/";
    const invalid = (detail: string) =>
      new sdk.InvalidGrepPatternError(
        query.pattern,
        scope,
        `invalid grep pattern: ${query.pattern} (${detail})`,
      );
    if (query.pattern.includes("\0")) throw invalid("NUL character");

    let candidates: Set<string> | undefined;
    let pathspecs = literalPathspec(scope);
    if (query.glob !== undefined || (query.excludes?.length ?? 0) > 0) {
      candidates = new Set();
      const { maxResults: _, ...selection } = query;
      for await (const { path } of index.grep({ ...selection, pattern: "" })) {
        candidates.add(path);
      }
      if (candidates.size === 0) return [];
      pathspecs = grepPathspecs(Array.from(candidates));
    }

    const limit = Math.min(query.maxResults ?? Infinity, MAX_GREP_RESULTS + 1);
    const matches: Array<FSGrepResult> = [];
    const search = (patternArgs: ReadonlyArray<string>) =>
      run(
        spawnGit(
          [
            "grep",
            "--line-number",
            "--column",
            "--null",
            "-I",
            "--no-color",
            "--no-textconv",
            "--full-name",
            ...patternArgs,
            head,
            "--",
            ...pathspecs,
          ],
          grepOutputReader(({ name, lineNumber, line }) => {
            // `name` is `<commit>:<path>`.
            const path = `/${name.slice(head.length + 1)}`;
            if ((candidates ?? blobs).has(path)) matches.push({ path, lineNumber, line });
            return matches.length < limit;
          }),
        ),
      );
    const ignoreCase = query.caseInsensitive === true;
    let result = hasPcre
      ? await search([
          "--perl-regexp",
          ...(ignoreCase ? ["--ignore-case"] : []),
          "-e",
          query.pattern,
        ])
      : undefined;
    // Some builds of git, such as Apple's, have no PCRE.
    if (
      result === undefined ||
      (result.exitCode > 1 && /USE_LIBPCRE|Perl-compatible/i.test(result.stderr))
    ) {
      hasPcre = false;
      if (bsdWordEdges === undefined && query.pattern.includes("\\b")) {
        // Other engines reject the BSD spelling of a word edge and understand `\b`.
        const probe = await run(
          spawnGit(
            ["grep", "--extended-regexp", "-e", "[[:<:]]", head, "--", ":(exclude)*"],
            () => false,
          ),
        );
        bsdWordEdges = probe.exitCode <= 1;
      }
      const fallback = posixGrepArgs(query.pattern, ignoreCase, bsdWordEdges === true);
      if (fallback === undefined) {
        throw invalid(
          "this git supports only simpler regex syntax, such as ., *, +, ?, |, [...], ^, $, \\d, \\w, \\s and \\b",
        );
      }
      result = await search(fallback);
    }
    if (result.exitCode > 1) throw invalid(result.stderr);
    if (matches.length > MAX_GREP_RESULTS) {
      throw new sdk.PathError(
        scope,
        `More than ${MAX_GREP_RESULTS} matching lines. Narrow the search with a folder, a glob or a more specific pattern.`,
      );
    }
    return matches.toSorted((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : a.lineNumber - b.lineNumber,
    );
  };

  const tree: SdkFileSystem = {
    ...index,
    read: async (path) => {
      const blob = blobs.get(path);
      if (blob === undefined) throw new sdk.FileNotFoundError(path);
      const result = await callGit(["cat-file", "blob", blob], MAX_FILE_BYTES);
      if (result.exitCode !== 0) throw new sdk.PathError(path, result.stderr || "read failed");
      if (result.truncated) {
        throw new sdk.PathError(path, `${path} is too large to read. Search it with grep.`);
      }
      return result.stdout;
    },
    grep: async function* (query) {
      yield* await grep(query);
    },
  };

  const gitTool: SDKCustomTool = {
    description: `Run a read-only git diff, git log or git show in the repository. Pass the arguments that follow "git" as a list, such as ["diff", "--stat", "abc123...HEAD"], ["log", "--oneline", "abc123..HEAD"], ["diff", "abc123...HEAD", "--", "src/a.ts"] or ["show", "abc123:src/a.ts"]. Supported options: ${SUPPORTED_FLAGS}.`,
    inputSchema: {
      type: "object",
      properties: {
        args: {
          type: "array",
          items: { type: "string" },
          description: "The subcommand, then each argument as its own item.",
        },
      },
      required: ["args"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    execute: async (toolInput, context) => {
      const decoded = decodeGitToolInput(toolInput);
      if (Option.isNone(decoded)) {
        return toolError('Pass {"args": ["diff", "--stat", "<base>...HEAD"]}.');
      }
      try {
        const result = await callGit(
          gitToolArgs(decoded.value.args),
          MAX_TOOL_OUTPUT_BYTES,
          context.signal,
        );
        if (result.exitCode !== 0) return toolError(result.stderr || "git failed.");
        const output = result.stdout.toString("utf8");
        if (result.truncated) {
          return `${output}\n\n[Output truncated. Narrow the command to fewer paths or commits.]`;
        }
        return output.trim() === "" ? "(no output)" : output;
      } catch (cause) {
        return toolError(cause instanceof Error ? cause.message : "git failed.");
      }
    },
  };

  const converse = <E, R>(
    prompt: string,
    send: (message: string, outputSchema?: OutputSchema) => Effect.Effect<RunResult, E, R>,
  ) => {
    const task = `${prompt}\n\n${INSTRUCTIONS}`;
    // Prompts written for enforced schemas leave types unsaid, such as a list of strings.
    const plain = send(
      `${task}\n\nEnd with only a JSON object that matches this JSON Schema:\n${encodeJson(request.outputSchema)}`,
    );
    if (!request.enforceOutputSchema) return plain;
    return send(task, request.outputSchema).pipe(
      Effect.flatMap((result) => {
        if (isSchemaRefused(result)) return plain;
        // The caller's decoder is more lenient than the SDK's and retries what it rejects.
        return Effect.succeed(
          isSchemaMismatch(result) ? { ...result, status: "finished" as const } : result,
        );
      }),
    );
  };

  return {
    // `mcp` carries the git tool. No shell, edit, delete, web or subagent tool is offered.
    tools: ["read", "grep", "glob", "ls", "mcp"] satisfies Array<ToolName>,
    local: {
      fs: sdk.unionFs({ [MOUNT]: tree }),
      reportedWorkspacePath: MOUNT,
      customTools: { git: gitTool },
    } satisfies LocalAgentOptions,
    converse,
  };
});
