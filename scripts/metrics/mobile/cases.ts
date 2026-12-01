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

import { APP_ID, type AxNode, type Device, type ProbeState } from "../../mobile-behavior/device.ts";
import type { Session } from "../../mobile-behavior/session.ts";
import {
  reopenOf,
  stepOf,
  type PerfWindow,
  type Reopen,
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
  /** A thread of the seeded database that `reopen-cold-thread` opens, in place of the long one. */
  readonly reopenThread: string | null;
  /** Saves a cold reopen's CPU profile; null unless `--profile` asked for one. */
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

/**
 * Ends the app's process while it is in the background, as iOS does under memory pressure, and
 * times the next launch. `reopen-cold` leaves the short thread open and sends it a message while
 * the app is gone: a phone opens Home, so its thread list going live ends the case.
 */
const reopen = (name: "reopen-cold" | "reopen-cold-thread") =>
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
      yield* device.open(`threads/${session.env.environmentId}/${thread.id}`);
      yield* device.waitFor(
        "the thread's feed",
        (state) => state.route?.params.threadId === thread.id && state.feed?.ready === true,
        45_000,
      );
      // The thread and the list save their caches a moment after they go live.
      yield* Effect.sleep("4 seconds");
    }
    // iOS ends an app that is in the background, and the app saves the open thread when it
    // leaves the foreground, so a cold reopen goes to the home screen first.
    yield* device.home;
    yield* Effect.sleep("2 seconds");
    // The Home command does nothing on an open iPhone Duo simulator (iOS 27.1). The app then
    // saves no open thread, and the case would time a launch that no user gets.
    const away = yield* device.evaluate("__t3Behavior.timeline()").pipe(
      Effect.map(
        (value) =>
          (JSON.parse(String(value)) as Timeline).marks.findLast((entry) =>
            entry.mark.startsWith("app:"),
          )?.mark === "app:background",
      ),
      // A suspended app does not answer, which also means it left the foreground.
      Effect.orElseSucceed(() => true),
    );
    if (!away) {
      return yield* new CaseFailure({
        message: "The app stayed in the foreground after the Home command.",
      });
    }
    yield* device.run(["close", APP_ID]);
    let messages: number | undefined;
    if (sends) {
      const text = `While away ${name} ${ctx.round}. [[eval:reply]]`;
      yield* session.env.send(thread.id as ThreadId, text);
      // The message and its run land in one command, so once it shows, `settled` sees the run.
      for (let attempt = 0; attempt < 150; attempt++) {
        const projection = yield* session.env.projection(thread.id as ThreadId);
        if (projection.messages.some((message) => message.text === text)) break;
        yield* Effect.sleep("200 millis");
      }
      messages = (yield* session.env.settled(thread.id as ThreadId)).messages.length;
    }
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
        (answer) => {
          if (typeof answer !== "string") return false;
          const at = reopenOf(
            JSON.parse(answer) as Timeline,
            { case: name, round: ctx.round },
            { thread: thread.id },
          );
          return sends ? at.shellMs !== null : at.freshMs !== null;
        },
        REOPEN_TIMEOUT_MS,
      );
      yield* Fiber.join(relaunching);
      if (typeof value === "string") timeline = JSON.parse(value) as Timeline;
      yield* ctx.saveProfile!(`${name}-r${ctx.round}`, profile);
    } else yield* session.relaunch;
    ctx.visited.clear();
    const read = device
      .evaluate("__t3Behavior.timeline()")
      .pipe(Effect.map((value) => JSON.parse(String(value)) as Timeline));
    const measured = (timeline: Timeline) =>
      reopenOf(
        timeline,
        { case: name, round: ctx.round },
        { thread: thread.id, ...(messages === undefined ? {} : { messages }) },
      );
    const deadline = (yield* Clock.currentTimeMillis) + REOPEN_TIMEOUT_MS;
    let result: Reopen | null = null;
    while ((yield* Clock.currentTimeMillis) < deadline) {
      // The inspector is gone until the relaunched app attaches to Metro again.
      timeline = yield* read.pipe(Effect.orElseSucceed(() => timeline));
      result = timeline && measured(timeline);
      if (result && result.freshMs !== null) break;
      // A phone opens Home after a cold start, so only its thread list can go live. The thread
      // case waits for its thread, which mounts after the list is live when the layout metrics
      // arrive late.
      if (
        sends &&
        result &&
        result.shellMs !== null &&
        (yield* device.state).route?.name === "Home"
      )
        break;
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
  "reopen-cold": reopen("reopen-cold"),
  "reopen-cold-thread": reopen("reopen-cold-thread"),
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
