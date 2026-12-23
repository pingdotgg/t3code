import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";

import { baseDirFlag } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./triage.ts"));

const agentFlag = Flag.Literals("agent", ["claude", "codex", "antigravity"]).pipe(
  Flag.withDescription("Agent CLI to use. Default: ask when multiple are installed."),
  Flag.optional,
);

const modelFlag = Flag.String("model").pipe(
  Flag.withDescription("Model passed through to the agent CLI. Default: the agent's default."),
  Flag.optional,
);

const triageFlags = {
  baseDir: baseDirFlag,
  agent: agentFlag,
  model: modelFlag,
};
export type TriageFlags = Command.Command.Config.Infer<typeof triageFlags>;

export const triageCommand = Command.make("triage", triageFlags).pipe(
  Command.withDescription(
    "Investigate a T3 Code problem on this machine with Claude Code, Codex, or Antigravity, and help file a good issue.",
  ),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.triage(flags))),
);
