// Adapted from enfect's `prefer-redacted-config` (https://github.com/mpsuesser/enfect, MIT).
import { defineRule } from "@oxlint/plugins";

import { effectCallName } from "../effectImports.ts";

const PLAIN_READERS = new Set(["String", "string", "NonEmptyString", "nonEmptyString"]);
const SECRET_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSPHRASE|API_KEY|PRIVATE_KEY|CREDENTIALS?)$/i;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require secret-named configuration to be read with `Config.Redacted`.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const reader = effectCallName(context.sourceCode, node, "Config");
        if (reader === undefined || !PLAIN_READERS.has(reader)) return;
        const [name] = node.arguments;
        if (name?.type !== "Literal" || typeof name.value !== "string") return;
        if (!SECRET_NAME.test(name.value)) return;
        context.report({
          node,
          message: `\`${name.value}\` looks like a secret. Read it with \`Config.Redacted("${name.value}")\` so it stays out of logs and errors.`,
        });
      },
    };
  },
});
