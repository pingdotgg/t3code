// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- host-side automation over plain processes and files.
/** Runs one experiment: takes the phones, warms them up, alternates the arms and puts everything back. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { SEPARATE_APP_ID, type Build } from "./build.ts";
import type { Host } from "./hosts.ts";
import type { Phone } from "./phones.ts";
import type { RecorderRequest } from "./recorder/request.ts";
import { analyze, type Plan, type Run } from "./report.ts";
import { parseEvents, readSample, type Sample } from "./samples.ts";
import { acquireLock, log, sleep, wait } from "./system.ts";

export const SCENARIOS = {
  cold: { metric: "allCurrentVisible", returns: 0 },
  expired: { metric: "allCurrentVisible", returns: 0 },
  thread: { metric: "threadCurrentVisible", returns: 0 },
  resume: { metric: "allCurrent", returns: 3 },
} as const;
export type Scenario = keyof typeof SCENARIOS;

export interface RunOptions {
  readonly plan: Plan;
  readonly scenario: Scenario;
  readonly builds: readonly [Build, Build];
  readonly phones: ReadonlyArray<Phone>;
  /** Null measures the machines the phone is signed in to. */
  readonly hosts: ReadonlyArray<Host> | null;
  /** How many of `hosts`, from the end, go silent after pairing. */
  readonly offline: number;
  /** The thread to open, as `<environment>/<thread>`. */
  readonly thread: string | null;
  readonly holdSeconds: number;
  readonly awaySeconds: number;
  readonly maxCelsius: number;
  /** How many machines may run another version than the rest. Their config is not checked. */
  readonly oldHosts: number;
  /** Goes on when hosts run different versions or keep resending their config. */
  readonly allowSkew: boolean;
  readonly directory: string;
}

const WARM_UPS = 2;
const MAX_INVALID_PAIRS = 3;

/** What only this phone knows: which machines it has, and which app is on it. */
interface PhoneState {
  installed: string | null;
  savedMachines: number;
  reachable: number;
  runs: number;
  lastExpiredAt: number;
}

export async function runExperiment(options: RunOptions) {
  const { plan, scenario, builds, phones, hosts, directory } = options;
  const runs: Run[] = [];
  const decided = new Set<string>();
  const notes: string[] = [];
  /** Why each invalid pair was thrown away. */
  const discarded: string[] = [];

  /** Looks at a model's pairs each time there are enough new ones, and stops it once it is clear. */
  const look = (model: string) => {
    const [group] = analyze(
      plan,
      runs.filter((run) => run.model === model),
    );
    const pairs = group?.answer?.pairs ?? 0;
    const due = plan.looks.filter((each) => each <= pairs).length;
    if (group?.answer == null || due <= (looked.get(model) ?? 0)) return;
    looked.set(model, due);
    const { verdict, difference, low, high } = group.answer;
    log(
      `${model}: ${pairs} pairs, B - A ${Math.round(difference)} ms (${Math.round(low)} to ${Math.round(high)}): ${verdict}`,
    );
    if (verdict !== "not enough evidence" || due === plan.looks.length) decided.add(model);
  };
  const looked = new Map<string, number>();

  const measure = async (phone: Phone, place: number) => {
    const state: PhoneState = {
      installed: null,
      savedMachines: 0,
      reachable: 0,
      runs: 0,
      lastExpiredAt: 0,
    };
    const appIds = [...new Set(builds.map((build) => build.app.appId))];
    const appId = appIds[0]!;
    const folder = NodePath.join(directory, phone.id);
    NodeFS.mkdirSync(folder, { recursive: true });

    const install = async (build: Build) => {
      if (state.installed === build.app.file) return false;
      await phone.install(build.app);
      state.installed = build.app.file;
      return true;
    };

    /** Starts the app once and returns its recording's sample. */
    const start = async (build: Build, name: string, pair: ReadonlyArray<string> | null = null) => {
      // A launch that changes the saved machines measures nothing.
      const warmUp = pair !== null;
      const pause = pair?.length === 0 ? sleep : wait;
      const returns = warmUp ? 0 : SCENARIOS[scenario].returns;
      const expire = scenario === "expired" && !warmUp;
      const [environmentId, threadId] = (warmUp ? null : options.thread)?.split("/") ?? [];
      const run = `${String(++state.runs).padStart(3, "0")}-${name}-${Date.now()}`;
      const request: RecorderRequest = {
        run,
        bundle: build.bundle,
        variant: build.arm.variant,
        machines: pair?.length ?? state.reachable,
        // A slow phone needs over 5 s to pair each machine, and it slows down as the list grows.
        holdSeconds: warmUp ? 60 + 20 * (hosts ?? []).length : options.holdSeconds,
        expire,
        dropOnReturn: returns > 0,
        thread: threadId?.slice(0, 8) ?? null,
        forget: pair !== null,
        pair: pair ?? [],
      };
      if (expire && hosts === null) {
        // T3 Connect's session token lasts a minute, so a launch sooner than that still has one.
        await wait(Math.max(0, state.lastExpiredAt + 65_000 - Date.now()));
        state.lastExpiredAt = Date.now();
      }
      await phone.check();
      await phone.write(appId, "request.json", JSON.stringify(request));
      await phone.launch(
        appId,
        threadId === undefined ? undefined : `t3code-dev://threads/${environmentId}/${threadId}`,
      );
      const finished = async (window: number) => {
        const limit = Date.now() + (request.holdSeconds + 20) * 1_000;
        while (Date.now() < limit) {
          // Each look runs a command on the phone, so there are few of them.
          await pause(phone.platform === "ios-simulator" ? 300 : 2_000);
          if (await phone.read(appId, `${run}/done-${window}`)) return true;
        }
        return false;
      };
      let complete = await finished(0);
      for (let window = 1; window <= returns && complete; window++) {
        await phone.leave();
        await wait(options.awaySeconds * 1_000);
        await phone.comeBack(appId);
        complete = await finished(window);
      }
      const native = await phone.read(appId, `${run}/native.jsonl`);
      const js = await phone.read(appId, `${run}/js.jsonl`);
      await phone.leave();
      // The app saves what it received once it is in the background, and the next start ends it.
      await pause(3_000);
      const expected = {
        request,
        bundle: build.app.bundles[build.bundle]!,
        shell: build.app.shell,
        savedMachines: state.savedMachines,
        returns,
      };
      const sample = readSample({ native: parseEvents(native), js: parseEvents(js) }, expected);
      const saved = NodePath.join(folder, run);
      NodeFS.mkdirSync(saved);
      NodeFS.writeFileSync(NodePath.join(saved, "native.jsonl"), native ?? "");
      NodeFS.writeFileSync(NodePath.join(saved, "js.jsonl"), js ?? "");
      return { sample, saved, expected, js: parseEvents(js) };
    };

    /** Machines on another version than most. */
    const oldMachines = ({ versions }: Sample) => {
      const byVersion = Map.groupBy(Object.entries(versions), ([, version]) => version);
      const groups = [...byVersion.values()].toSorted((left, right) => right.length - left.length);
      return groups.slice(1).flatMap((group) => group.map(([environmentId]) => environmentId));
    };
    const skewProblem = (sample: Sample) => {
      if (options.allowSkew) return null;
      const old = oldMachines(sample);
      if (old.length > options.oldHosts)
        return `The machines run different T3 versions: ${[...new Set(Object.values(sample.versions))].join(", ")}.`;
      const isChecked = (environmentId: string) => !old.includes(environmentId);
      const missed = sample.missedBy.filter(isChecked).length;
      const checked = missed + sample.hitBy.filter(isChecked).length;
      // Machines change their own config now and then. From another commit, nearly all of them miss.
      return missed > checked / 3
        ? `${missed} of ${checked} machines resent their whole config.`
        : null;
    };

    /** Invalid warm-ups stop the experiment: what breaks them breaks every run. */
    const warmUp = async (build: Build, count: number) => {
      for (let round = 0; round < count; round++) {
        const { sample } = await start(build, `warm-${build.arm.name}`);
        if (sample.problems.length > 0)
          throw new Error(`The warm-up launch is invalid: ${sample.problems.join("; ")}.`);
        state.savedMachines ||= sample.machines;
        if (hosts === null) state.reachable = Math.max(state.reachable, sample.reached);
        if (sample.reached === 0) throw new Error("No machine answered during the warm-up.");
        const skew = round === WARM_UPS - 1 ? skewProblem(sample) : null;
        if (skew !== null)
          throw new Error(
            `After ${WARM_UPS} warm-up launches of ${build.arm.name.toUpperCase()}: ${skew} The app and the machines may be from different commits. Pass --old-hosts when a few are old on purpose, or --allow-skew to measure it anyway.`,
          );
      }
    };

    const coolDown = async () => {
      for (let minutes = 0; ; minutes++) {
        const celsius = await phone.temperature();
        if (celsius === null || celsius <= options.maxCelsius) return celsius;
        if (minutes === 15)
          throw new Error(`${phone.id} is still at ${celsius} °C after 15 minutes.`);
        log(`${phone.id}: ${celsius} °C, waiting for ${options.maxCelsius}`);
        await wait(60_000);
      }
    };

    let before: string | null = null;
    let touched = false;
    let had = false;
    try {
      had = await phone.hasApp(appId);
      if (had && appId === SEPARATE_APP_ID) {
        // Only these experiments install it, so one that crashed left it behind.
        await phone.uninstall(appId);
        had = false;
      }
      if (hosts !== null && had)
        throw new Error(
          `${appId} is already on ${phone.id}. Runs with --hosts remove the app at the end, so they never touch one that was there.`,
        );
      if (hosts === null && !had)
        throw new Error(
          `T3 Code Dev is not on ${phone.id}. Sign in to it once and let it load every machine, or use --hosts.`,
        );
      await phone.prepare();
      await phone.check();
      if (had) before = await phone.backUp(appId, folder);
      touched = true;
      await install(builds[0]);
      if (hosts !== null) {
        const links = await Promise.all(
          hosts.map(async (host) => host.pairUrl(await phone.reach(host.port))),
        );
        const { js, sample } = await start(builds[0], "pair", links);
        const paired = js.filter((event) => event.e === "paired");
        const failed = paired.find((event) => event.ok !== true);
        if (paired.length !== hosts.length || failed !== undefined)
          throw new Error(
            `Paired ${paired.filter((event) => event.ok).length} of ${hosts.length} machines: ${String(failed?.error ?? sample.problems.join("; "))}`,
          );
        state.savedMachines = hosts.length;
        state.reachable = hosts.length - options.offline;
        await pairedEverywhere(phone.id);
      }
      for (const build of builds) {
        await install(build);
        await warmUp(build, WARM_UPS);
      }

      let invalid = 0;
      let previous: Build = builds[1];
      for (let pair = 1; !decided.has(phone.model); pair++) {
        const celsius = await coolDown();
        // A B, B A, A B: neither arm is always first, and phones start with different ones.
        const order = (pair + place) % 2 === 1 ? builds : [builds[1], builds[0]];
        const mine: Run[] = [];
        const records: string[] = [];
        for (const build of order) {
          const installed = await install(build);
          // Both versions use the same saved data, and one may not read what the other wrote. A user
          // pays for that once, after an update, so an extra launch takes it out of the measurement.
          // A return is measured after its launch, which does the same.
          const settle = installed || (previous !== build && SCENARIOS[scenario].returns === 0);
          previous = build;
          const settled = settle ? (await start(build, `settle-${build.arm.name}`)).sample : null;
          if (settled !== null && settled.problems.length > 0) {
            log(`${phone.id}: pair ${pair} is invalid: ${settled.problems.join("; ")}`);
            discarded.push(settled.problems.join("; "));
            break;
          }
          const { sample, saved, expected } = await start(build, build.arm.name);
          const problems = [
            ...sample.problems,
            ...[skewProblem(sample)].filter((problem) => problem !== null),
          ];
          const entry = { arm: build.arm.name, pair, phone: phone.id, model: phone.model, celsius };
          const record = NodePath.join(saved, "run.json");
          NodeFS.writeFileSync(record, JSON.stringify({ ...entry, expected, problems }));
          records.push(record);
          if (problems.length > 0) {
            log(`${phone.id}: pair ${pair} is invalid: ${problems.join("; ")}`);
            discarded.push(problems.join("; "));
            break;
          }
          mine.push({ ...entry, sample });
        }
        if (mine.length < 2) {
          invalid += 1;
          if (invalid === MAX_INVALID_PAIRS)
            throw new Error(`${phone.id}: ${invalid} pairs were invalid. See ${folder}.`);
          continue;
        }
        const { times } = mine[0]!.sample;
        if (!(plan.metric in times))
          throw new Error(
            `There is no time "${plan.metric}" here. Use --metric with one of ${Object.keys(times).join(", ")}.`,
          );
        if (decided.has(phone.model)) {
          // Another phone settled it meanwhile, and the answer holds for the pairs it had.
          for (const file of records) NodeFS.rmSync(file);
          break;
        }
        runs.push(...mine);
        log(
          `${phone.id}: pair ${pair}, ${plan.metric} ${mine
            .toSorted((left, right) => left.arm.localeCompare(right.arm))
            .map(
              (run) =>
                `${run.arm.toUpperCase()} ${Math.round(run.sample.times[plan.metric] ?? NaN)}`,
            )
            .join(", ")}`,
        );
        look(phone.model);
      }
    } finally {
      // Each step alone, so one that fails does not stop the rest.
      const undo = async (what: string, run: () => Promise<void>) => {
        await run().catch((error: unknown) => {
          notes.push(`${phone.id}: could not ${what}: ${String(error)}`);
        });
      };
      if (touched && hosts !== null) {
        // iOS keeps an app's keychain, and so its machines, when the app is removed.
        const installed = builds.find((build) => build.app.file === state.installed);
        if (phone.platform !== "android" && installed !== undefined)
          await undo("forget the test machines", async () => {
            const { js } = await start(installed, "forget", []);
            if (!js.some((event) => event.e === "done")) throw new Error("the app did not answer");
          });
        await undo("remove the test app", () => phone.uninstall(appId));
      }
      if (touched && hosts === null) {
        await undo("remove the recordings", () => phone.remove(appId));
        if (before === null)
          notes.push(
            `${phone.id}: still has the test build of T3 Code Dev. Its data and sign-in are untouched.`,
          );
        else {
          const file = before;
          await undo(`reinstall the earlier app, kept as ${file}`, async () => {
            await phone.install({ file, appId });
            NodeFS.rmSync(file, { recursive: true });
          });
        }
      }
      await undo("restore the screen settings", phone.restore);
      locks.get(phone.id)!();
    }
  };

  // Machines go silent for all phones at once, so they wait for the last one to have paired.
  const waiting = new Set(phones.map((phone) => phone.id));
  const paired = Promise.withResolvers<void>();
  const pairedEverywhere = (id: string) => {
    waiting.delete(id);
    if (waiting.size === 0) {
      for (const host of hosts?.slice(hosts.length - options.offline) ?? []) host.setSilent(true);
      paired.resolve();
    }
    return paired.promise;
  };

  // All of them first, and in one order, so two runs can never wait for each other.
  const locks = new Map<string, () => void>();
  for (const { id } of phones.toSorted((left, right) => left.id.localeCompare(right.id))) {
    const owner = `pid ${NodeProcess.pid}, ${plan.scenario}, since ${new Date().toISOString()}`;
    locks.set(id, await acquireLock(`phone-${id}`, owner));
  }

  const results = await Promise.allSettled(
    phones.map((phone, place) =>
      measure(phone, place).catch((error: unknown) => {
        // The other phones must not wait for one that failed.
        void pairedEverywhere(phone.id);
        throw error;
      }),
    ),
  );
  const errors = results.flatMap((result) =>
    result.status === "rejected"
      ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
      : [],
  );
  return { runs, discarded, notes, errors };
}
