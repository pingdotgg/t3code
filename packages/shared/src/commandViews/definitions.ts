import { dpDefinitions } from "./dp.ts";
import { glabDefinitions } from "./glab.ts";
import type { CommandViewDefinition } from "./types.ts";

/** Every known subcommand view; the first definition whose program and `match` accept a command wins. */
export const commandViewDefinitions: ReadonlyArray<CommandViewDefinition> = [
  ...glabDefinitions,
  ...dpDefinitions,
];
