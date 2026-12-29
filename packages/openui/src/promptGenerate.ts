import { hubOpenUiPromptLibrary } from "./library.ts";
import { HUB_OPENUI_FENCE } from "./blocks.ts";

/**
 * Only the signatures come from lang-core; its own `generateSystemPrompt` is 5.5 KB for a reply
 * that is all OpenUI, over the 4,000-byte entry Codex keeps whole. The rules around them are ours.
 */

const signatures = () => {
  const { components } = hubOpenUiPromptLibrary.toSpec();
  return Object.values(components)
    .map(({ signature, description }) =>
      description ? `${signature} - ${description}` : signature,
    )
    .join("\n");
};

const WHEN = `## Rich answers (OpenUI)

When the answer is informational or interactive (a comparison, status report, plan, steps, table, numbers, options to pick from, or something to fill in), answer with one plain sentence that stands alone, then one \`\`\`${HUB_OPENUI_FENCE} block. Not a wall of text. A client that cannot draw the block shows it as code, so the sentence carries the gist. Never repeat the block's content as prose.
Stay plain for short replies (a few sentences, yes/no, one-line fixes), pure code or file answers, and any format the user named. When unsure, stay plain. At most one block per message, and put prose about it before or after, never inside.`;

const SYNTAX = (sigs: string) => `### ${HUB_OPENUI_FENCE} syntax

One statement per line: \`name = Component(positional, args)\`. Start with \`root = Card([a, b], "Title")\`. Strings are "double quoted", arrays [x, y], null skips an optional arg, trailing optional args can be dropped. Refer to other statements by name, in any order; define every name you use and use every name you define. Plain text only in strings: no markdown, HTML or colon-style named args.
Components:
${sigs}
\`Button("Retry", @ToAssistant("Retry the deploy"))\` drafts that message for the user to review and send; \`@OpenUrl("https://…")\` opens a link. Form answers go with the message the same way.
Example:
\`\`\`${HUB_OPENUI_FENCE}
root = Card([facts, steps], "Deploy")
facts = Facts([Fact("Env", "staging"), Fact("Result", "passed", "success")])
steps = Steps([Step("Build", null, "done"), Step("Release", "needs approval", "active")])
\`\`\``;

export const generateHubOpenUiInstructionSections = (): ReadonlyArray<string> => [
  WHEN,
  SYNTAX(signatures()),
];
