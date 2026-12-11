// Adapted from anti-slop's `no-unbounded-retry` (https://github.com/K-Mistele/anti-slop, MIT),
// itself a port of cevr/effect-oxlint's rule (MIT).
import { defineRule, type ESTree } from "@oxlint/plugins";

import { effectCallName, laterPipeSteps } from "../effectImports.ts";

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

    /** Follows a same-file `const` binding to its initializer. */
    const resolveConst = (node: ESTree.Node): ESTree.Node => {
      if (node.type !== "Identifier") return node;
      let scope = sourceCode.getScope(node);
      while (true) {
        const variable = scope.set.get(node.name);
        if (variable !== undefined) {
          const [def] = variable.defs;
          return variable.defs.length === 1 &&
            def?.type === "Variable" &&
            def.parent?.type === "VariableDeclaration" &&
            def.parent.kind === "const" &&
            def.node.type === "VariableDeclarator" &&
            def.node.init !== null
            ? def.node.init
            : node;
        }
        if (scope.upper === null) return node;
        scope = scope.upper;
      }
    };

    return {
      CallExpression(node) {
        if (effectCallName(sourceCode, node, "Effect") !== "retry") return;
        // Data-first calls take the effect first.
        const policy = node.arguments.at(-1);
        if (policy === undefined || policy.type === "SpreadElement") return;

        const resolved = resolveConst(policy);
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
          (schedule?.type === "Property" ? sourceCode.getText(resolveConst(schedule.value)) : "");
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
