#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- host-side automation over plain processes and files.
/** Compares two versions of the mobile app on real phones. See mobile-experiment/README.md. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";

import { build, resolveArm, type Build, type Target } from "./mobile-experiment/build.ts";
import { startHosts } from "./mobile-experiment/hosts.ts";
import { connect, lanAddress } from "./mobile-experiment/phones.ts";
import { analyze, markdown, type Plan, type Run } from "./mobile-experiment/report.ts";
import { SCENARIOS, runExperiment, type Scenario } from "./mobile-experiment/run.ts";
import { parseEvents, readSample, type Expected } from "./mobile-experiment/samples.ts";
import { planLooks } from "./mobile-experiment/stats.ts";
import { REPO, git, interrupt, log } from "./mobile-experiment/system.ts";

const USAGE = `Usage: vp run mobile:experiment <command> [options]
Compares the speed of two versions of the mobile app on a phone.

Commands
  run                 Build both versions, measure them, print the result and restore the phones
  build               Build both versions only. Needs --a, --b and --target
  hosts               Start test machines and print pairing links for this network. Ctrl-C stops them
  report <directory>  Print the result of a finished experiment again

Versions and phones
  --a <ref> --b <ref>   Baseline (A) and change (B). "." is the working tree.
                        "<ref>:<variant>" sets globalThis.__t3Experiment.variant
  --device <id>         Phone or booted simulator. Repeat for more phones of the same platform
  --scenario <name>     ${Object.keys(SCENARIOS).join(", ")}. Default: cold
  --builds <directory>  For "run": use builds saved by "build --out"

Build only
  --target <target>     android, ios or ios-simulator
  --out <directory>     Save the builds here for "run --builds"
  --abi <name>          Android ABI. Use armeabi-v7a for 32-bit phones. Default: arm64-v8a
  Add --hosts 1 if the run will use --hosts.

Test machines. Without --hosts, "run" uses the machines the phone is signed in to
  --hosts <n>           Start n temporary machines with sample data. "run" then uses a separate
                        app and removes it at the end
  --hosts-ref <ref>     Commit the machines run. Default: A for "run", HEAD for "hosts"
  --threads <n>         Threads per machine. Default: 40
  --delay <ms,ms,...>   Added round-trip delay per machine. The last value applies to the rest
  --offline <n>         For "run": the last n machines stop responding after pairing

Measurement
  --metric <name>       Time that decides the result. Default: allCurrentVisible (cold, expired),
                        threadCurrentVisible (thread), allCurrent (resume)
  --worthwhile <ms>     Smallest difference that matters. Default: 50
  --max-pairs <n>       Stop after n valid pairs. Minimum 8. Default: 24
  --hold <s>            Maximum wait per launch or return. Default: 30
  --away <s>            Time in the background before each return. Default: 5
  --max-temp <°C>       Wait until the battery cools to this temperature. Default: 38
  --thread <environment>/<thread>
                        Thread to open in "thread". Default with --hosts: a long thread

Version and config checks
  --old-hosts <n>       Allow up to n machines on a different T3 version from the majority.
                        Their config is not checked. Default: 0
  --allow-skew          Disable the version and config checks`;

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    a: { type: "string" },
    abi: { type: "string", multiple: true, default: ["arm64-v8a"] },
    "allow-skew": { type: "boolean", default: false },
    away: { type: "string", default: "5" },
    b: { type: "string" },
    builds: { type: "string" },
    delay: { type: "string", default: "0" },
    device: { type: "string", multiple: true, default: [] },
    hold: { type: "string", default: "30" },
    hosts: { type: "string" },
    "hosts-ref": { type: "string" },
    "max-pairs": { type: "string", default: "24" },
    "max-temp": { type: "string", default: "38" },
    metric: { type: "string" },
    offline: { type: "string", default: "0" },
    "old-hosts": { type: "string", default: "0" },
    out: { type: "string" },
    scenario: { type: "string", default: "cold" },
    target: { type: "string" },
    thread: { type: "string" },
    threads: { type: "string", default: "40" },
    worthwhile: { type: "string", default: "50" },
  },
});

/** A whole number of at least `least`, so a typing mistake fails before anything is built. */
function number(name: keyof typeof values, least: number): number {
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value < least)
    throw new Error(`--${name} must be a whole number of at least ${least}.`);
  return value;
}

function delays(): number[] {
  const list = values.delay.split(",").map(Number);
  if (!list.every((delay) => Number.isFinite(delay) && delay >= 0))
    throw new Error("--delay is a list of ms, such as 40,40,200.");
  return list;
}

async function buildArms(target: Target, abis: ReadonlyArray<string>, separate: boolean) {
  if (values.a === undefined || values.b === undefined) throw new Error("Name both --a and --b.");
  const arms = [await resolveArm("a", values.a), await resolveArm("b", values.b)];
  return (await build(arms, { target, abis, separate })) as [Build, Build];
}

const readJson = <A>(...path: string[]) =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(...path), "utf8")) as A;

function loadBuilds(directory: string): [Build, Build] {
  const builds = readJson<[Build, Build]>(directory, "builds.json");
  return builds.map((each) => ({
    ...each,
    app: { ...each.app, file: NodePath.resolve(directory, each.app.file) },
  })) as [Build, Build];
}

async function buildOnly() {
  const { target, out } = values;
  if (target !== "android" && target !== "ios" && target !== "ios-simulator")
    throw new Error("Name a --target: android, ios or ios-simulator.");
  const builds = await buildArms(target, values.abi, values.hosts !== undefined);
  if (out === undefined) {
    for (const each of builds) log(`${each.arm.name.toUpperCase()}: ${each.app.file}`);
    return;
  }
  NodeFS.mkdirSync(out, { recursive: true });
  const moved = builds.map((each) => {
    const name = `${each.app.shell}-${NodePath.basename(each.app.file)}`;
    // A file left from an earlier copy would break the signature.
    NodeFS.rmSync(NodePath.join(out, name), { recursive: true, force: true });
    NodeFS.cpSync(each.app.file, NodePath.join(out, name), { recursive: true });
    return { ...each, app: { ...each.app, file: name } };
  });
  NodeFS.writeFileSync(NodePath.join(out, "builds.json"), JSON.stringify(moved, null, 2));
  log(`Saved in ${out}. Use it with: run --builds ${out}`);
}

const hostOptions = (commit: string, lan: boolean) => ({
  commit,
  lan,
  count: number("hosts", 1),
  threads: number("threads", 1),
  delays: delays(),
});

async function run() {
  const scenario = values.scenario as Scenario;
  if (!Object.hasOwn(SCENARIOS, scenario))
    throw new Error(`--scenario is one of ${Object.keys(SCENARIOS).join(", ")}.`);
  const withHosts = values.hosts !== undefined;
  const offline = number("offline", 0);
  if (offline > 0 && (!withHosts || offline >= number("hosts", 1)))
    throw new Error("--offline needs --hosts, and must leave one machine on.");
  if (scenario === "thread" && values.thread === undefined && !withHosts)
    throw new Error("Name the thread to open with --thread, or use --hosts.");
  if (values.thread !== undefined && !/^[^/]+\/[^/]+$/u.test(values.thread))
    throw new Error("--thread is <environment>/<thread>.");
  // Everything typed is checked before the long builds.
  if (withHosts) hostOptions("", false);
  const looks = planLooks(number("max-pairs", 8));
  number("old-hosts", 0);
  const settings = {
    worthwhile: number("worthwhile", 0),
    holdSeconds: number("hold", 5),
    awaySeconds: number("away", 1),
    maxCelsius: number("max-temp", 20),
  };

  const phones = await connect(values.device);
  const { platform } = phones[0]!;
  const abis = [...new Set(phones.flatMap((phone) => phone.abi ?? []))];
  const builds =
    values.builds === undefined
      ? await buildArms(platform, abis, withHosts)
      : loadBuilds(values.builds);
  if (builds[0].app.target !== platform)
    throw new Error(`These builds are for ${builds[0].app.target}, not ${platform}.`);
  const [a, b] = builds.map(({ arm }) => `${arm.spec} (${arm.commit.slice(0, 9)})`) as [
    string,
    string,
  ];
  const plan: Plan = {
    a,
    b,
    scenario: `${scenario}${withHosts ? `, ${values.hosts} test machines` : ""}`,
    metric: values.metric ?? SCENARIOS[scenario].metric,
    worthwhile: settings.worthwhile,
    looks,
  };
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-").slice(0, 19);
  const parent = NodePath.join(REPO, ".t3/mobile-experiment");
  NodeFS.mkdirSync(parent, { recursive: true });
  const directory = NodeFS.mkdtempSync(NodePath.join(parent, `${stamp}-${scenario}-`));
  NodeFS.writeFileSync(NodePath.join(directory, "plan.json"), JSON.stringify(plan, null, 2));

  const ref = values["hosts-ref"];
  const machines = withHosts
    ? await startHosts(
        hostOptions(
          ref === undefined ? builds[0].arm.commit : await git("rev-parse", `${ref}^{commit}`),
          platform === "ios",
        ),
      )
    : null;
  try {
    const first = machines?.hosts[0];
    const thread =
      values.thread ?? (first === undefined ? null : `${first.environmentId}/${first.thread}`);
    const result = await runExperiment({
      ...settings,
      plan,
      scenario,
      builds,
      phones,
      hosts: machines?.hosts ?? null,
      offline,
      thread: scenario === "thread" ? thread : null,
      oldHosts: number("old-hosts", 0),
      allowSkew: values["allow-skew"],
      directory,
    });
    NodeFS.writeFileSync(NodePath.join(directory, "errors.json"), JSON.stringify(result.errors));
    for (const note of result.notes) log(note);
    print(directory, plan, result.runs, result.discarded, result.errors);
  } finally {
    await machines?.stop();
  }
}

function print(
  directory: string,
  plan: Plan,
  runs: ReadonlyArray<Run>,
  discarded: ReadonlyArray<string>,
  errors: ReadonlyArray<string>,
) {
  const groups = analyze(plan, runs);
  const text = markdown(plan, groups, discarded, errors);
  NodeFS.writeFileSync(NodePath.join(directory, "report.md"), text);
  NodeFS.writeFileSync(
    NodePath.join(directory, "report.json"),
    JSON.stringify(
      groups.map(({ runs: _, ...group }) => group),
      null,
      2,
    ),
  );
  NodeProcess.stdout.write(`${text}\nRecordings: ${directory}\n`);
  if (errors.length > 0) throw new Error(`INVALID: ${errors.join("\n")}`);
}

function reportAgain(directory: string) {
  const runs: Run[] = [];
  const invalid: string[] = [];
  for (const path of NodeFS.globSync("*/*/run.json", { cwd: directory }).toSorted()) {
    const folder = NodePath.join(directory, NodePath.dirname(path));
    const saved = readJson<Omit<Run, "sample"> & { expected: Expected; problems: string[] }>(
      folder,
      "run.json",
    );
    const read = (name: string) =>
      parseEvents(NodeFS.readFileSync(NodePath.join(folder, name), "utf8"));
    const recording = { native: read("native.jsonl"), js: read("js.jsonl") };
    const sample = readSample(recording, saved.expected);
    const problems = new Set([...saved.problems, ...sample.problems]);
    if (problems.size > 0) invalid.push([...problems].join("; "));
    else runs.push({ ...saved, sample });
  }
  // A run that was killed never got to write this.
  const errors = NodeFS.existsSync(NodePath.join(directory, "errors.json"))
    ? readJson<string[]>(directory, "errors.json")
    : ["The experiment did not finish."];
  print(directory, readJson<Plan>(directory, "plan.json"), runs, invalid, errors);
}

async function hosts() {
  const ref = values["hosts-ref"] ?? "HEAD";
  const machines = await startHosts(hostOptions(await git("rev-parse", `${ref}^{commit}`), true));
  try {
    for (const host of machines.hosts)
      NodeProcess.stdout.write(`${await host.pairUrl(`http://${lanAddress()}:${host.port}`)}\n`);
    log("Press Ctrl-C to stop them and delete their data.");
    await interrupt.promise.catch(() => {});
  } finally {
    await machines.stop();
  }
}

async function main() {
  const [command, directory] = positionals;
  // The first Ctrl-C ends the current wait, and the phones are put back on the way out.
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => interrupt.reject(new Error("Stopped.")));
  if (command === "run") await run();
  else if (command === "build") await buildOnly();
  else if (command === "hosts") await hosts();
  else if (command === "report" && directory !== undefined)
    reportAgain(NodePath.resolve(directory));
  else throw new Error(USAGE);
}

main().then(
  () => NodeProcess.exit(0),
  (error: unknown) => {
    log(error instanceof Error ? error.message : String(error));
    NodeProcess.exit(1);
  },
);
