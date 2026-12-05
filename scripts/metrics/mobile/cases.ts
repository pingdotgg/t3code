// @effect-diagnostics globalDate:off globalJsonInEffect:off - probe windows are wall-clock; the probe types its own JSON.
/**
 * mobile:metrics' interactions. Each measured step opens a probe window, makes one real tap,
 * swipe or typed string through agent-device, waits until the app is quiet, and reads the window.
 */
import type { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import {
  APP_ID,
  SCHEME,
  type AxNode,
  type Device,
  type ProbeState,
} from "../../mobile-behavior/device.ts";
import type { Session } from "../../mobile-behavior/session.ts";
import {
  reopenOf,
  stepOf,
  type PerfWindow,
  type Reopen,
  type ReopenInput,
  type Step,
  type Timeline,
} from "./report.ts";

export class CaseFailure extends Schema.TaggedError<CaseFailure>()("CaseFailure", {
  message: Schema.String,
}) {}

/** Threads the seed creates, by the title their Home row shows. */
export interface Fixtures {
  readonly short: { readonly id: ThreadId; readonly title: string };
  readonly long: { readonly id: ThreadId; readonly title: string };
  /** A side chat of the short thread. */
  readonly sideChat: { readonly id: ThreadId; readonly title: string };
}

export interface CaseContext {
  readonly session: Session;
  readonly device: Device;
  readonly fixtures: Fixtures;
  readonly round: number;
  readonly platform: "ios" | "android";
  /** Threads opened so far in this app launch, for first visit versus revisit. */
  readonly visited: Set<string>;
  /** What the reopen cases measured; they have no perf window, so they return no steps. */
  readonly reopens: Reopen[];
  /** A thread of the seeded database that reopen thread cases open, in place of the long one. */
  readonly reopenThread: string | null;
  /** Saves a reopen's CPU profile; null unless `--profile` asked for one. */
  readonly saveProfile: ((label: string, profile: unknown) => Effect.Effect<void>) | null;
}

/** How long the app must stay without input, commits or new content to end a step. */
const QUIET_MS = 1_000;
/** A working thread commits on every streamed chunk, so its steps end this long after content. */
const AFTER_CONTENT_MS = 1_200;
const STEP_TIMEOUT_MS = 15_000;

const Peek = Schema.fromJsonString(
  Schema.Struct({
    now: Schema.Number,
    last: Schema.Number,
    inputs: Schema.Number,
    content: Schema.Array(Schema.String),
  }),
);
const decodePeek = Schema.decodeUnknownEffect(Peek);

/** Runs `act` inside a probe window and returns what it measured. */
const measure = Effect.fn("metrics.measure")(function* (
  ctx: CaseContext,
  step: Pick<Step, "case" | "step" | "visit">,
  act: Effect.Effect<unknown, { readonly message: string }>,
  options: { readonly thread?: string } = {},
) {
  const { device } = ctx;
  yield* device.evaluate("__t3Behavior.perfStart()");
  const acted = yield* Effect.result(act);
  const deadline = (yield* Clock.currentTimeMillis) + STEP_TIMEOUT_MS;
  let contentSince: number | null = null;
  while (acted._tag === "Success" && (yield* Clock.currentTimeMillis) < deadline) {
    const peek = yield* device.evaluate("__t3Behavior.perfPeek()").pipe(
      Effect.flatMap((value) => decodePeek(value)),
      Effect.orElseSucceed(() => null),
    );
    if (peek) {
      const shown = options.thread
        ? peek.content.some((thread) => thread.endsWith(options.thread!))
        : true;
      if (shown && options.thread) contentSince ??= peek.now;
      const quiet = peek.inputs > 0 && peek.now - peek.last > QUIET_MS;
      if (shown && (quiet || (contentSince !== null && peek.now - contentSince > AFTER_CONTENT_MS)))
        break;
    }
    yield* Effect.sleep("250 millis");
  }
  const window = JSON.parse(
    String(yield* device.evaluate("__t3Behavior.perfStop()")),
  ) as PerfWindow;
  if (acted._tag === "Failure")
    return yield* new CaseFailure({
      message: `${step.case} ${step.step}: ${acted.failure.message}`,
    });
  return stepOf(window, { ...step, round: ctx.round }, options.thread ?? null);
});

const isThread = (state: ProbeState, threadId: string) =>
  state.route?.name === "Thread" && state.route.params.threadId === threadId;

/** Back to Home's chat list, unmeasured: phones stack threads over it, and tabs share its route. */
const toHome = Effect.fn("metrics.toHome")(function* (ctx: CaseContext) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const state = yield* ctx.device.state;
    if (state.route?.name === "Home") break;
    // UIKit can report an unknown outcome while the pop animates; the next state read decides.
    yield* ctx.device.back.pipe(Effect.ignore);
    yield* Effect.sleep("800 millis");
  }
  yield* ctx.device.waitFor("Home", (state) => state.route?.name === "Home", 5_000);
  yield* ctx.device.press('role=button label="Chats"').pipe(Effect.ignore);
});

/** Finds an on-screen node, skipping list containers that repeat a row's label. */
const findNode = Effect.fn("metrics.findNode")(function* (
  ctx: CaseContext,
  description: string,
  match: (label: string) => boolean,
) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const node = (yield* ctx.device.nodes).find(
      (entry) => entry.label !== undefined && entry.kind !== "scroll-area" && match(entry.label),
    ) as (AxNode & { readonly ref?: string }) | undefined;
    if (node?.ref) return `@${node.ref}`;
    if (node?.label) return `label="${node.label}"`;
    yield* Effect.sleep("500 millis");
  }
  return yield* new CaseFailure({ message: `No ${description} on screen.` });
});

/** Taps the shared PR/issues list switcher by the centre of its labelled view. */
const pressSwitcher = Effect.fn("metrics.pressSwitcher")(function* (
  ctx: CaseContext,
  label: string,
) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const node = (yield* ctx.device.nodes).find((entry) => entry.label === label && entry.rect);
    if (node) {
      const { x, y } = ctx.device.center(node);
      return yield* ctx.device.pressAt(x, y);
    }
    yield* Effect.sleep("500 millis");
  }
  return yield* new CaseFailure({ message: `No "${label}" on screen.` });
});

/** A Home row's label is its title and status, e.g. "Bench short, Done". */
const isRow = (label: string | undefined, title: string) =>
  label === title || label?.startsWith(`${title}, `) === true;

/** Waits for a Home row and returns its selector, opening the Working shelf if the row folded into it. */
const waitForRow = Effect.fn("metrics.waitForRow")(function* (ctx: CaseContext, title: string) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const nodes = yield* ctx.device.nodes;
    const row = nodes.find((node) => isRow(node.label, title)) as
      | (AxNode & { readonly ref?: string })
      | undefined;
    // The label ends in a relative time ("Bench short, 4m") that can tick before the press.
    if (row?.ref) return `@${row.ref}`;
    if (row?.label) return `label="${row.label}"`;
    const shelf = nodes.find((node) => /^\d+ working threads?$/.test(node.label ?? ""));
    if (shelf?.label && attempt % 4 === 1) yield* ctx.device.press(`label="${shelf.label}"`);
    yield* Effect.sleep("500 millis");
  }
  return yield* new CaseFailure({ message: `Row "${title}" never appeared on Home.` });
});

/** Opens a thread by tapping its Home row, measured from the tap to its rows on screen. */
const openFromHome = Effect.fn("metrics.openFromHome")(function* (
  ctx: CaseContext,
  name: string,
  thread: { readonly id: ThreadId; readonly title: string },
) {
  yield* toHome(ctx);
  const row = yield* waitForRow(ctx, thread.title);
  const visit = ctx.visited.has(thread.id) ? "revisit" : "first";
  ctx.visited.add(thread.id);
  const step = yield* measure(ctx, { case: name, step: "open", visit }, ctx.device.press(row), {
    thread: thread.id,
  });
  yield* ctx.device.waitFor("the tapped thread", (state) => isThread(state, thread.id), 10_000);
  return step;
});

const switchTo = (name: "short" | "long") =>
  Effect.fn(`metrics.switch.${name}`)(function* (ctx: CaseContext) {
    return [yield* openFromHome(ctx, `switch-${name}`, ctx.fixtures[name])];
  });

/** Opens a thread, unmeasured, and waits for its feed. */
const openThread = Effect.fn("metrics.openThread")(function* (
  ctx: CaseContext,
  thread: Fixtures[keyof Fixtures],
) {
  yield* toHome(ctx);
  yield* ctx.device.press(yield* waitForRow(ctx, thread.title));
  ctx.visited.add(thread.id);
  yield* ctx.device.waitFor(
    "the thread's feed",
    (state) => isThread(state, thread.id) && state.feed?.ready === true,
    20_000,
  );
  yield* Effect.sleep("1 second");
});

const REOPEN_TIMEOUT_MS = 45_000;
// Live data can land before the first paint; a paint that never comes must not hold the round.
const REOPEN_PAINT_GRACE_MS = 5_000;
const BACKGROUND_TIMEOUT_MS = 6_000;

/**
 * Only these inspector failures can mean iOS suspended the backgrounded app; Metro crashes,
 * syntax errors, and probe exceptions must fail the case instead of masquerading as backgrounding.
 */
export function isSuspendedInspectorError(message: string): boolean {
  return (
    message === "The inspector did not answer." ||
    (message.startsWith("No app on ") && message.endsWith(" is attached to Metro."))
  );
}

/** True only when `agent-device appstate --json` explicitly names a different foreground app. */
export function isAppBackgroundedInAppstate(raw: string, appId: string = APP_ID): boolean {
  try {
    const parsed = JSON.parse(raw) as {
      readonly data?: {
        readonly appBundleId?: unknown;
        readonly bundleId?: unknown;
        readonly package?: unknown;
        readonly appName?: unknown;
      };
    };
    const data = parsed?.data;
    if (!data || typeof data !== "object") return false;
    const id =
      typeof data.appBundleId === "string"
        ? data.appBundleId
        : typeof data.bundleId === "string"
          ? data.bundleId
          : typeof data.package === "string"
            ? data.package
            : null;
    if (id !== null && id.length > 0) return id !== appId;
    if (typeof data.appName === "string" && data.appName.length > 0) {
      return (
        data.appName === "SpringBoard" || data.appName === "Home" || data.appName === "Launcher"
      );
    }
    return false;
  } catch {
    return false;
  }
}

function parseTimeline(value: unknown): Timeline | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value) as Timeline;
    return parsed && Array.isArray(parsed.marks) ? parsed : null;
  } catch {
    return null;
  }
}

const readTimeline = (device: Pick<Device, "evaluate">) =>
  device.evaluate("__t3Behavior.timeline()").pipe(
    Effect.flatMap((value) => {
      const parsed = parseTimeline(value);
      return parsed
        ? Effect.succeed(parsed)
        : Effect.fail(
            new CaseFailure({ message: "The behavior probe returned an invalid timeline." }),
          );
    }),
  );

/**
 * Confirms the app actually left the foreground after `device.home`.
 * Never treats an arbitrary inspector error as confirmed backgrounding: requires an `app:background`
 * mark after `beforeHomeAt`, or (when `allowSuspendedFallback` is set) a suspended-inspector error
 * corroborated by `agent-device appstate --json`.
 */
export const confirmBackgrounded = Effect.fn("metrics.confirmBackgrounded")(function* (
  device: Pick<Device, "evaluate" | "run">,
  beforeHomeAt: number,
  options: { readonly allowSuspendedFallback: boolean; readonly timeoutMs?: number },
) {
  const deadline = (yield* Clock.currentTimeMillis) + (options.timeoutMs ?? BACKGROUND_TIMEOUT_MS);
  while (true) {
    const outcome = yield* Effect.result(device.evaluate("__t3Behavior.timeline()"));
    if (outcome._tag === "Success") {
      const timeline = parseTimeline(outcome.success);
      if (timeline === null) {
        return yield* new CaseFailure({
          message: "The behavior probe returned an invalid timeline after the Home command.",
        });
      }
      const latestApp = timeline.marks.findLast(
        (entry) => entry.at > beforeHomeAt && entry.mark.startsWith("app:"),
      );
      if (latestApp?.mark === "app:background") {
        return { backgroundAt: latestApp.at, confirmedByMark: true as const };
      }
    } else {
      const message = outcome.failure.message;
      if (!isSuspendedInspectorError(message)) {
        return yield* new CaseFailure({
          message: `Inspector failed while confirming backgrounding: ${message}`,
        });
      }
      if (options.allowSuspendedFallback) {
        const appstate = yield* device.run(["appstate", "--json"]).pipe(Effect.result);
        if (appstate._tag === "Success" && isAppBackgroundedInAppstate(appstate.success)) {
          return { backgroundAt: beforeHomeAt, confirmedByMark: false as const };
        }
      }
      if ((yield* Clock.currentTimeMillis) >= deadline) {
        return yield* new CaseFailure({
          message: `Could not confirm backgrounding after the Home command (${message}).`,
        });
      }
    }
    if ((yield* Clock.currentTimeMillis) >= deadline) {
      return yield* new CaseFailure({
        message: "The app stayed in the foreground after the Home command.",
      });
    }
    yield* Effect.sleep("200 millis");
  }
});

/** Whether a cold reopen's paint milestones are in: the splash is gone and the rows are on screen. */
export function coldReopenPainted(reopen: Reopen, surface: "home" | "thread"): boolean {
  if (reopen.splashMs === null) return false;
  return surface === "home" ? (reopen.homeRowsMs ?? null) !== null : reopen.contentMs !== null;
}

/** Stop predicate for `--profile` during cold and warm reopen cases. */
export function shouldStopReopenProfile(
  name: "reopen-cold" | "reopen-cold-thread" | "reopen-warm" | "reopen-warm-thread",
  answer: unknown,
  round: number,
  input: ReopenInput,
): boolean {
  const timeline = parseTimeline(answer);
  if (timeline === null) return false;
  const at = reopenOf(timeline, { case: name, round }, input);
  switch (name) {
    case "reopen-cold":
      return at.freshMs !== null || at.shellMs !== null;
    case "reopen-cold-thread":
      // Must wait for the target thread to be fresh, never stop early at list-live.
      return at.freshMs !== null;
    case "reopen-warm":
    case "reopen-warm-thread":
      return (
        at.connectedMs !== null && at.shellMs !== null && (!input.thread || at.freshMs !== null)
      );
  }
}

const sendAndSettle = Effect.fn("metrics.sendAndSettle")(function* (
  session: Session,
  threadId: ThreadId,
  text: string,
) {
  yield* session.env.send(threadId, text);
  // The message and its run land in one command, so once it shows, `settled` sees the run.
  for (let attempt = 0; attempt < 150; attempt++) {
    const projection = yield* session.env.projection(threadId);
    if (projection.messages.some((message) => message.text === text)) break;
    yield* Effect.sleep("200 millis");
  }
  return (yield* session.env.settled(threadId)).messages.length;
});

function latestSyncValue(timeline: Timeline, key: string): string | null {
  if (timeline.sync && key in timeline.sync) return timeline.sync[key] ?? null;
  const prefix = `${key}:`;
  const entry = timeline.marks.findLast((item) => item.mark.startsWith(prefix));
  return entry ? entry.mark.slice(prefix.length) : null;
}

/**
 * Ends the app's process while it is in the background, as iOS does under memory pressure, and
 * times the next launch. `reopen-cold` leaves the short thread open and sends it a message while
 * the app is gone: a phone opens Home, so its thread list going live ends the case.
 */
const reopenCold = (name: "reopen-cold" | "reopen-cold-thread") =>
  Effect.fn(`metrics.${name}`)(function* (ctx: CaseContext) {
    const { device, session } = ctx;
    // `reopen-cold-thread` sends nothing: it times a thread of real size, which only a layout
    // with columns (an iPad, an open iPhone Duo) opens again after a cold start.
    const sends = name !== "reopen-cold-thread";
    const thread = sends
      ? ctx.fixtures.short
      : { id: ctx.reopenThread ?? ctx.fixtures.long.id, title: "" };
    if (sends) yield* openThread(ctx, ctx.fixtures.short);
    else {
      yield* device.open(
        `threads/${encodeURIComponent(session.env.environmentId)}/${encodeURIComponent(thread.id)}`,
      );
      yield* device.waitFor(
        "the thread's feed",
        (state) => state.route?.params.threadId === thread.id && state.feed?.ready === true,
        45_000,
      );
      // The thread and the list save their caches a moment after they go live.
      yield* Effect.sleep("4 seconds");
    }
    const preHomeTimeline = yield* readTimeline(device);
    const beforeHomeAt = preHomeTimeline.now ?? preHomeTimeline.marks.at(-1)?.at ?? 0;
    // iOS ends an app that is in the background, and the app saves the open thread when it
    // leaves the foreground, so a cold reopen goes to the home screen first.
    yield* device.home;
    yield* confirmBackgrounded(device, beforeHomeAt, { allowSuspendedFallback: true });
    // Let the backgrounded app finish writing its persisted open-thread state before closing it.
    yield* Effect.sleep("1 second");
    yield* device.run(["close", APP_ID]);
    let messages: number | undefined;
    if (sends) {
      messages = yield* sendAndSettle(
        session,
        thread.id as ThreadId,
        `While away ${name} ${ctx.round}. [[eval:reply]]`,
      );
    }
    const reopenInput: ReopenInput = {
      thread: thread.id,
      ...(messages === undefined ? {} : { messages }),
    };
    const profiled = ctx.saveProfile !== null;
    let timeline: Timeline | null = null;
    if (profiled) {
      // The closed app's inspector target must be gone, or the profiler would attach to it.
      for (let attempt = 0; attempt < 20; attempt++) {
        const gone = yield* device.evaluate("1").pipe(
          Effect.as(false),
          Effect.orElseSucceed(() => true),
        );
        if (gone) break;
        yield* Effect.sleep("250 millis");
      }
      const relaunching = yield* Effect.forkChild(session.relaunch);
      const { value, profile } = yield* device.profileUntil(
        "__t3Behavior.timeline()",
        (answer) => shouldStopReopenProfile(name, answer, ctx.round, reopenInput),
        REOPEN_TIMEOUT_MS,
      );
      yield* Fiber.join(relaunching);
      timeline = parseTimeline(value);
      yield* ctx.saveProfile!(`${name}-r${ctx.round}`, profile);
    } else yield* session.relaunch;
    ctx.visited.clear();
    const measured = (current: Timeline) =>
      reopenOf(current, { case: name, round: ctx.round }, reopenInput);
    const deadline = (yield* Clock.currentTimeMillis) + REOPEN_TIMEOUT_MS;
    let result: Reopen | null = null;
    let liveSince: number | null = null;
    while ((yield* Clock.currentTimeMillis) < deadline) {
      // The inspector is gone until the relaunched app attaches to Metro again.
      timeline = yield* readTimeline(device).pipe(Effect.orElseSucceed(() => timeline));
      result = timeline && measured(timeline);
      // A phone opens Home after a cold start, so only its thread list can go live. The thread
      // case waits for its thread, which mounts after the list is live when the layout metrics
      // arrive late.
      const surface =
        result === null
          ? null
          : result.freshMs !== null
            ? "thread"
            : sends && result.shellMs !== null && (yield* device.state).route?.name === "Home"
              ? "home"
              : null;
      if (result !== null && surface !== null) {
        if (coldReopenPainted(result, surface)) break;
        const now = yield* Clock.currentTimeMillis;
        liveSince ??= now;
        if (now - liveSince >= REOPEN_PAINT_GRACE_MS) break;
      }
      yield* Effect.sleep("500 millis");
    }
    const start = timeline?.marks.findLast((entry) => entry.mark === "js-start")?.at;
    yield* Console.error(
      `[mobile-metrics] ${name} r${ctx.round} native ${Math.round((timeline?.nativeStart ?? NaN) - (start ?? NaN))} bundle ${Math.round((timeline?.bundleStart ?? NaN) - (start ?? NaN))} marks: ${(
        timeline?.marks ?? []
      )
        .filter((entry) => start === undefined || entry.at >= start)
        .map((entry) => `${Math.round(entry.at - (start ?? 0))} ${entry.mark}`)
        .join(" | ")}`,
    );
    // The thread case times its thread, so a live list alone is not its result.
    if (result === null || (result.freshMs === null && (!sends || result.shellMs === null)))
      return yield* new CaseFailure({
        message: sends
          ? `${name}: neither the thread nor the thread list showed live data after it.`
          : `${name}: the thread did not show live data after it.`,
      });
    ctx.reopens.push(result);
    const steps: Step[] = [];
    return steps;
  });

/**
 * Simulates mobile sleep-resume without killing or reloading JS: backgrounds the app, drops
 * active proxied device TCP sockets while sending a server-side message, then foregrounds the
 * running app and times `app:active` -> connected -> shell live (and thread fresh when on one).
 */
const reopenWarm = (name: "reopen-warm" | "reopen-warm-thread") =>
  Effect.fn(`metrics.${name}`)(function* (ctx: CaseContext) {
    const { device, session } = ctx;
    const envId = session.env.environmentId;
    const targetThreadId =
      name === "reopen-warm-thread" ? (ctx.reopenThread ?? ctx.fixtures.long.id) : null;

    if (targetThreadId === null) {
      yield* toHome(ctx);
    } else {
      yield* device.open(
        `threads/${encodeURIComponent(envId)}/${encodeURIComponent(targetThreadId)}`,
      );
      yield* device.waitFor(
        "the thread's feed",
        (state) => state.route?.params.threadId === targetThreadId && state.feed?.ready === true,
        45_000,
      );
    }

    // Confirm connected and live before backgrounding so the sleep-resume drop is real.
    const liveDeadline = (yield* Clock.currentTimeMillis) + 15_000;
    let baseline: Timeline | null = null;
    while ((yield* Clock.currentTimeMillis) < liveDeadline) {
      const current = yield* readTimeline(device).pipe(Effect.orElseSucceed(() => null));
      if (current) {
        const conn = latestSyncValue(current, `connection:${envId}`);
        const shell = latestSyncValue(current, `shell:${envId}`);
        const threadVal =
          targetThreadId === null ? "live:0" : latestSyncValue(current, `thread:${targetThreadId}`);
        if (conn === "connected" && shell === "live" && threadVal?.startsWith("live:")) {
          baseline = current;
          break;
        }
      }
      yield* Effect.sleep("250 millis");
    }
    if (baseline === null) {
      return yield* new CaseFailure({
        message: `${name}: the app was not connected and live before backgrounding.`,
      });
    }

    const jsStartsBefore = baseline.marks.filter((entry) => entry.mark === "js-start");
    const jsStartCountBefore = jsStartsBefore.length;
    const jsStartAtBefore = jsStartsBefore.at(-1)?.at ?? null;
    const bootIdBefore = baseline.bootId ?? null;
    const beforeHomeAt = baseline.now ?? baseline.marks.at(-1)?.at ?? 0;

    yield* device.home;
    const { backgroundAt } = yield* confirmBackgrounded(device, beforeHomeAt, {
      allowSuspendedFallback: true,
    });

    const fixtureThreadIds = new Set<string>([
      ctx.fixtures.short.id,
      ctx.fixtures.long.id,
      ctx.fixtures.sideChat.id,
    ]);
    const sendToTarget = targetThreadId !== null && fixtureThreadIds.has(targetThreadId);
    const sendThreadId = (sendToTarget ? targetThreadId : ctx.fixtures.short.id) as ThreadId;
    let messages: number | undefined;

    // Blackhole active proxied sockets without sending FIN/RST, simulating a half-open dead TCP
    // connection after OS/NAT sleep so an unfrozen simulator cannot reconnect before foregrounding.
    const blackholed = session.env.route.blackholeDeviceConnections();
    yield* Console.error(
      `[mobile-metrics] ${name} r${ctx.round}: blackholed ${blackholed} device connection(s) while asleep`,
    );
    if (blackholed === 0) {
      return yield* new CaseFailure({
        message: `${name}: no active device connection to blackhole while asleep.`,
      });
    }
    const count = yield* sendAndSettle(
      session,
      sendThreadId,
      `While away ${name} ${ctx.round}. [[eval:reply]]`,
    );
    if (sendToTarget) messages = count;

    const reopenInput: ReopenInput = {
      origin: "app:active",
      afterAt: backgroundAt,
      ...(targetThreadId ? { thread: targetThreadId } : {}),
      ...(messages === undefined ? {} : { messages }),
    };

    // Deep-link foregrounds the running app without reloading JS (a plain open reloads Expo dev client).
    const resumeUrl = targetThreadId
      ? `${SCHEME}://threads/${encodeURIComponent(envId)}/${encodeURIComponent(targetThreadId)}`
      : `${SCHEME}://`;
    const foreground = device.run(["open", APP_ID, "--launch-url", resumeUrl], 60_000);

    let timeline: Timeline | null = null;
    if (ctx.saveProfile !== null) {
      const profiling = yield* Effect.forkChild(
        device.profileUntil(
          "__t3Behavior.timeline()",
          (answer) => shouldStopReopenProfile(name, answer, ctx.round, reopenInput),
          REOPEN_TIMEOUT_MS,
        ),
      );
      yield* Effect.sleep("250 millis");
      yield* foreground;
      const { value, profile } = yield* Fiber.join(profiling);
      timeline = parseTimeline(value);
      yield* ctx.saveProfile(`${name}-r${ctx.round}`, profile);
    } else {
      yield* foreground;
    }

    const deadline = (yield* Clock.currentTimeMillis) + REOPEN_TIMEOUT_MS;
    let result: Reopen | null = null;
    while ((yield* Clock.currentTimeMillis) < deadline) {
      timeline = yield* readTimeline(device).pipe(Effect.orElseSucceed(() => timeline));
      if (timeline) {
        const jsStarts = timeline.marks.filter((entry) => entry.mark === "js-start");
        const reloaded =
          jsStarts.length !== jsStartCountBefore ||
          (jsStarts.at(-1)?.at ?? null) !== jsStartAtBefore ||
          (bootIdBefore !== null &&
            typeof timeline.bootId === "string" &&
            timeline.bootId !== bootIdBefore);
        if (reloaded) {
          return yield* new CaseFailure({
            message: `${name}: the app reloaded JS instead of resuming warm.`,
          });
        }
        result = reopenOf(timeline, { case: name, round: ctx.round }, reopenInput);
        if (
          result.connectedMs !== null &&
          result.shellMs !== null &&
          (targetThreadId === null || result.freshMs !== null)
        ) {
          break;
        }
      }
      yield* Effect.sleep("250 millis");
    }

    const activeAt = timeline?.marks.find(
      (entry) => entry.at > backgroundAt && entry.mark === "app:active",
    )?.at;
    yield* Console.error(
      `[mobile-metrics] ${name} r${ctx.round} marks since bg: ${(timeline?.marks ?? [])
        .filter((entry) => entry.at >= backgroundAt)
        .map((entry) => `${Math.round(entry.at - (activeAt ?? backgroundAt))} ${entry.mark}`)
        .join(" | ")}`,
    );

    if (activeAt === undefined) {
      return yield* new CaseFailure({
        message: `${name}: app:active mark never arrived after foregrounding.`,
      });
    }
    if (
      result === null ||
      result.connectedMs === null ||
      result.shellMs === null ||
      (targetThreadId !== null && result.freshMs === null)
    ) {
      return yield* new CaseFailure({
        message:
          targetThreadId !== null
            ? `${name}: timed out waiting for reconnect/live thread (connected=${result?.connectedMs ?? "null"}, shell=${result?.shellMs ?? "null"}, fresh=${result?.freshMs ?? "null"}).`
            : `${name}: timed out waiting for reconnect/live list (connected=${result?.connectedMs ?? "null"}, shell=${result?.shellMs ?? "null"}).`,
      });
    }
    ctx.reopens.push(result);
    const steps: Step[] = [];
    return steps;
  });

const TYPED = "check the helpers";
export const SCROLL_HOME_THREAD_COUNT = 60;

export type CaseRun = (
  ctx: CaseContext,
) => Effect.Effect<ReadonlyArray<Step>, { readonly message: string }, SecureRandom.SecureRandom>;

const NativeFrameSample = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      metrics: Schema.Struct({
        fps: Schema.Struct({
          available: Schema.Literal(true),
          droppedFramePercent: Schema.Number,
          totalFrameCount: Schema.Number,
        }),
      }),
    }),
  }),
);
const decodeNativeFrameSample = Schema.decodeEffect(NativeFrameSample);

/** Exercises recycling with spaced swipes or a single burst without command round trips. */
const scrollHome = (name: "scroll-home" | "fling-home") =>
  Effect.fn(`metrics.${name}`)(function* (ctx: CaseContext) {
    yield* toHome(ctx);
    yield* ctx.device.waitFor(
      "the populated chat list",
      (state) =>
        (state.homeList?.filter((item) => item.type === "v2-thread").length ?? 0) >=
        SCROLL_HOME_THREAD_COUNT,
      15_000,
    );
    const nodes = yield* ctx.device.nodes;
    const viewport =
      ctx.platform === "android"
        ? nodes.reduce<AxNode["rect"]>(
            (largest, { rect }) =>
              rect && (!largest || rect.width * rect.height > largest.width * largest.height)
                ? rect
                : largest,
            undefined,
          )
        : nodes[0]?.rect;
    if (!viewport)
      return yield* new CaseFailure({ message: "Could not locate the inbox viewport." });
    const root = viewport;
    const x = Math.round(root.x + root.width / 2);
    const top = Math.round(root.y + root.height * 0.3);
    const bottom = Math.round(root.y + root.height * 0.8);
    const scroll = Effect.fn("metrics.scrollHome.drag")(function* (from: number, to: number) {
      if (name === "fling-home") {
        yield* ctx.device.run([
          "swipe",
          String(x),
          String(from),
          String(x),
          String(to),
          "--count",
          "4",
          "--pause-ms",
          "300",
        ]);
        return;
      }
      for (let index = 0; index < 4; index++) yield* ctx.device.swipe(x, from, to);
    });
    const measureNativeFrames = name === "fling-home" && ctx.platform === "android";
    const readNativeFrames = ctx.device.run(["perf", "frames", "--json"]);
    // Reading Android frame stats resets the counters. Read again before scrolling back.
    if (measureNativeFrames) yield* readNativeFrames;
    const step = yield* measure(
      ctx,
      { case: name, step: "drag-down", visit: "step" },
      scroll(bottom, top),
    );
    const nativeFrames = measureNativeFrames
      ? (yield* readNativeFrames.pipe(
          Effect.flatMap(decodeNativeFrameSample),
          Effect.mapError(
            () => new CaseFailure({ message: "Android native frame metrics were unavailable." }),
          ),
        )).data.metrics.fps
      : undefined;
    if (nativeFrames?.totalFrameCount === 0)
      return yield* new CaseFailure({
        message: "Android recorded no rendered frames for the fling.",
      });
    if (name === "fling-home") {
      const firstInboxRow = (entries: ReadonlyArray<AxNode>) =>
        entries
          .find(
            ({ label, rect }) =>
              label?.startsWith("Bench inbox thread ") &&
              rect !== undefined &&
              rect.x < root.x + root.width &&
              rect.x + rect.width > root.x &&
              rect.y < root.y + root.height &&
              rect.y + rect.height > root.y,
          )
          ?.label?.split(",")[0];
      const before = firstInboxRow(nodes);
      const after = firstInboxRow(yield* ctx.device.nodes);
      if (!before || !after || before === after)
        return yield* new CaseFailure({
          message: "The fling did not advance the visible inbox rows.",
        });
    }
    yield* scroll(top, bottom);
    return [
      nativeFrames
        ? {
            ...step,
            nativeDroppedPct: nativeFrames.droppedFramePercent,
            nativeFrameCount: nativeFrames.totalFrameCount,
          }
        : step,
    ];
  });

export const CASES = {
  "switch-short": switchTo("short"),
  "switch-long": switchTo("long"),
  "reopen-cold": reopenCold("reopen-cold"),
  "reopen-cold-thread": reopenCold("reopen-cold-thread"),
  "reopen-warm": reopenWarm("reopen-warm"),
  "reopen-warm-thread": reopenWarm("reopen-warm-thread"),
  /**
   * A thread streaming a reply, opened twice. Each round starts its own and stops it after, since a
   * stream anywhere keeps Home committing and no other step would ever go quiet.
   */
  "switch-working": Effect.fn("metrics.switch.working")(function* (ctx: CaseContext) {
    const title = `Bench working ${ctx.round}`;
    const id = yield* ctx.session.env.launch(title, "Write the report. [[eval:stream:3000:120]]");
    const thread = { id, title };
    return yield* Effect.gen(function* () {
      yield* ctx.device.waitFor(
        "the scripted reply to start",
        (state) => state.threads[id] === "working",
      );
      return [
        yield* openFromHome(ctx, "switch-working", thread),
        yield* openFromHome(ctx, "switch-working", thread),
      ];
    }).pipe(Effect.ensuring(ctx.session.env.interruptAll().pipe(Effect.ignore)));
  }),

  /** The tab bar: pull requests, usage, then back to chats. */
  tabs: Effect.fn("metrics.tabs")(function* (ctx: CaseContext) {
    yield* toHome(ctx);
    const steps: Step[] = [];
    for (const [step, label] of [
      ["pulls", "PRs"],
      ["usage", "Usage"],
      ["chats", "Chats"],
    ] as const) {
      steps.push(
        yield* measure(
          ctx,
          { case: "tabs", step, visit: "step" },
          ctx.device.press(`role=button label="${label}"`),
        ),
      );
    }
    return steps;
  }),

  /** The pull request list, then the branch's pull request with its body, files and comments. */
  "pull-request": Effect.fn("metrics.pullRequest")(function* (ctx: CaseContext) {
    yield* toHome(ctx);
    const steps: Step[] = [];
    steps.push(
      yield* measure(
        ctx,
        { case: "pull-request", step: "list", visit: "step" },
        ctx.device.press('role=button label="PRs"'),
      ),
    );
    const row = yield* findNode(ctx, "pull request row", (label) =>
      label.includes("Bench change 1"),
    );
    steps.push(
      yield* measure(
        ctx,
        { case: "pull-request", step: "details", visit: "step" },
        ctx.device.press(row),
      ),
    );
    yield* ctx.device.back;
    yield* Effect.sleep("800 millis");
    yield* ctx.device.press('role=button label="Chats"');
    return steps;
  }),

  /** The issues list, which shares the pull requests' tab slot through the list switcher. */
  issues: Effect.fn("metrics.issues")(function* (ctx: CaseContext) {
    yield* toHome(ctx);
    yield* ctx.device.press('role=button label="PRs"');
    // The header title (SharedSlotTitle) is a menu trigger whose whole area belongs to its child
    // views, so agent-device will not tap it by ref; tap its centre instead.
    yield* pressSwitcher(ctx, "Pull requests, switch list");
    const target = yield* findNode(ctx, "Issues menu item", (label) => label === "Issues");
    const step = yield* measure(
      ctx,
      { case: "issues", step: "list", visit: "step" },
      ctx.device.press(target),
    );
    // Hand the slot back, so the pull request case finds its tab.
    yield* pressSwitcher(ctx, "Issues, switch list");
    yield* ctx.device.press(
      yield* findNode(ctx, "Pull requests menu item", (label) => label === "Pull requests"),
    );
    return [step];
  }),

  /** The thread on the 40-file branch: its git menu, then Review changes. */
  diff: Effect.fn("metrics.diff")(function* (ctx: CaseContext) {
    yield* openThread(ctx, ctx.fixtures.short);
    const git = yield* findNode(ctx, "Git controls menu", (label) => label === "Git controls");
    yield* ctx.device.press(git);
    const review = yield* findNode(ctx, "Review changes item", (label) =>
      label.startsWith("Review changes"),
    );
    const step = yield* measure(
      ctx,
      { case: "diff", step: "review", visit: "step" },
      ctx.device.press(review),
    );
    yield* ctx.device.back.pipe(Effect.ignore);
    return [step];
  }),

  /** From the short thread, its side chat's chip: tap to the side chat's rows. */
  "side-chat": Effect.fn("metrics.sideChat")(function* (ctx: CaseContext) {
    yield* openThread(ctx, ctx.fixtures.short);
    const chat = ctx.fixtures.sideChat;
    const visit = ctx.visited.has(chat.id) ? "revisit" : "first";
    ctx.visited.add(chat.id);
    const step = yield* measure(
      ctx,
      { case: "side-chat", step: "open", visit },
      ctx.device.press(
        yield* findNode(ctx, "side chat chip", (label) =>
          label.startsWith(`Open side chat ${chat.title}`),
        ),
      ),
      { thread: chat.id },
    );
    return [step];
  }),

  /** Keys typed into a short thread's composer, each to its next JS frame. */
  type: Effect.fn("metrics.type")(function* (ctx: CaseContext) {
    yield* openThread(ctx, ctx.fixtures.short);
    const editor = (yield* ctx.device.nodes).find(
      (node) => node.kind === "text-view" && node.editable === true,
    );
    if (!editor?.rect) return yield* new CaseFailure({ message: "No composer on screen." });
    const { x, y } = ctx.device.center(editor);
    yield* ctx.device.pressAt(x, y);
    yield* ctx.device.waitFor("the keyboard", (state) => state.composer.keyboard, 10_000);
    yield* Effect.sleep("1 second");
    const step = yield* measure(
      ctx,
      { case: "type", step: "keys", visit: "step" },
      ctx.device.type(TYPED),
    );
    // Clear the draft so the next round types into the same empty composer.
    yield* ctx.device.run(["fill", String(x), String(y), ""]).pipe(Effect.ignore);
    yield* ctx.device.run(["keyboard", "dismiss"]).pipe(Effect.ignore);
    return [step];
  }),

  /** Drags the long timeline up through history: frames while the list lays out older rows. */
  "scroll-long": Effect.fn("metrics.scrollLong")(function* (ctx: CaseContext) {
    yield* openThread(ctx, ctx.fixtures.long);
    const root = (yield* ctx.device.nodes)[0]?.rect ?? { x: 0, y: 0, width: 400, height: 870 };
    const x = Math.round(root.width / 2);
    const drag = Effect.gen(function* () {
      for (let swipe = 0; swipe < 4; swipe++)
        yield* ctx.device.swipe(x, Math.round(root.height * 0.3), Math.round(root.height * 0.8));
    });
    return [yield* measure(ctx, { case: "scroll-long", step: "drag-up", visit: "step" }, drag)];
  }),

  "scroll-home": scrollHome("scroll-home"),
  "fling-home": scrollHome("fling-home"),
} satisfies Record<string, CaseRun>;

export type CaseName = keyof typeof CASES;
export const CASE_NAMES = Object.keys(CASES) as ReadonlyArray<CaseName>;
