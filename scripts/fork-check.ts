// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone git/pnpm wrapper with no Effect runtime.
// Fork-only tooling (see FORK.md). Never include in a pull request to another repository.
//
//   node scripts/fork-check.ts status               what is newer upstream, at sensslen, and on npm
//   node scripts/fork-check.ts verify [--old <ref>] checks for a rebuilt or bumped working branch
//   node scripts/fork-check.ts dry                  the SDK's runtime starts; needs no Copilot sign-in
//   node scripts/fork-check.ts live [--binary <path>] real turns; needs a Copilot sign-in
//
// Output is one line per step plus the tail of any failure, so an agent can run it cheaply.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const UPSTREAM = "https://github.com/pingdotgg/t3code";
const SENSSLEN = "https://github.com/sensslen/t3code";
const SDK = "@microsoft/copilot-sdk";
const PROVIDER_SUBJECT = "feat(provider-copilot): add GitHub Copilot provider";
const GAPS_FILE = "scripts/fork-copilot-gaps.txt";
const OTHER_PROVIDERS = /\b(kiro|muse|antigravity|opencode|grok|cursor|codex)\b/g;

const root = NodePath.join(import.meta.dirname, "..");
const vp = NodePath.join(root, "node_modules", ".bin", "vp");

function run(command: string) {
  const result = NodeChildProcess.spawnSync(command, {
    cwd: root,
    shell: true,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return { ok: result.status === 0, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function tail(text: string, lines = 40) {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

function providerCommit(ref = "HEAD") {
  const sha = run(
    `git log -1 --format=%H --fixed-strings --grep="${PROVIDER_SUBJECT}" ${ref}`,
  ).out.trim();
  if (!sha) throw new Error(`No commit with subject "${PROVIDER_SUBJECT}" on ${ref}.`);
  return sha;
}

const CHANNELS = { nightly: /^v[\d.]+-nightly\.[\d.]+$/, stable: /^v\d+\.\d+\.\d+$/ };

function upstreamTags() {
  const tags = new Map<string, string>();
  for (const line of run(`git ls-remote --tags ${UPSTREAM} "v*"`).out.split("\n")) {
    const [sha, ref] = line.split("\t");
    if (!sha || !ref) continue;
    tags.set(ref.replace("refs/tags/", "").replace("^{}", ""), sha);
  }
  return tags;
}

function latestTag(tags: Map<string, string>, channel: RegExp) {
  return [...tags.keys()]
    .filter((name) => channel.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }))
    .at(-1);
}

function sdkPin() {
  const manifest = JSON.parse(
    NodeFS.readFileSync(NodePath.join(root, "packages/provider-copilot/package.json"), "utf8"),
  );
  return manifest.dependencies[SDK] as string;
}

function status() {
  const provider = providerCommit();
  const base = run(`git rev-parse ${provider}^`).out.trim();
  const tags = upstreamTags();
  const baseTag = [...tags].find(([, sha]) => sha === base)?.[0] ?? `unknown tag (${base})`;
  const channel = CHANNELS.stable.test(baseTag) ? "stable" : "nightly";
  const latest = latestTag(tags, CHANNELS[channel]);
  console.log(
    `${channel.padEnd(9)} base ${baseTag}, latest ${latest}${latest === baseTag ? "" : "  <- newer"}`,
  );

  const message = run(`git log -1 --format=%B ${provider}`).out;
  const squashed = /\(at ([0-9a-f]{7,40})\)/.exec(message)?.[1] ?? "unknown";
  const head = run(`git ls-remote ${SENSSLEN} refs/heads/feat/github-copilot-provider`)
    .out.split("\t")[0]
    ?.trim();
  const sameSensslen = head?.startsWith(squashed) === true;
  console.log(
    `sensslen  squashed ${squashed}, head ${head?.slice(0, 10)}${sameSensslen ? "" : "  <- newer"}`,
  );

  const pinned = sdkPin();
  const stable = run(`npm view ${SDK} version`).out.trim();
  console.log(
    `sdk       pinned ${pinned}, latest stable ${stable}${stable === pinned ? "" : "  <- newer"}`,
  );

  const pr = run("gh api repos/sensslen/t3code/pulls/2 --jq .state,.merged");
  console.log(
    `pr        sensslen#2 ${pr.ok ? pr.out.trim().replace("\n", " merged=") : "state unavailable"}`,
  );
}

/** What a Windows build holds besides Copilot's runtime: 229 files at v0.1.14, 123 of them the runtime. */
const WINDOWS_PAYLOAD_OTHER_FILES = 106;
const WINDOWS_PAYLOAD_FILE_LIMIT = 260;

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime; the runtime package is the host's.
const HOST = `${process.platform}-${process.arch}`;

/** The SDK's runtime package for this machine, installed once per pin outside the checkout. */
function fetchRuntime() {
  const name = `${SDK}-${HOST}`;
  const prefix = NodePath.join(NodeOS.tmpdir(), "t3-fork-check", `${sdkPin()}-${HOST}`);
  const modules = NodePath.join(prefix, "node_modules");
  if (NodeFS.existsSync(NodePath.join(modules, name, "package.json"))) return { ok: true, modules };
  NodeFS.mkdirSync(prefix, { recursive: true });
  const result = run(
    `npm install --prefix "${prefix}" --no-save --no-audit --no-fund ${name}@${sdkPin()}`,
  );
  return { ok: result.ok, modules, detail: tail(result.out, 8) };
}

/** Runs the checks that need the provider's own code, which only resolves inside its package. */
function runtimeChecks(mode: "dry" | "live", flags: ReadonlyArray<string>) {
  const pin = sdkPin();
  const provider = NodePath.join(root, "packages/provider-copilot");
  const sdk = JSON.parse(
    NodeFS.readFileSync(NodePath.join(provider, "node_modules", SDK, "package.json"), "utf8"),
  );
  let failed = 0;

  if (sdk.version !== pin) {
    console.log(`FAIL  installed SDK is ${sdk.version}, the pin is ${pin}; install first`);
    process.exitCode = 1;
    return;
  }

  const files = Number(run(`npm view ${SDK}-win32-x64@${pin} dist.fileCount`).out.trim());
  const total = WINDOWS_PAYLOAD_OTHER_FILES + files;
  const fits = Number.isFinite(files) && total <= WINDOWS_PAYLOAD_FILE_LIMIT;
  console.log(
    `${fits ? "PASS" : "FAIL"}  Windows runtime fits the payload limit (${files} files, about ${total} of ${WINDOWS_PAYLOAD_FILE_LIMIT})`,
  );
  if (!fits) failed++;

  const runtime = fetchRuntime();
  if (!runtime.ok) {
    console.log(`FAIL  fetch the SDK's runtime for ${HOST}`);
    console.log(indent(runtime.detail ?? ""));
    process.exitCode = 1;
    return;
  }

  // The provider finds the runtime through Node's module paths, as it does in a built app.
  const worker = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(provider, "src/server/forkLive.ts"), mode, ...flags],
    {
      cwd: provider,
      stdio: "inherit",
      env: {
        ...process.env,
        NODE_PATH: [runtime.modules, process.env.NODE_PATH]
          .filter(Boolean)
          .join(NodePath.delimiter),
        FORK_EXPECT_CLI: sdk.copilotCliVersion,
        FORK_MCP_FIXTURE: NodePath.join(root, "scripts/fork-mcp-fixture.mjs"),
      },
    },
  );
  process.exitCode = failed === 0 && worker.status === 0 ? 0 : 1;
}

type Step = { name: string; check: () => { ok: boolean; detail?: string } };

function verify(old: string | undefined) {
  const base = run(`git rev-parse ${providerCommit()}^`).out.trim();
  const steps: Step[] = [
    {
      name: "conflict markers",
      check: () => {
        const added = run(`git diff ${base} HEAD`).out.split("\n");
        const hits = added.filter((line) => /^\+(<<<<<<<|>>>>>>>|=======$)/.test(line));
        return { ok: hits.length === 0, detail: hits.join("\n") };
      },
    },
    {
      name: "sdk pin consistency",
      check: () => {
        const pin = sdkPin();
        const licenses = NodeFS.readFileSync(
          NodePath.join(root, "third-party-licenses.config.json"),
          "utf8",
        );
        const workspace = NodeFS.readFileSync(NodePath.join(root, "pnpm-workspace.yaml"), "utf8");
        const problems = [
          new RegExp(`"name": "${SDK}",\\s*"version": "${pin}"`).test(licenses)
            ? undefined
            : `third-party-licenses.config.json does not pin ${pin}`,
          ...[...workspace.matchAll(/"@microsoft\/copilot-sdk@([^"]+)"/g)]
            .filter((match) => match[1] !== pin)
            .map((match) => `pnpm-workspace.yaml still excludes ${match[1]}`),
        ].filter((problem) => problem !== undefined);
        return { ok: problems.length === 0, detail: problems.join("\n") };
      },
    },
    {
      name: "frozen install",
      check: () => {
        const manager = JSON.parse(
          NodeFS.readFileSync(NodePath.join(root, "package.json"), "utf8"),
        ).packageManager;
        const result = run(`npx -y ${manager} install --frozen-lockfile`);
        return { ok: result.ok, detail: tail(result.out) };
      },
    },
    {
      name: "provider lists without copilot",
      check: () => {
        const known = new Set(
          NodeFS.readFileSync(NodePath.join(root, GAPS_FILE), "utf8")
            .split("\n")
            .map((line) => line.replace(/#.*/, "").trim())
            .filter(Boolean),
        );
        const files = run(
          `git grep -lE "\\b(kiro|muse|antigravity|opencode|grok)\\b" -- "apps/*/src/**" "packages/*/src/**" ":!*.test.*" ":!**/i18n/**" ":!**/testkit/**" ":!*.ndjson"`,
        )
          .out.split("\n")
          .filter(Boolean);
        const gaps = files.filter((file) => {
          const text = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
          return new Set(text.match(OTHER_PROVIDERS)).size >= 4 && !/copilot/i.test(text);
        });
        const fresh = gaps.filter((file) => !known.has(file));
        const gone = [...known].filter((file) => !gaps.includes(file));
        return {
          ok: fresh.length === 0,
          detail: [
            ...fresh.map((file) => `new: ${file}  (add Copilot, or list it in ${GAPS_FILE})`),
            ...gone.map((file) => `stale entry in ${GAPS_FILE}: ${file}`),
          ].join("\n"),
        };
      },
    },
    {
      name: "check:changed (format, lint, knip, i18n, typecheck, affected tests)",
      check: () => {
        const result = run(`"${vp}" run check:changed ${base}`);
        const lines = result.out.split("\n");
        const summary = lines.slice(
          lines.findIndex((line) => line.startsWith("check:changed summary")),
        );
        const failures = lines.filter((line) =>
          /\berror\b|^\s*FAIL\s+\||Executable doesn't exist/.test(line),
        );
        return {
          ok: result.ok,
          detail: [
            ...summary.filter((line) => /^\s+(FAIL|TIMEOUT)\s/.test(line)),
            ...[...new Set(failures)].slice(0, 30),
            `full output: vp run check:changed ${base}`,
          ].join("\n"),
        };
      },
    },
  ];

  let failed = 0;
  for (const step of steps) {
    const { ok, detail } = step.check();
    console.log(`${ok ? "PASS" : "FAIL"}  ${step.name}`);
    if (detail && (!ok || detail.startsWith("stale"))) console.log(indent(detail));
    if (!ok) failed++;
  }

  if (old !== undefined) {
    const oldBase = run(`git rev-parse ${providerCommit(old)}^`).out.trim();
    const pairs = run(`git range-diff --no-color ${oldBase}..${old} ${base}..HEAD`).out.split("\n");
    const changed: string[] = [];
    for (const [index, line] of pairs.entries()) {
      if (!/^\s*\S+:\s+\S+\s+[!<>]/.test(line)) continue;
      const next = pairs
        .slice(index + 1)
        .findIndex((other) => /^\s*\S+:\s+\S+\s+[=!<>]/.test(other));
      const body = pairs.slice(index + 1, next === -1 ? undefined : index + 1 + next);
      changed.push(
        `${line.trim()}  (${body.filter((other) => /^ {4}[-+]/.test(other)).length} changed lines)`,
      );
    }
    console.log(
      changed.length === 0
        ? "SAME  every commit matches the old branch"
        : `DIFF  commits that differ from ${old}; read their range-diff, not the whole commit:\n${indent(changed.join("\n"))}`,
    );
  }

  process.exitCode = failed === 0 ? 0 : 1;
}

function indent(text: string) {
  return text
    .split("\n")
    .map((line) => `      ${line}`)
    .join("\n");
}

const [command, ...rest] = process.argv.slice(2);
if (command === "status") status();
else if (command === "verify") {
  const oldIndex = rest.indexOf("--old");
  verify(oldIndex === -1 ? undefined : rest[oldIndex + 1]);
} else if (command === "dry" || command === "live") runtimeChecks(command, rest);
else {
  console.log(
    "usage: node scripts/fork-check.ts status | verify [--old <ref>] | dry | live [--binary <path>]",
  );
  process.exitCode = 2;
}
