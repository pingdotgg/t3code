import {
  DesktopControlUnavailableError,
  type DesktopEscalationReason,
  type DesktopStep,
  type DesktopStepInput,
  type DesktopStepOutcome,
  type DesktopStepResult,
} from "@t3tools/contracts/desktopControl";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as Actor from "./Actor.ts";
import * as ClickFinder from "./ClickFinder.ts";
import * as DesktopControl from "./DesktopControl.ts";

const CLICKS = new Set<DesktopStep["action"]>(["click", "double-click", "right-click"]);
// Gives the screen a moment to change before the actor checks `expect`.
const SETTLE_MS = 400;

/** The desktop_act lines for a step, with its target already found; a string is why it can't run. */
const linesOf = (
  step: DesktopStep,
  at: { readonly x: number; readonly y: number } | undefined,
  describeClicks: boolean,
): ReadonlyArray<string> | string => {
  const point = at === undefined ? undefined : `${at.x} ${at.y}`;
  if (CLICKS.has(step.action)) {
    if (describeClicks && step.target !== undefined) {
      return [`${step.action} ${JSON.stringify(step.target)}`];
    }
    return point === undefined ? `${step.action} needs a target.` : [`${step.action} ${point}`];
  }
  const text = step.text?.trim();
  if (text === undefined || text === "") return `${step.action} needs text.`;
  const focus = point === undefined ? [] : [`click ${point}`];
  switch (step.action) {
    case "type":
      return [...focus, `type ${JSON.stringify(step.text)}`];
    case "press":
      return [...focus, `press ${text}`];
    case "open":
      return [`open ${JSON.stringify(text)}`];
    default:
      return [`scroll ${text}${point === undefined ? "" : ` ${point}`}`];
  }
};

/**
 * Runs the planner's steps: the actor finds each target and checks each expected result, and the
 * first step it should not decide hands the batch back (docs/internals/20_tandem-planner-actor.md).
 */
export const run = Effect.fn("DesktopSteps.run")(function* (
  input: DesktopStepInput,
  caller: DesktopControl.Caller,
) {
  const desktop = yield* DesktopControl.DesktopControl;
  const actor = yield* Actor.Actor;
  if (!(yield* actor.configured)) {
    return yield* new DesktopControlUnavailableError({
      reason:
        "Tandem has no actor model, so desktop_step is off. Use desktop_observe and desktop_act.",
    });
  }
  // desktop_act asks the click finder for a described click, so the actor doesn't place clicks.
  const describeClicks = yield* (yield* ClickFinder.ClickFinder).configured;
  const display = input.display;
  // The planner sees only this result, so what its hidden calls were due to tell it comes along.
  let tandemRules: string | undefined;
  const look = desktop.observe({ display }, caller).pipe(
    Effect.tap((seen) =>
      Effect.sync(() => {
        tandemRules = seen.tandemRules ?? tandemRules;
      }),
    ),
    Effect.map(({ screenshot }) => ({
      data: screenshot.data,
      width: screenshot.width,
      height: screenshot.height,
    })),
  );
  const outcomes: Array<DesktopStepOutcome> = [];
  let escalation: DesktopStepResult["escalation"];
  let stopped: string | undefined;

  for (const [index, step] of input.steps.entries()) {
    const started = yield* Clock.currentTimeMillis;
    const seconds = Effect.map(
      Clock.currentTimeMillis,
      (now) => Math.round((now - started) / 100) / 10,
    );
    const handBack = Effect.fnUntraced(function* (
      reason: DesktopEscalationReason,
      detail: string,
      extra: Partial<DesktopStepOutcome> = {},
    ) {
      escalation = { step: index, reason, detail };
      outcomes.push({
        step: index,
        status: "escalated",
        detail,
        ...extra,
        seconds: yield* seconds,
      });
    });
    const fail = Effect.fnUntraced(function* (
      detail: string,
      extra: Partial<DesktopStepOutcome> = {},
    ) {
      outcomes.push({ step: index, status: "failed", detail, ...extra, seconds: yield* seconds });
    });

    let found: { x: number; y: number } | undefined;
    const described = describeClicks && CLICKS.has(step.action);
    if (step.target !== undefined && step.action !== "open" && !described) {
      const located = yield* look.pipe(
        Effect.flatMap((frame) => actor.locate(frame, step)),
        Effect.result,
      );
      if (located._tag === "Failure") {
        yield* fail(located.failure.message);
        break;
      }
      const answer = located.success;
      if (answer.kind === "escalate") {
        yield* handBack(answer.reason, answer.detail);
        break;
      }
      found = { x: answer.x, y: answer.y };
    }

    const lines = linesOf(step, found, describeClicks);
    if (typeof lines === "string") {
      yield* fail(lines);
      break;
    }
    const line = lines.join("\n");
    const shown = found === undefined ? { line } : { line, found };
    const commands = step.expect === undefined ? line : `${line}\nsleep ${SETTLE_MS}`;
    const acted = yield* desktop.act({ display, commands }, caller).pipe(Effect.result);
    if (acted._tag === "Failure") {
      yield* fail(acted.failure.message, shown);
      break;
    }
    tandemRules = acted.success.tandemRules ?? tandemRules;
    const failed = acted.success.results.find((result) => result.status === "failed");
    if (acted.success.stopped !== undefined) {
      stopped = acted.success.stopped;
      yield* fail("Stopped.", shown);
      break;
    }
    if (failed !== undefined) {
      yield* fail(failed.detail ?? `${failed.line} failed.`, shown);
      break;
    }

    if (step.expect === undefined) {
      outcomes.push({ step: index, status: "done", ...shown, seconds: yield* seconds });
      continue;
    }
    const expect = step.expect;
    const checked = yield* look.pipe(
      Effect.flatMap((frame) => actor.check(frame, expect)),
      Effect.result,
    );
    if (checked._tag === "Failure") {
      yield* fail(checked.failure.message, shown);
      break;
    }
    const { met, observed } = checked.success;
    if (!met) {
      yield* handBack("unexpected", observed, { ...shown, observed });
      break;
    }
    outcomes.push({ step: index, status: "done", ...shown, observed, seconds: yield* seconds });
  }

  const steps = input.steps.map(
    (_, index): DesktopStepOutcome =>
      outcomes.find((outcome) => outcome.step === index) ?? { step: index, status: "skipped" },
  );
  return {
    steps,
    ...(escalation === undefined ? {} : { escalation }),
    ...(stopped === undefined ? {} : { stopped }),
    ...(tandemRules === undefined ? {} : { tandemRules }),
  } satisfies DesktopStepResult;
});
