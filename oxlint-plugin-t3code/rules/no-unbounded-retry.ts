// Adapted from anti-slop's `no-unbounded-retry` (https://github.com/K-Mistele/anti-slop, MIT),
// itself a port of cevr/effect-oxlint's rule (MIT).
import { defineRule } from "@oxlint/plugins";

import { effectCallName, laterPipeSteps } from "../effectImports.ts";
import { resolveConst } from "../resolveConst.ts";

const MESSAGE =
  "This retry never gives up. Bound it with `times`, `Schedule.upTo`, `Schedule.recurs`, or a later `Effect.timeout`.";

const RECURS_FOREVER = /\bSchedule\.(?:spaced|exponential|fibonacci|fixed|windowed|cron|forever)\b/;
// Anything that can stop a schedule, including combinators whose other operand the rule cannot read.
const MAY_STOP =
  /\bSchedule\.(?:upTo|take|recurs|during|duration|both|max|while|andThen)\b|\btimes\s*:/;
const TIMEOUTS = new Set(["timeout", "timeoutOption", "timeoutOrElse"]);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require Effect retry schedules to stop after a count or a duration.",
    },
  },
  create(context) {
    const { sourceCode } = context;

    return {
      CallExpression(node) {
        if (effectCallName(sourceCode, node, "Effect") !== "retry") return;
        // Data-first calls take the effect first.
        const policy = node.arguments.at(-1);
        if (policy === undefined || policy.type === "SpreadElement") return;

        const resolved = resolveConst(sourceCode, policy);
        const schedule =
          resolved.type === "ObjectExpression"
            ? resolved.properties.find(
                (property) =>
                  property.type === "Property" &&
                  property.key.type === "Identifier" &&
                  property.key.name === "schedule",
              )
            : undefined;
        const text =
          sourceCode.getText(resolved) +
          (schedule?.type === "Property"
            ? sourceCode.getText(resolveConst(sourceCode, schedule.value))
            : "");
        if (!RECURS_FOREVER.test(text) || MAY_STOP.test(text)) return;

        const timedOut = laterPipeSteps(node).some((step) => {
          const name = effectCallName(sourceCode, step, "Effect");
          return name !== undefined && TIMEOUTS.has(name);
        });
        if (timedOut) return;

        context.report({ node, message: MESSAGE });
      },
    };
  },
});
