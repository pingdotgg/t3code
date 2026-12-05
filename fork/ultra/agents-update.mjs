// Keeps the agents in a zone's ~/.local/bin on the newest builds its server can drive, as the zone's user (invz-agents.service).
// A new version goes into a folder of its own, scripts off; its signatures are checked on that tree, then its scripts run and
// its --version must name it. Only then do its commands' links switch, each by one rename; a failure switches them back.
// Skipped while a CI job runs (a gate's tests time out beside a download). Runs by its unit only: systemctl start <it>.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

/** The agents kept current: the command, the commands it may link, its npm package, its tags, the majors driven. */
export const AGENTS = [
  // npm's "next" is Claude Code's newest build, "latest" its release; "stable" trails them.
  {
    command: "claude",
    commands: ["claude"],
    pkg: "@anthropic-ai/claude-code",
    tags: ["next", "latest"],
    minMajor: 2,
    maxMajor: Infinity,
  },
  // OpenCode 2 is its own package, and the server speaks its protocol by major (versionProbe.ts): 2.x only. Its "dev",
  // "beta" and "next" builds are 0.0.0-<tag>-<n>, which the server reads as OpenCode 1: they count once one is a release.
  {
    command: "opencode",
    commands: ["opencode", "opencode2"],
    pkg: "@opencode/cli",
    tags: ["latest", "next", "beta", "dev"],
    minMajor: 2,
    maxMajor: 2,
  },
];

/** Each step's limit; the unit's TimeoutStartSec holds every agent's worst case (agents-update.test.ts checks it). */
export const STEP_MS = {
  view: 2 * 60_000,
  install: 15 * 60_000,
  audit: 3 * 60_000,
  scripts: 10 * 60_000,
  version: 60_000,
};
export const AGENT_BUDGET_MS =
  STEP_MS.view +
  STEP_MS.install +
  STEP_MS.audit +
  STEP_MS.scripts +
  (3 + Math.max(...AGENTS.map((agent) => agent.commands.length))) * STEP_MS.version;

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;

/** A version the server can drive: a release, no prerelease or build part, within the agent's majors. */
export function drivable(agent, version) {
  const match = RELEASE.exec(typeof version === "string" ? version : "");
  return match !== null && Number(match[1]) >= agent.minMajor && Number(match[1]) <= agent.maxMajor;
}

/** Whether release a is newer than release b (both x.y.z; anything else is older than every release). */
export function newer(a, b) {
  const [x, y] = [a, b].map(
    (v) =>
      RELEASE.exec(v ?? "")
        ?.slice(1)
        .map(Number) ?? [-1, -1, -1],
  );
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** The newest drivable version the agent's followed tags name, or null. */
export function pick(agent, distTags) {
  let best = null;
  for (const tag of agent.tags) {
    const version = distTags?.[tag];
    if (drivable(agent, version) && (best === null || newer(version, best))) best = version;
  }
  return best;
}

/** The version a command's --version reports, read as the server's probe reads it (parseGenericCliVersion). */
export function reported(output) {
  return /\bv?(\d+\.\d+\.\d+)\b/.exec(output ?? "")?.[1] ?? null;
}

/** Whether a process named Runner.Worker (a CI runner's job) runs on this machine. */
export function ciJobRunning(proc = "/proc") {
  for (const pid of NodeFS.readdirSync(proc)) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if (NodeFS.readFileSync(NodePath.join(proc, pid, "comm"), "utf8").trim() === "Runner.Worker")
        return true;
    } catch {
      // gone, or not ours to read
    }
  }
  return false;
}

/**
 * Points each named link in binDir at its target, each by one rename, all or none; returns what they pointed at (null:
 * none). A link there already must point where `owns` accepts (the agent's own package), or nothing switches.
 */
export function switchLinks(binDir, targets, owns = () => true) {
  const before = {};
  for (const name of Object.keys(targets)) {
    const link = NodePath.join(binDir, name);
    if (isLink(link)) before[name] = NodeFS.readlinkSync(link);
    else if (NodeFS.existsSync(link)) throw new Error(`${link} is not a link: nothing switched`);
    else before[name] = null;
    if (before[name] !== null && !owns(before[name]))
      throw new Error(`${link} is another program's: nothing switched`);
  }
  for (const [name, target] of Object.entries(targets)) {
    const fresh = NodePath.join(binDir, `.${name}.new`);
    try {
      NodeFS.rmSync(fresh, { force: true });
      NodeFS.symlinkSync(target, fresh);
      NodeFS.renameSync(fresh, NodePath.join(binDir, name));
    } catch (error) {
      restoreLinks(binDir, before);
      throw error;
    }
  }
  return before;
}

/** Puts links back as switchLinks found them. */
export function restoreLinks(binDir, before) {
  for (const [name, target] of Object.entries(before)) {
    const link = NodePath.join(binDir, name);
    if (target === null) {
      NodeFS.rmSync(link, { force: true });
      continue;
    }
    const fresh = NodePath.join(binDir, `.${name}.old`);
    NodeFS.rmSync(fresh, { force: true });
    NodeFS.symlinkSync(target, fresh);
    NodeFS.renameSync(fresh, link);
  }
}

function run(command, args, timeout, options = {}) {
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    ...options,
  });
  return { code: result.status ?? 1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

/** The version a command answers with, or null when it doesn't run or names none. */
function answers(command) {
  const result = run(command, ["--version"], STEP_MS.version);
  return result.code === 0 ? reported(result.out) : null;
}

/** Takes the agent's newest drivable version when it is newer than what its command answers; false when that failed. */
export function update(agent, { home, npm, proc = "/proc", pause = "" }) {
  const said = (what) => console.log(`${agent.command}: ${what}`);
  const binDir = NodePath.join(home, ".local", "bin");
  // A pause taken while a run goes holds from the next agent on, before anything of it moves (a stop of the unit ends the
  // run itself).
  if (pause && NodeFS.existsSync(pause)) {
    said(`paused (${pause}): left as it is`);
    return true;
  }
  const live = NodePath.join(binDir, agent.command);
  if (!NodeFS.existsSync(live) && !isLink(live)) {
    said("not installed here, left alone");
    return true;
  }
  const installed = answers(live);
  const view = run(npm, ["view", agent.pkg, "dist-tags", "--json"], STEP_MS.view);
  let target = null;
  try {
    target = view.code === 0 ? pick(agent, JSON.parse(view.out)) : null;
  } catch {
    target = null;
  }
  if (target === null) {
    said(
      `no version its tags (${agent.tags.join(", ")}) name that the server can drive; ${installed ?? "what is there"} stays`,
    );
    return view.code === 0 && installed !== null;
  }
  if (installed !== null && !newer(target, installed)) {
    const { moved, declared } = alongside(agent, binDir, live, installed);
    said(
      `${installed}, current (newest: ${target})${moved.length > 0 ? `; ${moved.join(", ")} brought to it` : ""}`,
    );
    // The other commands its package declares are checked too: the main one answering says nothing of them. One it no
    // longer declares keeps the version it had.
    const silent = declared.filter((name) => answers(NodePath.join(binDir, name)) !== installed);
    if (silent.length > 0) said(`${silent.join(", ")} did not answer as ${installed}`);
    return silent.length === 0;
  }
  if (ciJobRunning(proc)) {
    said("a CI job started: left for the next run");
    return true;
  }
  // A new folder, never the live one (a repair can take the version that's linked): installed with scripts off, its
  // signatures checked on that very tree, then its scripts.
  const root = NodePath.join(home, ".local", "lib", "agents");
  NodeFS.mkdirSync(root, { recursive: true });
  const dir = NodeFS.mkdtempSync(NodePath.join(root, `${agent.command}-${target}-`));
  NodeFS.writeFileSync(
    NodePath.join(dir, "package.json"),
    `${JSON.stringify({ private: true })}\n`,
  );
  const steps = [
    [
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--save-exact",
        `${agent.pkg}@${target}`,
      ],
      STEP_MS.install,
    ],
    [["audit", "signatures"], STEP_MS.audit],
    [["rebuild", agent.pkg], STEP_MS.scripts],
  ];
  for (const [args, limit] of steps) {
    const result = run(npm, args, limit, { cwd: dir });
    if (result.code !== 0) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
      said(
        `${target} not taken: npm ${args[0]} failed: ${result.out.trim().split("\n").slice(-3).join(" / ")}`,
      );
      return false;
    }
  }
  const pkgDir = NodePath.join(dir, "node_modules", agent.pkg);
  const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(pkgDir, "package.json"), "utf8"));
  const declared =
    typeof manifest.bin === "string" ? { [agent.command]: manifest.bin } : (manifest.bin ?? {});
  // The agent's own commands only: a release can't take another program's name on the zone's PATH.
  const bins = Object.fromEntries(
    Object.entries(declared).filter(([name]) => agent.commands.includes(name)),
  );
  const main = bins[agent.command];
  if (
    manifest.version !== target ||
    main === undefined ||
    answers(NodePath.join(pkgDir, main)) !== target
  ) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
    said(`${target} not taken: it did not answer as itself`);
    return false;
  }

  const targets = Object.fromEntries(
    Object.entries(bins).map(([name, file]) => [
      name,
      NodePath.relative(binDir, NodePath.join(pkgDir, file)),
    ]),
  );
  let before;
  try {
    before = switchLinks(binDir, targets, (link) => link.includes(`/node_modules/${agent.pkg}/`));
  } catch (error) {
    // A switch that couldn't be undone may have left a link in the new folder: then the folder stays.
    if (!linksInto(binDir, Object.keys(targets), dir))
      NodeFS.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  // Every command switched must answer as the new version, not the main one alone.
  const silent = Object.keys(targets).filter(
    (name) => answers(NodePath.join(binDir, name)) !== target,
  );
  if (silent.length > 0) {
    restoreLinks(binDir, before);
    // Switched back: the folder goes unless a command still runs from it (each try makes a new one).
    if (!linksInto(binDir, agent.commands, dir))
      NodeFS.rmSync(dir, { recursive: true, force: true });
    said(
      `${target} did not answer through ${silent.join(", ")}; back to ${answers(live) ?? "what was there (not answering)"}`,
    );
    return false;
  }
  said(`${installed ?? "not answering"} -> ${target}`);
  prune(agent, binDir, dir, before[agent.command]);
  return true;
}

/**
 * Points the agent's other commands that are links of its own at the package its main command runs, as a switch would
 * have (one left behind by a switch that couldn't be undone, say). Returns the names it moved, and the other commands of
 * the agent's that the package declares and are links here.
 */
function alongside(agent, binDir, live, version) {
  const marker = `${NodePath.sep}node_modules${NodePath.sep}${agent.pkg}${NodePath.sep}`;
  if (!isLink(live)) return { moved: [], declared: [] };
  const runs = NodePath.resolve(binDir, NodeFS.readlinkSync(live));
  const at = runs.indexOf(marker);
  if (at < 0) return { moved: [], declared: [] };
  const pkgDir = runs.slice(0, at + marker.length - 1);
  const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(pkgDir, "package.json"), "utf8"));
  const targets = {};
  const declared = [];
  const bins = typeof manifest.bin === "object" && manifest.bin !== null ? manifest.bin : {};
  for (const [name, file] of Object.entries(bins)) {
    const link = NodePath.join(binDir, name);
    if (name === agent.command || !agent.commands.includes(name) || !isLink(link)) continue;
    declared.push(name);
    const wanted = NodePath.relative(binDir, NodePath.join(pkgDir, file));
    if (NodeFS.readlinkSync(link) !== wanted) targets[name] = wanted;
  }
  if (Object.keys(targets).length === 0) return { moved: [], declared };
  const before = switchLinks(binDir, targets, (link) =>
    link.includes(`/node_modules/${agent.pkg}/`),
  );
  if (Object.keys(targets).some((name) => answers(NodePath.join(binDir, name)) !== version)) {
    restoreLinks(binDir, before);
    throw new Error(
      `${Object.keys(targets).join(", ")} did not answer as ${version} there: left as they were`,
    );
  }
  return { moved: Object.keys(targets), declared };
}

/** Keeps this agent's newest folder, the one its main link left, and any a command of its runs from; older ones go. */
function prune(agent, binDir, keep, previousLink) {
  const root = NodePath.dirname(keep);
  const previous = previousLink ? NodePath.resolve(binDir, previousLink) : "";
  for (const name of NodeFS.readdirSync(root)) {
    const dir = NodePath.join(root, name);
    if (
      !name.startsWith(`${agent.command}-`) ||
      dir === keep ||
      previous.startsWith(`${dir}${NodePath.sep}`) ||
      linksInto(binDir, agent.commands, dir)
    )
      continue;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether any of the named links in binDir points into dir. */
function linksInto(binDir, names, dir) {
  return names.some((name) => {
    const link = NodePath.join(binDir, name);
    return (
      isLink(link) &&
      NodePath.resolve(binDir, NodeFS.readlinkSync(link)).startsWith(`${dir}${NodePath.sep}`)
    );
  });
}

function isLink(path) {
  try {
    return NodeFS.lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Marks a run by invz-agents.service, the only way it runs: confined, one at a time (systemd starts a unit once). */
export const BY_ITS_UNIT = "INVZ_AGENTS_UNIT";
/** Names the zone's pause file (root's): while it is there, a run updates nothing, however it was started. */
export const PAUSED = "INVZ_AGENTS_PAUSED";

function main() {
  if (process.env[BY_ITS_UNIT] !== "1") {
    // Run alone it would have neither the unit's confinement (no loopback, behind the zone's egress rule) nor its
    // one-at-a-time start: a run beside the timer's could prune that run's folder in the making.
    console.log("runs by its unit only, by hand too: systemctl start invz-<zone>-agents.service");
    return 2;
  }
  const pause = process.env[PAUSED] ?? "";
  if (pause && NodeFS.existsSync(pause)) {
    console.log(`paused (${pause}): nothing updated`);
    return 0;
  }
  const home = NodeOS.homedir();
  const npm = NodePath.join(NodePath.dirname(process.execPath), "npm");
  if (ciJobRunning()) {
    console.log("a CI job runs on this machine: nothing updated, the next run will");
    return 0;
  }
  let failed = 0;
  for (const agent of AGENTS) {
    try {
      if (!update(agent, { home, npm, pause })) failed++;
    } catch (error) {
      console.log(`${agent.command}: ${error instanceof Error ? error.message : String(error)}`);
      failed++;
    }
  }
  return failed === 0 ? 0 : 1;
}

if (
  process.argv[1] &&
  NodeURL.pathToFileURL(NodePath.resolve(process.argv[1])).href === import.meta.url
) {
  process.exitCode = main();
}
