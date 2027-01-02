/** Reads one run's recording: its times, and every reason not to trust it. */
import type { RecorderRequest } from "./recorder/request.ts";
import { median } from "./stats.ts";

export type Event = Readonly<Record<string, unknown>> & { readonly e: string; readonly t: number };

export interface Recording {
  readonly native: ReadonlyArray<Event>;
  readonly js: ReadonlyArray<Event>;
}

/** What the runner asked for, which the recording must match. */
export interface Expected {
  readonly request: RecorderRequest;
  readonly bundle: string;
  readonly shell: string;
  /** Saved machines, including ones that are off. 0 while that is still unknown. */
  readonly savedMachines: number;
  /** Returns to the app after the launch. 0 measures the launch itself. */
  readonly returns: number;
}

export interface Sample {
  /** Ms from the start of the process, or from the return. One that never came holds the whole wait. */
  readonly times: Readonly<Record<string, number>>;
  /** Times that never came. */
  readonly missing: ReadonlyArray<string>;
  readonly machines: number;
  readonly reached: number;
  readonly configHits: number;
  readonly configMisses: number;
  /** Which machines hit and missed, where the recording can tell. */
  readonly hitBy: ReadonlyArray<string>;
  readonly missedBy: ReadonlyArray<string>;
  readonly requests: number;
  readonly sockets: number;
  readonly kilobytes: number;
  readonly versions: Readonly<Record<string, string>>;
  /** Any of these makes the run invalid. */
  readonly problems: ReadonlyArray<string>;
}

const num = (value: unknown) => value as number;
const str = (value: unknown) => String(value);
const named = (name: string) => (event: Event) => event.e === name;

/** One line of JSON each. A process can stop in the middle of a line. */
export const parseEvents = (text: string | null): Event[] =>
  (text ?? "")
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Event];
      } catch {
        return [];
      }
    })
    .toSorted((left, right) => left.t - right.t);

/** The times of one wait, which starts at `from` and ends when the recorder stopped at `until`. */
function readWindow(
  { native, js }: Recording,
  from: number,
  until: number,
  machines: number,
  thread: string | null,
  /** Only a launch has a first frame. */
  launch: boolean,
) {
  const inside = [...native, ...js].filter((event) => event.t >= from && event.t <= until);
  const first = (match: (event: Event) => boolean) => {
    const event = inside.filter(match).toSorted((left, right) => left.t - right.t)[0];
    return event === undefined ? null : event.t - from;
  };
  const firsts = (match: (event: Event) => boolean) => {
    const byMachine = new Map<string, number>();
    for (const event of inside)
      if (match(event) && !byMachine.has(str(event.env)))
        byMachine.set(str(event.env), event.t - from);
    return [...byMachine.values()].toSorted((left, right) => left - right);
  };
  const live = firsts((event) => event.e === "shell" && event.status === "live");
  const connected = firsts((event) => event.e === "conn" && event.phase === "connected");
  const half = Math.ceil(machines / 2) - 1;
  const later = (left: number | null | undefined, right: number | null) =>
    left === null || left === undefined || right === null ? null : Math.max(left, right);
  const frame = first(named("firstFrame"));
  const threadFresh = first(
    (event) => event.e === "thread" && event.fresh === true && event.thread === thread,
  );
  const found: Record<string, number | null | undefined> = {
    halfCurrent: live[half],
    allCurrent: live[machines - 1],
    halfConnected: connected[half],
    allConnected: connected[machines - 1],
    ...(launch
      ? {
          firstFrame: frame,
          rowsLaidOut: first(named("rows")),
          allCurrentVisible: later(live[machines - 1], frame),
        }
      : {}),
    ...(thread === null
      ? {}
      : {
          threadShown: first(
            (event) => event.e === "thread" && event.shown === true && event.thread === thread,
          ),
          threadCurrent: threadFresh,
          ...(launch ? { threadCurrentVisible: later(threadFresh, frame) } : {}),
        }),
  };
  return { found, reached: live.length };
}

/** A machine resends its whole config when the phone's cached one does not match. */
function countConfigs(js: ReadonlyArray<Event>) {
  const requests = new Set(
    js
      .filter((event) => event.e === "ws:request" && event.tag === "subscribeServerConfig")
      .map((event) => `${event.s}:${event.id}`),
  );
  const origins = new Map(js.filter(named("ws:open")).map((event) => [event.s, event.origin]));
  const routes = new Map(js.filter(named("route")).map((event) => [event.origin, str(event.env)]));
  const seen = new Set<unknown>();
  const hitBy: string[] = [];
  const missedBy: string[] = [];
  for (const event of js) {
    if (event.e !== "ws:frame" || seen.has(event.s) || !requests.has(`${event.s}:${event.id}`))
      continue;
    seen.add(event.s);
    const machine = routes.get(origins.get(event.s)) ?? "unknown";
    const hit = "snapshotUnchanged" in ((event.kinds ?? {}) as object);
    (hit ? hitBy : missedBy).push(machine);
  }
  return { hitBy, missedBy };
}

export function readSample(recording: Recording, expected: Expected): Sample {
  const { native, js } = recording;
  const { request, returns } = expected;
  const problems: string[] = [];
  const starts = native.filter(named("process"));
  const start = starts[0];
  const identity = js.find(named("bundle"));
  const done = js.filter(named("done"));
  if (start === undefined) problems.push("no native recording");
  if (starts.length > 1) problems.push("the app restarted during the run");
  if (identity === undefined) problems.push("no JS recording");
  else if (identity.id !== expected.bundle || identity.variant !== request.variant)
    problems.push("the phone ran another bundle than asked");
  if (start !== undefined && start.shell !== expected.shell)
    problems.push("another build is installed");
  if (start?.prewarmed === true) problems.push("iOS started the app before the launch");
  if (num(start?.thermal ?? 0) > 1) problems.push("the phone is throttling");
  if (start?.lowPower === true) problems.push("Low Power Mode is on");
  if (done.length !== returns + 1)
    problems.push(`${done.length} of ${returns + 1} recordings are complete`);
  const machines = js.filter(named("machine")).length;
  if (expected.savedMachines > 0 && machines !== expected.savedMachines)
    problems.push(`${machines} saved machines instead of ${expected.savedMachines}`);
  if (request.expire && !js.some(named("expired"))) problems.push("no credentials were expired");

  if (request.thread !== null && !js.some((e) => e.e === "thread" && e.thread === request.thread))
    problems.push("the link did not open the thread");

  // What the user waits from: the process, or each return.
  const drops = js.filter(named("dropped"));
  if (returns > 0 && drops.some((event) => num(event.count) === 0))
    problems.push("there was no connection to drop");
  const windows =
    returns === 0
      ? [{ from: start?.t ?? 0, until: done[0]?.t ?? 0 }]
      : drops.map((drop, index) => ({
          from:
            native.findLast((event) => event.state === "willEnterForeground" && event.t <= drop.t)
              ?.t ?? drop.t,
          until: done[index + 1]?.t ?? 0,
        }));
  for (const { from, until } of windows) {
    const active = native.find(
      (event) => event.state === "didBecomeActive" && event.t >= from - 50 && event.t <= until,
    );
    if (active === undefined) problems.push("the app was not on screen");
    else if (
      native.some(
        (event) => event.state === "willResignActive" && event.t > active.t && event.t < until,
      )
    )
      problems.push("something covered the app");
  }

  const expectedMachines = Math.max(1, request.machines || machines);
  const read = windows.map(({ from, until }) => ({
    wait: until - from,
    ...readWindow(recording, from, until, expectedMachines, request.thread, returns === 0),
  }));
  // A lost network or test machines that are gone would look like a very slow app.
  if (read.some(({ reached }) => reached === 0)) problems.push("no machine answered");
  const names = [...new Set(read.flatMap(({ found }) => Object.keys(found)))];
  const missing = names.filter((name) => read.some(({ found }) => found[name] == null));
  const config = countConfigs(js);
  const frames = js.filter(named("ws:frame"));
  return {
    times: Object.fromEntries(
      names.map((name) => [name, median(read.map(({ found, wait }) => found[name] ?? wait))]),
    ),
    missing,
    machines,
    reached: Math.min(...read.map(({ reached }) => reached)),
    configHits: config.hitBy.length,
    configMisses: config.missedBy.length,
    hitBy: config.hitBy,
    missedBy: config.missedBy,
    requests: js.filter(named("ws:request")).length,
    sockets: js.filter(named("ws:open")).length,
    kilobytes: Math.round(frames.reduce((sum, event) => sum + num(event.chars), 0) / 1_000),
    versions: Object.fromEntries(
      js.filter(named("version")).map((event) => [str(event.env), str(event.version)]),
    ),
    problems: [...new Set(problems)],
  };
}
