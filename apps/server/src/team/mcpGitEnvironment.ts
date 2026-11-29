import * as Context from "effect/Context";

export const McpGitEnvironment = Context.Reference<NodeJS.ProcessEnv | null>(
  "t3/team/McpGitEnvironment",
  { defaultValue: () => null },
);
